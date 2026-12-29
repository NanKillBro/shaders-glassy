import { ARTWORK_API_ENDPOINT } from "@/shared/constants/artworkApi";
import { ANIMATED_ART_VIDEO_ID, ANIMATED_ART_VIDEO_SELECTOR } from "@/shared/constants/mediaElements";
import { setCorsMediaSource } from "@/shared/utils/corsMediaSource";
import { logger } from "@/shared/utils/logger";
import { Storage } from "@plasmohq/storage";
import browser from "webextension-polyfill";
import { getToken } from "./artworkToken";

const NOT_FOUND_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const ALLOWED_VIDEO_HOSTS = new Set(["mvod.itunes.apple.com"]);
export const FULLSCREEN_WINDOW_VISIBLE_ATTR = "data-blfw-visible";

const storage = new Storage({ area: "local" });

const MIGRATION_FLAG_KEY = "animatedArtMigrationV2Complete";

async function migrateStaleSyncCache(): Promise<void> {
  let attempted = false;
  try {
    const flag = await storage.get<boolean>(MIGRATION_FLAG_KEY);
    if (flag) return;
    attempted = true;

    await storage.set(MIGRATION_FLAG_KEY, true);
  } catch (error) {
    logger.log("Animated art: migration error", error);
  } finally {
    if (attempted) {
      try {
        await storage.set(MIGRATION_FLAG_KEY, true);
      } catch (error) {
        logger.log("Animated art: failed to persist migration flag", error);
      }
    }
  }
}

interface PlayerData {
  videoId: string;
  song: string;
  artist: string;
  duration: number;
}

interface ArtworkResponse {
  albumId: string;
  animated: boolean;
  artist: string;
  name: string;
  static: string;
  videoUrl: string | null;
}

interface NotFoundEntry {
  notFoundAt: number;
}

type CachedArtwork = string | NotFoundEntry;

export interface CacheInfo {
  count: number;
  sizeBytes: number;
}

interface LongBylineRun {
  text: string;
}

interface PlaylistPanelVideoRenderer {
  videoId: string;
  longBylineText?: {
    runs: LongBylineRun[];
  };
}

interface PlaylistContent {
  playlistPanelVideoRenderer?: PlaylistPanelVideoRenderer;
  playlistPanelVideoWrapperRenderer?: {
    primaryRenderer?: {
      playlistPanelVideoRenderer?: PlaylistPanelVideoRenderer;
    };
  };
}

let isEnabled = false;
let pauseInFullscreenEnabled = false;
let pausedByPlayback = false;
let pausedByFullscreen = false;
let fullscreenVisibilityObserver: MutationObserver | null = null;
let currentPlayerData: PlayerData | null = null;
let lastProcessedVideoId: string | null = null;
let pendingFetch: AbortController | null = null;

// ── Crossfade state ──
// Khi chuyển bài, video cũ được giữ lại làm "dummy" để fade-out mượt mà
// thay vì bị xóa ngay lập tức (gây lộ thumbnail bên dưới).
// ID cố định "bls-video-crossfade-dummy" được dùng như contract ngầm
// với fix.js — fix.js check DOM cho ID này để skip image crossfade,
// tránh artifact "double-fade" (2 lớp fade cùng lúc).
let crossfadeDummy: HTMLVideoElement | null = null;
let crossfadeFadeTimer: ReturnType<typeof setTimeout> | null = null;
let crossfadeSafetyTimer: ReturnType<typeof setTimeout> | null = null;

const videoIdToAlbumMap = new Map<string, string>();

function abortPendingFetch(): void {
  if (pendingFetch) {
    pendingFetch.abort();
    pendingFetch = null;
  }
}

function extractAlbumFromDOMOnce(): string | null {
  const byline =
    document.querySelector("yt-formatted-string.byline.ytmusic-player-bar") ||
    document.querySelector(".subtitle.ytmusic-player-bar yt-formatted-string.byline") ||
    document.querySelector("ytmusic-player-bar .byline");

  if (!byline) return null;

  const links = byline.querySelectorAll("a");
  if (links.length >= 2) {
    return links[links.length - 1].textContent?.trim() || null;
  }

  return null;
}

