import { describe, expect, test } from "bun:test";
import { findActiveLineIndex, PlaybackClock } from "./clock.ts";
import { clampAccentHsl, rgbToHsl } from "./color.ts";
import { buildWordTimings, planKineticLine } from "./kinetic.ts";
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

describe("Kinetic engine", () => {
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

  test("selects non-stopword Hero Word and uses editorial layout for short lines", () => {
    const line: LyricLine = { timeMs: 1000, text: "But I am in a trance", words: null };
    const plan = planKineticLine(line, 0, 4000, null);
    expect(plan.heroWord).toBe("TRANCE");
    expect(plan.layout).toBe("layered-hero");

    const shortLine: LyricLine = { timeMs: 4000, text: "Stay alive", words: null };
    const shortPlan = planKineticLine(shortLine, 1, 6000, "TRANCE");
    expect(shortPlan.layout).toBe("editorial");
    expect(shortPlan.heroWord).toBe("ALIVE");
  });
});

describe("Color contrast clamp", () => {
  test("clamps dark or desaturated colors into WCAG-safe high-luminance accents", () => {
    const clamped = clampAccentHsl(0.6, 0.1, 0.1);
    const r = parseInt(clamped.hex.slice(1, 3), 16);
    const g = parseInt(clamped.hex.slice(3, 5), 16);
    const b = parseInt(clamped.hex.slice(5, 7), 16);
    const [, s, l] = rgbToHsl(r, g, b);
    expect(s).toBeGreaterThanOrEqual(0.53);
    expect(l).toBeGreaterThanOrEqual(0.6);
  });
});
