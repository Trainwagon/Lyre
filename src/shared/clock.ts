import type { LyricLine, PlaybackSync } from "./types.ts";

export class PlaybackClock {
  private anchorPosMs = 0;
  private anchorPerfMs = 0;
  private durationMs = 0;
  private rate = 1;
  private playing = false;
  private offsetMs = 0;
  private active = false;

  sync(payload: PlaybackSync | null, perfNow = performance.now()): void {
    if (!payload) {
      this.active = false;
      this.playing = false;
      this.anchorPosMs = 0;
      this.durationMs = 0;
      this.offsetMs = 0;
      return;
    }
    this.active = true;
    this.anchorPosMs = Math.max(0, payload.positionMs);
    this.anchorPerfMs = perfNow;
    this.durationMs = Math.max(0, payload.durationMs);
    this.rate = payload.playbackRate > 0 && Number.isFinite(payload.playbackRate)
      ? payload.playbackRate
      : 1;
    this.playing = payload.isPlaying;
    this.offsetMs = payload.offsetMs;
  }

  setOffset(offsetMs: number): void {
    this.offsetMs = offsetMs;
  }

  isPlaying(): boolean {
    return this.active && this.playing;
  }

  hasTrack(): boolean {
    return this.active;
  }

  getDurationMs(): number {
    return this.durationMs;
  }

  rawNowMs(perfNow = performance.now()): number {
    if (!this.active) return 0;
    const elapsed = this.playing ? Math.max(0, perfNow - this.anchorPerfMs) * this.rate : 0;
    const raw = this.anchorPosMs + elapsed;
    return this.durationMs > 0 ? Math.min(raw, this.durationMs) : raw;
  }

  nowMs(perfNow = performance.now()): number {
    if (!this.active) return 0;
    return Math.max(0, this.rawNowMs(perfNow) + this.offsetMs);
  }
}

export function findActiveLineIndex(lines: readonly LyricLine[], posMs: number): number {
  if (lines.length === 0 || posMs < lines[0].timeMs) {
    return -1;
  }
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeMs <= posMs) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi;
}
