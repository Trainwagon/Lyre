mod fullscreen;
mod hotkeys;
mod lrclib;
mod models;
mod smtc;
mod store;

use hotkeys::HotkeyAction;

use models::{
    AccentSource, AppSettings, CardMode, InitialState, LyricsPayload, LyricsStatus, OverlayBounds,
    OverlayStyle, PlaybackSync, TrackInfo,
};
use smtc::{should_snap_anchor, spawn_smtc_watcher, MediaCommand, SmtcEvent, SmtcSignal};
use std::path::PathBuf;
use std::sync::{mpsc::Sender, Arc};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State, WindowEvent,
    Wry,
};
use tokio::sync::Mutex;

struct PlaybackAnchor {
    position_ms: u64,
    anchored_at: Instant,
    rate: f64,
    is_playing: bool,
    emitted_at: Instant,
}

impl PlaybackAnchor {
    fn extrapolated_ms(&self) -> u64 {
        if !self.is_playing {
            return self.position_ms;
        }
        let elapsed = self.anchored_at.elapsed().as_secs_f64() * 1000.0;
        let rate = if self.rate > 0.0 && self.rate.is_finite() {
            self.rate
        } else {
            1.0
        };
        self.position_ms.saturating_add((elapsed * rate).round() as u64)
    }
}

struct RuntimeState {
    track: Option<TrackInfo>,
    playback: Option<PlaybackSync>,
    lyrics: LyricsPayload,
    settings: AppSettings,
    anchor: Option<PlaybackAnchor>,
    fetch_generation: u64,
    auto_hidden_by_fullscreen: bool,
    desktop_accent_hex: Option<String>,
    data_dir: PathBuf,
    http: reqwest::Client,
}

#[cfg(target_os = "windows")]
fn read_desktop_accent_hex() -> Option<String> {
    use windows::Win32::Foundation::BOOL;
    use windows::Win32::Graphics::Dwm::DwmGetColorizationColor;

    let mut color: u32 = 0;
    let mut opaque = BOOL(0);
    unsafe {
        if DwmGetColorizationColor(&mut color, &mut opaque).is_ok() {
            let r = (color >> 16) & 0xFF;
            let g = (color >> 8) & 0xFF;
            let b = color & 0xFF;
            return Some(format!("#{r:02X}{g:02X}{b:02X}"));
        }
    }
    None
}

#[cfg(not(target_os = "windows"))]
fn read_desktop_accent_hex() -> Option<String> {
    None
}

#[derive(Clone)]
struct TrayMenuItems {
    overlay_visible: CheckMenuItem<Wry>,
    overlay_locked: CheckMenuItem<Wry>,
    overlay_fullscreen_canvas: CheckMenuItem<Wry>,
    style_clean: CheckMenuItem<Wry>,
    style_kinetic: CheckMenuItem<Wry>,
    color_album: CheckMenuItem<Wry>,
    color_desktop: CheckMenuItem<Wry>,
    auto_hide_fullscreen: CheckMenuItem<Wry>,
}

#[derive(Clone)]
struct AppState {
    inner: Arc<Mutex<RuntimeState>>,
    smtc_tx: Arc<std::sync::Mutex<Sender<SmtcSignal>>>,
    tray_items: TrayMenuItems,
}

fn sync_tray_checkmarks(items: &TrayMenuItems, settings: &AppSettings) {
    let _ = items.overlay_visible.set_checked(settings.overlay_visible);
    let _ = items.overlay_locked.set_checked(settings.overlay_locked);
    let _ = items
        .overlay_fullscreen_canvas
        .set_checked(settings.overlay_fullscreen_canvas);
    let _ = items
        .style_clean
        .set_checked(settings.overlay_style == OverlayStyle::Clean);
    let _ = items
        .style_kinetic
        .set_checked(settings.overlay_style == OverlayStyle::Kinetic);
    let _ = items
        .color_album
        .set_checked(settings.accent_source == AccentSource::Album);
    let _ = items
        .color_desktop
        .set_checked(settings.accent_source == AccentSource::Desktop);
    let _ = items
        .auto_hide_fullscreen
        .set_checked(settings.auto_hide_fullscreen);
}

fn apply_card_mode_window(app: &AppHandle<Wry>, mode: CardMode, card_pinned: bool) {
    if let Some(card) = app.get_webview_window("card") {
        let (w, h, on_top) = match mode {
            CardMode::Full => (390.0, 600.0, card_pinned),
            CardMode::Mini => (316.0, 140.0, true),
            CardMode::Micro => (264.0, 72.0, true),
        };
        let _ = card.set_size(LogicalSize::new(w, h));
        let _ = card.set_always_on_top(on_top);
    }
}

fn apply_card_always_on_top(app: &AppHandle<Wry>, mode: CardMode, card_pinned: bool) {
    if let Some(card) = app.get_webview_window("card") {
        let on_top = mode != CardMode::Full || card_pinned;
        let _ = card.set_always_on_top(on_top);
    }
}

fn get_style_bounds(settings: &AppSettings, style: OverlayStyle) -> Option<OverlayBounds> {
    match style {
        OverlayStyle::Clean => settings.clean_bounds.or(settings.overlay_bounds),
        OverlayStyle::Kinetic => settings.kinetic_bounds.or(settings.overlay_bounds),
    }
}

