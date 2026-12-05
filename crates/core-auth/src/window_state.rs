use crate::prefs::{WindowStartupMode, WindowStatePrefs};

pub const MIN_WINDOW_WIDTH: u32 = 900;
pub const MIN_WINDOW_HEIGHT: u32 = 620;
pub const DEFAULT_RESTORE_WIDTH: u32 = 1280;
pub const DEFAULT_RESTORE_HEIGHT: u32 = 820;
const MIN_VISIBLE_OVERLAP_W: i64 = 100;
const MIN_VISIBLE_OVERLAP_H: i64 = 60;
// Windows uses (-32000, -32000) as sentinel coordinates for minimized windows.
const MINIMIZED_SENTINEL_COORD: i32 = -20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPlacement {
    pub width: u32,
    pub height: u32,
    pub position: Option<(i32, i32)>,
}

pub fn validate_and_clamp_bounds(
    saved: &WindowStatePrefs,
    monitors: &[MonitorBounds],
    min_width: u32,
    min_height: u32,
) -> ValidatedPlacement {
    let raw_w = saved.width.max(min_width.min(DEFAULT_RESTORE_WIDTH));
    let raw_h = saved.height.max(min_height.min(DEFAULT_RESTORE_HEIGHT));

    if monitors.is_empty() {
        return ValidatedPlacement {
            width: raw_w.max(min_width),
            height: raw_h.max(min_height),
            position: (saved.x > MINIMIZED_SENTINEL_COORD && saved.y > MINIMIZED_SENTINEL_COORD)
                .then_some((saved.x, saved.y)),
        };
    }

    let valid_coords = saved.x > MINIMIZED_SENTINEL_COORD && saved.y > MINIMIZED_SENTINEL_COORD;
    let best_monitor = if valid_coords {
        let win_left = i64::from(saved.x);
        let win_top = i64::from(saved.y);
        let win_right = win_left + i64::from(raw_w);
        let win_bottom = win_top + i64::from(raw_h);

        monitors
            .iter()
            .filter_map(|m| {
                let m_left = i64::from(m.x);
                let m_top = i64::from(m.y);
                let m_right = m_left + i64::from(m.width);
                let m_bottom = m_top + i64::from(m.height);

                let overlap_w = (win_right.min(m_right) - win_left.max(m_left)).max(0);
                let overlap_h = (win_bottom.min(m_bottom) - win_top.max(m_top)).max(0);
                if overlap_w >= MIN_VISIBLE_OVERLAP_W && overlap_h >= MIN_VISIBLE_OVERLAP_H {
                    Some((*m, overlap_w * overlap_h))
                } else {
                    None
                }
            })
            .max_by_key(|(_, area)| *area)
            .map(|(m, _)| m)
    } else {
        None
    };

    if let Some(m) = best_monitor {
        let max_w = m.width.max(1);
        let max_h = m.height.max(1);
        let clamped_w = raw_w.clamp(min_width.min(max_w), max_w);
        let clamped_h = raw_h.clamp(min_height.min(max_h), max_h);
        let m_right = i64::from(m.x) + i64::from(m.width);
        let m_bottom = i64::from(m.y) + i64::from(m.height);
        // Keep the top drag strip accessible even if the window hung above/off an edge.
        let clamped_x = i64::from(saved.x).clamp(
            i64::from(m.x) - i64::from(clamped_w) + MIN_VISIBLE_OVERLAP_W,
            m_right - MIN_VISIBLE_OVERLAP_W,
        ) as i32;
        let clamped_y =
            i64::from(saved.y).clamp(i64::from(m.y), m_bottom - MIN_VISIBLE_OVERLAP_H) as i32;
        ValidatedPlacement {
            width: clamped_w,
            height: clamped_h,
            position: Some((clamped_x, clamped_y)),
        }
    } else {
        let primary = monitors[0];
        let max_w = primary.width.max(1);
        let max_h = primary.height.max(1);
        ValidatedPlacement {
            width: raw_w.clamp(min_width.min(max_w), max_w),
            height: raw_h.clamp(min_height.min(max_h), max_h),
            position: None,
        }
    }
}

pub fn resolve_startup_flags(
    mode: WindowStartupMode,
    saved: Option<&WindowStatePrefs>,
) -> (bool, bool) {
    match mode {
        WindowStartupMode::Remember => match saved {
            Some(state) => (state.fullscreen, state.maximized && !state.fullscreen),
            // Open maximized on first run before the user has saved a custom window size.
            None => (false, true),
        },
        WindowStartupMode::Maximized => (false, true),
        WindowStartupMode::Fullscreen => (true, false),
    }
}

