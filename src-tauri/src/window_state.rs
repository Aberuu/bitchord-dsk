use core_auth::window_state::{
    merge_captured_state, resolve_startup_flags, validate_and_clamp_bounds, MonitorBounds,
    DEFAULT_RESTORE_HEIGHT, DEFAULT_RESTORE_WIDTH, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH,
};
use core_auth::{DesktopPrefs, WindowStatePrefs};
use std::sync::atomic::Ordering;
use tauri::{Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow};

fn collect_monitors(window: &WebviewWindow) -> Vec<MonitorBounds> {
    window
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let pos = m.position();
            let size = m.size();
            MonitorBounds {
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
            }
        })
        .collect()
}

fn fallback_restore_bounds(window: &WebviewWindow) -> (i32, i32, u32, u32) {
    let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
    let w = (DEFAULT_RESTORE_WIDTH as f64 * scale).round() as u32;
    let h = (DEFAULT_RESTORE_HEIGHT as f64 * scale).round() as u32;
    if let Ok(Some(m)) = window.current_monitor() {
        let pos = m.position();
        let size = m.size();
        let rw = w.min(size.width.max(1));
        let rh = h.min(size.height.max(1));
        let x = pos.x + ((size.width.saturating_sub(rw)) / 2) as i32;
        let y = pos.y + ((size.height.saturating_sub(rh)) / 2) as i32;
        return (x, y, rw, rh);
    }
    (80, 60, w, h)
}

pub fn restore_main_window(window: &WebviewWindow, prefs: &DesktopPrefs) {
    let monitors = collect_monitors(window);
    let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
    let min_w = (MIN_WINDOW_WIDTH as f64 * scale).round() as u32;
    let min_h = (MIN_WINDOW_HEIGHT as f64 * scale).round() as u32;

    if let Some(ref saved) = prefs.window_state {
        let placement = validate_and_clamp_bounds(saved, &monitors, min_w, min_h);
        let _ = window.set_size(Size::Physical(PhysicalSize::new(
            placement.width,
            placement.height,
        )));
        if let Some((x, y)) = placement.position {
            let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
        } else {
            let _ = window.center();
        }
    }

    let (want_fullscreen, want_maximized) =
        resolve_startup_flags(prefs.window_startup_mode, prefs.window_state.as_ref());

    let _ = window.show();
    if want_fullscreen {
        let _ = window.set_fullscreen(true);
    } else if want_maximized {
        let _ = window.maximize();
    }
    let _ = window.set_focus();
}

pub fn capture_main_window_state(
    window: &WebviewWindow,
    state: &crate::AppState,
) -> Option<WindowStatePrefs> {
    let visible = window.is_visible().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    let fullscreen = window.is_fullscreen().unwrap_or(false);

    let normal_bounds = if visible && !minimized && !maximized && !fullscreen {
        match (window.outer_position(), window.inner_size()) {
            (Ok(pos), Ok(size)) => Some((pos.x, pos.y, size.width, size.height)),
            _ => None,
        }
    } else {
        None
    };

    let fallback = fallback_restore_bounds(window);
    let mut prefs = state.prefs.lock();
    let merged = merge_captured_state(
        prefs.window_state.as_ref(),
        visible,
        minimized,
        maximized,
        fullscreen,
        normal_bounds,
        fallback,
    )?;

    if prefs.window_state.as_ref() != Some(&merged) {
        prefs.window_state = Some(merged.clone());
        return Some(merged);
    }
    None
}

pub fn schedule_debounced_save(window: &WebviewWindow, state: &crate::AppState) {
    if !state.window_state_ready.load(Ordering::Acquire) {
        return;
    }
    if capture_main_window_state(window, state).is_none() {
        return;
    }
    let seq = state.window_save_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let seq_ref = std::sync::Arc::clone(&state.window_save_seq);
    let handle = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        if seq_ref.load(Ordering::Acquire) != seq {
            return;
        }
        if let Some(app_state) = handle.try_state::<crate::AppState>() {
            let snapshot = app_state.prefs.lock().clone();
            let _ = snapshot.save_to(&app_state.prefs_path);
        }
    });
}

pub fn capture_and_flush_now(window: &WebviewWindow, state: &crate::AppState) {
    let _ = capture_main_window_state(window, state);
    // Cancel pending debounced writes so stale snapshots cannot race shutdown.
    state.window_save_seq.fetch_add(1, Ordering::AcqRel);
    let snapshot = state.prefs.lock().clone();
    let _ = snapshot.save_to(&state.prefs_path);
}