fn set_style_bounds(settings: &mut AppSettings, style: OverlayStyle, bounds: OverlayBounds) {
    match style {
        OverlayStyle::Clean => settings.clean_bounds = Some(bounds),
        OverlayStyle::Kinetic => settings.kinetic_bounds = Some(bounds),
    }
    settings.overlay_bounds = Some(bounds);
}

fn capture_window_bounds(overlay: &tauri::WebviewWindow<Wry>) -> Option<OverlayBounds> {
    let (Ok(pos), Ok(size)) = (overlay.outer_position(), overlay.outer_size()) else {
        return None;
    };
    Some(OverlayBounds {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}

fn clamp_bounds_to_monitor(
    bounds: OverlayBounds,
    mon_pos: PhysicalPosition<i32>,
    mon_size: PhysicalSize<u32>,
) -> OverlayBounds {
    let max_w = mon_size.width.max(320);
    let max_h = mon_size.height.max(120);
    let width = bounds.width.clamp(320, max_w);
    let height = bounds.height.clamp(120, max_h);
    let min_x = mon_pos.x;
    let max_x = mon_pos.x + (mon_size.width as i32 - width as i32).max(0);
    let min_y = mon_pos.y;
    let max_y = mon_pos.y + (mon_size.height as i32 - height as i32).max(0);
    OverlayBounds {
        x: bounds.x.clamp(min_x, max_x),
        y: bounds.y.clamp(min_y, max_y),
        width,
        height,
    }
}

fn find_monitor_for_bounds(
    overlay: &tauri::WebviewWindow<Wry>,
    bounds: Option<OverlayBounds>,
) -> Option<tauri::Monitor> {
    if let (Some(b), Ok(monitors)) = (bounds, overlay.available_monitors()) {
        let cx = b.x + (b.width as i32 / 2);
        let cy = b.y + (b.height as i32 / 2);
        if let Some(m) = monitors.iter().find(|m| {
            let p = m.position();
            let s = m.size();
            cx >= p.x && cx < p.x + s.width as i32 && cy >= p.y && cy < p.y + s.height as i32
        }) {
            return Some(m.clone());
        }
    }
    overlay
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| overlay.primary_monitor().ok().flatten())
}

fn apply_clamped_box_bounds(
    overlay: &tauri::WebviewWindow<Wry>,
    bounds: OverlayBounds,
) -> OverlayBounds {
    let clamped = if let Some(mon) = find_monitor_for_bounds(overlay, Some(bounds)) {
        clamp_bounds_to_monitor(bounds, *mon.position(), *mon.size())
    } else {
        OverlayBounds {
            width: bounds.width.max(320),
            height: bounds.height.max(120),
            ..bounds
        }
    };
    let _ = overlay.set_size(PhysicalSize::new(clamped.width, clamped.height));
    let _ = overlay.set_position(PhysicalPosition::new(clamped.x, clamped.y));
    clamped
}

fn apply_overlay_geometry(
    overlay: &tauri::WebviewWindow<Wry>,
    settings: &mut AppSettings,
    prev_style: OverlayStyle,
    was_fullscreen_canvas: bool,
) {
    let style_changed = settings.overlay_style != prev_style;
    if settings.overlay_fullscreen_canvas {
        if !was_fullscreen_canvas {
            if let Some(bounds) = capture_window_bounds(overlay) {
                set_style_bounds(settings, prev_style, bounds);
            }
        }
        if let Some(mon) = find_monitor_for_bounds(overlay, None) {
            let _ = overlay.set_position(*mon.position());
            let _ = overlay.set_size(*mon.size());
        }
    } else if was_fullscreen_canvas || style_changed {
        if style_changed && !was_fullscreen_canvas {
            if let Some(bounds) = capture_window_bounds(overlay) {
                set_style_bounds(settings, prev_style, bounds);
            }
        }
        if let Some(bounds) = get_style_bounds(settings, settings.overlay_style) {
            let clamped = apply_clamped_box_bounds(overlay, bounds);
            set_style_bounds(settings, settings.overlay_style, clamped);
        } else if let Some(mon) = find_monitor_for_bounds(overlay, None) {
            let m_pos = mon.position();
            let m_size = mon.size();
            let w = 960u32.min(m_size.width);
            let h = 300u32.min(m_size.height);
            let x = m_pos.x + ((m_size.width as i32 - w as i32) / 2);
            let y = m_pos.y + ((m_size.height as i32 * 72) / 100) - (h as i32 / 2);
            let _ = overlay.set_size(PhysicalSize::new(w, h));
            let _ = overlay.set_position(PhysicalPosition::new(x, y));
        }
    } else if settings.overlay_locked {
        if let Some(bounds) = capture_window_bounds(overlay) {
            let clamped = apply_clamped_box_bounds(overlay, bounds);
            set_style_bounds(settings, settings.overlay_style, clamped);
        }
    }
}

fn apply_overlay_window_state(
    app: &AppHandle<Wry>,
    settings: &mut AppSettings,
    prev_style: OverlayStyle,
    was_fullscreen_canvas: bool,
    auto_hidden_by_fullscreen: bool,
) {
    if let Some(overlay) = app.get_webview_window("overlay") {
        // Fullscreen canvas is never draggable; keep it click-through so it never becomes an invisible desktop hitbox.
        let effective_locked = settings.overlay_locked || settings.overlay_fullscreen_canvas;
        let _ = overlay.set_ignore_cursor_events(effective_locked);
        apply_overlay_geometry(&overlay, settings, prev_style, was_fullscreen_canvas);

        let should_show = settings.overlay_visible && !auto_hidden_by_fullscreen;
        if should_show {
            let _ = overlay.show();
        } else {
            let _ = overlay.hide();
        }
    }
}

async fn commit_settings(app: &AppHandle<Wry>, state: &AppState, mutator: impl FnOnce(&mut AppSettings)) {
    let settings_snapshot = {
        let mut guard = state.inner.lock().await;
        let prev_style = guard.settings.overlay_style;
        let prev_fs_canvas = guard.settings.overlay_fullscreen_canvas;
        let prev_card_mode = guard.settings.card_mode;
        let prev_card_pinned = guard.settings.card_pinned;
        mutator(&mut guard.settings);
        let auto_hidden = guard.auto_hidden_by_fullscreen;
        apply_overlay_window_state(
            app,
            &mut guard.settings,
            prev_style,
            prev_fs_canvas,
            auto_hidden,
        );
        if guard.settings.card_mode != prev_card_mode {
            apply_card_mode_window(app, guard.settings.card_mode, guard.settings.card_pinned);
        } else if guard.settings.card_pinned != prev_card_pinned {
            apply_card_always_on_top(app, guard.settings.card_mode, guard.settings.card_pinned);
        }
        let _ = store::save_settings(&guard.data_dir, &guard.settings);
        guard.settings.clone()
    };
    sync_tray_checkmarks(&state.tray_items, &settings_snapshot);
    let _ = app.emit("settings-changed", &settings_snapshot);
}

#[tauri::command]
async fn get_initial_state(state: State<'_, AppState>) -> Result<InitialState, String> {
    let guard = state.inner.lock().await;
    let playback = guard.playback.as_ref().map(|pb| {
        let pos = guard
            .anchor
            .as_ref()
            .map(|a| a.extrapolated_ms())
            .unwrap_or(pb.position_ms);
        PlaybackSync {
            position_ms: if pb.duration_ms > 0 {
                pos.min(pb.duration_ms)
            } else {
                pos
            },
            ..pb.clone()
        }
    });
    Ok(InitialState {
        track: guard.track.clone(),
        playback,
        lyrics: guard.lyrics.clone(),
        settings: guard.settings.clone(),
        desktop_accent_hex: guard.desktop_accent_hex.clone(),
    })
}

fn send_smtc_command(state: &State<'_, AppState>, cmd: MediaCommand) {
    if let Ok(tx) = state.smtc_tx.lock() {
        let _ = tx.send(SmtcSignal::Command(cmd));
    }
}

#[tauri::command]
async fn media_play_pause(state: State<'_, AppState>) -> Result<(), String> {
    send_smtc_command(&state, MediaCommand::PlayPause);
    Ok(())
}

#[tauri::command]
async fn media_next(state: State<'_, AppState>) -> Result<(), String> {
    send_smtc_command(&state, MediaCommand::Next);
    Ok(())
}

#[tauri::command]
async fn media_prev(state: State<'_, AppState>) -> Result<(), String> {
    send_smtc_command(&state, MediaCommand::Prev);
    Ok(())
}

#[tauri::command]
async fn media_seek(position_ms: u64, state: State<'_, AppState>) -> Result<(), String> {
    send_smtc_command(&state, MediaCommand::Seek(position_ms));
    Ok(())
}

#[tauri::command]
async fn media_toggle_shuffle(state: State<'_, AppState>) -> Result<(), String> {
    send_smtc_command(&state, MediaCommand::ToggleShuffle);
    Ok(())
}

#[tauri::command]
async fn media_cycle_repeat(state: State<'_, AppState>) -> Result<(), String> {
    send_smtc_command(&state, MediaCommand::CycleRepeat);
    Ok(())
}

#[tauri::command]
async fn set_offset(
    offset_ms: i64,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (settings_snap, playback_snap) = {
        let mut guard = state.inner.lock().await;
        let Some(track_key) = guard.track.as_ref().map(|t| t.track_key.clone()) else {
            return Ok(());
        };
        let clamped = offset_ms.clamp(-30_000, 30_000);
        store::set_track_offset(&mut guard.settings, &track_key, clamped);
        let _ = store::save_settings(&guard.data_dir, &guard.settings);
        if let Some(ref mut pb) = guard.playback {
            pb.offset_ms = clamped;
        }
        (guard.settings.clone(), guard.playback.clone())
    };
    let _ = app.emit("settings-changed", &settings_snap);
    if let Some(pb) = playback_snap {
        let _ = app.emit("playback-sync", &pb);
    }
    Ok(())
}

async fn apply_offset_delta(app: &AppHandle<Wry>, state: &AppState, delta_ms: i64) {
    let (settings_snap, playback_snap) = {
        let mut guard = state.inner.lock().await;
        let Some(track_key) = guard.track.as_ref().map(|t| t.track_key.clone()) else {
            return;
        };
        let next = store::get_track_offset(&guard.settings, &track_key)
            .saturating_add(delta_ms)
            .clamp(-30_000, 30_000);
        store::set_track_offset(&mut guard.settings, &track_key, next);
        let _ = store::save_settings(&guard.data_dir, &guard.settings);
        if let Some(ref mut pb) = guard.playback {
            pb.offset_ms = next;
        }
        (guard.settings.clone(), guard.playback.clone())
    };
    let _ = app.emit("settings-changed", &settings_snap);
    if let Some(pb) = playback_snap {
        let _ = app.emit("playback-sync", &pb);
    }
}

#[tauri::command]
async fn adjust_offset(
    delta_ms: i64,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    apply_offset_delta(&app, &state, delta_ms).await;
    Ok(())
}

#[tauri::command]
async fn reset_offset(app: AppHandle<Wry>, state: State<'_, AppState>) -> Result<(), String> {
    let (settings_snap, playback_snap) = {
        let mut guard = state.inner.lock().await;
        let Some(track_key) = guard.track.as_ref().map(|t| t.track_key.clone()) else {
            return Ok(());
        };
        store::set_track_offset(&mut guard.settings, &track_key, 0);
        let _ = store::save_settings(&guard.data_dir, &guard.settings);
        if let Some(ref mut pb) = guard.playback {
            pb.offset_ms = 0;
        }
        (guard.settings.clone(), guard.playback.clone())
    };
    let _ = app.emit("settings-changed", &settings_snap);
    if let Some(pb) = playback_snap {
        let _ = app.emit("playback-sync", &pb);
    }
    Ok(())
}

#[tauri::command]
async fn retry_lyrics(app: AppHandle<Wry>, state: State<'_, AppState>) -> Result<(), String> {
    let (track, generation, data_dir, http) = {
        let mut guard = state.inner.lock().await;
        let Some(track) = guard.track.clone() else {
            return Ok(());
        };
        guard.fetch_generation += 1;
        let loading = LyricsPayload {
            track_key: track.track_key.clone(),
            status: LyricsStatus::Loading,
            lines: Vec::new(),
            plain_lyrics: None,
            error_message: None,
        };
        guard.lyrics = loading.clone();
        let _ = app.emit("lyrics-loaded", &loading);
        (
            track,
            guard.fetch_generation,
            guard.data_dir.clone(),
            guard.http.clone(),
        )
    };

    let shared = state.inner.clone();
    tauri::async_runtime::spawn(async move {
        let payload = lrclib::fetch_lyrics(&http, &data_dir, &track, true).await;
        let mut guard = shared.lock().await;
        if guard.fetch_generation == generation {
            guard.lyrics = payload.clone();
            let _ = app.emit("lyrics-loaded", &payload);
        }
    });
    Ok(())
}

#[tauri::command]
async fn set_overlay_locked(
    locked: bool,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    commit_settings(&app, &state, |s| s.overlay_locked = locked).await;
    Ok(())
}

#[tauri::command]
async fn set_overlay_style(
    style: OverlayStyle,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    commit_settings(&app, &state, |s| s.overlay_style = style).await;
    Ok(())
}

#[tauri::command]
async fn set_accent_source(
    source: AccentSource,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    commit_settings(&app, &state, |s| s.accent_source = source).await;
    Ok(())
}

#[tauri::command]
async fn set_overlay_visible(
    visible: bool,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    commit_settings(&app, &state, |s| s.overlay_visible = visible).await;
    Ok(())
}

#[tauri::command]
async fn set_overlay_fullscreen_canvas(
    enabled: bool,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    commit_settings(&app, &state, |s| s.overlay_fullscreen_canvas = enabled).await;
    Ok(())
}

#[tauri::command]
async fn move_overlay_next_monitor(
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let Some(overlay) = app.get_webview_window("overlay") else {
        return Ok(());
    };
    let Ok(monitors) = overlay.available_monitors() else {
        return Ok(());
    };
    if monitors.len() < 2 {
        return Ok(());
    }
    let current_pos = overlay
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| *m.position());
    let cur_idx = current_pos
        .and_then(|cp| monitors.iter().position(|m| *m.position() == cp))
        .unwrap_or(0);
    let next_mon = &monitors[(cur_idx + 1) % monitors.len()];
    let m_pos = next_mon.position();
    let m_size = next_mon.size();

    let settings_snapshot = {
        let mut guard = state.inner.lock().await;
        if guard.settings.overlay_fullscreen_canvas {
            let _ = overlay.set_position(*m_pos);
            let _ = overlay.set_size(*m_size);
        } else {
            let win_size = overlay
                .outer_size()
                .unwrap_or_else(|_| PhysicalSize::new(960, 300));
            let x = m_pos.x + ((m_size.width as i32 - win_size.width as i32) / 2);
            let y = m_pos.y + ((m_size.height as i32 * 72) / 100) - (win_size.height as i32 / 2);
            let _ = overlay.set_position(PhysicalPosition::new(x, y));
            let style = guard.settings.overlay_style;
            set_style_bounds(
                &mut guard.settings,
                style,
                OverlayBounds {
                    x,
                    y,
                    width: win_size.width,
                    height: win_size.height,
                },
            );
        }
        let _ = store::save_settings(&guard.data_dir, &guard.settings);
        guard.settings.clone()
    };
    let _ = app.emit("settings-changed", &settings_snapshot);
    Ok(())
}

