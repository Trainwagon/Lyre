import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { findActiveLineIndex, PlaybackClock } from "../shared/clock.ts";
import { DEFAULT_ACCENT, extractAccentColor } from "../shared/color.ts";
import { planKineticLine, type KineticPlan } from "../shared/kinetic.ts";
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
  overlayLocked: true,
  overlayVisible: true,
  autoHideFullscreen: true,
  overlayBounds: null,
  trackOffsets: {},
};

let activeLineIdx = -2;
let activePlan: KineticPlan | null = null;
let wordEls: HTMLSpanElement[] = [];
let prevHeroWord: string | null = null;
let rafId: number | null = null;
let accentToken = 0;

function applyAccent(hex: string, glow: string, heroGradient: string): void {
  const root = document.documentElement.style;
  root.setProperty("--accent", hex);
  root.setProperty("--accent-glow", glow);
  root.setProperty("--hero-gradient", heroGradient);
}

async function updateTrackAccent(track: TrackInfo | null): Promise<void> {
  const token = ++accentToken;
  if (!track?.thumbnailDataUrl) {
    applyAccent(DEFAULT_ACCENT.hex, DEFAULT_ACCENT.glow, DEFAULT_ACCENT.heroGradient);
    return;
  }
  const palette = await extractAccentColor(track.thumbnailDataUrl);
  if (token === accentToken) {
    applyAccent(palette.hex, palette.glow, palette.heroGradient);
  }
}

function applySettingsUi(settings: AppSettings): void {
  currentSettings = settings;
  document.body.classList.toggle("is-unlocked", !settings.overlayLocked);
  activeLineIdx = -2;
  renderFrame(performance.now());
  ensureLoop();
}

function clearViews(): void {
  cleanView.hidden = true;
  kineticView.hidden = true;
  cleanCurrent.textContent = "";
  cleanNext.textContent = "";
  kineticHero.textContent = "";
  kineticPhrase.textContent = "";
  wordEls = [];
  activePlan = null;
}

function renderActiveLine(idx: number, nowMs: number): void {
  const lines = currentLyrics.lines;
  const line = idx >= 0 ? lines[idx] : null;
  const nextLine = idx >= 0 && idx + 1 < lines.length ? lines[idx + 1] : null;

  if (!line || !line.text.trim()) {
    clearViews();
    unlockPreview.hidden = currentSettings.overlayLocked;
    return;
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
      cleanNext.textContent = nextLine?.text.trim() ? nextLine.text : "";
    }
    return;
  }

  cleanView.hidden = true;
  kineticView.hidden = false;

  if (idx !== activeLineIdx || !activePlan) {
    const nextStart = nextLine ? nextLine.timeMs : null;
    const plan = planKineticLine(line, idx, nextStart, prevHeroWord);
    activePlan = plan;
    prevHeroWord = plan.heroWord;

    kineticView.dataset.layout = plan.layout;

    if (plan.layout === "layered-hero" && plan.heroWord) {
      kineticHero.style.animation = "none";
      void kineticHero.offsetWidth;
      kineticHero.style.animation = "";
      kineticHero.textContent = plan.heroWord;
    } else {
      kineticHero.textContent = "";
    }

    kineticPhrase.textContent = "";
    wordEls = plan.words.map((w) => {
      const span = document.createElement("span");
      span.className = w.isAccent ? "k-word is-accent" : "k-word";
      span.textContent = w.text;
      kineticPhrase.appendChild(span);
      return span;
    });
  }

  if (activePlan) {
    for (let i = 0; i < activePlan.words.length; i++) {
      const el = wordEls[i];
      if (!el) continue;
      if (nowMs >= activePlan.words[i].startMs) {
        el.classList.add("is-revealed");
      } else {
        el.classList.remove("is-revealed");
      }
    }
  }
}

function renderFrame(perfNow: number): void {
  if (!currentSettings.overlayVisible || currentLyrics.status !== "synced" || currentLyrics.lines.length === 0) {
    activeLineIdx = -2;
    clearViews();
    unlockPreview.hidden = currentSettings.overlayLocked;
    return;
  }

  const nowMs = clock.nowMs(perfNow);
  const idx = findActiveLineIndex(currentLyrics.lines, nowMs);
  renderActiveLine(idx, nowMs);
  activeLineIdx = idx;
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
  if (!inTauri) {
    applySettingsUi({ ...currentSettings, overlayLocked: false });
    return;
  }

  const initial = await invoke<InitialState>("get_initial_state");
  currentTrack = initial.track;
  currentLyrics = initial.lyrics;
  clock.sync(initial.playback);
  await updateTrackAccent(currentTrack);
  applySettingsUi(initial.settings);

  await listen<TrackInfo | null>("track-changed", (event) => {
    currentTrack = event.payload;
    prevHeroWord = null;
    activeLineIdx = -2;
    void updateTrackAccent(currentTrack);
    renderFrame(performance.now());
  });

  await listen<PlaybackSync | null>("playback-sync", (event) => {
    clock.sync(event.payload);
    renderFrame(performance.now());
    ensureLoop();
  });

  await listen<LyricsPayload>("lyrics-loaded", (event) => {
    currentLyrics = event.payload;
    activeLineIdx = -2;
    activePlan = null;
    renderFrame(performance.now());
    ensureLoop();
  });

  await listen<AppSettings>("settings-changed", (event) => {
    applySettingsUi(event.payload);
  });
}

void init();
