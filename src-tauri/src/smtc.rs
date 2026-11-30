use crate::models::{RepeatMode, TrackInfo};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc::UnboundedSender;
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession, GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus,
};
use windows::Media::MediaPlaybackAutoRepeatMode;
use windows::Storage::Streams::DataReader;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

const TICKS_PER_MS: i64 = 10_000;
const EPOCH_DIFF_SECS: i64 = 11_644_473_600;
const MAX_CLOCK_SKEW_MS: i64 = 300_000;
const DRIFT_SNAP_THRESHOLD_MS: u64 = 350;

#[derive(Debug, Clone)]
pub struct SmtcSnapshot {
    pub track: TrackInfo,
    pub position_ms: u64,
    pub playback_rate: f64,
    pub is_playing: bool,
    pub timeline_valid: bool,
    pub shuffle_active: Option<bool>,
    pub repeat_mode: Option<RepeatMode>,
    pub can_toggle_shuffle: bool,
    pub can_toggle_repeat: bool,
}

#[derive(Debug, Clone)]
pub enum SmtcEvent {
    Update(SmtcSnapshot),
    Cleared,
}

#[derive(Debug, Clone)]
pub enum MediaCommand {
    PlayPause,
    Next,
    Prev,
    Seek(u64),
    ToggleShuffle,
    CycleRepeat,
}

#[derive(Debug, Clone)]
pub enum SmtcSignal {
    Wake,
    Command(MediaCommand),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCandidate {
    pub id: String,
    pub is_playing: bool,
    pub is_current: bool,
}

pub fn select_best_session_index(candidates: &[SessionCandidate]) -> Option<usize> {
    if candidates.is_empty() {
        return None;
    }
    if let Some(idx) = candidates.iter().position(|c| c.is_current && c.is_playing) {
        return Some(idx);
    }
    if let Some(idx) = candidates.iter().position(|c| c.is_playing) {
        return Some(idx);
    }
    if let Some(idx) = candidates.iter().position(|c| c.is_current) {
        return Some(idx);
    }
    Some(0)
}

pub fn now_filetime_ticks() -> i64 {
    let secs_and_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let unix_ticks =
        (secs_and_nanos.as_secs() as i64) * 10_000_000 + (secs_and_nanos.subsec_nanos() as i64 / 100);
    unix_ticks + EPOCH_DIFF_SECS * 10_000_000
}

pub fn extrapolate_position_ms(
    raw_pos_ms: i64,
    last_updated_ticks: i64,
    now_ticks: i64,
    rate: f64,
    is_playing: bool,
    duration_ms: u64,
) -> (u64, bool) {
    let base_pos = raw_pos_ms.max(0);
    let clamp_dur = |pos: i64| -> u64 {
        let non_neg = pos.max(0) as u64;
        if duration_ms > 0 {
            non_neg.min(duration_ms)
        } else {
            non_neg
        }
    };

    if !is_playing {
        return (clamp_dur(base_pos), true);
    }

    if last_updated_ticks <= 0 {
        return (clamp_dur(base_pos), false);
    }

    let elapsed_ms = (now_ticks - last_updated_ticks) / TICKS_PER_MS;
    if elapsed_ms.abs() > MAX_CLOCK_SKEW_MS {
        return (clamp_dur(base_pos), false);
    }

    let effective_rate = if rate > 0.0 && rate.is_finite() {
        rate
    } else {
        1.0
    };
    let delta_ms = (elapsed_ms.max(0) as f64 * effective_rate).round() as i64;
    (clamp_dur(base_pos + delta_ms), true)
}

pub fn should_snap_anchor(
    extrapolated_ms: u64,
    reported_ms: u64,
    is_playing_changed: bool,
    track_changed: bool,
) -> bool {
    track_changed || is_playing_changed || extrapolated_ms.abs_diff(reported_ms) > DRIFT_SNAP_THRESHOLD_MS
}

pub fn build_track_key(title: &str, artist: &str, duration_ms: u64) -> String {
    let norm = |s: &str| {
        s.trim()
            .to_ascii_lowercase()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let dur_sec = (duration_ms / 1000).to_string();
    format!("{}|{}|{}", norm(artist), norm(title), dur_sec)
}

fn friendly_source_name(app_id: &str) -> String {
    let trimmed = app_id.trim();
    if trimmed.is_empty() {
        return "Media".to_string();
    }
    let tail = trimmed
        .rsplit(['\\', '/', '!'])
        .next()
        .unwrap_or(trimmed);
    let lower = tail.to_ascii_lowercase();
    if lower.contains("spotify") {
        "Spotify".to_string()
    } else if lower.contains("chrome") {
        "Chrome".to_string()
    } else if lower.contains("msedge") || lower.contains("edge") {
        "Edge".to_string()
    } else if lower.contains("firefox") {
        "Firefox".to_string()
    } else if lower.contains("brave") {
        "Brave".to_string()
    } else if lower.contains("opera") {
        "Opera".to_string()
    } else if lower.contains("applemusic") || lower.contains("itunes") {
        "Apple Music".to_string()
    } else {
        tail.strip_suffix(".exe")
            .or_else(|| tail.strip_suffix(".EXE"))
            .unwrap_or(tail)
            .to_string()
    }
}

fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/png"
    }
}

