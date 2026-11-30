use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum OverlayStyle {
    #[default]
    Clean,
    Kinetic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum CardMode {
    #[default]
    Full,
    Mini,
    Micro,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum RepeatMode {
    #[default]
    Off,
    Track,
    List,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum AccentSource {
    #[default]
    Album,
    Desktop,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub overlay_style: OverlayStyle,
    #[serde(default)]
    pub accent_source: AccentSource,
    pub overlay_locked: bool,
    pub overlay_visible: bool,
    #[serde(default)]
    pub overlay_fullscreen_canvas: bool,
    #[serde(default)]
    pub card_mode: CardMode,
    #[serde(default)]
    pub card_pinned: bool,
    pub auto_hide_fullscreen: bool,
    pub overlay_bounds: Option<OverlayBounds>,
    #[serde(default)]
    pub clean_bounds: Option<OverlayBounds>,
    #[serde(default)]
    pub kinetic_bounds: Option<OverlayBounds>,
    pub track_offsets: HashMap<String, i64>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            overlay_style: OverlayStyle::Clean,
            accent_source: AccentSource::Album,
            overlay_locked: true,
            overlay_visible: true,
            overlay_fullscreen_canvas: false,
            card_mode: CardMode::Full,
            card_pinned: false,
            auto_hide_fullscreen: true,
            overlay_bounds: None,
            clean_bounds: None,
            kinetic_bounds: None,
            track_offsets: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackInfo {
    pub track_key: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub source_app: String,
    pub duration_ms: u64,
    pub thumbnail_data_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSync {
    pub track_key: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub playback_rate: f64,
    pub is_playing: bool,
    pub offset_ms: i64,
    pub shuffle_active: Option<bool>,
    pub repeat_mode: Option<RepeatMode>,
    pub can_toggle_shuffle: bool,
    pub can_toggle_repeat: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricWord {
    pub time_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub time_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
    pub text: String,
    pub words: Option<Vec<LyricWord>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LyricsStatus {
    #[default]
    Idle,
    Loading,
    Synced,
    Plain,
    NotFound,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LyricsPayload {
    pub track_key: String,
    pub status: LyricsStatus,
    pub lines: Vec<LyricLine>,
    pub plain_lyrics: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialState {
    pub track: Option<TrackInfo>,
    pub playback: Option<PlaybackSync>,
    pub lyrics: LyricsPayload,
    pub settings: AppSettings,
    pub desktop_accent_hex: Option<String>,
}
