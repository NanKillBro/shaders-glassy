import Kawarp, { type KawarpVideoOptions } from "@kawarp/core";
import {
  brightnessForHighlight,
  measureHighlightLuminance,
} from "../contents/lib/artworkBrightness";
import {
  DEFAULT_DYNAMIC_MULTIPLIERS,
  DEFAULT_GRADIENT_SETTINGS,
  type DynamicMultipliers,
  type GradientSettings,
} from "../shared/constants/gradientSettings";
import {
  createKawarpLoopDriver,
  OPTIMIZED_SHADER_RENDER_FPS,
} from "../shared/utils/kawarpLoop";
import { videoMotion } from "../shared/utils/videoSettings";

interface FullscreenShaderMessageDetail {
  settings?: GradientSettings;
  multipliers?: DynamicMultipliers;
  isPaused?: boolean;
}

declare global {
  interface Window {
    __blsFullscreenInitialized?: boolean;
    __blsLastState?: FullscreenShaderMessageDetail;
  }
}

const CONTAINER_ID = "better-lyrics-kawarp-player";
const BACKDROP_ID = "better-lyrics-kawarp-backdrop-player";
const STATE_EVENT = "bls:fullscreen-state";
const MEDIA_EVENT = "bls:fullscreen-media";
const VISIBILITY_EVENT = "bls:fullscreen-visibility";
const KAWARP_CROSSFADE_EASING = "cubic-bezier(0.37, 0, 0.63, 1)";
const SETTING_CHANGE_FILTER_TRANSITION_MS = 150;
const VIDEO_WATCH_INTERVAL_MS = 100;
const VIDEO_UNAVAILABLE_GRACE_MS = 1500;
const VIDEO_BRIGHTNESS_DEADBAND = 0.01;
const OPTIMIZED_VIDEO_BRIGHTNESS_INTERVAL_MS = 400;
const OPTIMIZED_VIDEO_SAMPLE_FPS = 24;
const SCALE_LERP_UP = 0.5;
const SCALE_LERP_DOWN = 0.12;
const SCALE_THRESHOLD = 0.001;
const ZOOM_LERP_MIN = 0.01;
const ZOOM_LERP_MAX = 1;

const settingsEqual = (a: GradientSettings, b: GradientSettings): boolean =>
  (Object.keys(b) as (keyof GradientSettings)[]).every((key) => a[key] === b[key]);

const videoSettingsEqual = (a: GradientSettings, b: GradientSettings): boolean =>
  a.videoSampleWidth === b.videoSampleWidth &&
  a.videoSampleHeight === b.videoSampleHeight &&
  a.videoDownsampleFactor === b.videoDownsampleFactor &&
  a.videoFrameRate === b.videoFrameRate &&
  a.perfCapVideoFrameRate === b.perfCapVideoFrameRate &&
  a.videoColorResponse === b.videoColorResponse;

const LAYER_STYLE =
  "position:absolute;top:-122px;left:-240px;width:calc(100% + 240px);height:calc(100% + 205px);pointer-events:none;";

const hasHdrDisplay = (canvas: HTMLCanvasElement): boolean =>
  canvas.ownerDocument.defaultView?.matchMedia("(dynamic-range: high)").matches ?? false;

const isPlayableVideo = (video: HTMLVideoElement | null): video is HTMLVideoElement =>
  !!video && !video.error && video.videoWidth > 0 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;

const findFullscreenPlayableVideo = (): HTMLVideoElement | null => {
  const playerPage = document.getElementById("player-page");
  const isVideoMode = !!playerPage?.hasAttribute("video-mode");
  if (isVideoMode) {
    const mvVideo = document.getElementById("blfw-mv-video") as HTMLVideoElement | null;
    if (mvVideo && mvVideo.srcObject && isPlayableVideo(mvVideo)) return mvVideo;
  }
  const shell = document.getElementById("blfw-shell");
  if (shell?.hasAttribute("data-animated-art")) {
    const artVideo = document.getElementById("blfw-art-video") as HTMLVideoElement | null;
    if (artVideo && isPlayableVideo(artVideo)) return artVideo;
  }
  return null;
};

const ARTWORK_SAMPLE_SIZE = 32;