fn read_thumbnail_data_url(
    props: &windows::Media::Control::GlobalSystemMediaTransportControlsSessionMediaProperties,
) -> Option<String> {
    let thumb_ref = props.Thumbnail().ok()?;
    let stream = thumb_ref.OpenReadAsync().ok()?.get().ok()?;
    let size = stream.Size().ok()? as usize;
    if size == 0 || size > 6 * 1024 * 1024 {
        return None;
    }
    let input = stream.GetInputStreamAt(0).ok()?;
    let reader = DataReader::CreateDataReader(&input).ok()?;
    reader.LoadAsync(size as u32).ok()?.get().ok()?;
    let mut buf = vec![0u8; size];
    reader.ReadBytes(&mut buf).ok()?;
    let mime = detect_image_mime(&buf);
    Some(format!("data:{mime};base64,{}", BASE64.encode(&buf)))
}

fn attach_session_handlers(
    session: &GlobalSystemMediaTransportControlsSession,
    tx: &Sender<SmtcSignal>,
) {
    let tx1 = tx.clone();
    let _ = session.MediaPropertiesChanged(&TypedEventHandler::new(move |_, _| {
        let _ = tx1.send(SmtcSignal::Wake);
        Ok(())
    }));
    let tx2 = tx.clone();
    let _ = session.PlaybackInfoChanged(&TypedEventHandler::new(move |_, _| {
        let _ = tx2.send(SmtcSignal::Wake);
        Ok(())
    }));
    let tx3 = tx.clone();
    let _ = session.TimelinePropertiesChanged(&TypedEventHandler::new(move |_, _| {
        let _ = tx3.send(SmtcSignal::Wake);
        Ok(())
    }));
}

