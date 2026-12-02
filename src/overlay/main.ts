import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { findActiveLineIndex, PlaybackClock } from "../shared/clock.ts";
import {
  DEFAULT_ACCENT,
  extractAccentColor,
  paletteFromHex,
  type AccentPalette,
} from "../shared/color.ts";
import {
  computeLineDisplayEndMs,
  findActiveBeatIndex,
  isInstrumentalCue,
  planKineticLine,
  visualCharUnits,
  type KineticBeat,
  type KineticPlan,
} from "../shared/kinetic.ts";
import type {
  AppSettings,
  InitialState,
  LyricsPayload,
  PlaybackSync,
  TrackInfo,
} from "../shared/types.ts";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const cleanView = document.getElementById("clean-view") as HTMLDivElement;
const cleanCurrent = document.getElementById("clean-current") as HTMLParagraphElement;
const cleanNext = document.getElementById("clean-next") as HTMLParagraphElement;
const kineticView = document.getElementById("kinetic-view") as HTMLDivElement;
const kineticHero = document.getElementById("kinetic-hero") as HTMLDivElement;
const kineticHeroShadow = document.getElementById("kinetic-hero-shadow") as HTMLSpanElement;
const kineticHeroBody = document.getElementById("kinetic-hero-body") as HTMLSpanElement;
const kineticPhrase = document.getElementById("kinetic-phrase") as HTMLParagraphElement;
const unlockPreview = document.getElementById("unlock-preview") as HTMLParagraphElement;
const lockBtn = document.getElementById("btn-lock") as HTMLButtonElement;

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
let activeLineIdx = -2;
let activeBeatIdx = -2;
let activePlan: KineticPlan | null = null;
let wordEls: HTMLSpanElement[] = [];
let prevHeroWord: string | null = null;
let rafId: number | null = null;
let accentToken = 0;

function applyAccent(palette: AccentPalette): void {
  const root = document.documentElement.style;
  root.setProperty("--accent", palette.hex);
  root.setProperty("--accent-bright", palette.hexBright);
  root.setProperty("--accent-glow", palette.glow);
  root.setProperty("--hero-gradient", palette.heroGradient);
}

async function refreshAccent(): Promise<void> {
  const token = ++accentToken;
  if (currentSettings.accentSource === "desktop") {
    applyAccent(paletteFromHex(desktopAccentHex));
    return;
  }
  if (!currentTrack?.thumbnailDataUrl) {
    applyAccent(DEFAULT_ACCENT);
    return;
  }
  const palette = await extractAccentColor(currentTrack.thumbnailDataUrl);
  if (token === accentToken) {
    applyAccent(palette);
  }
}

function applySettingsUi(settings: AppSettings): void {
  const prevSource = currentSettings.accentSource ?? "album";
  const effectiveLocked = settings.overlayLocked || settings.overlayFullscreenCanvas;
  currentSettings = settings;
  document.body.classList.toggle("is-unlocked", !effectiveLocked);
  document.body.classList.toggle("is-full-canvas", settings.overlayFullscreenCanvas);
  if ((settings.accentSource ?? "album") !== prevSource) {
    void refreshAccent();
  }
  activeLineIdx = -2;
  activeBeatIdx = -2;
  renderFrame(performance.now());
  ensureLoop();
}

function clearViews(): void {
  cleanView.hidden = true;
  kineticView.hidden = true;
  cleanCurrent.textContent = "";
  cleanNext.textContent = "";
  kineticHero.hidden = true;
  kineticHeroShadow.textContent = "";
  kineticHeroBody.textContent = "";
  kineticPhrase.textContent = "";
  wordEls = [];
  activePlan = null;
  activeBeatIdx = -2;
}

function mountBeat(beat: KineticBeat): void {
  kineticView.dataset.zone = beat.zone;

  if (beat.heroWord) {
    kineticHero.hidden = false;
    kineticHero.style.setProperty(
      "--hero-chars",
      String(Math.max(3, Math.ceil(visualCharUnits(beat.heroWord)))),
    );
    kineticHero.style.animation = "none";
    void kineticHero.offsetWidth;
    kineticHero.style.animation = "";
    kineticHeroShadow.textContent = beat.heroWord;
    kineticHeroBody.textContent = beat.heroWord;
  } else {
    kineticHero.hidden = true;
    kineticHeroShadow.textContent = "";
    kineticHeroBody.textContent = "";
  }

  kineticPhrase.textContent = "";
  wordEls = beat.words.map((w) => {
    const span = document.createElement("span");
    span.className = w.isAccent ? "k-word is-accent" : "k-word";
    span.textContent = w.text;
    kineticPhrase.appendChild(span);
    return span;
  });
}

function isUnlockPreviewVisible(): boolean {
  return !(currentSettings.overlayLocked || currentSettings.overlayFullscreenCanvas);
}