async function extractAlbumFromDOM(maxRetries = 10, delayMs = 100): Promise<string | null> {
  for (let i = 0; i < maxRetries; i++) {
    const album = extractAlbumFromDOMOnce();
    if (album) {
      logger.log("Animated art: extracted album from DOM:", album);
      return album;
    }
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  logger.log("Animated art: byline element not found after retries");
  return null;
}

function isValidBylinePart(text: string | undefined): text is string {
  if (!text || text.length === 0) return false;
  if (text === "•" || text === "&") return false;
  if (text.includes("views") || text.includes("likes")) return false;
  return true;
}

function extractBylineAlbum(longBylineText: { runs: LongBylineRun[] }): string {
  const parts = longBylineText.runs.map(r => r.text?.trim()).filter(isValidBylinePart);

  if (parts.length >= 2) {
    return parts[parts.length - 2] || "";
  }
  return "";
}

function processPlaylistContents(contents: PlaylistContent[]): void {
  for (const content of contents) {
    const renderer =
      content.playlistPanelVideoRenderer ||
      content.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;

    if (!renderer?.videoId) continue;

    if (renderer.longBylineText) {
      const album = extractBylineAlbum(renderer.longBylineText);
      if (album) {
        videoIdToAlbumMap.set(renderer.videoId, album);
      }
    }
  }

  if (videoIdToAlbumMap.size > 100) {
    const keys = Array.from(videoIdToAlbumMap.keys());
    for (let i = 0; i < 50; i++) {
      videoIdToAlbumMap.delete(keys[i]);
    }
  }
}

function extractFromNextResponse(requestJson: unknown, responseJson: unknown): void {
  try {
    const request = requestJson as Record<string, unknown>;
    const response = responseJson as Record<string, unknown>;

    const requestVideoId = request?.videoId as string;

    const endpoint = response?.currentVideoEndpoint as Record<string, unknown>;
    const watchEndpoint = endpoint?.watchEndpoint as Record<string, unknown>;
    const currentEndpointVideoId = watchEndpoint?.videoId as string;

    const contents = response?.contents as Record<string, unknown>;
    const singleColumn = contents?.singleColumnMusicWatchNextResultsRenderer as Record<string, unknown>;
    const tabbedRenderer = singleColumn?.tabbedRenderer as Record<string, unknown>;
    const watchNextRenderer = tabbedRenderer?.watchNextTabbedResultsRenderer as Record<string, unknown>;
    const tabs = watchNextRenderer?.tabs as Array<Record<string, unknown>>;

    let playlistContents: PlaylistContent[] | null = null;

    if (tabs) {
      for (const tab of tabs) {
        const tabRenderer = tab?.tabRenderer as Record<string, unknown>;
        const content = tabRenderer?.content as Record<string, unknown>;
        const musicQueue = content?.musicQueueRenderer as Record<string, unknown>;
        const queueContent = musicQueue?.content as Record<string, unknown>;
        const playlistPanel = queueContent?.playlistPanelRenderer as Record<string, unknown>;
        const panelContents = playlistPanel?.contents as PlaylistContent[];

        if (panelContents) {
          playlistContents = panelContents;
          break;
        }
      }
    }

    if (!playlistContents) {
      const continuationContents = response?.continuationContents as Record<string, unknown>;
      const playlistContinuation = continuationContents?.playlistPanelContinuation as Record<string, unknown>;
      playlistContents = playlistContinuation?.contents as PlaylistContent[];
    }

    if (!playlistContents) {
      const endpoints = response?.onResponseReceivedEndpoints as Array<Record<string, unknown>>;
      if (endpoints?.[0]) {
        const queueUpdate = endpoints[0]?.queueUpdateCommand as Record<string, unknown>;
        const inlineContents = queueUpdate?.inlineContents as Record<string, unknown>;
        const playlistPanel = inlineContents?.playlistPanelRenderer as Record<string, unknown>;
        playlistContents = playlistPanel?.contents as PlaylistContent[];
      }
    }

    if (playlistContents) {
      processPlaylistContents(playlistContents);
    }

    const playerOverlays = response?.playerOverlays as Record<string, unknown>;
    const playerOverlayRenderer = playerOverlays?.playerOverlayRenderer as Record<string, unknown>;
    const browserMediaSession = playerOverlayRenderer?.browserMediaSession as Record<string, unknown>;
    const mediaSessionRenderer = browserMediaSession?.browserMediaSessionRenderer as Record<string, unknown>;

    if (mediaSessionRenderer) {
      const albumRuns = (mediaSessionRenderer?.album as Record<string, unknown>)?.runs as Array<
        Record<string, unknown>
      >;
      const album = albumRuns?.[0]?.text as string;

      if (album) {
        if (requestVideoId) {
          videoIdToAlbumMap.set(requestVideoId, album);
        }
        if (currentEndpointVideoId && currentEndpointVideoId !== requestVideoId) {
          videoIdToAlbumMap.set(currentEndpointVideoId, album);
        }
      }
    }
  } catch (error) {
    logger.log("Animated art: extraction error", error);
  }
}

function getCacheKey(artist: string, album: string, song: string): string {
  return `bls_${artist}|${album || song}`;
}

function isNotFoundEntry(value: CachedArtwork): value is NotFoundEntry {
  return typeof value === "object" && "notFoundAt" in value;
}

async function fetchArtworkUrl(
  song: string,
  artist: string,
  duration: number,
  album: string,
  signal: AbortSignal
): Promise<string | null> {
  const cacheKey = getCacheKey(artist, album, song);

  try {
    const cached = await storage.get<CachedArtwork>(cacheKey);

    if (cached !== undefined) {
      if (typeof cached === "string") {
        logger.log(`Animated art: cache hit for "${artist} - ${album}"`, {
          cacheKey,
        });
        return cached;
      }

      if (isNotFoundEntry(cached)) {
        const isExpired = Date.now() - cached.notFoundAt >= NOT_FOUND_EXPIRY_MS;
        if (!isExpired) {
          logger.log(`Animated art: cache hit (not found) for "${artist} - ${album}"`, { cacheKey });
          return null;
        }
        logger.log(`Animated art: not-found cache expired for "${artist} - ${album}"`, { cacheKey });
      }
    }
  } catch (error) {
    logger.log("Animated art: cache read error", error);
  }

  logger.log(`Animated art: fetching for "${artist} - ${album}"`, { cacheKey });

  const params = new URLSearchParams({
    s: song,
    a: artist,
    d: Math.round(duration).toString(),
    al: album,
  });

  const url = `${ARTWORK_API_ENDPOINT}?${params.toString()}`;

  try {
    const token = await getToken();
    const response = await fetch(url, token ? { signal, headers: { Authorization: `Bearer ${token}` } } : { signal });

    if (!response.ok) {
      logger.log("Animated art: API error", response.status);
      return null;
    }

    const data: ArtworkResponse = await response.json();

    if (data.videoUrl) {
      await storage.set(cacheKey, data.videoUrl);
      logger.log(`Animated art: cached "${artist} - ${album}"`, { cacheKey });
    } else {
      await storage.set(cacheKey, {
        notFoundAt: Date.now(),
      } satisfies NotFoundEntry);
      logger.log(`Animated art: cached not-found for "${artist} - ${album}"`, {
        cacheKey,
      });
    }

    return data.videoUrl;
  } catch (error) {
    logger.log("Animated art: fetch error", error);
    return null;
  }
}

const isFullscreenWindowVisible = (doc: Document = document): boolean =>
  doc.documentElement?.getAttribute(FULLSCREEN_WINDOW_VISIBLE_ATTR) === "true";

const isAnimatedArtPaused = (): boolean => pausedByPlayback || pausedByFullscreen;

function applyPauseStateToVideo(video: HTMLVideoElement): void {
  if (isAnimatedArtPaused()) {
    video.pause();
    return;
  }
  video.autoplay = true;
  if (video.preload === "none") {
    video.preload = "auto";
  }
  if (video.readyState >= (globalThis.HTMLMediaElement?.HAVE_CURRENT_DATA ?? 2)) {
    video.style.opacity = "1";
  }
  const result = video.play?.();
  if (result && typeof result.catch === "function") {
    result.catch(error => logger.log("Animated art: could not resume", error));
  }
}

function syncAnimatedArtPauseState(): void {
  const paused = isAnimatedArtPaused();
  const activeVideo = getVideoElement();
  if (activeVideo) {
    applyPauseStateToVideo(activeVideo);
  } else if (currentArtVideo && paused) {
    currentArtVideo.pause();
  }
  if (crossfadeDummy && paused) {
    crossfadeDummy.pause();
  }
}

function syncFullscreenPauseState(): void {
  const nextPaused = pauseInFullscreenEnabled && isFullscreenWindowVisible();
  if (pausedByFullscreen === nextPaused) return;
  pausedByFullscreen = nextPaused;
  logger.log(
    pausedByFullscreen
      ? "Animated art: paused while Separate Lyrics Window is visible"
      : "Animated art: Separate Lyrics Window hidden/closed, syncing resume"
  );
  syncAnimatedArtPauseState();
}

function stopFullscreenVisibilityObserver(): void {
  fullscreenVisibilityObserver?.disconnect();
  fullscreenVisibilityObserver = null;
}

function syncFullscreenVisibilityObserver(): void {
  if (!isEnabled || !pauseInFullscreenEnabled) {
    stopFullscreenVisibilityObserver();
    syncFullscreenPauseState();
    return;
  }
  if (!fullscreenVisibilityObserver && document.documentElement) {
    const ObserverCtor = document.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    if (ObserverCtor) {
      fullscreenVisibilityObserver = new ObserverCtor(syncFullscreenPauseState);
      fullscreenVisibilityObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [FULLSCREEN_WINDOW_VISIBLE_ATTR],
      });
    }
  }
  syncFullscreenPauseState();
}