#[tauri::command]
async fn set_card_mode(
    mode: CardMode,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    commit_settings(&app, &state, |s| s.card_mode = mode).await;
    Ok(())
}

#[tauri::command]
async fn set_card_pinned(
    pinned: bool,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    commit_settings(&app, &state, |s| s.card_pinned = pinned).await;
    Ok(())
}

#[tauri::command]
async fn set_auto_hide_fullscreen(
    enabled: bool,
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    commit_settings(&app, &state, |s| s.auto_hide_fullscreen = enabled).await;
    Ok(())
}

#[tauri::command]
async fn hide_card(app: AppHandle<Wry>) -> Result<(), String> {
    if let Some(card) = app.get_webview_window("card") {
        let _ = card.hide();
    }
    Ok(())
}

#[tauri::command]
async fn toggle_card(app: AppHandle<Wry>) -> Result<(), String> {
    if let Some(card) = app.get_webview_window("card") {
        if card.is_visible().unwrap_or(false) {
            let _ = card.hide();
        } else {
            let _ = card.show();
            let _ = card.set_focus();
        }
    }
    Ok(())
}

fn position_overlay_on_startup(app: &AppHandle<Wry>, settings: &mut AppSettings) {
    let Some(overlay) = app.get_webview_window("overlay") else {
        return;
    };
    if settings.overlay_fullscreen_canvas {
        if let Some(mon) = find_monitor_for_bounds(&overlay, None) {
            let _ = overlay.set_position(*mon.position());
            let _ = overlay.set_size(*mon.size());
        }
    } else if let Some(bounds) = get_style_bounds(settings, settings.overlay_style) {
        let clamped = apply_clamped_box_bounds(&overlay, bounds);
        set_style_bounds(settings, settings.overlay_style, clamped);
    } else if let Ok(Some(monitor)) = overlay.primary_monitor() {
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let win_size = overlay
            .outer_size()
            .unwrap_or_else(|_| PhysicalSize::new(960, 300));
        let x = m_pos.x + ((m_size.width as i32 - win_size.width as i32) / 2);
        let y = m_pos.y + ((m_size.height as i32 * 72) / 100) - (win_size.height as i32 / 2);
        let _ = overlay.set_position(PhysicalPosition::new(x, y));
    }
    let effective_locked = settings.overlay_locked || settings.overlay_fullscreen_canvas;
    let _ = overlay.set_ignore_cursor_events(effective_locked);
    if settings.overlay_visible {
        let _ = overlay.show();
    } else {
        let _ = overlay.hide();
    }
}

