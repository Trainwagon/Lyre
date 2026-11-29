import type { LyricLine } from "./types.ts";

export interface WordTiming {
  text: string;
  startMs: number;
  endMs: number;
  isHero: boolean;
  isAccent: boolean;
}

export type KineticLayout = "layered-hero" | "spotlight" | "editorial";

export interface KineticPlan {
  layout: KineticLayout;
  heroWord: string | null;
  words: WordTiming[];
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "could",
  "did", "do", "does", "for", "from", "had", "has", "have", "he", "her", "here",
  "him", "his", "how", "i", "if", "in", "into", "is", "it", "its", "just", "like",
  "me", "my", "no", "not", "now", "of", "off", "on", "one", "or", "our", "out",
  "she", "so", "some", "than", "that", "the", "their", "them", "then", "there",
  "they", "this", "to", "too", "up", "us", "was", "we", "were", "what", "when",
  "where", "who", "why", "will", "with", "would", "you", "your",
  "ada", "akan", "aku", "dan", "dari", "di", "dia", "ini", "itu", "juga", "kamu",
  "ke", "kita", "pada", "tak", "tidak", "untuk", "yang",
]);

function stripPunctuation(word: string): string {
  return word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

export function buildWordTimings(
  line: LyricLine,
  nextLineStartMs: number | null,
): Omit<WordTiming, "isHero" | "isAccent">[] {
  const windowEnd = Math.max(
    line.timeMs + 450,
    nextLineStartMs !== null
      ? Math.min(nextLineStartMs, line.timeMs + 4800)
      : line.timeMs + 3200,
  );

  if (line.words && line.words.length > 0) {
    return line.words.map((w, idx) => {
      const nextStart = line.words![idx + 1]?.timeMs ?? windowEnd;
      const startMs = w.timeMs;
      const endMs = Math.max(startMs + 120, nextStart);
      return { text: w.text, startMs, endMs };
    });
  }

  const tokens = line.text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const totalSpan = Math.max(360, windowEnd - line.timeMs);
  // Reserve slight tail breathing room (~12%) so the last word finishes before the next line.
  const activeSpan = Math.round(totalSpan * 0.88);
  const weights = tokens.map((t) => stripPunctuation(t).length + 2);
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);

  let cursor = line.timeMs;
  return tokens.map((text, idx) => {
    const slice = Math.round((weights[idx] / totalWeight) * activeSpan);
    const startMs = cursor;
    const endMs = idx === tokens.length - 1 ? windowEnd : Math.max(startMs + 80, cursor + slice);
    cursor = endMs;
    return { text, startMs, endMs };
  });
}

function pickHeroIndex(words: readonly { text: string }[], prevHeroWord: string | null): number {
  if (words.length === 0) return -1;

  let bestIdx = -1;
  let bestScore = -1;

  words.forEach((w, idx) => {
    const clean = stripPunctuation(w.text);
    const lower = clean.toLowerCase();
    if (!clean) return;

    let score = clean.length;
    if (!STOPWORDS.has(lower)) score += 10;
    if (clean.length >= 4) score += 4;
    if (prevHeroWord && clean.toUpperCase() === prevHeroWord) score -= 8;
    // Slight tie-breaker toward later dramatic words.
    score += idx * 0.1;

    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  });

  return bestIdx >= 0 ? bestIdx : words.length - 1;
}

export function planKineticLine(
  line: LyricLine,
  lineIndex: number,
  nextLineStartMs: number | null,
  prevHeroWord: string | null,
): KineticPlan {
  const timed = buildWordTimings(line, nextLineStartMs);
  if (timed.length === 0) {
    return { layout: "spotlight", heroWord: null, words: [] };
  }

  const heroIdx = pickHeroIndex(timed, prevHeroWord);
  const rawHero = heroIdx >= 0 ? stripPunctuation(timed[heroIdx].text) : "";
  const heroWord = rawHero ? rawHero.toUpperCase() : null;

  let layout: KineticLayout;
  if (timed.length <= 2) {
    layout = "editorial";
  } else {
    const mod = Math.abs(lineIndex) % 3;
    if (mod === 0) layout = "layered-hero";
    else if (mod === 1) layout = "spotlight";
    else layout = timed.length <= 4 ? "editorial" : "layered-hero";
  }

  const words: WordTiming[] = timed.map((w, idx) => ({
    ...w,
    isHero: idx === heroIdx,
    isAccent: idx === heroIdx && layout !== "layered-hero",
  }));

  return { layout, heroWord, words };
}