function createVideoElement(videoUrl: string): HTMLVideoElement {
  const paused = isAnimatedArtPaused();
  const video = document.createElement("video");
  video.id = ANIMATED_ART_VIDEO_ID;
  video.muted = true;
  video.autoplay = !paused;
  video.preload = pausedByFullscreen ? "none" : "auto";
  video.loop = true;
  video.playsInline = true;
  video.style.cssText =
    "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:2;" +
    "opacity:0;transition:opacity 500ms ease-in;";

  video.addEventListener(
    "canplay",
    () => {
      video.style.opacity = "1";
    },
    { once: true }
  );

  setCorsMediaSource(video, videoUrl);

  return video;
}

// Keep the current song's video so it can be re-attached if YTM rebuilds #thumbnail at 616px.
let currentArtVideo: HTMLVideoElement | null = null;

function restoreAnimatedArt(): void {
  const thumbnail = document.getElementById("thumbnail");
  if (!thumbnail || !currentArtVideo) return;
  thumbnail.style.isolation = "isolate";
  thumbnail.appendChild(currentArtVideo);
  applyPauseStateToVideo(currentArtVideo);
}

function injectAnimatedArt(videoUrl: string): void {
  const thumbnail = document.querySelector("#thumbnail") as HTMLElement | null;
  if (!thumbnail) {
    logger.log("Animated art: #thumbnail not found");
    return;
  }

  const existingVideo = thumbnail.querySelector(ANIMATED_ART_VIDEO_SELECTOR);
  if (existingVideo) {
    existingVideo.remove();
  }

  thumbnail.style.isolation = "isolate";
  const video = createVideoElement(videoUrl);
  currentArtVideo = video;

  // Video→Video crossfade: Nếu đang có dummy (video cũ),
  // chờ video mới canplay rồi fade-out dummy.
  // Kết quả: video cũ fade-out mượt mà, video mới hiện ra bên dưới.
  if (crossfadeDummy) {
    if (pausedByFullscreen) {
      // Deferred preload won't fire canplay while Separate Lyrics Window is visible; clear old dummy.
      crossfadeDummy.pause();
      startCrossfadeFadeOut();
    } else {
      video.addEventListener("canplay", () => {
        startCrossfadeFadeOut();
      }, { once: true });
      // Backup: Nếu video mới load lỗi → vẫn fade dummy đi để không kẹt
      video.addEventListener("error", () => {
        startCrossfadeFadeOut();
      }, { once: true });
    }
  }

  thumbnail.appendChild(video);

  logger.log("Animated art: video injected");
}

