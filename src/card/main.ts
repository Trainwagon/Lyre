import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { findActiveLineIndex, PlaybackClock } from "../shared/clock.ts";
import {
  DEFAULT_ACCENT,
  extractAccentColor,
  paletteFromHex,
  type AccentPalette,
} from "../shared/color.ts";
import type {
  AccentSource,
  AppSettings,
  CardMode,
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
const btnAccentSource = document.getElementById("btn-accent-source") as HTMLButtonElement;
const btnPin = document.getElementById("btn-pin") as HTMLButtonElement;
const btnNextMonitor = document.getElementById("btn-next-monitor") as HTMLButtonElement;
const btnCardMode = document.getElementById("btn-card-mode") as HTMLButtonElement;
const btnHide = document.getElementById("btn-hide") as HTMLButtonElement;

const artBox = document.getElementById("art-box") as HTMLDivElement;
const albumArt = document.getElementById("album-art") as HTMLImageElement;
const albumFallback = document.getElementById("album-fallback") as HTMLDivElement;
const trackTitle = document.getElementById("track-title") as HTMLHeadingElement;
const trackArtist = document.getElementById("track-artist") as HTMLParagraphElement;

const timeCurrent = document.getElementById("time-current") as HTMLSpanElement;
const timeTotal = document.getElementById("time-total") as HTMLSpanElement;
const seekBar = document.getElementById("seek-bar") as HTMLInputElement;

const btnShuffle = document.getElementById("btn-shuffle") as HTMLButtonElement;
const btnPrev = document.getElementById("btn-prev") as HTMLButtonElement;
const btnPlayPause = document.getElementById("btn-play-pause") as HTMLButtonElement;
const btnNext = document.getElementById("btn-next") as HTMLButtonElement;
const btnRepeat = document.getElementById("btn-repeat") as HTMLButtonElement;
const repeatOneBadge = document.getElementById("repeat-one-badge") as HTMLSpanElement;
const iconPlay = document.getElementById("icon-play") as unknown as SVGElement;
const iconPause = document.getElementById("icon-pause") as unknown as SVGElement;

const btnMicroPlay = document.getElementById("btn-micro-play") as HTMLButtonElement;
const btnMicroNext = document.getElementById("btn-micro-next") as HTMLButtonElement;
const btnMicroExpand = document.getElementById("btn-micro-expand") as HTMLButtonElement;
const iconMicroPlay = document.getElementById("icon-micro-play") as unknown as SVGElement;
const iconMicroPause = document.getElementById("icon-micro-pause") as unknown as SVGElement;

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
const overlayVisLabel = document.getElementById("overlay-vis-label") as HTMLSpanElement;
const btnOverlayCanvas = document.getElementById("btn-overlay-canvas") as HTMLButtonElement;
const overlayCanvasLabel = document.getElementById("overlay-canvas-label") as HTMLSpanElement;
const btnOverlayLock = document.getElementById("btn-overlay-lock") as HTMLButtonElement;
const overlayLockLabel = document.getElementById("overlay-lock-label") as HTMLSpanElement;

const btnOffsetMinus = document.getElementById("btn-offset-minus") as HTMLButtonElement;
const btnOffsetReset = document.getElementById("btn-offset-reset") as HTMLButtonElement;
const btnOffsetPlus = document.getElementById("btn-offset-plus") as HTMLButtonElement;
const syncModeBadge = document.getElementById("sync-mode-badge") as HTMLSpanElement;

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
  accentSource: "album",
  overlayLocked: true,
  overlayVisible: true,
  overlayFullscreenCanvas: false,
  cardMode: "full",
  cardPinned: false,
  autoHideFullscreen: true,
  overlayBounds: null,
  trackOffsets: {},
};

let desktopAccentHex: string | null = null;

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

function setProgressVisual(currentMs: number, durationMs: number): void {
  const pct = durationMs > 0 ? Math.min(100, Math.max(0, (currentMs / durationMs) * 100)) : 0;
  document.documentElement.style.setProperty("--progress", `${pct.toFixed(2)}%`);
}

