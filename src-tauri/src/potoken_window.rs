use anyhow::{anyhow, Result};
use core_youtube::{parse_potoken_title, PoTokenSignal};
use parking_lot::Mutex as SyncMutex;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use url::Url;

pub const POTOKEN_WINDOW_LABEL: &str = "yt-potoken-worker";
const POTOKEN_ORIGIN_URL: &str = "https://www.youtube.com/robots.txt";
const RENEW_MARGIN: Duration = Duration::from_secs(10 * 60);
const DEFAULT_TTL_SEC: u64 = 3600;
const INIT_TIMEOUT: Duration = Duration::from_secs(20);
const MINT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CACHED_TOKENS: usize = 256;

const POTOKEN_INIT_JS: &str = r#"
(() => {
  if (location.hostname !== 'www.youtube.com') return;
  if (window.__bcPotInstalled) return;
  window.__bcPotInstalled = true;

  const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
  const GOOG_API_KEY = 'AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw';
  const JNN_HEADERS = {
    'content-type': 'application/json+protobuf',
    'x-goog-api-key': GOOG_API_KEY,
    'x-user-agent': 'grpc-web-javascript/0.1',
  };

  let seq = 0;
  let vmClient = null;
  window.__bcPotMinter = null;

  function emit(payload) {
    seq += 1;
    document.title = '__BC_POT__:' + seq + ':' + payload;
  }

  function cleanMsg(err) {
    const raw = err && err.message ? String(err.message) : String(err || 'unknown error');
    return raw.replace(/[\r\n]+/g, ' ').slice(0, 240);
  }

  function base64ToU8(base64) {
    let mod = String(base64 || '');
    if (/[-_.]/.test(mod)) {
      const map = { '-': '+', _: '/', '.': '=' };
      mod = mod.replace(/[-_.]/g, (ch) => map[ch]);
    }
    const bin = atob(mod);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Keep '=' padding to match bgutils-js u8ToBase64(u8, true).
  function u8ToBase64Url(u8) {
    let bin = '';
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_');
  }

  function descrambleChallenge(raw) {
    const bytes = base64ToU8(raw);
    if (!bytes.length) return '';
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) out[i] = (bytes[i] + 97) & 0xff;
    return new TextDecoder().decode(out);
  }

  function parseChallengeData(rawData) {
    let data = [];
    if (Array.isArray(rawData) && rawData.length > 1 && typeof rawData[1] === 'string') {
      const descrambled = descrambleChallenge(rawData[1]);
      data = JSON.parse(descrambled || '[]');
    } else if (Array.isArray(rawData) && rawData.length && typeof rawData[0] === 'object') {
      data = rawData[0];
    }
    const wrappedScript = data[1];
    const interpreterHash = data[3];
    const program = data[4];
    const globalName = data[5];
    const scriptText = Array.isArray(wrappedScript)
      ? wrappedScript.find((v) => v && typeof v === 'string')
      : undefined;
    if (!scriptText || !program || !globalName) {
      throw new Error('BotGuard challenge missing interpreter, program, or globalName');
    }
    return { scriptText, interpreterHash, program, globalName };
  }

  function loadInterpreter(scriptText, interpreterHash) {
    if (interpreterHash && document.getElementById(interpreterHash)) return;
    try {
      const el = document.createElement('script');
      el.type = 'text/javascript';
      if (interpreterHash) el.id = interpreterHash;
      el.textContent = scriptText;
      (document.head || document.documentElement).appendChild(el);
    } catch (_) {
      new Function(scriptText)();
    }
  }

  function loadVm(globalName, program) {
    const vm = window[globalName];
    if (!vm || typeof vm.a !== 'function') {
      throw new Error('BotGuard VM unavailable on window.' + globalName);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('BotGuard VM init timed out'));
        }
      }, 8000);
      const cb = (asyncSnapshotFunction, shutdownFunction) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof asyncSnapshotFunction !== 'function') {
          reject(new Error('asyncSnapshotFunction missing'));
          return;
        }
        resolve({ asyncSnapshotFunction, shutdownFunction });
      };
      try {
        vm.a(program, cb, true, undefined, function () {}, [[], []]);
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    });
  }

  function takeSnapshot(vmFuncs, webPoSignalOutput) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('BotGuard snapshot timed out'));
        }
      }, 8000);
      try {
        vmFuncs.asyncSnapshotFunction(
          (resp) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(resp);
          },
          [undefined, undefined, webPoSignalOutput, undefined]
        );
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    });
  }

  async function init() {
    try {
      const createResp = await fetch('https://www.youtube.com/api/jnn/v1/Create', {
        method: 'POST',
        headers: JNN_HEADERS,
        body: JSON.stringify([REQUEST_KEY]),
      });
      if (!createResp.ok) throw new Error('Create answered ' + createResp.status);
      const rawChallenge = await createResp.json();
      const challenge = parseChallengeData(rawChallenge);

      loadInterpreter(challenge.scriptText, challenge.interpreterHash);
      if (!window[challenge.globalName]) {
        new Function(challenge.scriptText)();
      }

      vmClient = await loadVm(challenge.globalName, challenge.program);
      const webPoSignalOutput = [];
      const bgResponse = await takeSnapshot(vmClient, webPoSignalOutput);

      const genResp = await fetch('https://www.youtube.com/api/jnn/v1/GenerateIT', {
        method: 'POST',
        headers: JNN_HEADERS,
        body: JSON.stringify([REQUEST_KEY, bgResponse]),
      });
      if (!genResp.ok) throw new Error('GenerateIT answered ' + genResp.status);
      const genData = await genResp.json();
      const integrityToken = genData && genData[0];
      const ttlSeconds = typeof (genData && genData[1]) === 'number' && genData[1] > 0 ? genData[1] : 3600;
      if (!integrityToken) throw new Error('GenerateIT returned no integrity token');

      const getMinter = webPoSignalOutput[0];
      if (typeof getMinter !== 'function') throw new Error('PMD:Undefined');
      const minter = await getMinter(base64ToU8(integrityToken));
      if (typeof minter !== 'function') throw new Error('APF:Failed');

      window.__bcPotMinter = minter;
      emit('READY:' + Math.floor(ttlSeconds));
    } catch (err) {
      window.__bcPotMinter = null;
      emit('INIT_ERR:' + cleanMsg(err));
    }
  }

  window.__bcPotMint = async function (reqId, binding) {
    try {
      if (typeof window.__bcPotMinter !== 'function') {
        throw new Error('Minter not initialized');
      }
      const bytes = await window.__bcPotMinter(new TextEncoder().encode(String(binding)));
      if (!(bytes instanceof Uint8Array)) {
        throw new Error('Minter returned non-Uint8Array');
      }
      emit('OK:' + reqId + ':' + u8ToBase64Url(bytes));
    } catch (err) {
      emit('ERR:' + reqId + ':' + cleanMsg(err));
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void init(), { once: true });
  } else {
    void init();
  }
})();
"#;

