use crate::models::{AppSettings, LyricLine, LyricsPayload, LyricsStatus};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const LYRICS_CACHE_VERSION: u32 = 3;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedLyrics {
    #[serde(default)]
    pub version: u32,
    pub track_key: String,
    pub status: LyricsStatus,
    pub lines: Vec<LyricLine>,
    pub plain_lyrics: Option<String>,
}

impl CachedLyrics {
    pub fn into_payload(self) -> LyricsPayload {
        LyricsPayload {
            track_key: self.track_key,
            status: self.status,
            lines: self.lines,
            plain_lyrics: self.plain_lyrics,
            error_message: None,
        }
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        "{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("lyre")
    );
    let tmp_path = path.with_file_name(tmp_name);
    fs::write(&tmp_path, bytes)?;
    if let Err(err) = fs::rename(&tmp_path, path) {
        if path.exists() {
            let _ = fs::remove_file(path);
            fs::rename(&tmp_path, path)?;
        } else {
            return Err(err);
        }
    }
    Ok(())
}

pub fn settings_path(dir: &Path) -> PathBuf {
    dir.join("state.json")
}

pub fn load_settings(dir: &Path) -> AppSettings {
    let path = settings_path(dir);
    let Ok(raw) = fs::read_to_string(path) else {
        return AppSettings::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_settings(dir: &Path, settings: &AppSettings) -> io::Result<()> {
    let bytes = serde_json::to_vec_pretty(settings)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    write_atomic(&settings_path(dir), &bytes)
}

pub fn get_track_offset(settings: &AppSettings, track_key: &str) -> i64 {
    settings.track_offsets.get(track_key).copied().unwrap_or(0)
}

pub fn set_track_offset(settings: &mut AppSettings, track_key: &str, offset_ms: i64) {
    if offset_ms == 0 {
        settings.track_offsets.remove(track_key);
    } else {
        settings.track_offsets.insert(track_key.to_string(), offset_ms);
    }
}

pub fn cache_key_hash(track_key: &str) -> String {
    // ponytail: stdlib FNV-1a avoids adding a crypto crate; collision risk is negligible for local song cache.
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in track_key.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

pub fn cache_file_path(dir: &Path, track_key: &str) -> PathBuf {
    dir.join("cache")
        .join(format!("{}.json", cache_key_hash(track_key)))
}

pub fn read_cached_lyrics(dir: &Path, track_key: &str) -> Option<CachedLyrics> {
    let raw = fs::read_to_string(cache_file_path(dir, track_key)).ok()?;
    let cached: CachedLyrics = serde_json::from_str(&raw).ok()?;
    if cached.track_key == track_key && cached.version == LYRICS_CACHE_VERSION {
        Some(cached)
    } else {
        None
    }
}

pub fn write_cached_lyrics(dir: &Path, data: &CachedLyrics) -> io::Result<()> {
    let bytes = serde_json::to_vec(data)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    write_atomic(&cache_file_path(dir, &data.track_key), &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{OverlayBounds, OverlayStyle};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_test_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lyre_test_{tag}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn settings_roundtrip_and_offsets() {
        let dir = temp_test_dir("settings");
        let mut settings = load_settings(&dir);
        assert_eq!(settings.overlay_style, OverlayStyle::Clean);
        assert!(settings.overlay_locked);

        settings.overlay_style = OverlayStyle::Kinetic;
        settings.overlay_locked = false;
        settings.overlay_bounds = Some(OverlayBounds {
            x: 120,
            y: 680,
            width: 960,
            height: 300,
        });
        set_track_offset(&mut settings, "artist|song|200", 300);
        assert_eq!(get_track_offset(&settings, "artist|song|200"), 300);

        save_settings(&dir, &settings).unwrap();
        let reloaded = load_settings(&dir);
        assert_eq!(reloaded.overlay_style, OverlayStyle::Kinetic);
        assert!(!reloaded.overlay_locked);
        assert_eq!(get_track_offset(&reloaded, "artist|song|200"), 300);
        assert_eq!(reloaded.overlay_bounds.unwrap().x, 120);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lyrics_cache_roundtrip() {
        let dir = temp_test_dir("cache");
        let cached = CachedLyrics {
            version: LYRICS_CACHE_VERSION,
            track_key: "ed sheeran|perfect|263".to_string(),
            status: LyricsStatus::Synced,
            lines: vec![LyricLine {
                time_ms: 12500,
                end_ms: None,
                text: "I found a love for me".to_string(),
                words: None,
            }],
            plain_lyrics: None,
        };
        write_cached_lyrics(&dir, &cached).unwrap();
        let hit = read_cached_lyrics(&dir, "ed sheeran|perfect|263").unwrap();
        assert_eq!(hit.lines.len(), 1);
        assert_eq!(hit.lines[0].time_ms, 12500);
        assert!(read_cached_lyrics(&dir, "other|song|100").is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