fn spawn_smtc_consumer(
    app: AppHandle<Wry>,
    shared: Arc<Mutex<RuntimeState>>,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<SmtcEvent>,
) {
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                SmtcEvent::Cleared => {
                    let should_emit = {
                        let mut guard = shared.lock().await;
                        if guard.track.is_none() {
                            false
                        } else {
                            guard.fetch_generation += 1;
                            guard.track = None;
                            guard.playback = None;
                            guard.anchor = None;
                            guard.lyrics = LyricsPayload::default();
                            true
                        }
                    };
                    if should_emit {
                        let _ = app.emit("track-changed", Option::<TrackInfo>::None);
                        let _ = app.emit("playback-sync", Option::<PlaybackSync>::None);
                        let _ = app.emit("lyrics-loaded", &LyricsPayload::default());
                    }
                }
                SmtcEvent::Update(snap) => {
                    let mut fetch_job: Option<(TrackInfo, u64, PathBuf, reqwest::Client)> = None;
                    let mut emit_track: Option<TrackInfo> = None;
                    let mut emit_loading: Option<LyricsPayload> = None;
                    let mut emit_pb: Option<PlaybackSync> = None;

                    {
                        let mut guard = shared.lock().await;
                        let prev_key = guard
                            .track
                            .as_ref()
                            .map(|t| t.track_key.as_str())
                            .unwrap_or("");
                        let track_changed = prev_key != snap.track.track_key;

                        if track_changed {
                            guard.fetch_generation += 1;
                            let gen = guard.fetch_generation;
                            guard.track = Some(snap.track.clone());
                            let loading = LyricsPayload {
                                track_key: snap.track.track_key.clone(),
                                status: LyricsStatus::Loading,
                                lines: Vec::new(),
                                plain_lyrics: None,
                                error_message: None,
                            };
                            guard.lyrics = loading.clone();
                            emit_track = Some(snap.track.clone());
                            emit_loading = Some(loading);
                            fetch_job = Some((
                                snap.track.clone(),
                                gen,
                                guard.data_dir.clone(),
                                guard.http.clone(),
                            ));
                        }

                        let (extrapolated, prev_playing) = match guard.anchor.as_ref() {
                            Some(a) => (a.extrapolated_ms(), a.is_playing),
                            None => (snap.position_ms, !snap.is_playing),
                        };
                        let playing_changed = prev_playing != snap.is_playing;
                        let heartbeat_due = guard
                            .anchor
                            .as_ref()
                            .map(|a| snap.is_playing && a.emitted_at.elapsed() >= Duration::from_secs(2))
                            .unwrap_or(true);

                        let controls_changed = guard.playback.as_ref().is_none_or(|pb| {
                            pb.shuffle_active != snap.shuffle_active
                                || pb.repeat_mode != snap.repeat_mode
                                || pb.can_toggle_shuffle != snap.can_toggle_shuffle
                                || pb.can_toggle_repeat != snap.can_toggle_repeat
                        });

                        let snap_needed = should_snap_anchor(
                            extrapolated,
                            snap.position_ms,
                            playing_changed,
                            track_changed,
                        );

                        if snap_needed || heartbeat_due || controls_changed {
                            let chosen_pos = if snap_needed || !snap.timeline_valid {
                                snap.position_ms
                            } else {
                                extrapolated
                            };
                            let offset_ms =
                                store::get_track_offset(&guard.settings, &snap.track.track_key);
                            let pb = PlaybackSync {
                                track_key: snap.track.track_key.clone(),
                                position_ms: chosen_pos,
                                duration_ms: snap.track.duration_ms,
                                playback_rate: snap.playback_rate,
                                is_playing: snap.is_playing,
                                offset_ms,
                                shuffle_active: snap.shuffle_active,
                                repeat_mode: snap.repeat_mode,
                                can_toggle_shuffle: snap.can_toggle_shuffle,
                                can_toggle_repeat: snap.can_toggle_repeat,
                            };
                            let now = Instant::now();
                            guard.anchor = Some(PlaybackAnchor {
                                position_ms: chosen_pos,
                                anchored_at: now,
                                rate: snap.playback_rate,
                                is_playing: snap.is_playing,
                                emitted_at: now,
                            });
                            guard.playback = Some(pb.clone());
                            emit_pb = Some(pb);
                        }
                    }

                    if let Some(track) = emit_track {
                        let _ = app.emit("track-changed", &track);
                    }
                    if let Some(loading) = emit_loading {
                        let _ = app.emit("lyrics-loaded", &loading);
                    }
                    if let Some(pb) = emit_pb {
                        let _ = app.emit("playback-sync", &pb);
                    }

                    if let Some((track, generation, data_dir, http)) = fetch_job {
                        let app_clone = app.clone();
                        let shared_clone = shared.clone();
                        tauri::async_runtime::spawn(async move {
                            let payload = lrclib::fetch_lyrics(&http, &data_dir, &track, false).await;
                            let mut guard = shared_clone.lock().await;
                            if guard.fetch_generation == generation {
                                guard.lyrics = payload.clone();
                                let _ = app_clone.emit("lyrics-loaded", &payload);
                            }
                        });
                    }
                }
            }
        }
    });
}

