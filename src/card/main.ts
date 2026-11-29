import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { findActiveLineIndex, PlaybackClock } from "../shared/clock.ts";
import { DEFAULT_ACCENT, extractAccentColor } from "../shared/color.ts";
import type {
  AppSettings,
  InitialState,
  LyricsPayload,
  OverlayStyle,
  PlaybackSync,
  TrackInfo,
} from "../shared/types.ts";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const statusBadge = document.getElementById("status-badge") as HTMLSpanElement;
const statusText = document.getElementById("status-text") as HTMLSpanElement;
const sourceLabel = document.getElementById("source-label") as HTMLSpanElement;
const btnHide = document.getElementById("btn-hide") as HTMLButtonElement;

const albumArt = document.getElementById("album-art") as HTMLImageElement;
const albumFallback = document.getElementById("album-fallback") as HTMLDivElement;
const trackTitle = document.getElementById("track-title") as HTMLHeadingElement;
const trackArtist = document.getElementById("track-artist") as HTMLParagraphElement;

const timeCurrent = document.getElementById("time-current") as HTMLSpanElement;
const timeTotal = document.getElementById("time-total") as HTMLSpanElement;
const seekBar = document.getElementById("seek-bar") as HTMLInputElement;

const btnPrev = document.getElementById("btn-prev") as HTMLButtonElement;
const btnPlayPause = document.getElementById("btn-play-pause") as HTMLButtonElement;
const btnNext = document.getElementById("btn-next") as HTMLButtonElement;
const iconPlay = document.getElementById("icon-play") as unknown as SVGElement;
const iconPause = document.getElementById("icon-pause") as unknown as SVGElement;

const lyricsViewport = document.getElementById("lyrics-viewport") as HTMLElement;
const stateEmpty = document.getElementById("state-empty") as HTMLDivElement;
const stateLoading = document.getElementById("state-loading") as HTMLDivElement;
const stateError = document.getElementById("state-error") as HTMLDivElement;
const errorTitle = document.getElementById("error-title") as HTMLParagraphElement;
const errorBody = document.getElementById("error-body") as HTMLParagraphElement;
const btnRetry = document.getElementById("btn-retry") as HTMLButtonElement;
const plainLyrics = document.getElementById("plain-lyrics") as HTMLDivElement;
const lyricsList = document.getElementById("lyrics-list") as HTMLDivElement;

const btnStyleClean = document.getElementById("btn-style-clean") as HTMLButtonElement;
const btnStyleKinetic = document.getElementById("btn-style-kinetic") as HTMLButtonElement;
const btnOverlayVis = document.getElementById("btn-overlay-vis") as HTMLButtonElement;
const btnOverlayLock = document.getElementById("btn-overlay-lock") as HTMLButtonElement;

const btnOffsetMinus = document.getElementById("btn-offset-minus") as HTMLButtonElement;
const btnOffsetReset = document.getElementById("btn-offset-reset") as HTMLButtonElement;
const btnOffsetPlus = document.getElementById("btn-offset-plus") as HTMLButtonElement;

const clock = new PlaybackClock();

let currentTrack: TrackInfo | null = null;
let currentLyrics: LyricsPayload = {
  trackKey: "",
  status: "idle",
  lines: [],
  plainLyrics: null,
  errorMessage: null,
};
let currentSettings: AppSettings = {
  overlayStyle: "clean",
  overlayLocked: true,
  overlayVisible: true,
  autoHideFullscreen: true,
  overlayBounds: null,
  trackOffsets: {},
};

let lineButtons: HTMLButtonElement[] = [];
let activeLineIdx = -1;
let userScrubbing = false;
let manualScrollUntil = 0;
let rafId: number | null = null;
let accentToken = 0;

function formatMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function formatOffset(ms: number): string {
  if (ms === 0) return "0ms";
  return ms > 0 ? `+${ms}ms` : `${ms}ms`;
}

async function applyTrackAccent(track: TrackInfo | null): Promise<void> {
  const token = ++accentToken;
  if (!track?.thumbnailDataUrl) {
    document.documentElement.style.setProperty("--accent", DEFAULT_ACCENT.hex);
    document.documentElement.style.setProperty("--accent-soft", DEFAULT_ACCENT.softBg);
    return;
  }
  const palette = await extractAccentColor(track.thumbnailDataUrl);
  if (token === accentToken) {
    document.documentElement.style.setProperty("--accent", palette.hex);
    document.documentElement.style.setProperty("--accent-soft", palette.softBg);
  }
}

