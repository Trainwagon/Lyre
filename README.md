# Lyre

Windows desktop synced-lyrics overlay and floating media card built with Tauri v2, Rust, and TypeScript.

Lyre hooks into Windows System Media Transport Controls (SMTC), so it tracks whatever is playing in Spotify, YouTube, YouTube Music, or any Chromium/Firefox browser tab without needing player plugins or accounts.

## Features

- Real-time Windows SMTC playback sync covering track metadata, album art, timeline position, playback rate, shuffle, and repeat state.
- Word-by-word synced lyrics from LyricsPlus (Apple Music and Musixmatch Word), falling back to LRCLIB and local `.lrc` or Enhanced LRC files.
- Two overlay styles: `Clean` shows the current and next line in a compact transparent bar; `Kinetic` chunks lyrics into timed phrases with translucent glass hero words, per-line zone placement, CJK width scaling, and an optional full-monitor canvas.
- Transparent click-through when locked, drag-to-reposition when unlocked, separate saved bounds for `Clean` and `Kinetic`, one-click monitor switching, and per-monitor fullscreen auto-hide.
- Floating Player Card that transitions between `Full`, `Mini`, and `Micro` layouts (by button or manual drag-resize), with always-on-top pinning, click-to-seek lyrics, and a `WORD` / `LINE` sync badge.
- Adaptive accent colors with a header and tray switch between album art and your Windows Desktop accent color.

## Global Hotkeys

| Shortcut | Action |
| --- | --- |
| `Ctrl + Alt + H` | Show or hide the screen lyrics overlay |
| `Ctrl + Alt + L` | Lock or unlock overlay dragging |
| `Ctrl + Alt + K` | Switch between `Clean` and `Kinetic` styles |
| `Ctrl + Alt + Left` | Shift lyrics offset by `-100ms` |
| `Ctrl + Alt + Right` | Shift lyrics offset by `+100ms` |

## Sync Calibration and Local Lyrics

- Right-click any lyric line in the Player Card at the moment it is sung to calibrate that track's offset automatically.
- Hold `Shift` while clicking `-100ms` or `+100ms` to step by `500ms`.
- Drop custom `.lrc` or Enhanced LRC (`<mm:ss.xx>`) files into `%APPDATA%\Lyre\lyrics\` (accessible from the system tray via **Open Local Lyrics Folder**). Local files take priority over online lookups.

## Requirements

- Windows 10 or Windows 11 (WebView2 runtime, pre-installed on Windows 11)
- For building from source: [Rust](https://rustup.rs/), [Node.js](https://nodejs.org/), and [Bun](https://bun.sh/) (for unit tests)

## Building from Source

```bash
npm install
```

Run in development mode (from a standard Windows desktop terminal):

```bash
npm run tauri dev
```

Build the standalone Windows release executable (`src-tauri/target/release/lyre.exe`):

```bash
npm run tauri build
```

Run tests and typechecks:

```bash
cargo test --manifest-path src-tauri/Cargo.toml
bun test src/shared/clock.test.ts
npm run typecheck
```

## Local Data

Settings, per-track offsets, cached lyrics, and custom `.lrc` files are stored in `%APPDATA%\Lyre\`:

- `state.json` (window bounds, style, color source, per-track offsets)
- `cache\` (cached lyrics JSON)
- `lyrics\` (optional user-supplied `.lrc` files)
