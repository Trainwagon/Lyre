import { describe, expect, test } from "bun:test";
import { findActiveLineIndex, PlaybackClock } from "./clock.ts";
import { clampAccentHsl, contrastRatioRgb, paletteFromHex, rgbToHsl } from "./color.ts";
import {
  buildWordTimings,
  computeLineDisplayEndMs,
  findActiveBeatIndex,
  isInstrumentalCue,
  planKineticLine,
  tokenizeLineText,
  visualCharUnits,
} from "./kinetic.ts";
import type { LyricLine } from "./types.ts";

describe("PlaybackClock", () => {
  test("interpolates smoothly at 1x and 1.5x, freezes when paused, and applies offset", () => {
    const clock = new PlaybackClock();
    clock.sync(
      {
        trackKey: "a|b|100",
        positionMs: 10_000,
        durationMs: 100_000,
        playbackRate: 1.0,
        isPlaying: true,
        offsetMs: 0,
        shuffleActive: null,
        repeatMode: null,
        canToggleShuffle: false,
        canToggleRepeat: false,
      },
      1000,
    );

    expect(clock.nowMs(1500)).toBe(10_500);

    clock.setOffset(250);
    expect(clock.nowMs(1500)).toBe(10_750);

    clock.setOffset(-20_000);
    expect(clock.nowMs(1500)).toBe(0);

    clock.sync(
      {
        trackKey: "a|b|100",
        positionMs: 20_000,
        durationMs: 100_000,
        playbackRate: 1.5,
        isPlaying: true,
        offsetMs: 0,
        shuffleActive: true,
        repeatMode: "list",
        canToggleShuffle: true,
        canToggleRepeat: true,
      },
      2000,
    );
    expect(clock.nowMs(3000)).toBe(21_500);

    clock.sync(
      {
        trackKey: "a|b|100",
        positionMs: 30_000,
        durationMs: 100_000,
        playbackRate: 1.0,
        isPlaying: false,
        offsetMs: 0,
        shuffleActive: false,
        repeatMode: "off",
        canToggleShuffle: true,
        canToggleRepeat: true,
      },
      4000,
    );
    expect(clock.nowMs(9000)).toBe(30_000);
  });
});

describe("findActiveLineIndex", () => {
  const lines: LyricLine[] = [
    { timeMs: 5000, text: "Line one", words: null },
    { timeMs: 10000, text: "Line two", words: null },
    { timeMs: 18000, text: "Line three", words: null },
  ];

  test("resolves before-first, exact, mid-line, and after-last timestamps", () => {
    expect(findActiveLineIndex([], 5000)).toBe(-1);
    expect(findActiveLineIndex(lines, 4999)).toBe(-1);
    expect(findActiveLineIndex(lines, 5000)).toBe(0);
    expect(findActiveLineIndex(lines, 12500)).toBe(1);
    expect(findActiveLineIndex(lines, 99999)).toBe(2);
  });
});

