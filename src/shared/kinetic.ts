import type { LyricLine } from "./types.ts";

export interface WordTiming {
  text: string;
  startMs: number;
  endMs: number;
  isHero: boolean;
  isAccent: boolean;
}

export type KineticZone =
  | "center-hero"
  | "hero-overlay"
  | "center-accent"
  | "corner-tl"
  | "corner-tr"
  | "corner-bl"
  | "corner-br"
  | "vertical-left"
  | "vertical-right"
  | "vertical-center";

export interface KineticBeat {
  startMs: number;
  endMs: number;
  zone: KineticZone;
  heroWord: string | null;
  words: WordTiming[];
}

export interface KineticPlan {
  heroWord: string | null;
  beats: KineticBeat[];
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "could",
  "did", "do", "does", "for", "from", "had", "has", "have", "he", "her", "here",
  "him", "his", "how", "i", "if", "in", "into", "is", "it", "its", "just", "like",
  "me", "my", "no", "not", "now", "of", "off", "oh", "on", "one", "or", "our", "out",
  "she", "so", "some", "than", "that", "the", "their", "them", "then", "there",
  "they", "this", "to", "too", "uh", "up", "us", "was", "we", "were", "what", "when",
  "where", "who", "whoa", "why", "will", "with", "would", "yeah", "you", "your",
  "ada", "akan", "aku", "dan", "dari", "di", "dia", "ini", "itu", "juga", "kamu",
  "ke", "kita", "pada", "tak", "tidak", "untuk", "yang",
]);

function stripPunctuation(word: string): string {
  return word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function endsClause(word: string): boolean {
  return /[,;:.!?)\]]$/.test(word);
}

const CJK_CHAR_RE = /[\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

export function visualCharUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += CJK_CHAR_RE.test(ch) ? 1.9 : 1.0;
  }
  return units;
}

function splitLongCjkToken(token: string): string[] {
  const chars = [...token];
  const cjkCount = chars.filter((c) => CJK_CHAR_RE.test(c)).length;
  if (cjkCount < 7) return [token];

  const out: string[] = [];
  // First break on CJK clause punctuation while keeping punctuation attached.
  const segments = token.split(/(?<=[、。！？…])/).filter(Boolean);
  for (const seg of segments) {
    const segChars = [...seg];
    if (segChars.length <= 6) {
      out.push(seg);
      continue;
    }
    const chunkCount = Math.ceil(segChars.length / 4.5);
    const step = Math.ceil(segChars.length / chunkCount);
    for (let i = 0; i < segChars.length; i += step) {
      out.push(segChars.slice(i, i + step).join(""));
    }
  }
  return out;
}

export function tokenizeLineText(text: string): string[] {
  const raw = text.trim().split(/[\s\u3000]+/).filter(Boolean);
  const out: string[] = [];
  for (const tok of raw) {
    out.push(...splitLongCjkToken(tok));
  }
  return out;
}

const INSTRUMENTAL_CUE_RE = /^[\s.…♪♫♬♩🎵🎶\-–—~*•]+$/u;

export function isInstrumentalCue(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length === 0 || INSTRUMENTAL_CUE_RE.test(trimmed);
}

export function computeLineDisplayEndMs(
  line: LyricLine,
  nextLineStartMs: number | null,
): number {
  if (typeof line.endMs === "number" && line.endMs > line.timeMs) {
    if (nextLineStartMs !== null) {
      if (nextLineStartMs - line.endMs <= 3500) {
        return Math.max(line.timeMs + 450, nextLineStartMs);
      }
      return Math.min(nextLineStartMs, line.endMs + 500);
    }
    return line.endMs + 800;
  }

  let naturalEnd: number;
  if (line.words && line.words.length > 0) {
    const lastWordMs = line.words[line.words.length - 1].timeMs;
    naturalEnd = Math.max(line.timeMs + 4000, lastWordMs + 2200);
  } else {
    const vUnits = visualCharUnits(line.text.trim());
    const holdMs = Math.min(10000, Math.max(4200, 2200 + Math.round(vUnits * 110)));
    naturalEnd = line.timeMs + holdMs;
  }

  if (nextLineStartMs !== null) {
    const gap = nextLineStartMs - line.timeMs;
    // Keep plain-.lrc lines visible across slow vocal gaps (up to 15s); clear only on long instrumentals.
    if (gap <= 15000) {
      return Math.max(line.timeMs + 450, nextLineStartMs);
    }
    return Math.min(nextLineStartMs, naturalEnd);
  }

  return naturalEnd;
}