function renderTrack(track: TrackInfo | null): void {
  currentTrack = track;
  const hasTrack = track !== null;

  btnPrev.disabled = !hasTrack;
  btnPlayPause.disabled = !hasTrack;
  btnNext.disabled = !hasTrack;
  btnOffsetMinus.disabled = !hasTrack;
  btnOffsetReset.disabled = !hasTrack;
  btnOffsetPlus.disabled = !hasTrack;
  seekBar.disabled = !hasTrack || track.durationMs <= 0;

  if (!track) {
    trackTitle.textContent = "No active media";
    trackArtist.textContent = "Play a track in Spotify, YouTube, or a browser";
    sourceLabel.hidden = true;
    albumArt.hidden = true;
    albumFallback.hidden = false;
    timeCurrent.textContent = "0:00";
    timeTotal.textContent = "0:00";
    seekBar.value = "0";
    btnOffsetReset.textContent = "0ms";
    statusBadge.classList.remove("is-playing");
    statusText.textContent = "Idle";
    iconPlay.toggleAttribute("hidden", false);
    iconPause.toggleAttribute("hidden", true);
  } else {
    trackTitle.textContent = track.title;
    trackArtist.textContent = track.artist || "Unknown artist";
    sourceLabel.textContent = track.sourceApp;
    sourceLabel.hidden = !track.sourceApp;
    timeTotal.textContent = formatMs(track.durationMs);
    seekBar.max = String(Math.max(100, track.durationMs));

    if (track.thumbnailDataUrl) {
      albumArt.src = track.thumbnailDataUrl;
      albumArt.hidden = false;
      albumFallback.hidden = true;
    } else {
      albumArt.hidden = true;
      albumFallback.hidden = false;
    }

    const offset = currentSettings.trackOffsets[track.trackKey] ?? 0;
    btnOffsetReset.textContent = formatOffset(offset);
  }

  void applyTrackAccent(track);
}

function renderSettings(settings: AppSettings): void {
  currentSettings = settings;

  const isClean = settings.overlayStyle === "clean";
  btnStyleClean.classList.toggle("is-active", isClean);
  btnStyleClean.setAttribute("aria-pressed", String(isClean));
  btnStyleKinetic.classList.toggle("is-active", !isClean);
  btnStyleKinetic.setAttribute("aria-pressed", String(!isClean));

  btnOverlayVis.classList.toggle("is-active", settings.overlayVisible);
  btnOverlayVis.setAttribute("aria-pressed", String(settings.overlayVisible));
  btnOverlayVis.textContent = settings.overlayVisible ? "Overlay On" : "Overlay Off";

  btnOverlayLock.classList.toggle("is-active", settings.overlayLocked);
  btnOverlayLock.setAttribute("aria-pressed", String(settings.overlayLocked));
  btnOverlayLock.textContent = settings.overlayLocked ? "Locked" : "Unlocked";

  if (currentTrack) {
    const offset = settings.trackOffsets[currentTrack.trackKey] ?? 0;
    btnOffsetReset.textContent = formatOffset(offset);
  }
}

function renderLyrics(payload: LyricsPayload): void {
  currentLyrics = payload;
  activeLineIdx = -1;
  lineButtons = [];
  lyricsList.textContent = "";
  plainLyrics.textContent = "";

  stateEmpty.hidden = true;
  stateLoading.hidden = true;
  stateError.hidden = true;
  plainLyrics.hidden = true;
  lyricsList.hidden = true;

  if (!currentTrack || payload.status === "idle") {
    stateEmpty.hidden = false;
    return;
  }

  if (payload.status === "loading") {
    stateLoading.hidden = false;
    return;
  }

  if (payload.status === "synced" && payload.lines.length > 0) {
    lyricsList.hidden = false;
    const frag = document.createDocumentFragment();
    lineButtons = payload.lines.map((line) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lyric-line";
      btn.textContent = line.text.trim() ? line.text : "...";
      btn.addEventListener("click", () => {
        if (inTauri) {
          void invoke("media_seek", { positionMs: line.timeMs });
        }
      });
      frag.appendChild(btn);
      return btn;
    });
    lyricsList.appendChild(frag);
    updatePlaybackFrame(performance.now());
    return;
  }

  if (payload.status === "plain" && payload.plainLyrics) {
    plainLyrics.hidden = false;
    plainLyrics.textContent = payload.plainLyrics;
    return;
  }

  stateError.hidden = false;
  if (payload.status === "error") {
    errorTitle.textContent = "Lyrics lookup failed";
    errorBody.textContent = payload.errorMessage || "Network error while contacting LRCLIB.";
  } else {
    errorTitle.textContent = "No synced lyrics found";
    errorBody.textContent = "LRCLIB had no matching lyrics for this track.";
  }
}

function renderPlaybackStatus(pb: PlaybackSync | null): void {
  if (!pb) {
    statusBadge.classList.remove("is-playing");
    statusText.textContent = currentTrack ? "Paused" : "Idle";
    iconPlay.toggleAttribute("hidden", false);
    iconPause.toggleAttribute("hidden", true);
    return;
  }
  statusBadge.classList.toggle("is-playing", pb.isPlaying);
  statusText.textContent = pb.isPlaying ? "Playing" : "Paused";
  iconPlay.toggleAttribute("hidden", pb.isPlaying);
  iconPause.toggleAttribute("hidden", !pb.isPlaying);
  btnOffsetReset.textContent = formatOffset(pb.offsetMs);
}