fn pick_active_session(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
) -> Option<GlobalSystemMediaTransportControlsSession> {
    let sessions_vec = manager.GetSessions().ok()?;
    let count = sessions_vec.Size().ok()?;
    if count == 0 {
        return None;
    }

    let current_id = manager
        .GetCurrentSession()
        .ok()
        .and_then(|s| s.SourceAppUserModelId().ok())
        .map(|h| h.to_string())
        .unwrap_or_default();

    let mut sessions = Vec::with_capacity(count as usize);
    let mut candidates = Vec::with_capacity(count as usize);

    for i in 0..count {
        let Ok(session) = sessions_vec.GetAt(i) else {
            continue;
        };
        let id = session
            .SourceAppUserModelId()
            .map(|h| h.to_string())
            .unwrap_or_default();
        let is_playing = session
            .GetPlaybackInfo()
            .and_then(|p| p.PlaybackStatus())
            .map(|st| st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
            .unwrap_or(false);
        let is_current = !current_id.is_empty() && id == current_id;
        candidates.push(SessionCandidate {
            id,
            is_playing,
            is_current,
        });
        sessions.push(session);
    }

    let idx = select_best_session_index(&candidates)?;
    sessions.into_iter().nth(idx)
}

fn execute_command(
    session: &GlobalSystemMediaTransportControlsSession,
    cmd: MediaCommand,
) {
    match cmd {
        MediaCommand::PlayPause => {
            if let Ok(op) = session.TryTogglePlayPauseAsync() {
                let _ = op.get();
            }
        }
        MediaCommand::Next => {
            if let Ok(op) = session.TrySkipNextAsync() {
                let _ = op.get();
            }
        }
        MediaCommand::Prev => {
            if let Ok(op) = session.TrySkipPreviousAsync() {
                let _ = op.get();
            }
        }
        MediaCommand::Seek(ms) => {
            let ticks = (ms as i64).saturating_mul(TICKS_PER_MS);
            if let Ok(op) = session.TryChangePlaybackPositionAsync(ticks) {
                let _ = op.get();
            }
        }
        MediaCommand::ToggleShuffle => {
            let current = session
                .GetPlaybackInfo()
                .ok()
                .and_then(|p| p.IsShuffleActive().ok())
                .and_then(|v| v.Value().ok())
                .unwrap_or(false);
            if let Ok(op) = session.TryChangeShuffleActiveAsync(!current) {
                let _ = op.get();
            }
        }
        MediaCommand::CycleRepeat => {
            let current = session
                .GetPlaybackInfo()
                .ok()
                .and_then(|p| p.AutoRepeatMode().ok())
                .and_then(|v| v.Value().ok())
                .unwrap_or(MediaPlaybackAutoRepeatMode::None);
            let next = match current {
                MediaPlaybackAutoRepeatMode::None => MediaPlaybackAutoRepeatMode::List,
                MediaPlaybackAutoRepeatMode::List => MediaPlaybackAutoRepeatMode::Track,
                _ => MediaPlaybackAutoRepeatMode::None,
            };
            if let Ok(op) = session.TryChangeAutoRepeatModeAsync(next) {
                let _ = op.get();
            }
        }
    }
}

pub fn spawn_smtc_watcher(event_tx: UnboundedSender<SmtcEvent>) -> Sender<SmtcSignal> {
    let (signal_tx, signal_rx): (Sender<SmtcSignal>, Receiver<SmtcSignal>) = mpsc::channel();
    let wake_tx = signal_tx.clone();

    std::thread::Builder::new()
        .name("lyre-smtc".to_string())
        .spawn(move || {
            // WinRT async .get() and TypedEventHandlers require MTA COM initialization on this worker thread.
            let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };

            let manager = loop {
                match GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
                    .and_then(|op| op.get())
                {
                    Ok(m) => break m,
                    Err(_) => {
                        std::thread::sleep(Duration::from_secs(2));
                    }
                }
            };

            let tx_a = wake_tx.clone();
            let _ = manager.SessionsChanged(&TypedEventHandler::new(move |_, _| {
                let _ = tx_a.send(SmtcSignal::Wake);
                Ok(())
            }));
            let tx_b = wake_tx.clone();
            let _ = manager.CurrentSessionChanged(&TypedEventHandler::new(move |_, _| {
                let _ = tx_b.send(SmtcSignal::Wake);
                Ok(())
            }));

            let mut attached_session_id = String::new();
            let mut cached_thumb_key = String::new();
            let mut cached_thumb: Option<String> = None;
            let mut was_active = false;

            loop {
                let session_opt = pick_active_session(&manager);

                if let Some(ref session) = session_opt {
                    let session_id = session
                        .SourceAppUserModelId()
                        .map(|h| h.to_string())
                        .unwrap_or_default();

                    if session_id != attached_session_id {
                        attach_session_handlers(session, &wake_tx);
                        attached_session_id = session_id.clone();
                    }

                    if let Ok(props) = session.TryGetMediaPropertiesAsync().and_then(|op| op.get()) {
                        let title = props.Title().map(|h| h.to_string()).unwrap_or_default();
                        let artist = props.Artist().map(|h| h.to_string()).unwrap_or_default();
                        let album = props.AlbumTitle().map(|h| h.to_string()).unwrap_or_default();

                        if !title.trim().is_empty() {
                            let playback = session.GetPlaybackInfo().ok();
                            let is_playing = playback
                                .as_ref()
                                .and_then(|p| p.PlaybackStatus().ok())
                                .map(|s| s == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
                                .unwrap_or(false);
                            let playback_rate = playback
                                .as_ref()
                                .and_then(|p| p.PlaybackRate().ok())
                                .and_then(|r| r.Value().ok())
                                .unwrap_or(1.0);
                            let shuffle_active = playback
                                .as_ref()
                                .and_then(|p| p.IsShuffleActive().ok())
                                .and_then(|v| v.Value().ok());
                            let repeat_mode = playback
                                .as_ref()
                                .and_then(|p| p.AutoRepeatMode().ok())
                                .and_then(|v| v.Value().ok())
                                .map(|m| match m {
                                    MediaPlaybackAutoRepeatMode::Track => RepeatMode::Track,
                                    MediaPlaybackAutoRepeatMode::List => RepeatMode::List,
                                    _ => RepeatMode::Off,
                                });
                            let controls = playback.as_ref().and_then(|p| p.Controls().ok());
                            let can_toggle_shuffle = controls
                                .as_ref()
                                .and_then(|c| c.IsShuffleEnabled().ok())
                                .unwrap_or(false);
                            let can_toggle_repeat = controls
                                .as_ref()
                                .and_then(|c| c.IsRepeatEnabled().ok())
                                .unwrap_or(false);

                            let timeline = session.GetTimelineProperties().ok();
                            let raw_pos_ms = timeline
                                .as_ref()
                                .and_then(|t| t.Position().ok())
                                .map(|ts| ts.Duration / TICKS_PER_MS)
                                .unwrap_or(0);
                            let end_ms = timeline
                                .as_ref()
                                .and_then(|t| t.EndTime().ok())
                                .map(|ts| (ts.Duration / TICKS_PER_MS).max(0) as u64)
                                .unwrap_or(0);
                            let start_ms = timeline
                                .as_ref()
                                .and_then(|t| t.StartTime().ok())
                                .map(|ts| (ts.Duration / TICKS_PER_MS).max(0) as u64)
                                .unwrap_or(0);
                            let duration_ms = end_ms.saturating_sub(start_ms);
                            let last_updated_ticks = timeline
                                .as_ref()
                                .and_then(|t| t.LastUpdatedTime().ok())
                                .map(|dt| dt.UniversalTime)
                                .unwrap_or(0);

                            let track_key = build_track_key(&title, &artist, duration_ms);
                            if track_key != cached_thumb_key {
                                cached_thumb = read_thumbnail_data_url(&props);
                                cached_thumb_key = track_key.clone();
                            }

                            let (position_ms, timeline_valid) = extrapolate_position_ms(
                                raw_pos_ms.saturating_sub(start_ms as i64),
                                last_updated_ticks,
                                now_filetime_ticks(),
                                playback_rate,
                                is_playing,
                                duration_ms,
                            );

                            let snapshot = SmtcSnapshot {
                                track: TrackInfo {
                                    track_key,
                                    title,
                                    artist,
                                    album,
                                    source_app: friendly_source_name(&session_id),
                                    duration_ms,
                                    thumbnail_data_url: cached_thumb.clone(),
                                },
                                position_ms,
                                playback_rate,
                                is_playing,
                                timeline_valid,
                                shuffle_active,
                                repeat_mode,
                                can_toggle_shuffle,
                                can_toggle_repeat,
                            };
                            was_active = true;
                            let _ = event_tx.send(SmtcEvent::Update(snapshot));
                        } else if was_active {
                            was_active = false;
                            let _ = event_tx.send(SmtcEvent::Cleared);
                        }
                    }
                } else {
                    attached_session_id.clear();
                    if was_active {
                        was_active = false;
                        cached_thumb_key.clear();
                        cached_thumb = None;
                        let _ = event_tx.send(SmtcEvent::Cleared);
                    }
                }

                // Wait for WinRT event, user command, or 500ms safety poll.
                match signal_rx.recv_timeout(Duration::from_millis(500)) {
                    Ok(sig) => {
                        let mut pending_cmds = Vec::new();
                        if let SmtcSignal::Command(c) = sig {
                            pending_cmds.push(c);
                        }
                        while let Ok(extra) = signal_rx.try_recv() {
                            if let SmtcSignal::Command(c) = extra {
                                pending_cmds.push(c);
                            }
                        }
                        if !pending_cmds.is_empty() {
                            if let Some(ref s) = pick_active_session(&manager) {
                                for cmd in pending_cmds {
                                    execute_command(s, cmd);
                                }
                            }
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        })
        .expect("failed to spawn SMTC watcher thread");

    signal_tx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_playing_session_over_paused_current() {
        let candidates = vec![
            SessionCandidate {
                id: "Spotify.exe".into(),
                is_playing: false,
                is_current: true,
            },
            SessionCandidate {
                id: "chrome.exe".into(),
                is_playing: true,
                is_current: false,
            },
        ];
        assert_eq!(select_best_session_index(&candidates), Some(1));
    }

    #[test]
    fn extrapolates_valid_timeline_and_guards_invalid_timestamps() {
        let base_ticks: i64 = 133_000_000_000_000_000;
        let two_sec_later = base_ticks + 2_000 * TICKS_PER_MS;

        let (pos, valid) = extrapolate_position_ms(10_000, base_ticks, two_sec_later, 1.0, true, 180_000);
        assert!(valid);
        assert_eq!(pos, 12_000);

        // Zero LastUpdatedTime falls back cleanly to raw position.
        let (pos_zero, valid_zero) =
            extrapolate_position_ms(10_000, 0, two_sec_later, 1.0, true, 180_000);
        assert!(!valid_zero);
        assert_eq!(pos_zero, 10_000);

        // Paused session never advances.
        let (pos_paused, valid_paused) =
            extrapolate_position_ms(10_000, base_ticks, two_sec_later, 1.0, false, 180_000);
        assert!(valid_paused);
        assert_eq!(pos_paused, 10_000);

        // Skew > 300s falls back cleanly instead of jumping hours ahead.
        let skewed = base_ticks + 400_000 * TICKS_PER_MS;
        let (pos_skew, valid_skew) =
            extrapolate_position_ms(10_000, base_ticks, skewed, 1.0, true, 180_000);
        assert!(!valid_skew);
        assert_eq!(pos_skew, 10_000);

        // Playback rate 1.5x advances 3000ms over 2000ms wall time.
        let (pos_fast, _) =
            extrapolate_position_ms(10_000, base_ticks, two_sec_later, 1.5, true, 180_000);
        assert_eq!(pos_fast, 13_000);
    }

    #[test]
    fn suppresses_small_jitter_and_snaps_on_seek() {
        assert!(!should_snap_anchor(20_000, 20_250, false, false));
        assert!(should_snap_anchor(20_000, 20_500, false, false));
        assert!(should_snap_anchor(20_000, 20_000, true, false));
        assert!(should_snap_anchor(20_000, 20_000, false, true));
    }
}