struct PoTokenCache {
    ready: bool,
    expires_at: Option<Instant>,
    tokens: HashMap<String, String>,
    next_req_id: u64,
}

impl Default for PoTokenCache {
    fn default() -> Self {
        Self {
            ready: false,
            expires_at: None,
            tokens: HashMap::new(),
            next_req_id: 1,
        }
    }
}

impl PoTokenCache {
    fn is_fresh(&self) -> bool {
        self.ready
            && self
                .expires_at
                .is_some_and(|exp| Instant::now() + RENEW_MARGIN < exp)
    }

    fn remaining_ttl_sec(&self) -> u64 {
        self.expires_at
            .map(|exp| exp.saturating_duration_since(Instant::now()).as_secs())
            .unwrap_or(0)
    }

    fn clear(&mut self) {
        self.ready = false;
        self.expires_at = None;
        self.tokens.clear();
    }
}

#[derive(Default)]
struct PendingWaiters {
    init_tx: Option<oneshot::Sender<Result<u64, String>>>,
    mint_tx: Option<(u64, oneshot::Sender<Result<String, String>>)>,
}

pub struct PoTokenService {
    op_lock: Arc<AsyncMutex<()>>,
    cache: Arc<SyncMutex<PoTokenCache>>,
    pending: Arc<SyncMutex<PendingWaiters>>,
}