describe("Kinetic engine v2", () => {
  test("distributes proportional word timings monotonically and preserves Enhanced LRC", () => {
    const plainLine: LyricLine = { timeMs: 1000, text: "I feel alive tonight", words: null };
    const timings = buildWordTimings(plainLine, 3500);
    expect(timings.length).toBe(4);
    expect(timings[0].startMs).toBe(1000);
    for (let i = 1; i < timings.length; i++) {
      expect(timings[i].startMs).toBeGreaterThanOrEqual(timings[i - 1].startMs);
    }
    expect(timings[timings.length - 1].endMs).toBe(3500);

    const enhanced: LyricLine = {
      timeMs: 2000,
      text: "Hello world",
      words: [
        { timeMs: 2000, text: "Hello" },
        { timeMs: 2600, text: "world" },
      ],
    };
    const enhancedTimings = buildWordTimings(enhanced, 4000);
    expect(enhancedTimings[0].startMs).toBe(2000);
    expect(enhancedTimings[1].startMs).toBe(2600);
  });

  test("chunks long lines into punchy 1-4 word beats and never duplicates Hero Word in foreground", () => {
    const longLine: LyricLine = {
      timeMs: 1000,
      text: "Hold on, hold on, we could stay here (oh, whoa)",
      words: null,
    };
    const plan = planKineticLine(longLine, 1, 5000, null);
    expect(plan.beats.length).toBeGreaterThanOrEqual(3);
    const beatZones = new Set(plan.beats.map((b) => b.zone));
    expect(beatZones.size).toBe(1);
    for (const beat of plan.beats) {
      expect(beat.words.length).toBeLessThanOrEqual(4);
      if (beat.heroWord) {
        const fgWords = beat.words.map((w) => w.text.toUpperCase());
        expect(fgWords).not.toContain(beat.heroWord);
      }
    }
    expect(findActiveBeatIndex(plan.beats, 1000)).toBe(0);
    expect(findActiveBeatIndex(plan.beats, 4900)).toBe(plan.beats.length - 1);
  });

  test("uses solo glass Hero Word for 1-word dramatic lines and varies zones including vertical/corners", () => {
    const solo = planKineticLine({ timeMs: 1000, text: "ALIVE", words: null }, 0, 3000, null);
    expect(solo.beats.length).toBe(1);
    expect(solo.beats[0].zone).toBe("center-hero");
    expect(solo.beats[0].heroWord).toBe("ALIVE");
    expect(solo.beats[0].words.length).toBe(0);

    const zones = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const p = planKineticLine(
        { timeMs: i * 3000, text: "Ignites your feet across the floor tonight", words: null },
        i,
        (i + 1) * 3000,
        null,
      );
      p.beats.forEach((b) => zones.add(b.zone));
    }
    expect([...zones].some((z) => z.startsWith("corner-"))).toBe(true);
    expect([...zones].some((z) => z.startsWith("vertical-"))).toBe(true);
  });

  test("keeps slow vocal gaps visible, paces repeated short words, and auto-clears long instrumentals", () => {
    const fastRepeated: LyricLine = {
      timeMs: 10_000,
      text: "On and on and on and on and on",
      words: null,
    };
    // Repeated short words should not trail past ~2.8s even on a 4.8s gap.
    const timings = buildWordTimings(fastRepeated, 14_800);
    const lastWordStart = timings[timings.length - 1].startMs;
    expect(lastWordStart - fastRepeated.timeMs).toBeLessThan(2800);

    // Normal 6s slow ballad gap must NOT disappear early.
    const slowLine: LyricLine = {
      timeMs: 20_000,
      text: "Fade into the night",
      words: null,
    };
    expect(computeLineDisplayEndMs(slowLine, 26_000)).toBe(26_000);

    // True 20s instrumental break auto-clears cleanly after natural hold.
    const displayEnd = computeLineDisplayEndMs(slowLine, 40_000);
    expect(displayEnd).toBeLessThan(28_000);
    expect(displayEnd).toBeGreaterThanOrEqual(24_200);

    // Slow 11.1s vocal line on plain .lrc must stay visible (not disappear at 8.5s).
    const ginkgoPlain: LyricLine = {
      timeMs: 55_550,
      text: "More than I ever could my love",
      words: null,
    };
    expect(computeLineDisplayEndMs(ginkgoPlain, 66_680)).toBe(66_680);

    // Exact endMs from word-synced provider clears right after vocal ends before a long instrumental.
    const ginkgoBeforeBreak: LyricLine = {
      timeMs: 71_183,
      endMs: 74_666,
      text: "Don't know where you've been",
      words: null,
    };
    expect(computeLineDisplayEndMs(ginkgoBeforeBreak, 91_215)).toBe(75_166);
    expect(isInstrumentalCue("...")).toBe(true);
    expect(isInstrumentalCue("♪")).toBe(true);
    expect(isInstrumentalCue("More")).toBe(false);
  });

  test("chunks space-less Japanese CJK lines and scales CJK visual width to prevent cropping", () => {
    const jpLine: LyricLine = {
      timeMs: 1000,
      text: "これで良かったんだと思えるように",
      words: null,
    };
    const tokens = tokenizeLineText(jpLine.text);
    expect(tokens.length).toBeGreaterThanOrEqual(3);
    expect(visualCharUnits("これで良かった")).toBeGreaterThan(10);
    const plan = planKineticLine(jpLine, 0, 6000, null);
    expect(plan.beats.length).toBeGreaterThanOrEqual(1);
    expect(computeLineDisplayEndMs(jpLine, 6000)).toBe(6000);
  });
});

describe("Vivid non-pastel color engine", () => {
  test("produces high-saturation vivid colors that meet WCAG AA >= 5.0 against #111214", () => {
    for (const hue of [0, 0.08, 0.25, 0.55, 0.68, 0.85]) {
      const palette = clampAccentHsl(hue, 0.2, 0.15);
      const r = parseInt(palette.hex.slice(1, 3), 16);
      const g = parseInt(palette.hex.slice(3, 5), 16);
      const b = parseInt(palette.hex.slice(5, 7), 16);
      const [, s] = rgbToHsl(r, g, b);
      expect(s).toBeGreaterThanOrEqual(0.78);
      expect(contrastRatioRgb([r, g, b], [17, 18, 20])).toBeGreaterThanOrEqual(4.9);
    }
    const winBlue = paletteFromHex("#0078D4");
    const r = parseInt(winBlue.hex.slice(1, 3), 16);
    const g = parseInt(winBlue.hex.slice(3, 5), 16);
    const b = parseInt(winBlue.hex.slice(5, 7), 16);
    expect(contrastRatioRgb([r, g, b], [17, 18, 20])).toBeGreaterThanOrEqual(4.9);
  });
});