function getVideoElement(): HTMLVideoElement | null {
  return document.querySelector(ANIMATED_ART_VIDEO_SELECTOR);
}

// ── Crossfade utilities ──

// Dọn dẹp crossfade dummy ngay lập tức (huỷ timer, xóa element).
// Dùng khi: cần cancel fade giữa chừng, fade xong, hoặc cleanup.
function killCrossfadeDummy(): void {
  if (crossfadeSafetyTimer) { clearTimeout(crossfadeSafetyTimer); crossfadeSafetyTimer = null; }
  if (crossfadeFadeTimer) { clearTimeout(crossfadeFadeTimer); crossfadeFadeTimer = null; }
  if (crossfadeDummy) {
    crossfadeDummy.remove();
    crossfadeDummy = null;
  }
}

// Bắt đầu fade-out cho dummy. Sau 650ms (transition 600ms + buffer 50ms), xóa dummy.
function startCrossfadeFadeOut(): void {
  if (!crossfadeDummy || !crossfadeDummy.parentElement) {
    killCrossfadeDummy();
    return;
  }
  if (crossfadeSafetyTimer) { clearTimeout(crossfadeSafetyTimer); crossfadeSafetyTimer = null; }

  logger.log("Animated art: crossfade fade-out started");
  void crossfadeDummy.offsetWidth; // force reflow để transition nhận opacity hiện tại
  crossfadeDummy.style.opacity = "0";

  const dummy = crossfadeDummy;
  crossfadeFadeTimer = setTimeout(() => {
    if (dummy.parentElement) dummy.remove();
    if (crossfadeDummy === dummy) crossfadeDummy = null;
    crossfadeFadeTimer = null;
    logger.log("Animated art: crossfade dummy removed after fade");
  }, 650);
}