impl Default for PoTokenService {
    fn default() -> Self {
        Self::new()
    }
}

impl PoTokenService {
    pub fn new() -> Self {
        Self {
            op_lock: Arc::new(AsyncMutex::new(())),
            cache: Arc::new(SyncMutex::new(PoTokenCache::default())),
            pending: Arc::new(SyncMutex::new(PendingWaiters::default())),
        }
    }

    pub async fn warm(&self, app: &AppHandle) -> Result<u64> {
        {
            let guard = self.cache.lock();
            if guard.is_fresh() && app.get_webview_window(POTOKEN_WINDOW_LABEL).is_some() {
                return Ok(guard.remaining_ttl_sec());
            }
        }
        let _op = self.op_lock.lock().await;
        self.ensure_ready_locked(app).await
    }

    pub async fn mint(&self, app: &AppHandle, content_binding: &str) -> Result<String> {
        {
            let guard = self.cache.lock();
            if guard.is_fresh() {
                if let Some(tok) = guard.tokens.get(content_binding) {
                    return Ok(tok.clone());
                }
            }
        }

        let _op = self.op_lock.lock().await;
        {
            let guard = self.cache.lock();
            if guard.is_fresh() {
                if let Some(tok) = guard.tokens.get(content_binding) {
                    return Ok(tok.clone());
                }
            }
        }

        self.ensure_ready_locked(app).await?;
        let Some(win) = app.get_webview_window(POTOKEN_WINDOW_LABEL) else {
            self.reset_state(app);
            return Err(anyhow!("PoToken worker window disappeared"));
        };

        let req_id = {
            let mut guard = self.cache.lock();
            let id = guard.next_req_id;
            guard.next_req_id = id.wrapping_add(1).max(1);
            id
        };

        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock();
            pending.mint_tx = Some((req_id, tx));
        }

        let binding_json = serde_json::to_string(content_binding)?;
        let script = format!("window.__bcPotMint({req_id}, {binding_json});");
        if let Err(err) = win.eval(&script) {
            self.pending.lock().mint_tx = None;
            self.reset_state(app);
            return Err(anyhow!("PoToken eval failed: {err}"));
        }

        let token = match tokio::time::timeout(MINT_TIMEOUT, rx).await {
            Ok(Ok(Ok(tok))) => tok,
            Ok(Ok(Err(msg))) => {
                self.reset_state(app);
                return Err(anyhow!("PoToken mint failed: {msg}"));
            }
            Ok(Err(_)) => {
                self.reset_state(app);
                return Err(anyhow!("PoToken mint channel dropped"));
            }
            Err(_) => {
                self.reset_state(app);
                return Err(anyhow!("PoToken mint timed out"));
            }
        };