pub fn merge_captured_state(
    previous: Option<&WindowStatePrefs>,
    visible: bool,
    minimized: bool,
    maximized: bool,
    fullscreen: bool,
    normal_bounds: Option<(i32, i32, u32, u32)>,
    fallback_bounds: (i32, i32, u32, u32),
) -> Option<WindowStatePrefs> {
    if !visible || minimized {
        return None;
    }

    if maximized || fullscreen {
        let (x, y, width, height) = previous
            .map(|p| (p.x, p.y, p.width, p.height))
            .unwrap_or(fallback_bounds);
        return Some(WindowStatePrefs {
            x,
            y,
            width,
            height,
            maximized: maximized && !fullscreen,
            fullscreen,
        });
    }

    let (x, y, width, height) = normal_bounds?;
    if x <= MINIMIZED_SENTINEL_COORD || y <= MINIMIZED_SENTINEL_COORD || width < 200 || height < 200
    {
        return None;
    }

    Some(WindowStatePrefs {
        x,
        y,
        width,
        height,
        maximized: false,
        fullscreen: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_monitors() -> Vec<MonitorBounds> {
        vec![
            MonitorBounds {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            },
            MonitorBounds {
                x: 1920,
                y: 0,
                width: 1920,
                height: 1080,
            },
        ]
    }

    #[test]
    fn restores_valid_bounds_on_primary_or_secondary_monitor() {
        let saved = WindowStatePrefs {
            x: 2040,
            y: 90,
            width: 1400,
            height: 860,
            maximized: false,
            fullscreen: false,
        };
        let placed = validate_and_clamp_bounds(&saved, &sample_monitors(), 900, 620);
        assert_eq!(placed.width, 1400);
        assert_eq!(placed.height, 860);
        assert_eq!(placed.position, Some((2040, 90)));
    }

    #[test]
    fn recenters_and_clamps_when_external_monitor_is_disconnected() {
        let saved = WindowStatePrefs {
            x: 2400,
            y: 120,
            width: 1600,
            height: 980,
            maximized: false,
            fullscreen: false,
        };
        let laptop_only = vec![MonitorBounds {
            x: 0,
            y: 0,
            width: 1366,
            height: 768,
        }];
        let placed = validate_and_clamp_bounds(&saved, &laptop_only, 900, 620);
        assert_eq!(placed.width, 1366);
        assert_eq!(placed.height, 768);
        assert_eq!(placed.position, None);
    }

    #[test]
    fn rejects_windows_minimized_sentinel_coordinates() {
        let previous = WindowStatePrefs {
            x: 140,
            y: 80,
            width: 1280,
            height: 820,
            maximized: false,
            fullscreen: false,
        };
        assert!(merge_captured_state(
            Some(&previous),
            true,
            true,
            false,
            false,
            Some((-32000, -32000, 160, 28)),
            (100, 100, 1280, 820),
        )
        .is_none());

        assert!(merge_captured_state(
            Some(&previous),
            true,
            false,
            false,
            false,
            Some((-32000, -32000, 1280, 820)),
            (100, 100, 1280, 820),
        )
        .is_none());
    }

    #[test]
    fn preserves_normal_bounds_when_maximized_or_fullscreen() {
        let previous = WindowStatePrefs {
            x: 150,
            y: 95,
            width: 1180,
            height: 760,
            maximized: false,
            fullscreen: false,
        };
        let captured = merge_captured_state(
            Some(&previous),
            true,
            false,
            true,
            false,
            None,
            (100, 100, 1280, 820),
        )
        .expect("captured maximized");
        assert_eq!(captured.x, 150);
        assert_eq!(captured.y, 95);
        assert_eq!(captured.width, 1180);
        assert_eq!(captured.height, 760);
        assert!(captured.maximized);
        assert!(!captured.fullscreen);
    }

    #[test]
    fn startup_flags_maximize_on_first_launch_and_respect_modes() {
        assert_eq!(
            resolve_startup_flags(WindowStartupMode::Remember, None),
            (false, true)
        );
        let unmax = WindowStatePrefs {
            x: 50,
            y: 50,
            width: 1100,
            height: 700,
            maximized: false,
            fullscreen: false,
        };
        assert_eq!(
            resolve_startup_flags(WindowStartupMode::Remember, Some(&unmax)),
            (false, false)
        );
        assert_eq!(
            resolve_startup_flags(WindowStartupMode::Maximized, Some(&unmax)),
            (false, true)
        );
        assert_eq!(
            resolve_startup_flags(WindowStartupMode::Fullscreen, Some(&unmax)),
            (true, false)
        );
    }
}
