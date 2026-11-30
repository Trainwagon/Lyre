export type OverlayStyle = "clean" | "kinetic";
export type AccentSource = "album" | "desktop";
export type CardMode = "full" | "mini" | "micro";
export type RepeatMode = "off" | "track" | "list";

export interface OverlayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AppSettings {
  overlayStyle: OverlayStyle;
  accentSource?: AccentSource;
  overlayLocked: boolean;
  overlayVisible: boolean;
  overlayFullscreenCanvas: boolean;
  cardMode: CardMode;
  cardPinned: boolean;
  autoHideFullscreen: boolean;
  overlayBounds: OverlayBounds | null;
  cleanBounds?: OverlayBounds | null;
  kineticBounds?: OverlayBounds | null;
  trackOffsets: Record<string, number>;
}

export interface TrackInfo {
  trackKey: string;
  title: string;
  artist: string;
  album: string;
  sourceApp: string;
  durationMs: number;
  thumbnailDataUrl: string | null;
}

export interface PlaybackSync {
  trackKey: string;
  positionMs: number;
  durationMs: number;
  playbackRate: number;
  isPlaying: boolean;
  offsetMs: number;
  shuffleActive: boolean | null;
  repeatMode: RepeatMode | null;
  canToggleShuffle: boolean;
  canToggleRepeat: boolean;
}

export interface LyricWord {
  timeMs: number;
  text: string;
}

export interface LyricLine {
  timeMs: number;
  endMs?: number | null;
  text: string;
  words: LyricWord[] | null;
}

export type LyricsStatus =
  | "idle"
  | "loading"
  | "synced"
  | "plain"
  | "not_found"
  | "error";

export interface LyricsPayload {
  trackKey: string;
  status: LyricsStatus;
  lines: LyricLine[];
  plainLyrics: string | null;
  errorMessage: string | null;
}

export interface InitialState {
  track: TrackInfo | null;
  playback: PlaybackSync | null;
  lyrics: LyricsPayload;
  settings: AppSettings;
  desktopAccentHex?: string | null;
}