        let mut guard = self.cache.lock();
        if guard.tokens.len() >= MAX_CACHED_TOKENS {
            guard.tokens.clear();
        }
        guard.tokens.insert(content_binding.to_string(), token.clone());
        Ok(token)
    }

    pub fn invalidate(&self, app: &AppHandle) {
        self.reset_state(app);
    }

    pub fn shutdown(&self, app: &AppHandle) {
        self.reset_state(app);
    }

    async fn ensure_ready_locked(&self, app: &AppHandle) -> Result<u64> {
        {
            let guard = self.cache.lock();
            if guard.is_fresh() && app.get_webview_window(POTOKEN_WINDOW_LABEL).is_some() {
                return Ok(guard.remaining_ttl_sec());
            }
        }

        self.reset_state(app);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock();
            pending.init_tx = Some(tx);
        }

        self.spawn_worker_window(app)?;

        let ttl_sec = match tokio::time::timeout(INIT_TIMEOUT, rx).await {
            Ok(Ok(Ok(ttl))) => ttl,
            Ok(Ok(Err(msg))) => {
                self.reset_state(app);
                return Err(anyhow!("PoToken init failed: {msg}"));
            }
            Ok(Err(_)) => {
                self.reset_state(app);
                return Err(anyhow!("PoToken init channel dropped"));
            }
            Err(_) => {
                self.reset_state(app);
                return Err(anyhow!("PoToken init timed out"));
            }
        };

        let effective_ttl = if ttl_sec > 0 { ttl_sec } else { DEFAULT_TTL_SEC };
        let mut guard = self.cache.lock();
        guard.ready = true;
        guard.expires_at = Some(Instant::now() + Duration::from_secs(effective_ttl));
        guard.tokens.clear();
        tracing::info!("PoToken youtube.com worker ready (ttl={}s)", effective_ttl);
        Ok(guard.remaining_ttl_sec())
    }

    fn spawn_worker_window(&self, app: &AppHandle) -> Result<()> {
        let url = Url::parse(POTOKEN_ORIGIN_URL)?;
        let handle = app.clone();
        let pending = Arc::clone(&self.pending);

        // Build the child WebView2 window on a worker thread to avoid Win32 UI pump deadlocks.
        std::thread::spawn(move || {
            let pending_for_title = Arc::clone(&pending);
            let result = WebviewWindowBuilder::new(
                &handle,
                POTOKEN_WINDOW_LABEL,
                WebviewUrl::External(url),
            )
            .title("BitChord PoToken")
            .additional_browser_args(crate::WEBVIEW_ADDITIONAL_BROWSER_ARGS)
            .inner_size(1.0, 1.0)
            .visible(false)
            .focused(false)
            .skip_taskbar(true)
            .decorations(false)
            .initialization_script(POTOKEN_INIT_JS)
            .on_document_title_changed(move |_win, title| {
                let Some(signal) = parse_potoken_title(&title) else {
                    return;
                };
                // Only touch the sync pending mutex here so the UI thread never blocks.
                let mut waiters = pending_for_title.lock();
                match signal {
                    PoTokenSignal::Ready(ttl) => {
                        if let Some(tx) = waiters.init_tx.take() {
                            let _ = tx.send(Ok(ttl));
                        }
                    }
                    PoTokenSignal::InitErr(msg) => {
                        if let Some(tx) = waiters.init_tx.take() {
                            let _ = tx.send(Err(msg));
                        }
                    }
                    PoTokenSignal::MintOk { req_id, token } => {
                        if waiters
                            .mint_tx
                            .as_ref()
                            .is_some_and(|(expected, _)| *expected == req_id)
                        {
                            if let Some((_, tx)) = waiters.mint_tx.take() {
                                let _ = tx.send(Ok(token));
                            }
                        }
                    }
                    PoTokenSignal::MintErr { req_id, error } => {
                        if waiters
                            .mint_tx
                            .as_ref()
                            .is_some_and(|(expected, _)| *expected == req_id)
                        {
                            if let Some((_, tx)) = waiters.mint_tx.take() {
                                let _ = tx.send(Err(error));
                            }
                        }
                    }
                }
            })
            .build();

            if let Err(err) = result {
                tracing::warn!("Failed to build PoToken worker window: {err}");
                let mut waiters = pending.lock();
                if let Some(tx) = waiters.init_tx.take() {
                    let _ = tx.send(Err(format!("build failed: {err}")));
                }
            }
        });
        Ok(())
    }

    fn reset_state(&self, app: &AppHandle) {
        self.cache.lock().clear();
        {
            let mut waiters = self.pending.lock();
            if let Some(tx) = waiters.init_tx.take() {
                let _ = tx.send(Err("PoToken worker reset".to_string()));
            }
            if let Some((_, tx)) = waiters.mint_tx.take() {
                let _ = tx.send(Err("PoToken worker reset".to_string()));
            }
        }
        if let Some(win) = app.get_webview_window(POTOKEN_WINDOW_LABEL) {
            let _ = win.close();
        }
    }
}