const measureImageHighlightViaImg = (url: string): Promise<number | null> =>
  new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const canvasEl = document.createElement("canvas");
        canvasEl.width = ARTWORK_SAMPLE_SIZE;
        canvasEl.height = ARTWORK_SAMPLE_SIZE;
        const ctx = canvasEl.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, ARTWORK_SAMPLE_SIZE, ARTWORK_SAMPLE_SIZE);
        const pixels = ctx.getImageData(0, 0, ARTWORK_SAMPLE_SIZE, ARTWORK_SAMPLE_SIZE).data;
        resolve(measureHighlightLuminance(pixels));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });

const readArtworkUrl = (): string | null => {
  const shell = document.getElementById("blfw-shell");
  const explicit = shell?.getAttribute("data-blfw-artwork");
  if (explicit) return explicit;
  for (const selector of ["#blfw-art-image-next.is-visible", "#blfw-art-image.is-visible", "#song-image img"]) {
    const img = document.querySelector<HTMLImageElement>(selector);
    const src = img?.currentSrc || img?.src || "";
    if (src && !src.startsWith("data:")) return src;
  }
  return null;
};

function installFullscreenShaders(): void {
  if (window.__blsFullscreenInitialized) return;
  window.__blsFullscreenInitialized = true;

  let settings: GradientSettings = {
    ...DEFAULT_GRADIENT_SETTINGS,
    ...(window.__blsLastState?.settings ?? {}),
  };
  let multipliers: DynamicMultipliers = {
    ...DEFAULT_DYNAMIC_MULTIPLIERS,
    ...(window.__blsLastState?.multipliers ?? {}),
  };
  let playbackPaused = window.__blsLastState?.isPaused === true;
  let windowVisible = document.visibilityState === "visible";

  let instance: Kawarp | null = null;
  let container: HTMLDivElement | null = null;
  let backdrop: HTMLDivElement | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let fadeTimer: number | null = null;
  let videoWatcherId: number | null = null;
  let transitionTimerId: number | null = null;
  let scaleAnimationId: number | null = null;
  let mediaObserver: MutationObserver | null = null;

  let currentImageUrl: string | null = null;
  let pendingImageUrl: string | null = null;
  let isTransitioning = false;
  let highlightLuminance: number | null = null;
  let isVideoActive = false;
  let videoSource: HTMLVideoElement | null = null;
  let videoUnavailableSince: number | null = null;
  let failedVideoSrc: string | null = null;
  let failedVideoStream: MediaProvider | null = null;
  let brightnessSampledAt = 0;
  let brightnessSampledTime = -1;
  let brightnessSampledSrc: string | null = null;
  let currentScale = 1;
  let targetScale = 1;
  let lastAppliedTransition: string | null = null;
  let lastAppliedFilter: string | null = null;
  let lastAppliedBrightness: number | null = null;
  const loopDriver = createKawarpLoopDriver();
  let disposed = false;

  const isVideoMode = (): boolean => isVideoActive && settings.videoEnabled;
  const isEffectivelyPaused = (): boolean => !windowVisible || (settings.pauseOnInactive && playbackPaused);

  const syncLoopRunning = (): void => {
    if (!instance || disposed) {
      loopDriver.stop(instance);
      return;
    }
    const shouldRun = !isEffectivelyPaused();
    if (shouldRun) {
      loopDriver.start(instance, {
        targetFps: settings.perfCapShaderFps ? OPTIMIZED_SHADER_RENDER_FPS : null,
      });
    } else {
      loopDriver.stop(instance);
      if (scaleAnimationId !== null) {
        cancelAnimationFrame(scaleAnimationId);
        scaleAnimationId = null;
      }
    }
  };

  const syncVideoWatcher = (): void => {
    if (!instance || disposed || !windowVisible) {
      if (videoWatcherId !== null) {
        clearInterval(videoWatcherId);
        videoWatcherId = null;
      }
      if (!windowVisible && videoSource) {
        stopFollowingVideo();
      }
      return;
    }
    if (videoWatcherId === null) {
      videoWatcherId = window.setInterval(syncVideoSource, VIDEO_WATCH_INTERVAL_MS);
    }
  };

  const outputDithering = (requested: number): number => {
    const reduction = isVideoMode() ? settings.videoHdrDitheringScale : 1;
    return instance?.highPrecisionOutput && canvas && hasHdrDisplay(canvas) ? requested * reduction : requested;
  };

  const computeMotion = () =>
    isVideoMode()
      ? videoMotion(settings, multipliers)
      : {
          speed: settings.kawarpAnimationSpeed * multipliers.speedMultiplier,
          scale: multipliers.scaleMultiplier,
        };

  const applyBrightness = (transitionMs?: number): void => {
    if (!container) return;
    const video = isVideoMode();
    const dimStrength = video ? settings.videoDimStrength : settings.autoDimStrength;
    const filterTransitionMs =
      transitionMs ?? (video ? settings.videoBrightnessTransition : settings.kawarpTransitionDuration);
    const rawBrightness =
      settings.autoDimBrightArtwork && highlightLuminance !== null
        ? brightnessForHighlight(highlightLuminance, dimStrength)
        : 1;
    const isHidden = container.style.opacity === "0";
    const nextTransition = `opacity 0.5s ease-out, filter ${isHidden ? 0 : filterTransitionMs}ms ${KAWARP_CROSSFADE_EASING}`;

    if (!settings.perfSkipRedundantFilter) {
      lastAppliedTransition = null;
      lastAppliedFilter = null;
      lastAppliedBrightness = null;
      container.style.transition = nextTransition;
      container.style.filter = rawBrightness < 1 ? `brightness(${rawBrightness})` : "";
      return;
    }

    const brightness = rawBrightness < 1 ? Math.round(rawBrightness * 1000) / 1000 : 1;
    const skipVideoDeadband =
      video &&
      transitionMs === undefined &&
      brightness < 1 &&
      lastAppliedBrightness !== null &&
      lastAppliedBrightness < 1 &&
      Math.abs(brightness - lastAppliedBrightness) < VIDEO_BRIGHTNESS_DEADBAND;
    const nextFilter = skipVideoDeadband
      ? (lastAppliedFilter ?? "")
      : brightness < 1
        ? `brightness(${brightness})`
        : "";
    if (lastAppliedTransition !== nextTransition) {
      container.style.transition = nextTransition;
      lastAppliedTransition = nextTransition;
    }
    if (lastAppliedFilter !== nextFilter) {
      container.style.filter = nextFilter;
      lastAppliedFilter = nextFilter;
    }
    if (!skipVideoDeadband) {
      lastAppliedBrightness = brightness;
    }
  };

  const animateScale = (): void => {
    if (!instance || disposed) {
      scaleAnimationId = null;
      return;
    }
    const diff = targetScale - currentScale;
    if (Math.abs(diff) < SCALE_THRESHOLD) {
      currentScale = targetScale;
      instance.setOptions({ scale: currentScale });
      scaleAnimationId = null;
      return;
    }
    const lerpFactor = isVideoMode()
      ? Math.min(ZOOM_LERP_MAX, Math.max(ZOOM_LERP_MIN, diff > 0 ? settings.videoZoomAttack : settings.videoZoomRelease))
      : diff > 0
        ? SCALE_LERP_UP
        : SCALE_LERP_DOWN;
    currentScale += diff * lerpFactor;
    instance.setOptions({ scale: currentScale });
    scaleAnimationId = requestAnimationFrame(animateScale);
  };

  const applyMotionOnly = (): void => {
    if (!instance) return;
    const motion = computeMotion();
    instance.animationSpeed = isEffectivelyPaused() ? 0 : motion.speed;
    targetScale = motion.scale;
    if (!isEffectivelyPaused() && scaleAnimationId === null) {
      scaleAnimationId = requestAnimationFrame(animateScale);
    }
  };

  const applyModeOptions = (updateOpacity = true): void => {
    if (!instance) return;
    const video = isVideoMode();
    const motion = computeMotion();
    instance.setOptions({
      warpIntensity: video ? settings.videoWarpIntensity : settings.kawarpWarpIntensity,
      blurPasses: video ? settings.videoBlurPasses : settings.kawarpBlurPasses,
      animationSpeed: isEffectivelyPaused() ? 0 : motion.speed,
      transitionDuration: settings.kawarpTransitionDuration,
      saturation: video ? settings.videoSaturation : settings.kawarpSaturation,
      dithering: outputDithering(video ? settings.videoDithering : settings.kawarpDithering),
    });
    targetScale = motion.scale;
    if (!isEffectivelyPaused() && scaleAnimationId === null) {
      scaleAnimationId = requestAnimationFrame(animateScale);
    }
    if (updateOpacity && container && container.style.opacity !== "0") {
      container.style.opacity = String(video ? settings.videoOpacity : settings.kawarpOpacity);
    }
  };

  const loadArtwork = async (target: Kawarp, url: string): Promise<void> => {
    target.transitionDuration = settings.kawarpTransitionDuration;
    const [, nextLuminance] = await Promise.all([target.loadImage(url), measureImageHighlightViaImg(url)]);
    if (instance !== target || isVideoActive || disposed) return;
    highlightLuminance = nextLuminance;
    applyBrightness();
    if (!loopDriver.isRunning()) {
      target.renderFrame();
    }
  };

  const processQueuedImage = (): void => {
    const queued = pendingImageUrl;
    pendingImageUrl = null;
    if (!queued || queued === currentImageUrl) return;
    void transitionImage(queued);
  };

  const transitionImage = async (url: string): Promise<void> => {
    if (!instance || isVideoActive || disposed) return;
    const isInitial = currentImageUrl === null;
    isTransitioning = true;
    if (transitionTimerId !== null) clearTimeout(transitionTimerId);
    const activeInstance = instance;
    try {
      await loadArtwork(activeInstance, url);
      if (instance !== activeInstance || disposed) return;
      currentImageUrl = url;
    } catch (error) {
      console.warn("[BLS] Fullscreen shader artwork failed:", error);
      isTransitioning = false;
      return;
    }
    if (isInitial) {
      isTransitioning = false;
      processQueuedImage();
      return;
    }
    transitionTimerId = window.setTimeout(() => {
      transitionTimerId = null;
      isTransitioning = false;
      processQueuedImage();
    }, settings.kawarpTransitionDuration);
  };

  const setArtwork = (url: string | null): void => {
    if (!url || url === currentImageUrl) return;
    if (!instance) {
      currentImageUrl = url;
      return;
    }
    if (isVideoActive) {
      currentImageUrl = url;
      return;
    }
    if (isTransitioning) {
      pendingImageUrl = url;
      return;
    }
    void transitionImage(url);
  };

  const videoSourceOptions = (video: HTMLVideoElement): KawarpVideoOptions => ({
    sampleWidth: settings.videoSampleWidth,
    sampleHeight: settings.videoSampleHeight,
    downsampleFactor: settings.videoDownsampleFactor,
    frameRate:
      settings.perfCapVideoFrameRate && settings.videoFrameRate === 0
        ? OPTIMIZED_VIDEO_SAMPLE_FPS
        : settings.videoFrameRate,
    smoothing: settings.videoColorResponse,
    onError: () => {
      if (video.srcObject) {
        failedVideoStream = video.srcObject;
      } else {
        failedVideoSrc = video.currentSrc || video.getAttribute("src") || "";
      }
      if (videoSource === video) videoSource = null;
    },
  });

  const stopFollowingVideo = (): void => {
    try {
      instance?.unloadVideo();
    } catch {
      // Unloading after a lost context can fail safely.
    }
    videoSource = null;
  };

  const leaveVideoMode = (): void => {
    stopFollowingVideo();
    isVideoActive = false;
    videoUnavailableSince = null;
    applyModeOptions();
    const url = readArtworkUrl() ?? currentImageUrl;
    if (url) {
      currentImageUrl = null;
      setArtwork(url);
    }
  };

  const sampleVideoBrightness = (now: number): void => {
    if (!instance || !settings.autoDimBrightArtwork || !videoSource) return;
    const minInterval = settings.perfThrottleVideoBrightness
      ? Math.max(settings.videoBrightnessInterval, OPTIMIZED_VIDEO_BRIGHTNESS_INTERVAL_MS)
      : settings.videoBrightnessInterval;
    if (now - brightnessSampledAt < minInterval) return;
    if (videoSource.seeking) return;
    const src = videoSource.srcObject ? "__stream__" : (videoSource.currentSrc ?? "");
    const unchanged =
      (settings.perfThrottleVideoBrightness || videoSource.paused) &&
      highlightLuminance !== null &&
      !videoSource.srcObject &&
      videoSource.currentTime === brightnessSampledTime &&
      src === (brightnessSampledSrc ?? "");
    if (unchanged) return;
    brightnessSampledAt = now;
    brightnessSampledTime = videoSource.currentTime;
    brightnessSampledSrc = src;
    const activeInstance = instance;
    void activeInstance.sampleSource(settings.videoBrightnessSampleSize).then((pixels) => {
      if (!pixels || instance !== activeInstance || !isVideoActive || disposed) return;
      highlightLuminance = measureHighlightLuminance(
        new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      );
      applyBrightness();
    });
  };

  const syncVideoSource = (): void => {
    if (!instance || disposed) return;
    if (!settings.videoEnabled) {
      if (isVideoActive) leaveVideoMode();
      return;
    }
    if (!windowVisible || document.visibilityState !== "visible") {
      if (videoSource) stopFollowingVideo();
      return;
    }
    const candidate = findFullscreenPlayableVideo();
    const candidateSrc = candidate ? candidate.currentSrc || candidate.getAttribute("src") || "" : "";
    const isFailedStream = Boolean(candidate?.srcObject && failedVideoStream && candidate.srcObject === failedVideoStream);
    const isFailedUrl = Boolean(candidate && !candidate.srcObject && candidateSrc && failedVideoSrc && candidateSrc === failedVideoSrc);
    const playable = isFailedStream || isFailedUrl ? null : candidate;
    const now = performance.now();

    if (playable) {
      if (videoSource !== playable) {
        if (isTransitioning) return;
        videoSource = playable;
        try {
          instance.loadVideo(playable, videoSourceOptions(playable));
        } catch {
          stopFollowingVideo();
          if (playable.srcObject) {
            failedVideoStream = playable.srcObject;
          } else {
            failedVideoSrc = candidateSrc;
          }
          return;
        }
        if (videoSource !== playable) return;
        videoUnavailableSince = null;
        if (!isVideoActive) {
          isVideoActive = true;
          highlightLuminance = null;
          brightnessSampledAt = 0;
          brightnessSampledTime = -1;
          brightnessSampledSrc = null;
          applyModeOptions();
          applyBrightness();
        }
      }
      sampleVideoBrightness(now);
      return;
    }

    if (videoSource) stopFollowingVideo();
    if (!isVideoActive) return;
    videoUnavailableSince ??= now;
    if (now - videoUnavailableSince >= VIDEO_UNAVAILABLE_GRACE_MS) {
      leaveVideoMode();
    }
  };

  const destroyMount = (): void => {
    if (fadeTimer !== null) {
      clearTimeout(fadeTimer);
      fadeTimer = null;
    }
    if (videoWatcherId !== null) {
      clearInterval(videoWatcherId);
      videoWatcherId = null;
    }
    if (transitionTimerId !== null) {
      clearTimeout(transitionTimerId);
      transitionTimerId = null;
    }
    if (scaleAnimationId !== null) {
      cancelAnimationFrame(scaleAnimationId);
      scaleAnimationId = null;
    }
    mediaObserver?.disconnect();
    mediaObserver = null;
    isVideoActive = false;
    videoSource = null;
    videoUnavailableSince = null;
    failedVideoStream = null;
    isTransitioning = false;
    pendingImageUrl = null;
    highlightLuminance = null;
    lastAppliedTransition = null;
    lastAppliedFilter = null;
    lastAppliedBrightness = null;
    loopDriver.stop(instance);
    try {
      instance?.unloadVideo();
      instance?.dispose();
    } catch {
      // Lost WebGL context.
    }
    instance = null;
    container?.remove();
    backdrop?.remove();
    document.getElementById(CONTAINER_ID)?.remove();
    document.getElementById(BACKDROP_ID)?.remove();
    container = null;
    backdrop = null;
    canvas = null;
  };

  const ensureMount = (): void => {
    if (disposed || !settings.enabled || instance) return;
    const host = document.getElementById("player-page");
    if (!host) return;

    document.getElementById(CONTAINER_ID)?.remove();
    document.getElementById(BACKDROP_ID)?.remove();

    backdrop = document.createElement("div");
    backdrop.id = BACKDROP_ID;
    backdrop.style.cssText = `${LAYER_STYLE}z-index:-2;background:#000;opacity:0;will-change:opacity;transition:opacity 0.5s ease-out;`;

    container = document.createElement("div");
    container.id = CONTAINER_ID;
    container.style.cssText = `${LAYER_STYLE}z-index:-1;opacity:0;will-change:opacity,transform;transition:opacity 0.5s ease-out;`;

    canvas = document.createElement("canvas");
    canvas.style.cssText = "width:100%;height:100%;display:block;";
    container.appendChild(canvas);

    host.insertBefore(backdrop, host.firstChild);
    host.insertBefore(container, backdrop.nextSibling);

    const motion = computeMotion();
    instance = new Kawarp(canvas, {
      highPrecisionInput: true,
      highPrecisionOutput: hasHdrDisplay(canvas),
      warpIntensity: settings.kawarpWarpIntensity,
      blurPasses: settings.kawarpBlurPasses,
      animationSpeed: isEffectivelyPaused() ? 0 : motion.speed,
      transitionDuration: settings.kawarpTransitionDuration,
      saturation: settings.kawarpSaturation,
      dithering: outputDithering(settings.kawarpDithering),
      scale: 1,
    });
    syncLoopRunning();

    const initialArtwork = readArtworkUrl() ?? currentImageUrl;
    if (initialArtwork) {
      currentImageUrl = null;
      setArtwork(initialArtwork);
    }

    fadeTimer = window.setTimeout(() => {
      fadeTimer = null;
      if (disposed || !settings.enabled) return;
      if (container) container.style.opacity = String(isVideoMode() ? settings.videoOpacity : settings.kawarpOpacity);
      if (backdrop) backdrop.style.opacity = "1";
    }, 300);

    mediaObserver = new MutationObserver(() => {
      const nextArt = readArtworkUrl();
      if (nextArt) setArtwork(nextArt);
      syncVideoSource();
    });
    const shell = document.getElementById("blfw-shell");
    if (shell) {
      mediaObserver.observe(shell, {
        attributes: true,
        attributeFilter: ["data-blfw-artwork", "data-animated-art"],
      });
    }
    mediaObserver.observe(host, {
      attributes: true,
      attributeFilter: ["video-mode"],
    });

    syncVideoWatcher();
    syncVideoSource();
  };

  const applyVisibilityChange = (visible: boolean): void => {
    if (windowVisible === visible) return;
    windowVisible = visible;
    syncLoopRunning();
    syncVideoWatcher();
    if (visible) {
      applyMotionOnly();
      syncVideoSource();
    }
  };

  window.addEventListener(VISIBILITY_EVENT, (event) => {
    const detail = (event as CustomEvent<{ visible?: boolean } | undefined>).detail;
    if (typeof detail?.visible === "boolean") {
      applyVisibilityChange(detail.visible);
    }
  });

  document.addEventListener("visibilitychange", () => {
    applyVisibilityChange(document.visibilityState === "visible");
  });

  window.addEventListener(STATE_EVENT, (event) => {
    const detail = (event as CustomEvent<FullscreenShaderMessageDetail | undefined>).detail;
    if (!detail) return;
    const prevSettings = settings;
    const prevMultipliers = multipliers;
    const prevPaused = playbackPaused;
    if (detail.settings) {
      settings = { ...DEFAULT_GRADIENT_SETTINGS, ...detail.settings };
    }
    if (detail.multipliers) {
      multipliers = { ...DEFAULT_DYNAMIC_MULTIPLIERS, ...detail.multipliers };
    }
    if (typeof detail.isPaused === "boolean") {
      playbackPaused = detail.isPaused;
    }
    if (!settings.enabled) {
      destroyMount();
      return;
    }
    if (!instance) {
      ensureMount();
      return;
    }

    const didSettingsChange = !settingsEqual(prevSettings, settings);
    const didMultipliersChange =
      prevMultipliers.isBeat !== multipliers.isBeat ||
      prevMultipliers.speedMultiplier !== multipliers.speedMultiplier ||
      prevMultipliers.scaleMultiplier !== multipliers.scaleMultiplier;
    const didPauseChange = prevPaused !== playbackPaused || prevSettings.pauseOnInactive !== settings.pauseOnInactive;
    const didShaderFpsChange = prevSettings.perfCapShaderFps !== settings.perfCapShaderFps;

    if (didPauseChange || didShaderFpsChange) {
      syncLoopRunning();
    }

    if (didSettingsChange) {
      applyModeOptions();
      if (videoSource && !videoSettingsEqual(prevSettings, settings)) {
        instance.loadVideo(videoSource, videoSourceOptions(videoSource));
      }
      syncVideoSource();
      applyBrightness(SETTING_CHANGE_FILTER_TRANSITION_MS);
    } else if (didMultipliersChange || didPauseChange) {
      applyMotionOnly();
    }
  });

  window.addEventListener(MEDIA_EVENT, (event) => {
    const detail = (event as CustomEvent<{ artworkUrl?: string | null } | undefined>).detail;
    if (detail?.artworkUrl) {
      setArtwork(detail.artworkUrl);
    }
    syncVideoSource();
  });

  window.addEventListener("pagehide", () => {
    disposed = true;
    destroyMount();
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ensureMount, { once: true });
  } else {
    ensureMount();
  }
}

installFullscreenShaders();
