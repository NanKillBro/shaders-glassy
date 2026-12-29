import React from "react";
import { GradientSettings } from "@/popup/types";
import { ControlToggle } from "../ControlToggle";

interface PerformanceTabProps {
  settings: GradientSettings;
  onToggleChange: (key: keyof GradientSettings, value: boolean) => void;
}

export const PerformanceTab: React.FC<PerformanceTabProps> = ({ settings, onToggleChange }) => (
  <div className="panel">
    <div className="group-label">Experimental optimizations</div>
    <ControlToggle
      label="Fast DOM lookup"
      hint="Cache player bar, ad, and video element references across 10 Hz polls."
      tooltip="Replaces repeated document-wide querySelector calls for ad state and playable video discovery with cached node references and scoped MutationObservers. Trade-off: if YouTube Music mutates ad attributes dynamically in custom ways outside player-bar/movie-player, detection falls back when nodes detach."
      value={settings.perfFastDomLookup}
      onChange={value => onToggleChange("perfFastDomLookup", value)}
    />
    <ControlToggle
      label="Skip redundant filter writes"
      hint="Quantize brightness to 0.001 steps and skip unchanged CSS writes."
      tooltip="Caches the last written transition and filter strings per effect instance and rounds auto-dim brightness to 0.001 precision so tiny video frame luminance jitter does not schedule repeated style recalculations. Trade-off: sub-0.1% brightness deltas are coalesced."
      value={settings.perfSkipRedundantFilter}
      onChange={value => onToggleChange("perfSkipRedundantFilter", value)}
    />
    <ControlToggle
      label="Throttle video brightness PBO polling"
      hint="Clamp luminance sampling to ≥400ms and skip duplicate video timestamps."
      tooltip="Raises the minimum GPU pixel-readback interval (sampleSource / gl.getBufferSubData) during video mode from 100ms to 400ms and skips re-sampling when video.currentTime is unchanged after the initial readback. Trade-off: auto-dim luminance reacts up to ~400ms slower to sudden scene brightness changes."
      value={settings.perfThrottleVideoBrightness}
      onChange={value => onToggleChange("perfThrottleVideoBrightness", value)}
    />
    <ControlToggle
      label="Cap unthrottled video texture uploads at 24 fps"
      hint="Limit automatic video shader sampling (frameRate: 0) to 24 fps."
      tooltip="When Video FPS is set to Auto (0), passes frameRate: 24 into @kawarp/core so high-framerate music videos upload background textures at 24 fps instead of 60 fps while preserving color smoothing. Explicit non-zero FPS settings are left untouched. Trade-off: background color transitions follow fast video cuts at 24 fps instead of full video rate."
      value={settings.perfCapVideoFrameRate}
      onChange={value => onToggleChange("perfCapVideoFrameRate", value)}
    />
    <ControlToggle
      label="Cap shader render loop at 30 fps"
      hint="Limit Kawarp WebGL rendering to 30 fps across windows (lyrics/UI stay uncapped)."
      tooltip="Caps Kawarp's WebGL render loop to 30 fps in the main window, PiP, and Separate Lyrics Window while preserving wall-clock animation speed and crossfade durations. Reduces integrated GPU pressure and helps prevent dual-window video stutter on Windows. Trade-off: background shader motion renders at 30 fps instead of full display refresh rate."
      value={settings.perfCapShaderFps}
      onChange={value => onToggleChange("perfCapShaderFps", value)}
    />
    <ControlToggle
      label="Pause main animated art in Separate Lyrics Window"
      hint="Pause main-window animated cover while the Separate Lyrics Window is visible."
      tooltip="Pauses #bls-video and defers loading new main-window animated artwork while the Separate Lyrics Window is visible, avoiding duplicate hardware video decoding while still forwarding animated-art URLs to the Separate Lyrics Window. Resumes automatically when the Separate Lyrics Window hides or closes. Trade-off: main-window album art stays paused while the Separate Lyrics Window is open."
      value={settings.perfPauseMainAnimatedArtInFullscreen}
      onChange={value => onToggleChange("perfPauseMainAnimatedArtInFullscreen", value)}
    />
  </div>
);