export function buildWordTimings(
  line: LyricLine,
  nextLineStartMs: number | null,
): Omit<WordTiming, "isHero" | "isAccent">[] {
  const windowEnd = computeLineDisplayEndMs(line, nextLineStartMs);

  if (line.words && line.words.length > 0) {
    return line.words.map((w, idx) => {
      const nextStart = line.words![idx + 1]?.timeMs ?? windowEnd;
      const startMs = w.timeMs;
      const endMs = Math.max(startMs + 100, Math.min(windowEnd, nextStart));
      return { text: w.text, startMs, endMs };
    });
  }

  const tokens = tokenizeLineText(line.text);
  if (tokens.length === 0) return [];

  const totalSpan = Math.max(360, windowEnd - line.timeMs);
  const revealWindow = Math.min(totalSpan, 4600);
  const totalChars = tokens.reduce((acc, t) => acc + stripPunctuation(t).length, 0);
  const avgWordLen = totalChars / tokens.length;
  // Only compress pacing for rapid repeated short-word lines (e.g. "on and on and on...");
  // normal lines distribute naturally across 86% of their true span so words never jump early.
  const isRapidShortWords = tokens.length >= 6 && avgWordLen <= 3.5;
  const activeSpan = isRapidShortWords
    ? Math.max(300, Math.min(Math.round(revealWindow * 0.82), tokens.length * 310))
    : Math.max(300, Math.round(revealWindow * 0.86));

  const weights = tokens.map((t) => visualCharUnits(stripPunctuation(t)) + 2);
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);

  let cursor = line.timeMs;
  return tokens.map((text, idx) => {
    const slice = Math.round((weights[idx] / totalWeight) * activeSpan);
    const startMs = cursor;
    const endMs = idx === tokens.length - 1 ? windowEnd : Math.max(startMs + 70, cursor + slice);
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
    if (!STOPWORDS.has(lower)) score += 12;
    if (clean.length >= 4) score += 5;
    if (prevHeroWord && clean.toUpperCase() === prevHeroWord) score -= 10;
    score += idx * 0.15;

    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  });

  return bestIdx >= 0 ? bestIdx : words.length - 1;
}

type RawTimed = Omit<WordTiming, "isHero" | "isAccent">;

function splitIntoChunks(timed: RawTimed[]): RawTimed[][] {
  if (timed.length <= 3) return [timed];

  const chunks: RawTimed[][] = [];
  let buf: RawTimed[] = [];

  for (let i = 0; i < timed.length; i++) {
    buf.push(timed[i]);
    const remaining = timed.length - 1 - i;
    const hitClause = endsClause(timed[i].text) && buf.length >= 2;
    const hitMax = buf.length >= 3;
    // Avoid leaving a 1-word orphan unless it is dramatic punctuation-bounded.
    if ((hitClause || hitMax) && remaining !== 1) {
      chunks.push(buf);
      buf = [];
    } else if (buf.length >= 4) {
      chunks.push(buf);
      buf = [];
    }
  }
  if (buf.length > 0) {
    chunks.push(buf);
  }
  return chunks;
}

const DYNAMIC_ZONES: KineticZone[] = [
  "corner-tl",
  "center-accent",
  "vertical-right",
  "corner-tr",
  "vertical-left",
  "corner-bl",
  "center-accent",
  "corner-br",
  "vertical-center",
];

function pickChunkZone(seed: number, wordCount: number): KineticZone {
  if (wordCount === 1) {
    const singleZones: KineticZone[] = ["center-hero", "corner-tl", "corner-tr", "corner-bl", "corner-br"];
    return singleZones[Math.abs(seed) % singleZones.length];
  }
  const zone = DYNAMIC_ZONES[Math.abs(seed) % DYNAMIC_ZONES.length];
  // Vertical stacks look sharpest with 2 to 4 words.
  if (zone.startsWith("vertical-") && wordCount > 4) {
    return "center-accent";
  }
  return zone;
}