function updatePlaybackFrame(perfNow: number): void {
  if (!clock.hasTrack()) return;

  const rawMs = clock.rawNowMs(perfNow);
  if (!userScrubbing) {
    timeCurrent.textContent = formatMs(rawMs);
    seekBar.value = String(Math.round(rawMs));
  }

  if (currentLyrics.status === "synced" && lineButtons.length > 0) {
    const nextIdx = findActiveLineIndex(currentLyrics.lines, clock.nowMs(perfNow));
    if (nextIdx !== activeLineIdx) {
      if (activeLineIdx >= 0 && lineButtons[activeLineIdx]) {
        lineButtons[activeLineIdx].classList.remove("is-active");
      }
      if (nextIdx >= 0 && lineButtons[nextIdx]) {
        const el = lineButtons[nextIdx];
        el.classList.add("is-active");
        if (perfNow > manualScrollUntil) {
          el.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      }
      activeLineIdx = nextIdx;
    }
  }
}

function stopLoop(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function tick(perfNow: number): void {
  updatePlaybackFrame(perfNow);
  if (clock.isPlaying()) {
    rafId = requestAnimationFrame(tick);
  } else {
    rafId = null;
  }
}

function ensureLoop(): void {
  if (clock.isPlaying() && rafId === null) {
    rafId = requestAnimationFrame(tick);
  } else if (!clock.isPlaying()) {
    stopLoop();
  }
}

function markManualScroll(): void {
  manualScrollUntil = performance.now() + 4000;
}

lyricsViewport.addEventListener("wheel", markManualScroll, { passive: true });
lyricsViewport.addEventListener("pointerdown", markManualScroll, { passive: true });

seekBar.addEventListener("input", () => {
  userScrubbing = true;
  timeCurrent.textContent = formatMs(Number(seekBar.value));
});

seekBar.addEventListener("change", () => {
  const targetMs = Number(seekBar.value);
  userScrubbing = false;
  if (inTauri) {
    void invoke("media_seek", { positionMs: Math.max(0, Math.round(targetMs)) });
  }
});

btnHide.addEventListener("click", () => {
  if (inTauri) void invoke("hide_card");
});
btnPrev.addEventListener("click", () => {
  if (inTauri) void invoke("media_prev");
});
btnPlayPause.addEventListener("click", () => {
  if (inTauri) void invoke("media_play_pause");
});
btnNext.addEventListener("click", () => {
  if (inTauri) void invoke("media_next");
});
btnRetry.addEventListener("click", () => {
  if (inTauri) void invoke("retry_lyrics");
});

function selectStyle(style: OverlayStyle): void {
  if (!inTauri) {
    renderSettings({ ...currentSettings, overlayStyle: style });
    return;
  }
  void invoke("set_overlay_style", { style });
}

btnStyleClean.addEventListener("click", () => selectStyle("clean"));
btnStyleKinetic.addEventListener("click", () => selectStyle("kinetic"));

btnOverlayVis.addEventListener("click", () => {
  const next = !currentSettings.overlayVisible;
  if (!inTauri) {
    renderSettings({ ...currentSettings, overlayVisible: next });
    return;
  }
  void invoke("set_overlay_visible", { visible: next });
});

btnOverlayLock.addEventListener("click", () => {
  const next = !currentSettings.overlayLocked;
  if (!inTauri) {
    renderSettings({ ...currentSettings, overlayLocked: next });
    return;
  }
  void invoke("set_overlay_locked", { locked: next });
});

btnOffsetMinus.addEventListener("click", () => {
  if (inTauri) void invoke("adjust_offset", { deltaMs: -100 });
});
btnOffsetReset.addEventListener("click", () => {
  if (inTauri) void invoke("reset_offset");
});
btnOffsetPlus.addEventListener("click", () => {
  if (inTauri) void invoke("adjust_offset", { deltaMs: 100 });
});

async function init(): Promise<void> {
  if (!inTauri) {
    renderSettings(currentSettings);
    renderTrack(null);
    renderLyrics(currentLyrics);
    return;
  }

  const initial = await invoke<InitialState>("get_initial_state");
  renderSettings(initial.settings);
  renderTrack(initial.track);
  clock.sync(initial.playback);
  renderPlaybackStatus(initial.playback);
  renderLyrics(initial.lyrics);
  updatePlaybackFrame(performance.now());
  ensureLoop();

  await listen<TrackInfo | null>("track-changed", (event) => {
    renderTrack(event.payload);
    if (!event.payload) {
      clock.sync(null);
      renderPlaybackStatus(null);
      stopLoop();
    }
  });

  await listen<PlaybackSync | null>("playback-sync", (event) => {
    clock.sync(event.payload);
    renderPlaybackStatus(event.payload);
    updatePlaybackFrame(performance.now());
    ensureLoop();
  });

  await listen<LyricsPayload>("lyrics-loaded", (event) => {
    renderLyrics(event.payload);
  });

  await listen<AppSettings>("settings-changed", (event) => {
    renderSettings(event.payload);
    if (currentTrack) {
      const nextOffset = event.payload.trackOffsets[currentTrack.trackKey] ?? 0;
      clock.setOffset(nextOffset);
    }
  });
}

void init();