function applyPalette(palette: AccentPalette): void {
  const root = document.documentElement.style;
  root.setProperty("--accent", palette.hex);
  root.setProperty("--accent-bright", palette.hexBright);
  root.setProperty("--accent-deep", palette.hexDeep);
  root.setProperty("--accent-soft", palette.softBg);
  root.setProperty("--accent-rim", palette.rimBorder);
  root.setProperty("--accent-glow", palette.glow);
}

async function applyTrackAccent(track: TrackInfo | null): Promise<void> {
  const token = ++accentToken;
  if (currentSettings.accentSource === "desktop") {
    applyPalette(paletteFromHex(desktopAccentHex));
    return;
  }
  if (!track?.thumbnailDataUrl) {
    applyPalette(DEFAULT_ACCENT);
    return;
  }
  const palette = await extractAccentColor(track.thumbnailDataUrl);
  if (token === accentToken) {
    applyPalette(palette);
  }
}

function setPlayIcons(isPlaying: boolean): void {
  iconPlay.toggleAttribute("hidden", isPlaying);
  iconPause.toggleAttribute("hidden", !isPlaying);
  iconMicroPlay.toggleAttribute("hidden", isPlaying);
  iconMicroPause.toggleAttribute("hidden", !isPlaying);
}

function renderTrack(track: TrackInfo | null): void {
  currentTrack = track;
  const hasTrack = track !== null;

  btnPrev.disabled = !hasTrack;
  btnPlayPause.disabled = !hasTrack;
  btnNext.disabled = !hasTrack;
  btnMicroPlay.disabled = !hasTrack;
  btnMicroNext.disabled = !hasTrack;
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
    setProgressVisual(0, 0);
    btnOffsetReset.textContent = "0ms";
    statusBadge.classList.remove("is-playing");
    statusText.textContent = "Idle";
    setPlayIcons(false);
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

function nextCardMode(mode: CardMode): CardMode {
  if (mode === "full") return "mini";
  if (mode === "mini") return "micro";
  return "full";
}

function renderSettings(settings: AppSettings): void {
  const prevAccentSource = currentSettings.accentSource ?? "album";
  currentSettings = settings;
  document.body.dataset.cardMode = settings.cardMode;

  const isDesktopColor = settings.accentSource === "desktop";
  btnAccentSource.classList.toggle("is-active", isDesktopColor);
  btnAccentSource.setAttribute("aria-pressed", String(isDesktopColor));
  btnAccentSource.title = isDesktopColor
    ? "Color: Desktop Theme (click for Album Art)"
    : "Color: Album Art (click for Desktop Theme)";
  if ((settings.accentSource ?? "album") !== prevAccentSource) {
    void applyTrackAccent(currentTrack);
  }

  const modeTip =
    settings.cardMode === "full"
      ? "Switch to Mini Player"
      : settings.cardMode === "mini"
        ? "Switch to Micro Bar"
        : "Expand to Full Card";
  btnCardMode.title = modeTip;
  btnCardMode.setAttribute("aria-label", modeTip);

  btnPin.classList.toggle("is-active", settings.cardPinned);
  btnPin.setAttribute("aria-pressed", String(settings.cardPinned));
  btnPin.title = settings.cardPinned ? "Unpin player card" : "Pin on top";

  const isClean = settings.overlayStyle === "clean";
  btnStyleClean.classList.toggle("is-active", isClean);
  btnStyleClean.setAttribute("aria-pressed", String(isClean));
  btnStyleKinetic.classList.toggle("is-active", !isClean);
  btnStyleKinetic.setAttribute("aria-pressed", String(!isClean));

  btnOverlayVis.classList.toggle("is-active", settings.overlayVisible);
  btnOverlayVis.setAttribute("aria-pressed", String(settings.overlayVisible));
  overlayVisLabel.textContent = settings.overlayVisible ? "On" : "Off";

  btnOverlayCanvas.classList.toggle("is-active", settings.overlayFullscreenCanvas);
  btnOverlayCanvas.setAttribute("aria-pressed", String(settings.overlayFullscreenCanvas));
  overlayCanvasLabel.textContent = settings.overlayFullscreenCanvas ? "Full" : "Box";

  btnOverlayLock.classList.toggle("is-active", settings.overlayLocked);
  btnOverlayLock.setAttribute("aria-pressed", String(settings.overlayLocked));
  overlayLockLabel.textContent = settings.overlayLocked ? "Locked" : "Unlocked";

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
  syncModeBadge.hidden = true;

  if (!currentTrack || payload.status === "idle") {
    stateEmpty.hidden = false;
    return;
  }

  if (payload.status === "loading") {
    stateLoading.hidden = false;
    return;
  }

  if (payload.status === "synced" && payload.lines.length > 0) {
    const hasWordSync = payload.lines.some((l) => l.words && l.words.length > 0);
    syncModeBadge.textContent = hasWordSync ? "Word" : "Line";
    syncModeBadge.classList.toggle("is-word", hasWordSync);
    syncModeBadge.title = hasWordSync ? "Word-by-word synced lyrics" : "Line-synced lyrics";
    syncModeBadge.hidden = false;

    lyricsList.hidden = false;
    const frag = document.createDocumentFragment();
    lineButtons = payload.lines.map((line) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lyric-line";
      btn.textContent = line.text.trim() ? line.text : "...";
      btn.title = "Click to seek, right-click to sync offset to this line";
      btn.addEventListener("click", () => {
        if (inTauri) {
          void invoke("media_seek", { positionMs: line.timeMs });
        }
      });
      btn.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        if (!inTauri || !clock.hasTrack()) return;
        const delta = Math.round(line.timeMs - clock.rawNowMs());
        void invoke("set_offset", { offsetMs: delta });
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
    setPlayIcons(false);
    btnShuffle.disabled = true;
    btnShuffle.classList.remove("is-active");
    btnShuffle.setAttribute("aria-pressed", "false");
    btnRepeat.disabled = true;
    btnRepeat.classList.remove("is-active");
    btnRepeat.setAttribute("aria-pressed", "false");
    repeatOneBadge.hidden = true;
    return;
  }
  statusBadge.classList.toggle("is-playing", pb.isPlaying);
  statusText.textContent = pb.isPlaying ? "Playing" : "Paused";
  setPlayIcons(pb.isPlaying);
  btnOffsetReset.textContent = formatOffset(pb.offsetMs);

  const shuffleOn = pb.shuffleActive === true;
  btnShuffle.disabled = !pb.canToggleShuffle;
  btnShuffle.classList.toggle("is-active", shuffleOn);
  btnShuffle.setAttribute("aria-pressed", String(shuffleOn));
  btnShuffle.title = pb.canToggleShuffle
    ? shuffleOn ? "Shuffle: On" : "Shuffle: Off"
    : "Shuffle not exposed by this player";

  const repeatMode = pb.repeatMode ?? "off";
  const repeatOn = repeatMode !== "off";
  btnRepeat.disabled = !pb.canToggleRepeat;
  btnRepeat.classList.toggle("is-active", repeatOn);
  btnRepeat.setAttribute("aria-pressed", String(repeatOn));
  repeatOneBadge.hidden = repeatMode !== "track";
  btnRepeat.title = pb.canToggleRepeat
    ? repeatMode === "track"
      ? "Repeat: One"
      : repeatMode === "list"
        ? "Repeat: All"
        : "Repeat: Off"
    : "Repeat not exposed by this player";
}

function updatePlaybackFrame(perfNow: number): void {
  if (!clock.hasTrack()) return;

  const rawMs = clock.rawNowMs(perfNow);
  if (!userScrubbing) {
    timeCurrent.textContent = formatMs(rawMs);
    seekBar.value = String(Math.round(rawMs));
    setProgressVisual(rawMs, clock.getDurationMs());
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
        if (perfNow > manualScrollUntil && currentSettings.cardMode === "full") {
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
  const val = Number(seekBar.value);
  timeCurrent.textContent = formatMs(val);
  setProgressVisual(val, clock.getDurationMs());
});

seekBar.addEventListener("change", () => {
  const targetMs = Number(seekBar.value);
  userScrubbing = false;
  if (inTauri) {
    void invoke("media_seek", { positionMs: Math.max(0, Math.round(targetMs)) });
  }
});

function setCardMode(mode: CardMode): void {
  if (!inTauri) {
    renderSettings({ ...currentSettings, cardMode: mode });
    return;
  }
  void invoke("set_card_mode", { mode });
}

btnPin.addEventListener("click", () => {
  const next = !currentSettings.cardPinned;
  if (!inTauri) {
    renderSettings({ ...currentSettings, cardPinned: next });
    return;
  }
  void invoke("set_card_pinned", { pinned: next });
});

btnNextMonitor.addEventListener("click", () => {
  if (inTauri) void invoke("move_overlay_next_monitor");
});

btnCardMode.addEventListener("click", () => setCardMode(nextCardMode(currentSettings.cardMode)));
btnMicroExpand.addEventListener("click", () => setCardMode("full"));
artBox.addEventListener("dblclick", () => {
  if (currentSettings.cardMode !== "full") {
    setCardMode("full");
  }
});

btnHide.addEventListener("click", () => {
  if (inTauri) void invoke("hide_card");
});
btnShuffle.addEventListener("click", () => {
  if (inTauri) void invoke("media_toggle_shuffle");
});
btnPrev.addEventListener("click", () => {
  if (inTauri) void invoke("media_prev");
});
btnPlayPause.addEventListener("click", () => {
  if (inTauri) void invoke("media_play_pause");
});
btnMicroPlay.addEventListener("click", () => {
  if (inTauri) void invoke("media_play_pause");
});
btnNext.addEventListener("click", () => {
  if (inTauri) void invoke("media_next");
});
btnMicroNext.addEventListener("click", () => {
  if (inTauri) void invoke("media_next");
});
btnRepeat.addEventListener("click", () => {
  if (inTauri) void invoke("media_cycle_repeat");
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

btnAccentSource.addEventListener("click", () => {
  const next: AccentSource = currentSettings.accentSource === "desktop" ? "album" : "desktop";
  if (!inTauri) {
    renderSettings({ ...currentSettings, accentSource: next });
    return;
  }
  void invoke("set_accent_source", { source: next });
});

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

btnOverlayCanvas.addEventListener("click", () => {
  const next = !currentSettings.overlayFullscreenCanvas;
  if (!inTauri) {
    renderSettings({ ...currentSettings, overlayFullscreenCanvas: next });
    return;
  }
  void invoke("set_overlay_fullscreen_canvas", { enabled: next });
});

btnOverlayLock.addEventListener("click", () => {
  const next = !currentSettings.overlayLocked;
  if (!inTauri) {
    renderSettings({ ...currentSettings, overlayLocked: next });
    return;
  }
  void invoke("set_overlay_locked", { locked: next });
});

btnOffsetMinus.addEventListener("click", (ev) => {
  if (inTauri) void invoke("adjust_offset", { deltaMs: ev.shiftKey ? -500 : -100 });
});
btnOffsetReset.addEventListener("click", () => {
  if (inTauri) void invoke("reset_offset");
});
btnOffsetPlus.addEventListener("click", (ev) => {
  if (inTauri) void invoke("adjust_offset", { deltaMs: ev.shiftKey ? 500 : 100 });
});

async function init(): Promise<void> {
  applyPalette(DEFAULT_ACCENT);

  if (!inTauri) {
    renderSettings(currentSettings);
    renderTrack(null);
    renderLyrics(currentLyrics);
    return;
  }

  const initial = await invoke<InitialState>("get_initial_state");
  desktopAccentHex = initial.desktopAccentHex ?? null;
  renderSettings(initial.settings);
  renderTrack(initial.track);
  clock.sync(initial.playback);
  renderPlaybackStatus(initial.playback);
  renderLyrics(initial.lyrics);
  updatePlaybackFrame(performance.now());
  ensureLoop();

  await listen<string | null>("desktop-accent-changed", (event) => {
    desktopAccentHex = event.payload;
    if (currentSettings.accentSource === "desktop") {
      void applyTrackAccent(currentTrack);
    }
  });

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
