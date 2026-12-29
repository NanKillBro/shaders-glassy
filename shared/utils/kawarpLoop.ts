export const OPTIMIZED_SHADER_RENDER_FPS = 30;
// 1.5ms slack avoids skipping a 60/120Hz vblank when rAF fires slightly early.
export const SHADER_FPS_SLACK_MS = 1.5;

export interface KawarpLoopInstance {
  start(): void;
  stop(): void;
  renderFrame(time?: number): void;
}

interface KawarpLoopInternals {
  animationId?: number | null;
}

export interface KawarpLoopHost {
  requestAnimationFrame(callback: FrameRequestCallback): number;
  cancelAnimationFrame(handle: number): void;
}

export interface KawarpLoopStartOptions {
  targetFps?: number | null;
  hostWindow?: KawarpLoopHost;
}

export interface KawarpLoopDriver {
  start(instance: KawarpLoopInstance, options?: KawarpLoopStartOptions): void;
  stop(instance?: KawarpLoopInstance | null): void;
  isRunning(): boolean;
}

const getDefaultHost = (): KawarpLoopHost =>
  typeof window !== "undefined" ? window : (globalThis as unknown as KawarpLoopHost);

export const createKawarpLoopDriver = (): KawarpLoopDriver => {
  let running = false;
  let activeInstance: KawarpLoopInstance | null = null;
  let activeHost: KawarpLoopHost | null = null;
  let activeFps: number | null = null;
  let rafId: number | null = null;
  let lastRenderedAt: number | null = null;

  const stop = (instance?: KawarpLoopInstance | null): void => {
    if (rafId !== null && activeHost) {
      activeHost.cancelAnimationFrame(rafId);
    }
    rafId = null;
    const target = instance ?? activeInstance;
    running = false;
    activeInstance = null;
    activeHost = null;
    activeFps = null;
    lastRenderedAt = null;
    target?.stop();
  };

  const start = (instance: KawarpLoopInstance, options?: KawarpLoopStartOptions): void => {
    const defaultHost = getDefaultHost();
    const effectiveFps =
      typeof options?.targetFps === "number" && Number.isFinite(options.targetFps) && options.targetFps > 0
        ? options.targetFps
        : null;
    const effectiveHost = options?.hostWindow ?? defaultHost;

    if (running && activeInstance === instance && activeHost === effectiveHost && activeFps === effectiveFps) {
      return;
    }

    if (running || activeInstance) {
      stop(activeInstance);
    }

    running = true;
    activeInstance = instance;
    activeHost = effectiveHost;
    activeFps = effectiveFps;
    lastRenderedAt = null;

    if (effectiveFps === null && effectiveHost === defaultHost) {
      instance.start();
      return;
    }

    // start() primes lastFrameTime and wakes video-frame callbacks; cancel only the internal
    // opener-window rAF so isPlaying stays true for video sampling while this driver paces frames.
    instance.start();
    const internals = instance as unknown as KawarpLoopInternals;
    if (internals.animationId != null) {
      defaultHost.cancelAnimationFrame(internals.animationId);
      internals.animationId = null;
    }

    const minIntervalMs = effectiveFps !== null ? Math.max(0, 1000 / effectiveFps - SHADER_FPS_SLACK_MS) : 0;

    const tick = (timestamp: number): void => {
      if (!running || activeInstance !== instance) {
        rafId = null;
        return;
      }

      const now = typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : performance.now();
      if (minIntervalMs <= 0 || lastRenderedAt === null || now - lastRenderedAt >= minIntervalMs) {
        lastRenderedAt = now;
        instance.renderFrame();
      }

      if (!running || activeInstance !== instance) {
        rafId = null;
        return;
      }
      rafId = effectiveHost.requestAnimationFrame(tick);
    };

    rafId = effectiveHost.requestAnimationFrame(tick);
  };

  return {
    start,
    stop,
    isRunning: () => running,
  };
};
