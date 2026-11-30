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

export function computeLineDisplayEndMs(
  line: LyricLine,
  nextLineStartMs: number | null,
): number {
  let naturalEnd: number;
  if (line.words && line.words.length > 0) {
    const lastWordMs = line.words[line.words.length - 1].timeMs;
    naturalEnd = Math.max(line.timeMs + 2200, lastWordMs + 1600);
  } else {
    const tokens = line.text.trim().split(/\s+/).filter(Boolean);
    const holdMs = Math.min(6000, Math.max(2400, 1400 + tokens.length * 360));
    naturalEnd = line.timeMs + holdMs;
  }

  if (nextLineStartMs !== null) {
    if (nextLineStartMs <= naturalEnd + 1400) {
      return Math.max(line.timeMs + 450, nextLineStartMs);
    }
    // Long gap before next lyric indicates an instrumental break; clear after natural hold.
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

  const tokens = line.text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const totalSpan = Math.max(320, windowEnd - line.timeMs);
  const totalChars = tokens.reduce((acc, t) => acc + stripPunctuation(t).length, 0);
  // Cap vocal delivery span so fast/repeated lines finish with the singer instead of trailing behind.
  const estimatedSpeechMs = Math.min(3000, 260 + tokens.length * 195 + totalChars * 22);
  const activeSpan = Math.max(260, Math.min(Math.round(totalSpan * 0.74), estimatedSpeechMs));
  const weights = tokens.map((t) => stripPunctuation(t).length + 2);
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);

  let cursor = line.timeMs;
  return tokens.map((text, idx) => {
    const slice = Math.round((weights[idx] / totalWeight) * activeSpan);
    const startMs = cursor;
    const endMs = idx === tokens.length - 1 ? windowEnd : Math.max(startMs + 65, cursor + slice);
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
  // Vertical stacks look sharpest with 2 to 3 words.
  if (zone.startsWith("vertical-") && wordCount > 3) {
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
        preChunks.forEach((chunk, ci) => {
          const accentI = pickHeroIndex(chunk, null);
          const zone = pickChunkZone(lineIndex * 5 + ci, chunk.length);
          beats.push({
            startMs: chunk[0].startMs,
            endMs: chunk[chunk.length - 1].endMs,
            zone: zone === "center-hero" ? "corner-tl" : zone,
            heroWord: null,
            words: chunk.map((w, wi) => ({
              ...w,
              isHero: false,
              isAccent: zone === "center-accent" && wi === accentI,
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

  // Standard kinetic choreography: slice line into 1-3 word snappy beats distributed across screen zones.
  const chunks = splitIntoChunks(timed);
  const beats: KineticBeat[] = chunks.map((chunk, ci) => {
    const seed = lineIndex * 7 + ci * 3;
    const chunkHeroIdx = pickHeroIndex(chunk, prevHeroWord);
    const chunkHeroClean = chunkHeroIdx >= 0 ? stripPunctuation(chunk[chunkHeroIdx].text) : "";
    const chunkHero = chunkHeroClean ? chunkHeroClean.toUpperCase() : null;

    // Make the final dramatic 1-word chunk (or hero-containing 1-word chunk) a solo glass Hero Word.
    if (chunk.length === 1 && chunkHero) {
      const soloHero = ci === chunks.length - 1 || Math.abs(seed) % 2 === 0;
      return {
        startMs: chunk[0].startMs,
        endMs: chunk[0].endMs,
        zone: soloHero ? "center-hero" : pickChunkZone(seed + 1, 1),
        heroWord: soloHero ? chunkHero : null,
        words: soloHero
          ? []
          : [{ ...chunk[0], isHero: false, isAccent: true }],
      };
    }

    const zone = pickChunkZone(seed, chunk.length);
    const accentIdx = chunkHeroIdx >= 0 ? chunkHeroIdx : chunk.length - 1;
    return {
      startMs: chunk[0].startMs,
      endMs: chunk[chunk.length - 1].endMs,
      zone: zone === "center-hero" ? "center-accent" : zone,
      heroWord: null,
      words: chunk.map((w, wi) => ({
        ...w,
        isHero: false,
        isAccent: (zone === "center-accent" || zone.startsWith("vertical-")) && wi === accentIdx,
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