// Chuyển video hiện tại thành crossfade dummy.
// Video được đổi ID và nâng z-index để che thumbnail trong lúc chờ artwork mới.
// Đổi ID không ảnh hưởng playback — id chỉ là DOM identifier,
// không liên quan media pipeline → video vẫn chạy liên tục.
function holdCurrentVideoAsDummy(): void {
  const currentVideo = getVideoElement();
  if (!currentVideo || !currentVideo.parentElement) return;

  // Dọn dummy cũ nếu còn (trường hợp chuyển bài liên tục nhanh)
  killCrossfadeDummy();

  // Đổi ID để không conflict với video mới sẽ được tạo bởi injectAnimatedArt().
  // ID "bls-video-crossfade-dummy" cũng được fix.js dùng để detect
  // và skip image crossfade, tránh double-fade artifact.
  currentVideo.id = "bls-video-crossfade-dummy";
  currentVideo.style.transition = "opacity 0.6s ease-in-out";
  currentVideo.style.zIndex = "6"; // Trên video mới (z-index: 2)
  currentVideo.style.pointerEvents = "none";

  crossfadeDummy = currentVideo;

  // Safety timeout: Nếu sau 6s không có gì trigger fade → force fade-out.
  // Phòng trường hợp: API chậm, video mới không load được, v.v.
  crossfadeSafetyTimer = setTimeout(() => {
    if (crossfadeDummy === currentVideo) {
      logger.log("Animated art: crossfade safety timeout, forcing fade-out");
      startCrossfadeFadeOut();
    }
    crossfadeSafetyTimer = null;
  }, 1000);

  logger.log("Animated art: holding old video as crossfade dummy");
}

function removeAnimatedArt(): void {
  currentArtVideo = null;
  const video = getVideoElement();
  if (!video) return;

  const thumbnail = video.parentElement;
  video.remove();
  if (thumbnail) {
    thumbnail.style.isolation = "";
  }

  // Video→Static: Khi API trả null (không có animated art cho bài mới),
  // video cũ đã được hold làm dummy → fade-out nó ngay.
  // Ảnh static bên dưới đã sẵn sàng (hoặc đang load) → fade mượt mà.
  if (crossfadeDummy) {
    startCrossfadeFadeOut();
  }
}