fn spawn_fullscreen_watcher(app: AppHandle<Wry>, shared: Arc<Mutex<RuntimeState>>) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        loop {
            interval.tick().await;
            let mut own_hwnds = Vec::new();
            let mut overlay_hwnd = None;
            for label in ["overlay", "card"] {
                if let Some(win) = app.get_webview_window(label) {
                    if let Ok(hwnd) = win.hwnd() {
                        let raw = hwnd.0 as isize;
                        own_hwnds.push(raw);
                        if label == "overlay" {
                            overlay_hwnd = Some(raw);
                        }
                    }
                }
            }

            let is_fs = fullscreen::is_foreground_fullscreen(&own_hwnds, overlay_hwnd);
            let live_accent = read_desktop_accent_hex();
            let mut emit_accent: Option<Option<String>> = None;
            {
                let mut guard = shared.lock().await;
                let want_hidden = guard.settings.auto_hide_fullscreen && is_fs;
                if want_hidden != guard.auto_hidden_by_fullscreen {
                    guard.auto_hidden_by_fullscreen = want_hidden;
                    if let Some(overlay) = app.get_webview_window("overlay") {
                        if guard.settings.overlay_visible && !want_hidden {
                            let _ = overlay.show();
                        } else {
                            let _ = overlay.hide();
                        }
                    }
                }
                if live_accent != guard.desktop_accent_hex {
                    guard.desktop_accent_hex = live_accent.clone();
                    emit_accent = Some(live_accent);
                }
            }
            if let Some(hex) = emit_accent {
                let _ = app.emit("desktop-accent-changed", &hex);
            }
        }
    });
}

