use anyhow::{Context, Result};
use core_integrations::updater::{parse_semver, updates_dir};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{Assets, Runtime};

const MAX_UNCONFIRMED_BOOTS: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtaActiveState {
    pub version: String,
    pub native_version: String,
    pub native_hash: String,
    pub boot_attempts: u32,
    pub confirmed: bool,
}

#[derive(Clone, Default)]
pub struct OtaRuntime {
    state: Arc<RwLock<Option<OtaActiveState>>>,
    active_dir: Arc<RwLock<Option<PathBuf>>>,
}

pub fn web_ota_root() -> PathBuf {
    updates_dir().join("web-ota")
}

fn active_state_path() -> PathBuf {
    web_ota_root().join("active.json")
}

fn save_active_state(state: &OtaActiveState) -> Result<()> {
    let root = web_ota_root();
    fs::create_dir_all(&root).context("Failed to create web-ota directory")?;
    let path = active_state_path();
    let json = serde_json::to_vec_pretty(state).context("Failed to serialize OTA state")?;
    fs::write(&path, json).context("Failed to write OTA active state")?;
    Ok(())
}

fn clear_active_state() {
    let _ = fs::remove_file(active_state_path());
}

fn sanitize_asset_rel(raw_key: &str) -> Option<PathBuf> {
    let trimmed = raw_key.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\\') || trimmed.contains(':') {
        return None;
    }
    let path = Path::new(trimmed);
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            _ => return None,
        }
    }
    if clean.as_os_str().is_empty() {
        None
    } else {
        Some(clean)
    }
}

impl OtaRuntime {
    pub fn load_on_startup(embedded_version: &str, embedded_native_hash: &str) -> Self {
        let state_path = active_state_path();
        let Ok(raw) = fs::read_to_string(&state_path) else {
            return Self::default();
        };
        let Ok(mut state) = serde_json::from_str::<OtaActiveState>(&raw) else {
            clear_active_state();
            return Self::default();
        };

        let embedded_sem = parse_semver(embedded_version);
        let ota_sem = parse_semver(&state.version);
        let is_newer = matches!((ota_sem, embedded_sem), (Some(o), Some(e)) if o > e);
        let dir = web_ota_root().join(&state.version);

        if !is_newer || state.native_hash != embedded_native_hash || !dir.join("index.html").is_file() {
            clear_active_state();
            return Self::default();
        }

        // Roll back to embedded assets after repeated crashes before healthy mount.
        if !state.confirmed && state.boot_attempts >= MAX_UNCONFIRMED_BOOTS {
            tracing::warn!(
                "Rolling back unconfirmed web OTA bundle v{} after {} boots",
                state.version,
                state.boot_attempts
            );
            clear_active_state();
            return Self::default();
        }

        if !state.confirmed {
            state.boot_attempts = state.boot_attempts.saturating_add(1);
            let _ = save_active_state(&state);
        }

        tracing::info!("Loaded web OTA overlay v{} from {}", state.version, dir.display());
        Self {
            state: Arc::new(RwLock::new(Some(state))),
            active_dir: Arc::new(RwLock::new(Some(dir))),
        }
    }

    pub fn activate(
        &self,
        version: &str,
        native_version: &str,
        native_hash: &str,
        dir: PathBuf,
    ) -> Result<()> {
        if !dir.join("index.html").is_file() {
            anyhow::bail!("OTA bundle is missing index.html");
        }
        let next = OtaActiveState {
            version: version.trim_start_matches(['v', 'V']).to_string(),
            native_version: native_version.to_string(),
            native_hash: native_hash.to_string(),
            boot_attempts: 0,
            confirmed: false,
        };
        save_active_state(&next)?;
        *self.state.write() = Some(next);
        *self.active_dir.write() = Some(dir);
        Ok(())
    }

    pub fn mark_healthy(&self) -> Result<()> {
        let updated = {
            let mut guard = self.state.write();
            let Some(ref mut current) = *guard else {
                return Ok(());
            };
            if current.confirmed && current.boot_attempts == 0 {
                return Ok(());
            }
            current.confirmed = true;
            current.boot_attempts = 0;
            current.clone()
        };
        save_active_state(&updated)?;
        Ok(())
    }

    pub fn ota_version(&self) -> Option<String> {
        self.state.read().as_ref().map(|s| s.version.clone())
    }

    pub fn effective_version(&self, embedded_version: &str) -> String {
        let Some(ota) = self.ota_version() else {
            return embedded_version.to_string();
        };
        match (parse_semver(&ota), parse_semver(embedded_version)) {
            (Some(o), Some(e)) if o > e => ota,
            _ => embedded_version.to_string(),
        }
    }

    pub fn active_dir(&self) -> Option<PathBuf> {
        self.active_dir.read().clone()
    }
}

pub struct EmptyAssets;

impl<R: Runtime> Assets<R> for EmptyAssets {
    fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

pub struct OverlayAssets<R: Runtime> {
    inner: Box<dyn Assets<R>>,
    runtime: OtaRuntime,
}

impl<R: Runtime> OverlayAssets<R> {
    pub fn new(inner: Box<dyn Assets<R>>, runtime: OtaRuntime) -> Self {
        Self { inner, runtime }
    }

    fn read_overlay_file(&self, key: &AssetKey) -> Option<Vec<u8>> {
        let dir = self.runtime.active_dir()?;
        let rel = sanitize_asset_rel(key.as_ref())?;
        let candidate = dir.join(rel);
        if candidate.is_file() {
            fs::read(candidate).ok()
        } else {
            None
        }
    }
}

impl<R: Runtime> Assets<R> for OverlayAssets<R> {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        if let Some(bytes) = self.read_overlay_file(key) {
            return Some(Cow::Owned(bytes));
        }
        self.inner.get(key)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.inner.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        if self.runtime.active_dir().is_some() && self.read_overlay_file(html_path).is_some() {
            return Box::new(std::iter::empty());
        }
        self.inner.csp_hashes(html_path)
    }
}