async function tryFetchArtwork(): Promise<void> {
  if (!isEnabled || !currentPlayerData) return;

  const { videoId, song, artist, duration } = currentPlayerData;

  if (!song || videoId === lastProcessedVideoId) return;

  lastProcessedVideoId = videoId;

  abortPendingFetch();

  let album = videoIdToAlbumMap.get(videoId);
  if (!album) {
    album = (await extractAlbumFromDOM()) || "";
    if (album) {
      videoIdToAlbumMap.set(videoId, album);
    }
  }

  logger.log("Animated art: fetching", { song, artist, album, videoId });

  pendingFetch = new AbortController();

  const videoUrl = await fetchArtworkUrl(song, artist, duration, album, pendingFetch.signal);

  pendingFetch = null;

  if (!isEnabled || videoId !== currentPlayerData?.videoId) return;

  if (videoUrl) {
    injectAnimatedArt(videoUrl);
  } else {
    removeAnimatedArt();
  }
}

function handlePlayerTime(event: Event): void {
  if (!isEnabled) return;

  const customEvent = event as CustomEvent<PlayerData>;
  const { videoId, song, artist, duration } = customEvent.detail;

  if (currentPlayerData && currentPlayerData.videoId !== videoId) {
    logger.log("Animated art: song changed, preparing for crossfade");
    abortPendingFetch();
    // Giữ video cũ làm dummy để crossfade mượt mà.
    // Video sẽ được fade-out khi artwork mới sẵn sàng (canplay) hoặc khi
    // API trả null (removeAnimatedArt) hoặc timeout 6s.
    // KHÔNG gọi removeAnimatedArt() ở đây — sẽ lộ thumbnail bên dưới.
    holdCurrentVideoAsDummy();
    lastProcessedVideoId = null;
    currentArtVideo = null;
  }

  currentPlayerData = { videoId, song, artist, duration };

  if (!getVideoElement()) restoreAnimatedArt();

  tryFetchArtwork();
}

function handleApiResponse(event: Event): void {
  if (!isEnabled) return;

  const customEvent = event as CustomEvent<{
    url: string;
    requestJson: unknown;
    responseJson: unknown;
  }>;

  const { url, requestJson, responseJson } = customEvent.detail;

  if (!url.includes("/youtubei/v1/next")) return;

  extractFromNextResponse(requestJson, responseJson);
  tryFetchArtwork();
}

export async function initialize(enabled: boolean, pauseInFullscreen = false): Promise<void> {
  isEnabled = enabled;
  pauseInFullscreenEnabled = pauseInFullscreen;
  await migrateStaleSyncCache();

  if (enabled) {
    document.addEventListener("bls-send-player-time", handlePlayerTime);
    document.addEventListener("bls-send-response", handleApiResponse);
  }
  syncFullscreenVisibilityObserver();
}

export function setEnabled(enabled: boolean): void {
  const wasEnabled = isEnabled;
  isEnabled = enabled;

  if (enabled && !wasEnabled) {
    document.addEventListener("bls-send-player-time", handlePlayerTime);
    document.addEventListener("bls-send-response", handleApiResponse);
    syncFullscreenVisibilityObserver();
  } else if (!enabled && wasEnabled) {
    cleanup();
  }
}

export function setPauseInFullscreenEnabled(enabled: boolean): void {
  if (pauseInFullscreenEnabled === enabled) return;
  pauseInFullscreenEnabled = enabled;
  syncFullscreenVisibilityObserver();
}

export function cleanup(): void {
  abortPendingFetch();
  killCrossfadeDummy(); // Dọn crossfade state trước khi cleanup
  stopFullscreenVisibilityObserver();

  document.removeEventListener("bls-send-player-time", handlePlayerTime);
  document.removeEventListener("bls-send-response", handleApiResponse);

  removeAnimatedArt();

  currentPlayerData = null;
  lastProcessedVideoId = null;
  pausedByPlayback = false;
  pausedByFullscreen = false;
  videoIdToAlbumMap.clear();
  isEnabled = false;
}