#[cfg(target_os = "windows")]
struct SingleInstanceGuard(windows::Win32::Foundation::HANDLE);

#[cfg(target_os = "windows")]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(target_os = "windows")]
fn acquire_single_instance_lock() -> Option<SingleInstanceGuard> {
    use windows::core::w;
    use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError};
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
    };

    unsafe {
        let handle = CreateMutexW(None, false, w!("Local\\LyreSingleInstanceMutex")).ok()?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = windows::Win32::Foundation::CloseHandle(handle);
            if let Ok(existing) = FindWindowW(None, w!("Lyre")) {
                if !existing.0.is_null() {
                    let _ = ShowWindow(existing, SW_SHOW);
                    let _ = ShowWindow(existing, SW_RESTORE);
                    let _ = SetForegroundWindow(existing);
                }
            }
            return None;
        }
        Some(SingleInstanceGuard(handle))
    }
}

#[cfg(not(target_os = "windows"))]
fn acquire_single_instance_lock() -> Option<()> {
    Some(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let Some(_instance_guard) = acquire_single_instance_lock() else {
        return;
    };
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = handle
                .path()
                .data_dir()
                .or_else(|_| handle.path().app_data_dir())
                .unwrap_or_else(|_| PathBuf::from("."))
                .join("Lyre");
            let mut settings = store::load_settings(&data_dir);

            position_overlay_on_startup(&handle, &mut settings);
            apply_card_mode_window(&handle, settings.card_mode, settings.card_pinned);

            let item_card = MenuItemBuilder::with_id("toggle_card", "Show / Hide Player Card")
                .build(app)?;
            let item_overlay =
                CheckMenuItemBuilder::with_id("toggle_overlay", "Show Screen Lyrics (Ctrl+Alt+H)")
                    .checked(settings.overlay_visible)
                    .build(app)?;
            let item_lock =
                CheckMenuItemBuilder::with_id("toggle_lock", "Lock Overlay Position (Ctrl+Alt+L)")
                    .checked(settings.overlay_locked)
                    .build(app)?;
            let item_fs_canvas =
                CheckMenuItemBuilder::with_id("toggle_fs_canvas", "Full Monitor Canvas")
                    .checked(settings.overlay_fullscreen_canvas)
                    .build(app)?;
            let item_next_mon =
                MenuItemBuilder::with_id("next_monitor", "Move Overlay to Next Monitor")
                    .build(app)?;
            let item_clean = CheckMenuItemBuilder::with_id("style_clean", "Style: Clean")
                .checked(settings.overlay_style == OverlayStyle::Clean)
                .build(app)?;
            let item_kinetic = CheckMenuItemBuilder::with_id(
                "style_kinetic",
                "Style: Kinetic Aesthetic (Ctrl+Alt+K)",
            )
            .checked(settings.overlay_style == OverlayStyle::Kinetic)
            .build(app)?;
            let item_color_album =
                CheckMenuItemBuilder::with_id("color_album", "Color: Album Art")
                    .checked(settings.accent_source == AccentSource::Album)
                    .build(app)?;
            let item_color_desktop =
                CheckMenuItemBuilder::with_id("color_desktop", "Color: Desktop Theme")
                    .checked(settings.accent_source == AccentSource::Desktop)
                    .build(app)?;
            let item_fs =
                CheckMenuItemBuilder::with_id("toggle_fullscreen", "Auto-Hide in Fullscreen")
                    .checked(settings.auto_hide_fullscreen)
                    .build(app)?;
            let item_lrc_dir =
                MenuItemBuilder::with_id("open_lyrics_dir", "Open Local Lyrics Folder")
                    .build(app)?;
            let item_quit = MenuItemBuilder::with_id("quit", "Quit Lyre").build(app)?;

            let tray_menu = MenuBuilder::new(app)
                .item(&item_card)
                .separator()
                .item(&item_overlay)
                .item(&item_lock)
                .item(&item_fs_canvas)
                .item(&item_next_mon)
                .separator()
                .item(&item_clean)
                .item(&item_kinetic)
                .separator()
                .item(&item_color_album)
                .item(&item_color_desktop)
                .separator()
                .item(&item_fs)
                .item(&item_lrc_dir)
                .separator()
                .item(&item_quit)
                .build()?;

            let tray_items = TrayMenuItems {
                overlay_visible: item_overlay,
                overlay_locked: item_lock,
                overlay_fullscreen_canvas: item_fs_canvas,
                style_clean: item_clean,
                style_kinetic: item_kinetic,
                color_album: item_color_album,
                color_desktop: item_color_desktop,
                auto_hide_fullscreen: item_fs,
            };

            let (ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
            let smtc_tx = spawn_smtc_watcher(ev_tx);

            let http = reqwest::Client::builder()
                .timeout(Duration::from_secs(8))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new());

            let shared = Arc::new(Mutex::new(RuntimeState {
                track: None,
                playback: None,
                lyrics: LyricsPayload::default(),
                settings,
                anchor: None,
                fetch_generation: 0,
                auto_hidden_by_fullscreen: false,
                desktop_accent_hex: read_desktop_accent_hex(),
                data_dir,
                http,
            }));

            let app_state = AppState {
                inner: shared.clone(),
                smtc_tx: Arc::new(std::sync::Mutex::new(smtc_tx)),
                tray_items: tray_items.clone(),
            };
            app.manage(app_state);

            let mut tray_builder = TrayIconBuilder::with_id("lyre-tray")
                .tooltip("Lyre")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(card) = app.get_webview_window("card") {
                            if card.is_visible().unwrap_or(false) {
                                let _ = card.hide();
                            } else {
                                let _ = card.show();
                                let _ = card.set_focus();
                            }
                        }
                    }
                })
                .on_menu_event(|app, event| {
                    let id = event.id().as_ref().to_string();
                    if id == "quit" {
                        app.exit(0);
                        return;
                    }
                    if id == "toggle_card" {
                        if let Some(card) = app.get_webview_window("card") {
                            if card.is_visible().unwrap_or(false) {
                                let _ = card.hide();
                            } else {
                                let _ = card.show();
                                let _ = card.set_focus();
                            }
                        }
                        return;
                    }
                    let app_h = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let st = app_h.state::<AppState>();
                        match id.as_str() {
                            "toggle_overlay" => {
                                commit_settings(&app_h, &st, |s| {
                                    s.overlay_visible = !s.overlay_visible;
                                })
                                .await;
                            }
                            "toggle_lock" => {
                                commit_settings(&app_h, &st, |s| {
                                    s.overlay_locked = !s.overlay_locked;
                                })
                                .await;
                            }
                            "toggle_fs_canvas" => {
                                commit_settings(&app_h, &st, |s| {
                                    s.overlay_fullscreen_canvas = !s.overlay_fullscreen_canvas;
                                })
                                .await;
                            }
                            "next_monitor" => {
                                let _ = move_overlay_next_monitor(app_h.clone(), st).await;
                            }
                            "style_clean" => {
                                commit_settings(&app_h, &st, |s| {
                                    s.overlay_style = OverlayStyle::Clean;
                                })
                                .await;
                            }
                            "style_kinetic" => {
                                commit_settings(&app_h, &st, |s| {
                                    s.overlay_style = OverlayStyle::Kinetic;
                                })
                                .await;
                            }
                            "color_album" => {
                                commit_settings(&app_h, &st, |s| {
                                    s.accent_source = AccentSource::Album;
                                })
                                .await;
                            }
                            "color_desktop" => {
                                commit_settings(&app_h, &st, |s| {
                                    s.accent_source = AccentSource::Desktop;
                                })
                                .await;
                            }
                            "toggle_fullscreen" => {
                                commit_settings(&app_h, &st, |s| {
                                    s.auto_hide_fullscreen = !s.auto_hide_fullscreen;
                                })
                                .await;
                            }
                            "open_lyrics_dir" => {
                                let dir = {
                                    let guard = st.inner.lock().await;
                                    lrclib::local_lyrics_dir(&guard.data_dir)
                                };
                                let _ = std::fs::create_dir_all(&dir);
                                #[cfg(target_os = "windows")]
                                {
                                    let _ = std::process::Command::new("explorer").arg(&dir).spawn();
                                }
                            }
                            _ => {}
                        }
                    });
                });

            let tray_icon = tauri::include_image!("icons/32x32.png");
            tray_builder = tray_builder.icon(tray_icon);
            let tray = tray_builder.build(app)?;
            let tray_ok = tray.set_tooltip(Some("Lyre")).is_ok();
            let card_vis = if let Some(card) = app.get_webview_window("card") {
                let _ = card.center();
                let _ = card.show();
                let _ = card.set_focus();
                card.is_visible().ok()
            } else {
                None
            };
            eprintln!("[lyre] ready (tray_ok={tray_ok}, card_visible={card_vis:?})");

            spawn_smtc_consumer(handle.clone(), shared.clone(), ev_rx);
            spawn_fullscreen_watcher(handle.clone(), shared);

            let (hk_tx, mut hk_rx) = tokio::sync::mpsc::unbounded_channel();
            hotkeys::spawn_global_hotkeys(hk_tx);
            tauri::async_runtime::spawn(async move {
                while let Some(action) = hk_rx.recv().await {
                    let st = handle.state::<AppState>();
                    match action {
                        HotkeyAction::ToggleOverlayVisible => {
                            commit_settings(&handle, &st, |s| {
                                s.overlay_visible = !s.overlay_visible;
                            })
                            .await;
                        }
                        HotkeyAction::ToggleOverlayLocked => {
                            commit_settings(&handle, &st, |s| {
                                s.overlay_locked = !s.overlay_locked;
                            })
                            .await;
                        }
                        HotkeyAction::ToggleOverlayStyle => {
                            commit_settings(&handle, &st, |s| {
                                s.overlay_style = match s.overlay_style {
                                    OverlayStyle::Clean => OverlayStyle::Kinetic,
                                    OverlayStyle::Kinetic => OverlayStyle::Clean,
                                };
                            })
                            .await;
                        }
                        HotkeyAction::OffsetMinus100 => {
                            apply_offset_delta(&handle, &st, -100).await;
                        }
                        HotkeyAction::OffsetPlus100 => {
                            apply_offset_delta(&handle, &st, 100).await;
                        }
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "card" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            } else if window.label() == "overlay" {
                if let WindowEvent::Moved(_) | WindowEvent::Resized(_) = event {
                    if let Some(overlay) = window.app_handle().get_webview_window("overlay") {
                        if let Ok(monitors) = overlay.available_monitors() {
                            if let Some(bounds) = capture_window_bounds(&overlay) {
                                let bar_visible = monitors.iter().any(|m| {
                                    let p = m.position();
                                    let s = m.size();
                                    let right = bounds.x + bounds.width as i32;
                                    let bar_y = bounds.y + 24;
                                    right >= p.x + 80
                                        && bounds.x <= p.x + s.width as i32 - 80
                                        && bounds.y >= p.y
                                        && bar_y <= p.y + s.height as i32 - 20
                                });
                                if !bar_visible {
                                    let _ = apply_clamped_box_bounds(&overlay, bounds);
                                }
                            }
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_initial_state,
            media_play_pause,
            media_next,
            media_prev,
            media_seek,
            media_toggle_shuffle,
            media_cycle_repeat,
            adjust_offset,
            set_offset,
            reset_offset,
            retry_lyrics,
            set_overlay_locked,
            set_overlay_style,
            set_accent_source,
            set_overlay_visible,
            set_overlay_fullscreen_canvas,
            move_overlay_next_monitor,
            set_card_mode,
            set_card_pinned,
            set_auto_hide_fullscreen,
            hide_card,
            toggle_card,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lyre");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_oversized_and_offscreen_overlay_bounds_into_monitor() {
        let mon_pos = PhysicalPosition::new(-1920, 0);
        let mon_size = PhysicalSize::new(1280, 800);
        let broken = OverlayBounds {
            x: -1893,
            y: 232,
            width: 1191,
            height: 1164,
        };
        let clamped = clamp_bounds_to_monitor(broken, mon_pos, mon_size);
        assert_eq!(clamped.width, 1191);
        assert_eq!(clamped.height, 800);
        assert_eq!(clamped.x, -1893);
        assert_eq!(clamped.y, 0);

        let escaped = OverlayBounds {
            x: -2400,
            y: -300,
            width: 600,
            height: 240,
        };
        let pulled = clamp_bounds_to_monitor(escaped, mon_pos, mon_size);
        assert_eq!(pulled.x, -1920);
        assert_eq!(pulled.y, 0);
    }
}