export function planKineticLine(
  line: LyricLine,
  lineIndex: number,
  nextLineStartMs: number | null,
  prevHeroWord: string | null,
): KineticPlan {
  const timed = buildWordTimings(line, nextLineStartMs);
  if (timed.length === 0) {
    return { heroWord: null, beats: [] };
  }

  const heroIdx = pickHeroIndex(timed, prevHeroWord);
  const rawHero = heroIdx >= 0 ? stripPunctuation(timed[heroIdx].text) : "";
  const heroWord = rawHero ? rawHero.toUpperCase() : null;

  // Dramatic 1-word line always slams as a solo glass Hero Word (like FLOOR / RHYTHM / MINE).
  if (timed.length === 1 && heroWord) {
    return {
      heroWord,
      beats: [
        {
          startMs: timed[0].startMs,
          endMs: timed[0].endMs,
          zone: "center-hero",
          heroWord,
          words: [],
        },
      ],
    };
  }

  // On alternating dramatic lines with 4-7 words, feature the Hero Word as giant glass background
  // with ONLY the non-repeating remaining phrase layered cleanly in front (never duplicating the hero word).
  if (heroWord && timed.length >= 4 && timed.length <= 7 && Math.abs(lineIndex) % 3 === 0) {
    const leadWords = timed.slice(0, heroIdx);
    const tailWords = timed.slice(heroIdx + 1);
    const overlayWords = tailWords.length >= 2 ? tailWords.slice(0, 4) : leadWords.slice(-3);

    if (overlayWords.length > 0) {
      const heroBeatStart = timed[heroIdx].startMs;
      const lineEnd = timed[timed.length - 1].endMs;
      const beats: KineticBeat[] = [];

      if (tailWords.length >= 2 && leadWords.length > 0) {
        const preChunks = splitIntoChunks(leadWords);
        // Keep all lead-in beats anchored cleanly in center-accent before the Hero Word reveals in the same spot.
        preChunks.forEach((chunk) => {
          const accentI = pickHeroIndex(chunk, null);
          beats.push({
            startMs: chunk[0].startMs,
            endMs: chunk[chunk.length - 1].endMs,
            zone: "center-accent",
            heroWord: null,
            words: chunk.map((w, wi) => ({
              ...w,
              isHero: false,
              isAccent: wi === accentI,
            })),
          });
        });

        beats.push({
          startMs: heroBeatStart,
          endMs: lineEnd,
          zone: "hero-overlay",
          heroWord,
          words: overlayWords.map((w) => ({
            ...w,
            isHero: false,
            isAccent: false,
          })),
        });
        return { heroWord, beats };
      }
    }
  }

  // Anti-motion-sickness choreography: anchor the entire lyric line to ONE zone so eyes never
  // whip across the monitor mid-sentence; transition zones smoothly only between consecutive lines.
  const chunks = splitIntoChunks(timed);
  const maxChunkLen = Math.max(...chunks.map((c) => c.length));
  const rawLineZone = pickChunkZone(lineIndex, maxChunkLen);
  const lineZone: KineticZone = rawLineZone === "center-hero" ? "center-accent" : rawLineZone;

  const beats: KineticBeat[] = chunks.map((chunk, ci) => {
    const chunkHeroIdx = pickHeroIndex(chunk, prevHeroWord);
    const chunkHeroClean = chunkHeroIdx >= 0 ? stripPunctuation(chunk[chunkHeroIdx].text) : "";
    const chunkHero = chunkHeroClean ? chunkHeroClean.toUpperCase() : null;

    // Make a solo final 1-word beat a centered glass Hero Word (otherwise keep it in lineZone).
    if (chunk.length === 1 && chunkHero) {
      const soloHero = ci === chunks.length - 1 && chunks.length <= 2;
      return {
        startMs: chunk[0].startMs,
        endMs: chunk[0].endMs,
        zone: soloHero ? "center-hero" : lineZone,
        heroWord: soloHero ? chunkHero : null,
        words: soloHero
          ? []
          : [{ ...chunk[0], isHero: false, isAccent: true }],
      };
    }

    const accentIdx = chunkHeroIdx >= 0 ? chunkHeroIdx : chunk.length - 1;
    return {
      startMs: chunk[0].startMs,
      endMs: chunk[chunk.length - 1].endMs,
      zone: lineZone,
      heroWord: null,
      words: chunk.map((w, wi) => ({
        ...w,
        isHero: false,
        isAccent: (lineZone === "center-accent" || lineZone.startsWith("vertical-")) && wi === accentIdx,
      })),
    };
  });

  return { heroWord, beats };
}

export function findActiveBeatIndex(beats: readonly KineticBeat[], posMs: number): number {
  if (beats.length === 0) return -1;
  let active = 0;
  for (let i = 0; i < beats.length; i++) {
    if (posMs >= beats[i].startMs) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}