function isValidVideoUrl(value: string): boolean {
  if (value.length === 0) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") return false;
    return ALLOWED_VIDEO_HOSTS.has(parsed.host);
  } catch {
    return false;
  }
}

function isValidCachedArtwork(value: unknown): value is CachedArtwork {
  if (typeof value === "string") return isValidVideoUrl(value);
  if (typeof value !== "object" || value === null) return false;
  const maybe = value as { notFoundAt?: unknown };
  if (typeof maybe.notFoundAt !== "number") return false;
  if (!Number.isFinite(maybe.notFoundAt)) return false;
  if (maybe.notFoundAt <= 0 || maybe.notFoundAt > Date.now()) return false;
  return true;
}

export async function setCacheEntries(entries: Record<string, unknown>): Promise<{ imported: number }> {
  try {
    const valid: Record<string, CachedArtwork> = {};

    for (const [key, value] of Object.entries(entries)) {
      if (!key.startsWith("bls_")) continue;
      if (!isValidCachedArtwork(value)) continue;
      valid[key] = value;
    }

    const keys = Object.keys(valid);
    if (keys.length === 0) {
      return { imported: 0 };
    }

    await browser.storage.local.set(valid);
    logger.log(`Animated art: imported ${keys.length} cache entries`);
    return { imported: keys.length };
  } catch (error) {
    logger.log("Animated art: setCacheEntries error", error);
    return { imported: 0 };
  }
}

export async function getCacheEntries(): Promise<Record<string, CachedArtwork>> {
  try {
    const all = await browser.storage.local.get(null);
    const entries: Record<string, CachedArtwork> = {};

    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith("bls_")) continue;
      entries[key] = value as CachedArtwork;
    }

    return entries;
  } catch (error) {
    logger.log("Animated art: getCacheEntries error", error);
    return {};
  }
}

export async function getCacheInfo(): Promise<CacheInfo> {
  try {
    const all = await browser.storage.local.get(null);
    let count = 0;
    let sizeBytes = 0;

    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith("bls_")) continue;
      count += 1;
      sizeBytes += key.length + JSON.stringify(value).length;
    }

    return { count, sizeBytes };
  } catch (error) {
    logger.log("Animated art: getCacheInfo error", error);
    return { count: 0, sizeBytes: 0 };
  }
}

export async function clearCache(): Promise<{ cleared: number }> {
  try {
    const all = await browser.storage.local.get(null);
    const keysToRemove = Object.keys(all).filter(key => key.startsWith("bls_"));

    if (keysToRemove.length > 0) {
      await browser.storage.local.remove(keysToRemove);
    }

    logger.log(`Animated art: cleared ${keysToRemove.length} cache entries`);

    lastProcessedVideoId = null;
    if (isEnabled && currentPlayerData) {
      tryFetchArtwork();
    }

    return { cleared: keysToRemove.length };
  } catch (error) {
    logger.log("Animated art: clearCache error", error);
    return { cleared: 0 };
  }
}

export interface AnimatedArtState {
  active: boolean;
  videoUrl: string | null;
}

export function getAnimatedArtState(): AnimatedArtState {
  const video = getVideoElement();
  if (!video) return { active: false, videoUrl: null };

  return { active: true, videoUrl: video.currentSrc || video.getAttribute("src") };
}

export function pauseAnimatedArt(): void {
  pausedByPlayback = true;
  syncAnimatedArtPauseState();
  logger.log("Animated art: paused");
}

export function resumeAnimatedArt(): void {
  pausedByPlayback = false;
  syncAnimatedArtPauseState();
  logger.log("Animated art: resumed");
}

// Exposed for unit testing of fullscreen pause + 616px rebuild restoration.
export const __testHooks = {
  injectAnimatedArt,
  restoreAnimatedArt,
  syncFullscreenPauseState,
  isPaused: isAnimatedArtPaused,
  getPauseFlags: () => ({ pausedByPlayback, pausedByFullscreen }),
};