function renderActiveLine(idx: number, nowMs: number): boolean {
  const lines = currentLyrics.lines;
  const line = idx >= 0 ? lines[idx] : null;
  const nextLine = idx >= 0 && idx + 1 < lines.length ? lines[idx + 1] : null;

  if (!line || isInstrumentalCue(line.text)) {
    clearViews();
    unlockPreview.hidden = !isUnlockPreviewVisible();
    return false;
  }

  const displayEnd = computeLineDisplayEndMs(line, nextLine ? nextLine.timeMs : null);
  if (nowMs >= displayEnd) {
    clearViews();
    unlockPreview.hidden = !isUnlockPreviewVisible();
    return false;
  }

  unlockPreview.hidden = true;

  if (currentSettings.overlayStyle === "clean") {
    kineticView.hidden = true;
    cleanView.hidden = false;

    if (idx !== activeLineIdx) {
      cleanCurrent.style.animation = "none";
      void cleanCurrent.offsetWidth;
      cleanCurrent.style.animation = "";
      cleanCurrent.textContent = line.text;
      cleanNext.textContent = nextLine && !isInstrumentalCue(nextLine.text) ? nextLine.text : "";
    }
    return true;
  }

  cleanView.hidden = true;
  kineticView.hidden = false;

  if (idx !== activeLineIdx || !activePlan) {
    const nextStart = nextLine ? nextLine.timeMs : null;
    const plan = planKineticLine(line, idx, nextStart, prevHeroWord);
    activePlan = plan;
    prevHeroWord = plan.heroWord;
    activeBeatIdx = -2;
  }

  if (!activePlan || activePlan.beats.length === 0) {
    clearViews();
    return false;
  }

  const beatIdx = findActiveBeatIndex(activePlan.beats, nowMs);
  const beat = activePlan.beats[beatIdx];
  if (!beat) return false;

  if (beatIdx !== activeBeatIdx) {
    mountBeat(beat);
    activeBeatIdx = beatIdx;
  }

  for (let i = 0; i < beat.words.length; i++) {
    const el = wordEls[i];
    if (!el) continue;
    if (nowMs >= beat.words[i].startMs) {
      el.classList.add("is-revealed");
    } else {
      el.classList.remove("is-revealed");
    }
  }
  return true;
}

function renderFrame(perfNow: number): void {
  if (
    !currentSettings.overlayVisible ||
    currentLyrics.status !== "synced" ||
    currentLyrics.lines.length === 0
  ) {
    activeLineIdx = -2;
    clearViews();
    unlockPreview.hidden = !isUnlockPreviewVisible();
    return;
  }

  const nowMs = clock.nowMs(perfNow);
  const idx = findActiveLineIndex(currentLyrics.lines, nowMs);
  const rendered = renderActiveLine(idx, nowMs);
  activeLineIdx = rendered ? idx : -2;
}

function stopLoop(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function tick(perfNow: number): void {
  renderFrame(perfNow);
  if (clock.isPlaying() && currentSettings.overlayVisible && currentLyrics.status === "synced") {
    rafId = requestAnimationFrame(tick);
  } else {
    rafId = null;
  }
}

function ensureLoop(): void {
  const shouldRun =
    clock.isPlaying() &&
    currentSettings.overlayVisible &&
    currentLyrics.status === "synced" &&
    currentLyrics.lines.length > 0;

  if (shouldRun && rafId === null) {
    rafId = requestAnimationFrame(tick);
  } else if (!shouldRun) {
    stopLoop();
  }
}

lockBtn.addEventListener("click", () => {
  if (!inTauri) {
    applySettingsUi({ ...currentSettings, overlayLocked: true });
    return;
  }
  void invoke("set_overlay_locked", { locked: true });
});

async function init(): Promise<void> {
  applyAccent(DEFAULT_ACCENT);

  if (!inTauri) {
    const params = new URLSearchParams(window.location.search);
    const previewWord = params.get("preview");
    if (previewWord) {
      const bg = params.get("bg") ?? "cinema";
      document.body.style.background =
        bg === "dark"
          ? "repeating-linear-gradient(125deg, rgba(255,255,255,0.12) 0 2px, transparent 2px 34px), radial-gradient(circle at 52% 48%, rgba(255,255,255,0.18), rgba(8,10,14,0.96) 58%), #050608"
          : "repeating-linear-gradient(125deg, rgba(255,255,255,0.16) 0 2px, transparent 2px 42px), linear-gradient(135deg, #1b2848 0%, #5c2d5e 38%, #c9643b 74%, #f4c675 100%)";
      applySettingsUi({
        ...currentSettings,
        overlayStyle: "kinetic",
        overlayLocked: true,
        overlayFullscreenCanvas: true,
      });
      unlockPreview.hidden = true;
      cleanView.hidden = true;
      kineticView.hidden = false;
      mountBeat({
        startMs: 0,
        endMs: 10_000,
        zone: "center-hero",
        heroWord: previewWord.toUpperCase(),
        words: [],
      });
      return;
    }
    applySettingsUi({ ...currentSettings, overlayLocked: false });
    return;
  }

  const initial = await invoke<InitialState>("get_initial_state");
  currentTrack = initial.track;
  currentLyrics = initial.lyrics;
  desktopAccentHex = initial.desktopAccentHex ?? null;
  currentSettings = initial.settings;
  clock.sync(initial.playback);
  await refreshAccent();
  applySettingsUi(initial.settings);

  await listen<TrackInfo | null>("track-changed", (event) => {
    currentTrack = event.payload;
    prevHeroWord = null;
    activeLineIdx = -2;
    activeBeatIdx = -2;
    void refreshAccent();
    renderFrame(performance.now());
  });

  await listen<string | null>("desktop-accent-changed", (event) => {
    desktopAccentHex = event.payload;
    if (currentSettings.accentSource === "desktop") {
      void refreshAccent();
    }
  });

  await listen<PlaybackSync | null>("playback-sync", (event) => {
    clock.sync(event.payload);
    renderFrame(performance.now());
    ensureLoop();
  });

  await listen<LyricsPayload>("lyrics-loaded", (event) => {
    currentLyrics = event.payload;
    activeLineIdx = -2;
    activeBeatIdx = -2;
    activePlan = null;
    renderFrame(performance.now());
    ensureLoop();
  });

  await listen<AppSettings>("settings-changed", (event) => {
    applySettingsUi(event.payload);
  });
}

void init();
