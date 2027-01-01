# BitChord Desktop (`bitchord-dsk`)

<div align="center">

**A modern, lightweight YouTube Music desktop player for Windows, engineered with Rust and Tauri 2.**

[![Release](https://img.shields.io/badge/Release-v1.83.0-10b981?logo=github&logoColor=white)](https://github.com/Aberuu/bitchord-dsk/releases)
[![Status](https://img.shields.io/badge/Status-v1.83.0%20Release-brightgreen)]()
[![Rust](https://img.shields.io/badge/Rust-2021%20Edition-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white)](https://tauri.app/)
[![React](https://img.shields.io/badge/React-v19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-v5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

</div>

---

> [!NOTE]
> ### 🎉 Release `v1.83.0`
> **BitChord Desktop v1.83.0 is now available for Windows!**
> Adds native **YouTube Live stream playback** (`live-dash` via Shaka and `live-hls` audio-only via `hls.js` with `yt-dlp` muxed HLS fallback), fixes live station card mapping from `/next`, and updates the player scrubber and LCD for non-seekable live broadcasts.

---

## 🎵 Overview

**BitChord Desktop** is a native Windows client for YouTube Music inspired by Apple Music's sleek aesthetics. Built using a modular **Rust workspace** and **Tauri 2**, it provides a responsive, standalone music experience without relying on browser tabs, heavy Electron wrappers, or JVM runtimes.

---

## 📸 Screenshots

### Home — Dark & Light Mode
| Dark Mode | Light Mode |
|---|---|
| ![BitChord Home (Dark Mode)](docs/screenshots/home-dark.png) | ![BitChord Home (Light Mode)](docs/screenshots/home-light.png) |

### Search — Dark & Light Mode
| Dark Mode | Light Mode |
|---|---|
| ![BitChord Search (Dark Mode)](docs/screenshots/search-dark.png) | ![BitChord Search (Light Mode)](docs/screenshots/search-light.png) |

### Full Screen Player, Synced Lyrics & Guitar Chords
| Full Screen Player & Synced Lyrics | Guitar Chords (Ultimate Guitar Sync, Fretboard & Smart Capo) |
|---|---|
| ![BitChord Full Screen Player & Lyrics](docs/screenshots/fullscreen-lyrics.jpg) | ![BitChord Guitar Chords](docs/screenshots/guitar-chords.png) |

---

## 🚦 Release & Feature Status (`v1.83.0`)

| Feature | Status | Notes |
|---|---|---|
| **Guitar Chords (Experimental)** | 🟢 Ready | Opt-in in Appearance Settings (`Hidden & Experimental`) + cloud sync; Ultimate Guitar chord sheets (`core-lyrics` proxy + global DP lyric/word alignment + version picker + custom `applicature` voicings), `Follow song` sheet auto-scroll, explicit opt-in Essentia.js audio estimate, Transpose (`-6`..`+6`), Smart Capo, and `With lyrics` strip |
| **BitChord Accounts & Cloud Sync** | 🟢 Ready | Supabase-backed accounts (`@username`/email login, OTP reset, DPAPI storage) + bidirectional sync for Custom Albums, Listening Stats, Taste Memory, Settings, and encrypted cross-device YouTube Music session linking (`ytLinkSync`) |
| **Audio Playback Engine** | 🟢 Ready | Low-latency Symphonia decoding + CPAL/WASAPI/ASIO & DSD (DoP) audio output |
| **Audio Device Hotplugging**| 🟢 Ready | Dynamic runtime device detection, hot-swap, and device selection modal |
| **Web Audio 10-Band EQ** | 🟢 Ready | 10 frequency bands, pre-amp control, and built-in genre presets |
| **Audio Pipeline Inspector**| 🟢 Ready | Real-time monitoring of sample rate, channels, bit depth, and buffer size |
| **Synced Lyrics** | 🟢 Ready | Side panel drawer & full-screen view (LRCLIB, Kugou, YouTube captions) |
| **Windows SMTC Integration**| 🟢 Ready | Hardware media keys, volume overlay, and taskbar thumbnail previews |
| **Windows DPAPI & Quick Sign-In** | 🟢 Ready | Hardware-backed `CryptProtectData` vault, BitChord Account / YouTube Music sign-in modal (`QuickSignInModal`), and QR / Pair-Code linking |
| **Listening Stats & Replay** | 🟢 Ready | SQLite-backed listening tracker, top songs/artists, and Replay cards |
| **Search & UpNext Queue** | 🟢 Ready | YouTube Music instant autocomplete with query fallback, shortcut quick-select, and dynamic queue timeline |
| **Listen Together & Mobile Sync** | 🟢 Ready | WebSocket party synchronization, clock drift compensation, and mobile playback/stats sync |
| **Auto-Updater & Version Gate** | 🟢 Ready | Built-in update checker, banner, and version gate (`updater.rs`) |
| **Cast (CastV2 & DLNA)** | 🟢 Ready | Device discovery, media relay, and CastModal playback controls |
| **External & Backup Sources** | 🟢 Ready | `core-sources` integration for auto-managed `yt-dlp` fallback, SoundCloud (HLS/MP3), JioSaavn, WebDAV, SMB, and lossless/Hi-Res addons (quality tiers, `AddonRuntimeCache`, DASH/HLS transport, bulk URL import, and queue-ahead prefetching) |
| **System Tray Preferences**| 🟢 Ready | Configurable close-to-tray behavior and tray controls |
| **Offline Downloads** | 🟢 Ready | Local audio caching & metadata tagging (`core-downloads`) with DASH/HLS manifest segment assembly and lossless addon downloads (`allowDownloads`) |

---

## ✨ Key Capabilities

- **🚀 High-Performance Playback Pipeline**
  - Native audio decoding powered by [`symphonia`](https://github.com/pdeljanov/symphonia) (AAC, MP3, FLAC, Vorbis, Opus, WAV).
  - Low-latency output stream via [`cpal`](https://github.com/RustAudio/cpal) and Windows WASAPI (shared & exclusive modes).
  - Dynamic audio device hotplugging with audio tap worklet.
  - Bit-perfect streaming support with auto-dithering fallback.
  - Live audio pipeline inspection dialog.

- **🎛️ 10-Band Graphic & Parametric EQ**
  - Interactive Web Audio equalizer with customizable band gains (-12 dB to +12 dB).
  - Real-time pre-amp gain adjustment, mono downmix, and playback speed control (0.5x to 2.0x).
  - Built-in genre presets (Bass Boost, Vocal, Acoustic, Electronic, Rock, Classical, Flat, etc.).

- **🎤 Synced Lyrics**
  - Smooth line-by-line synced lyrics display with active line highlighting and progress scrubbing.
  - Multiple lyrics providers (LRCLIB, Kugou, YouTube Music captions).
  - Side-panel drawer and dedicated full-screen lyrics viewing modes.

- **📊 Listening Stats & Replay**
  - Embedded `core-stats` analytics engine backed by local SQLite.
  - Interactive Replay recap: total listening time, top tracks, top artists, and shareable poster summaries.

- **🪟 Deep Windows Integration**
  - **SMTC (System Media Transport Controls):** Native Windows media keys (Play/Pause, Next, Prev), hardware volume integration, and taskbar thumbnail previews.
  - **DPAPI Credential Encryption:** Secure Windows Data Protection API storage for sensitive session tokens.
  - **Windows Acrylic & Mica** background vibrancy styling.

- **🤝 Social & Integrations**
  - **Listen Together (Party Mode):** Synchronized real-time playback with friends over WebSocket with precise clock drift compensation.
  - **Discord Rich Presence:** Displays track title, artist, album art, and progress on your Discord profile.

---

## 🏗️ Architecture

```
bitchord-dsk/
├── crates/                         # Core Rust crates (Business logic & engine)
│   ├── core-playback/              # Symphonia decoders, CPAL output, WASAPI stream, hotplug, audio tap
│   ├── core-youtube/               # InnerTube API, search, stream resolution
│   ├── core-lyrics/                # LRCLIB, Kugou, and subtitle providers
│   ├── core-stats/                 # Local listening tracker & SQLite replay generator
│   ├── core-party/                 # Listen Together WebSocket client & clock sync
│   ├── core-auth/                  # DPAPI Windows authentication & session store
│   ├── core-integrations/          # SMTC (souvlaki), CastV2/DLNA, & Discord Rich Presence
│   ├── core-sources/               # External sources (WebDAV, SMB, JioSaavn, addons)
│   └── core-downloads/             # Local offline caching & metadata tagging
│
├── src-tauri/                      # Tauri v2 native bridge & Windows commands
│   ├── src/
│   │   ├── auth_windows.rs         # Windows DPAPI implementation
│   │   ├── commands.rs             # Tauri IPC command invocations
│   │   └── lib.rs                  # App setup & plugin initializations
│   └── tauri.conf.json
│
├── web/                            # Frontend Web Application (React 19 + Vite)
│   ├── app/                        # Main player SPA (Shell, pages, state, styles)
│   └── shared/                     # Shared bridge types & protocol definitions
│
└── supabase/                       # BitChord Account backend (PostgreSQL RLS migrations + bitchord-auth Edge Function)
```

---

## 🛠️ Tech Stack

| Layer | Technologies |
|---|---|
| **Core & Engine** | Rust 2021, Tokio (async runtime), Symphonia, CPAL, WASAPI, Rusqlite, Souvlaki |
| **Desktop Shell** | Tauri v2, Windows API (`windows-rs`) |
| **Frontend** | React 19, TypeScript, Vite, Tailwind CSS, Lucide Icons |
| **Cloud & Auth Backend** | Supabase (PostgreSQL RLS, Edge Functions), `@supabase/supabase-js` |
| **State Management**| Zustand / lightweight reactive stores |

---

## 💻 Setup & Installation Guide

Ikuti langkah-langkah di bawah ini untuk menyiapkan lingkungan pengembangan (development) dan menjalankan **BitChord Desktop** di Windows.

### 1. Prerequisites (Prasyarat Sistem)

Pastikan dependensi berikut sudah terpasang di komputer Windows Anda (Windows 10 atau 11, 64-bit):

1. **Rust & Cargo (MSVC toolchain):**
   - Unduh dan pasang dari [rustup.rs](https://rustup.rs/).
   - Pastikan default target adalah `x86_64-pc-windows-msvc`:
     ```powershell
     rustup default stable-x86_64-pc-windows-msvc
     ```

2. **C++ Build Tools:**
   - Unduh **Visual Studio Build Tools** (atau Visual Studio Community) dari [visualstudio.microsoft.com](https://visualstudio.microsoft.com/visual-cpp-build-tools/).
   - Centang opsi **"Desktop development with C++"** (diperlukan untuk kompilasi modul native Windows dan link library).

3. **Node.js & pnpm:**
   - Pasang Node.js LTS (versi 22+ disarankan) dari [nodejs.org](https://nodejs.org/).
   - Pasang package manager `pnpm` secara global:
     ```powershell
     npm install -g pnpm
     ```

4. **Tauri CLI:**
   - Pasang Tauri CLI versi 2:
     ```powershell
     cargo install tauri-cli --version "^2.0.0" --locked
     ```

5. **Microsoft Edge WebView2 Runtime:**
   - Standar sudah terpasang di Windows 10/11. Jika belum, unduh Evergreen Bootstrapper dari situs resmi Microsoft.

---

### 2. Step-by-Step Setup

#### Langkah 1: Kloning Repositori
```powershell
git clone https://github.com/Aberuu/bitchord-dsk.git
cd bitchord-dsk
```

#### Langkah 2: Pasang Dependensi Frontend (pnpm)
Masuk ke folder `web` dan jalankan instalasi paket:
```powershell
cd web
pnpm install
cd ..
```

#### Langkah 3: Verifikasi Kompilasi Rust Workspace
Periksa apakah seluruh crate Rust dan Tauri bridge terkompilasi tanpa error:
```powershell
cargo check --workspace
```

---

### 3. Menjalankan Aplikasi

#### Mode Desktop Development (Hot-Reloading)
Jalankan aplikasi desktop dengan hot-reloading otomatis untuk frontend (Vite) dan backend (Rust):
```powershell
cargo tauri dev
```
*(Atau gunakan pintasan `pnpm --dir web tauri dev`)*

Aplikasi akan otomatis mengompilasi core Rust, membuka server dev Vite di `http://localhost:5173`, lalu meluncurkan jendela native BitChord Windows.

#### Mode UI Development Saja (Web Browser)
Jika Anda hanya ingin mengerjakan tampilan antarmuka (UI/styling) tanpa menjalankan backend Tauri:
```powershell
cd web
pnpm dev
```
Buka browser di `http://localhost:5173`.

---

### 4. Menjalankan Test / Pengujian

- **Menjalankan Unit Test Frontend:**
  ```powershell
  cd web
  pnpm test
  ```

- **Menjalankan Typecheck TypeScript:**
  ```powershell
  cd web
  pnpm typecheck
  ```

- **Menjalankan Unit Test Rust Workspace:**
  ```powershell
  cargo test --workspace
  ```

---

### 5. Membangun Installer Produksi Windows

Untuk menghasilkan bundle installer mandiri (`.msi` dan `.exe`):

```powershell
cargo tauri build
```

Setelah proses kompilasi selesai, file installer siap pakai dapat ditemukan di:
```
target/release/bundle/msi/
target/release/bundle/nsis/
```

---

### 6. Troubleshooting Umum

- **Error: `link.exe not found`:**
  Pastikan Visual Studio C++ Build Tools terpasang dan opsi *"Desktop development with C++"* telah dicentang.
- **Error saat audio device switching:**
  Pastikan perangkat audio Anda tidak dikunci oleh aplikasi lain dalam mode eksklusif (exclusive mode).
- **Error PowerShell script execution:**
  Jika muncul error `execution of scripts is disabled`, buka PowerShell as Administrator dan jalankan:
  ```powershell
  Set-ExecutionPolicy RemoteSigned -Scope CurrentUser
  ```

---

## 📦 Release History

### `v1.83.0` (Current Release - `A` Bump)
- **YouTube Live Stream Playback (`engine.ts`, `resolver.ts`):** Added dedicated live broadcast playback supporting `live-dash` (Shaka) and `live-hls` (`hls.js`, automatically picking the highest-quality audio-only playlist such as itag `234`/`233` and detaching Shaka cleanly to avoid MediaSource conflicts), while skipping clients that omit live manifest URLs.
- **`yt-dlp` Live Fallback (`core-sources/src/ytdlp.rs`):** Extended format selection with muxed HLS fallback when audio-only formats are unavailable on live broadcasts, picking top-level live manifest URLs safely when `is_live` is true.
- **Live Station Mapping & Broadcast Controls (`mappers.ts`, `player.ts`, `useScrubber.ts`, `Lcd.tsx`, `FullScreenPlayer.tsx`):** Fixed `/next` watch-card mapping for live stations tagged as `endpoint`, inferred artist names from subtitle runs, and disabled seeking, crossfade, AutoMix, background upgrades, and premature-EOF recovery while highlighting live state in the LCD and full-screen scrubber.

### `v1.82.0` (`A` Bump)
- **Genuine `youtube.com` Stream Verification:** Runs BotGuard verification in an isolated hidden `youtube.com` worker window (with zero app IPC permissions) and gives SABR enough time to receive freshly minted tokens, eliminating `Stream verification failed` errors.
- **Auto-Managed `yt-dlp` Fallback Provider:** Automatically resolves the exact track via `yt-dlp` (with automatic first-time binary download and silent background execution) whenever YouTube Music clients fail, before falling back to SoundCloud and JioSaavn.
- **Sources Settings Controls:** Adds a `yt-dlp fallback engine` status row with one-click Install/Update and live health checks in **Settings -> Sources -> Backup music clients**.

### `v1.81.3`
- **Fixed 59-Second Audio Cutoff:** Prioritized attested YouTube Music streaming ahead of mobile/VR clients that YouTube caps at 60 seconds, pre-warmed BotGuard on desktop startup, stripped browser `Origin`/`Referer` headers from BotGuard challenge requests, added request timeouts, and retried cleanly when token refreshes collide.
- **Lossless SABR Framing & Protection Detection:** Replaced incremental UMP stream reading so split packet headers across TCP chunks are never dropped, prevented trailing segments from overwriting active stream metadata, matched init vs media segments, and mapped attestation refusals (`SPS 2`) cleanly for immediate recovery.
- **Seamless Failover Without Ping-Pong Loops or Dead Silence:** Stopped mid-stream recovery from resetting excluded clients, allowed recovery loads to retry pacing errors properly, failed fast on early load refusals before waiting 15 seconds, escalated stalled buffer walls proactively without restarting starvation counters, and limited BotGuard invalidation to WebPO clients with one immediate refresh retry.
- **Stall Watchdog, Direct-Stream & Cast Relay Fallback:** Extended the 12-second stall watchdog to catch frozen playback even while status reads `playing`, walked remaining clients when the first returns SABR-only for direct streams/analysis, aligned Cast relay headers per client tag, and added timeout/abort support to desktop bridge calls.

### `v1.81.2`
- **No Self-Pausing Windows Media Control Conflicts:** Disabled competing Chromium media-key handling and background autoplay blocking uniformly across all desktop windows, mapped loading and buffering states to active playback in Windows SMTC, coalesced rapid status updates, and suppressed OS pause/stop echoes during track changes and metadata refreshes.
- **No Unexpected Mid-Song Skips (Premature EOF, AutoMix & Crossfade):** Added premature-end recovery so interrupted streams resume the current song instead of skipping ahead, blocked AutoMix from triggering when track duration is still unavailable during startup, isolated dual-deck SABR requests so Crossfade tracks never collide, and guarded Crossfade against short tracks, non-YouTube queue items, and paused incoming decks.
- **Mid-Stream Stall Recovery & Bounded Auto-Skip:** Added a 12-second stall watchdog that recovers frozen streams at the current position, retries transient failures once before advancing, caps consecutive auto-skips at 3 tracks, keeps UI play/pause status aligned with real audio state, and retries aborted startup play calls cleanly.
- **Backup Source Stability:** Filtered out SoundCloud `/preview/` transcodings even when snippet flags are missing and tagged SoundCloud HLS streams properly.

### `v1.81.1`
- **Smooth YouTube SABR Streaming & Fresh Session Refresh:** Disabled stale `youtubei.js` session caching while keeping the player script cached, restored the `/sw.js_data` referer header, resolved loopback proxy URIs inside the Shaka response filter, isolated dual-deck scheme routing, added `reloadPlaybackContext` handling, and switched recovery to SABR-first with starvation-aware empty UMP pacing protection so playback and seeking past 60s no longer stop with `Empty stream response` or `HTTP 403`.
- **Reliable Desktop BotGuard & Fast Track Switching:** Returned the Tauri bridge immediately before extension detection resolves, checked bridge availability before initializing the BotGuard VM, restored WebPO attestation for `VISIONOS` SABR, and aborted pending interceptors immediately on adapter disposal so stopping or switching tracks completes in milliseconds.
- **Hardened Networking, Download & Cast Fallback:** Synced non-web client User-Agent headers, omitted `content-length` on compressed upstream responses, added `reqwest` connect/keepalive/idle timeouts, matched download headers per YouTube client tag, and added automatic backup source fallback for downloads and Cast.
- **Player Bar Error Recovery:** Added a native `Retry` button directly next to playback error text in the LCD with distinct hover, active, and focus-visible states.

### `v1.81.0`
- **Two-Path In-App Updater (`ota_assets.rs`, `updater.rs`, `commands.rs`, `UpdateBannerAndGate.tsx`):** Added `OverlayAssets` over `tauri::Context::assets` (preserving `http://tauri.localhost` origin, `localStorage`, and `IndexedDB`) with deterministic `BITCHORD_NATIVE_HASH` gating, SHA-256 verification, zip-slip protection, and boot auto-rollback. Minor/patch web-only releases now download a small `~2.99 MB` `bitchord-web-<version>.zip` inside the app (excluding heavy `.onnx`/`.wasm` binaries) and prompt `Reload UI Now` / `Later`.
- **No Auto-Exit After Download (`UpdateBannerAndGate.tsx`, `lib.rs`):** Decoupled downloading from restarting for major and native updates, offering `Restart & Install Now` and `Install on Exit` (silent `-NoRelaunch` apply on natural exit).
- **Liquid Glass Volume Bar (`FullScreenPlayer.tsx`):** Redesigned the full-screen volume bar into a wider `10px` layered Liquid Glass capsule with a `18px` frosted glass thumb, distinct from the flat `6px` song scrubber, while preserving native range keyboard/screen-reader accessibility, mouse-wheel volume, and Bit-Perfect lock behavior.
- **Release Packaging (`scripts/build-web-ota.ps1`):** Added Web OTA bundle and `update-manifest.json` generation to the release workflow.

### `v1.80.2` (`Z` Bump)
- **Playback Failover & Diagnostics (`engine.ts`, `botguard.ts`, `ShakaPlayerAdapter.ts`, `proxy.rs`):** Handled `RECOVERABLE` `Server streaming error` refusals mid-stream so playback switches clients instead of stalling, added a bridge fallback when direct `BotGuard Create` fetches fail, split `HTTP_ERROR` into actionable LCD messages (`Stream verification failed`, `Empty stream response`, `Stream interrupted`, `Stream connection failed`), tracked concurrent `AbortController` instances in a `Set`, and logged sanitized loopback proxy transport failures.
- **Copy Playback Log in Settings (`SettingsPage.tsx`, `trackLog.ts`):** Added a searchable `Copy playback log` action that exports the last 200 log entries plus session metadata with loopback URLs and tokens redacted.
- **Uniform Capsule Bars & Volume Slider (`FullScreenPlayer.tsx` and horizontal bars):** Replaced elliptical `rounded-full` (`50%`) horizontal tracks, grab handles, progress bars, drop indicators, and the `Open Panel` pill button with `rounded-pill` (`1000px`), and added keyboard focus rings and subtle hover/active feedback on the full-screen volume thumb.

### `v1.80.1` (`Z` Bump)
- **Preserved Mid-Track Playback Fallback Reason (`player.ts`):** Passed the sanitized mid-track stream failure message (`fallbackReason`) through `startAt` when switching to `backupOnly` recovery, so if backup sources also fail to play the track, the UI reports the real underlying playback error instead of a generic fallback message.

### `v1.80.0` (`Y` Bump)
- **Quality-Tiered Addons & Runtime Caching (`core-sources`, `core-auth`, `src-tauri`):** Added `StreamQualityTier` (`Lossless` / `High` / `Low`) routing, `AddonRuntimeCache` (`sources_clear_addon_caches`), `search_metadata` option in `StoredAddonConfig`, adaptive `transport` (`dash`/`hls`), `hi_res`, `dolby_atmos`, and `quality_label` fields, plus expanded lossless capability detection (`24-bit`, `wav`, `hi_res`).
- **DASH Playback & Queue-Ahead Source Prefetching (`player.ts`, `sourceResolver.ts`):** Integrated Shaka Player DASH playback (`isDashStream`) for adaptive addon streams routed through the local proxy, and added upcoming-queue source prefetching (`prefetchUpcomingSources`, up to 3 tracks ahead) for instant lossless playback transitions.
- **Manifest Offline Downloads (`core-downloads/manifest_download.rs`, `downloadHelper.ts`):** Added DASH (`MPD`) `SegmentTemplate`/`SegmentTimeline` and HLS (`M3U8`) segment parsing, DRM (`ContentProtection`) rejection, segment merging, and lossless addon offline download resolution (`resolveDownloadSource` honoring `allowDownloads`).
- **Bulk Addon Importer (`SourcesPage.tsx`, `SourceModals.tsx`):** Added `BulkAddonImportModal` to import up to 50 addon URLs per batch with live progress, duplicate skipping, and per-line error reporting (+ expanded Rust & TypeScript unit tests).

### `v1.73.0` (`A` Bump)
- **Encrypted Cloud YouTube Music Linking (`0002_user_linked_services.sql`, `bitchord-auth`):** Added an isolated `public.user_linked_services` table (strictly accessible via `service_role`) and authenticated `yt-link-status`, `yt-link-save`, `yt-link-get`, and `yt-link-delete` Edge Function endpoints encrypting YouTube signing cookies with AES-GCM (`YT_LINK_ENC_KEY`).
- **Tauri Vault Export/Import & Safe Rollback (`src-tauri/commands.rs`, `tauriBridge.ts`):** Added `yt_export_session_payload` and `yt_import_session_payload` commands validating `SAPISID` / `__Secure-*PAPISID` cookies and automatically restoring prior local DPAPI/ephemeral vault state if Google rejects a synced session.
- **Cross-Device Sync & Account UI (`ytLinkSync.ts`, `cloudSync.ts`, `QuickSignInModal.tsx`, `AccountIntegrationsPage.tsx`, `AccountButton.tsx`):** Automatically syncs and restores YouTube Music sessions on BitChord Account sign-in, detects local vs. cloud session conflicts, updates the account menu with direct Connect/Reconnect actions, and adds `ytLinkSync.test.ts` + expanded `QuickSignInModal.test.tsx`.

### `v1.72.1` (`Z` Bump)
- **Global DP Lyric & Word Alignment (`ugLyricsSync.ts`):** Replaced lookahead matching with global monotonic dynamic programming supporting 1-to-1, split, and merged lyric lines, word-level chord interpolation, monotonic segment clamping, and `versionMismatch` detection when synced lyrics do not match the Ultimate Guitar sheet.
- **Timeline Search, Filtering & Version Matching:** Switched `chordAtTime` (`chordTimeline.ts`) and `activeRowIndex` (`chordLyricsAlign.ts`) to monotonic upper-bound lookups so silence/gaps never jump to the end, tightened UG candidate matching (`ultimateGuitar.ts`, `useChordSheet.ts`), and filtered remix, sped-up, slowed, nightcore, lo-fi, and karaoke titles (`isIncompatibleVersionTitle`).
- **Sheet Auto-Scroll, `LyricClock` & Explicit Audio Fallback (`ChordsPanel.tsx`, `ChordLyricsSheet.tsx`):** Added smooth `LyricClock` chord pacing, non-interfering scroll containers with a 4-second manual pause and **Follow song** resume button, and an explicit `"Chords not available"` card with **Try audio estimate** opt-in (+ expanded unit tests).

### `v1.72.0` (`A` Bump)
- **Ultimate Guitar Chord Sheets Integration:** Extended `core-lyrics` proxy rules for `www.ultimate-guitar.com` and `tabs.ultimate-guitar.com` (+ unit tests) and added `ultimateGuitar.ts` + `useChordSheet.ts` to search, rank, parse (`js-store`), switch tab versions (`v1`/`v2`/ratings), open tabs externally, and cache parsed sheets in IndexedDB v2 (`chordsDb.ts`, 7-day TTL / 200-track LRU).
- **Synced Chord-over-Lyrics Sheet (`ChordLyricsSheet`):** Added interactive chord-above-lyrics alignment for both Ultimate Guitar sheets (`ugLyricsSync.ts`) and local audio chord timelines (`chordLyricsAlign.ts`), supporting timestamped section/instrumental dividers, active line auto-scroll, click-to-seek, and source switching (`Ultimate Guitar` ↔ `Audio analysis`).
- **Expanded Voicings & Interactive Chord Preview:** Extended `guitarVoicings.ts`, `GuitarDiagram.tsx`, and `ChordsPanel.tsx` with tab-supplied `applicature` voicings, extended/slash chord fingerings, collapsible Diagram stage, and instant chord preview clicks (+ unit tests across `ultimateGuitar`, `ugLyricsSync`, `chordLyricsAlign`, and `ChordsPanel`).

### `v1.71.0` (`A` Bump)
- **Guitar Chords Panel & Full-Screen Integration:** Added an opt-in Guitar Chords button and panel in `FullScreenPlayer` (`ChordsPanel.tsx`) with both a standalone synced progression grid (click-to-seek + next chord preview) and a compact `With lyrics` strip above synced lyrics, toggled via `AppearanceSettingsPage` (`Hidden & Experimental`) and indexed in `SettingsPage` search.
- **Synced Worker Analysis, Live Audio Fallback & Caching:** Added background Essentia.js `TonalExtractor` chord and key timeline extraction (`chords.worker.ts`, `chordAnalyzer.ts`) cached in IndexedDB (`chordsDb.ts`, up to 200 tracks), paired with a real-time Web Audio `AnalyserNode` chroma template detector (`tapMasterAnalyser`, `liveChordDetector.ts`) while tracks analyze or stream without direct decode.
- **Fretboard Diagrams, Transpose, Smart Capo & Sync:** Added multi-voicing interactive SVG guitar diagrams (`GuitarDiagram.tsx`, `guitarVoicings.ts`), per-track Transpose (`-6` to `+6` semitones), Capo (`0` to `7`) with automatic Smart Capo suggestions, and cross-device preference sync (`guitarChordsEnabled` in `ui.ts` & `cloudSync.ts`, + unit tests).

### `v1.70.1` (`Z` Bump)
- **YouTube Stream Proxy Header Hardening:** Stripped Chromium WebView client hints (`sec-ch-ua*`, `cookie`, `dnt`, `priority`) for non-web YouTube playback clients (`VISIONOS`, `IOS`, `ANDROID_VR`, `ANDROID`) and added dedicated `WEB_REMIX` origin rules plus secret-redacted 401/403 proxy refusal logging (`core-youtube/src/proxy.rs`).
- **Direct-to-SABR Stream Recovery:** Updated `YouTubeEngine` to remember mid-stream HTTP 401/403 direct refusals per track and recover automatically over SABR streaming, while preserving real stream errors when falling back across clients (+ expanded `youtubeFallback.test.ts`).
- **Sanitized Error Notices & LCD Polish:** Added `errorSanitizer.ts` to redact loopback proxy URLs, tokens, and raw Shaka codes from player UI error messages across `player.ts` and `engine.ts`, and enhanced `Lcd` error readout accessibility (`role="status"`, `aria-live`, `title`, `select-none`, + `Lcd.test.tsx`).

### `v1.70.0` (Large Milestone / `Y` Bump)
- **BitChord Accounts & Authentication:** Introduced standalone BitChord Accounts (`supabase/migrations/0001_bitchord_accounts_and_sync.sql`, `supabase/functions/bitchord-auth`, `accountStore.ts`, `supabaseClient.ts`) supporting account registration with live username availability checks, sign-in via `@username` or email, 6-digit OTP password reset, profile display name updates, and in-app password changes.
- **Cross-Device Cloud Sync:** Added bidirectional cloud synchronization (`cloudSync.ts`, `customAlbumsDb.ts`, `tasteStore.ts`, `player.ts`, `ui.ts`, `statsApi`) across **Custom Albums** (including deletion tombstones), **Listening Stats**, **Smart AutoPlay Taste Memory**, and **Portable UI & Playback Settings** (theme, background style, layout, EQ, balance, quality, DSP toggles).
- **Encrypted Vault Isolation & Desktop UI Integration:** Extended `core-auth` DPAPI storage (`vault.rs`) and `src-tauri` commands with isolated BitChord session persistence (`Save to PC` / temporary session promotion) and device identity tracking, alongside redesigned `QuickSignInModal`, `AccountButton`, `AppShell`, and `AccountIntegrationsPage` controls (+ unit tests across Rust & TypeScript).

### `v1.66.1` (`Z` Bump)
- **YouTube-Only Search Suggestions & Identity Sync:** Added `getMusicBrowseClient()` (`innertube.ts`) so search autocomplete matches the active signed-in or anonymous session without initializing the full player bundle, falling back cleanly to anonymous YouTube browse and Google query suggestions (`fetchGoogleYtSuggestFallback`) while keeping backup tracks out of YouTube search (+ `fetchSuggestions.test.ts`).
- **Cleaner Search Dropdown & Page State:** Updated `SearchField` (+ `SearchField.test.tsx`) to keep the suggestion menu closed when results are loading or empty, and removed stale backup-search banners in `HomePage` and `SearchPage`.
- **Playback-Focused Backup Failover:** Narrowed backup catalog fallback (`SoundCloud`, `JioSaavn`, enabled addons) strictly to stream resolution & AutoPlay continuity in `SourcesPage`, `core-sources`, and `src-tauri`, removing redundant backup search/suggest Tauri IPC commands.

### `v1.66.0` (`A` Bump)
- **Instant Search Suggestions & Fallback:** Decoupled autocomplete from heavy player script initialization, prevented Clear button blur races, added loading/fallback dropdown states (`SearchField`), and wired backup suggestions so typing always shows suggestions even if YouTube Music lags or is down.
- **Early Auto-Pause & Resume Recovery Fix:** Recovered from all critical mid-stream Shaka errors (not just HTTP 401/403), suppressed false SMTC/MediaSession dual pause signals on Windows, added `AudioContext` state auto-resume, HLS stream support (`hls.js`), and automatic reload in `togglePlay` / `<audio>` error listeners so interrupted tracks never stay stuck unplayable.
- **Expanded YouTube Client Fallback:** Added mobile/VR fallback clients (`ANDROID_VR`, `IOS`, `ANDROID`) to the YouTube resolver (`resolver.ts`, `proxy.rs`), added bidirectional signed <-> anonymous failover (`engine.ts`), and cleared stale transient client exclusions on retry to resolve `"No YouTube client would play this track"`.
- **Backup Music Clients (SoundCloud + JioSaavn + Addons):** Added built-in SoundCloud v2 client (`core-sources/src/soundcloud.rs`, `fallback.rs`) with automatic search, suggestions, HLS/MP3 playback, and AutoPlay failover when YouTube Music is unavailable, plus `Auto-fallback when YouTube Music is unavailable` toggle and health check probes in `SourcesPage`.

### `v1.65.1` (Minor / `Z` Bump)
- **Floating Search Bar Polish:** Updated `SearchPage` so the sticky frosted search pill floats directly over the page backdrop without a dark opaque/blurred bar container behind it (+ `SearchField` test).

### `v1.65.0` (`A` Bump)
- **Window Startup & State Persistence:** Added **Window Startup** preference (`Remember Last Window`, `Always Start Maximized`, `Always Start Fullscreen`) in `AppearanceSettingsPage` & `DesktopPrefs`, with multi-monitor safe bounds restoration (`core-auth/window_state.rs`, `src-tauri/window_state.rs`), debounced window geometry saving, and flush-on-exit handling (+ tests).

### `v1.64.0` (`push 3` / `A` Bump)
- **Full-Window Ambient Background Gradient:** Added configurable `Background Style` (`Full Gradient (New)` vs. `Sidebar Only (Current)`) in `AppearanceSettingsPage` & `ui.ts`, extending blurred track artwork (with radial scrims and fallback warm gradient) across `AppShell` (`tokens.css`, + tests).

### `v1.63.0` (`push 3` / `A` Bump)
- **Custom Albums:** Added custom album creation & management (`CustomAlbumPage`, `AlbumEditorModal`, `customAlbumsDb`) integrated into `Sidebar`, `LibraryOverviewPage`, and `TrackMenu`.
- **Smart Recommendations:** Refined recommendation candidate sources and ranking (`candidateSources.ts`, `ranker.ts`, + tests).

### `v1.62.0` (`push 3` / `A` Bump)
- **Smart Recommendations & Autoplay:** Added the `playback/recommend` engine, integrated preference/history-aware track recommendations into `UpNext` and `player.ts`, and added recommendation controls in `PlaybackSettingsPage`.

### `v1.61.4` (Minor / `Z` Bump)
- **Shell, Sidebar & Title Bar Polish:** Refined `AppShell`, `Sidebar`, `TitleBar`, and CSS styling tokens (+ updated `routes` & `SidebarToggle` tests), along with standardized user-friendly release notes templates.

### `v1.61.3` (Minor / `Z` Bump)
- **Autoplay Queue & Radio Improvements:** Refined radio fetching (`api.ts`, `fetchRadio.test.ts`), configurable autoplay queue size (`player.ts`, `autoplayQueueSize.test.tsx`), and `PlaybackSettingsPage` / `SettingsPage` options.

### `v1.61.2` (Minor / `Z` Bump)
- **Spacebar Play/Pause Fix:** Updated `useKeyboardShortcuts.ts` (+ tests) so Space consistently toggles Play/Pause instead of activating focused UI buttons/links (such as window maximize or fullscreen), while preserving text input behavior.

### `v1.61.1` (Minor / `Z` Bump)
- **Shortcuts, AutoDJ & Playback Fixes:** Refined `useKeyboardShortcuts.ts` (+ tests), `autodj.ts`, and `player.ts` (+ `playerSwitchAndUpgrade.test.ts`).

### `v1.61.0` (`push 3` / `A` Bump)
- **UI & Search Polish:** Refined `SearchField` (+ tests), `FullScreenPlayer`, CSS tokens (`tokens.css`, `global.css`), `.gitignore`, and updated `.agents/rules/push-and-release.md` to the `X.YA.Z` (`push 1/2/3/4`) versioning workflow.

### `v1.6.0` (Medium)
- **Unified Device Pairing & QR Decode:** Consolidated device pairing (`DevicePairingSection.tsx`, `mobile_pairing.rs`, `mobile_sync.rs`, `DesktopPairMobileModal`, `QuickSignInModal`), added `qrDecode.ts` (+ tests), and removed legacy `session_key.rs` / `quick_login.rs` / `OneKeySessionSection.tsx`.
- **Player & Volume Controls:** Added `useVolumeWheel.ts` and refined `VolumeControl` and `FullScreenPlayer` (+ tests).

### `v1.5.1` (Minor)
- **Quick Sign-In & Pairing Code UI:** Added `PairingCodeBoxes` (+ tests) and refined `quick_login.rs`, `OneKeySessionSection`, and `QuickSignInModal`.

### `v1.5.0` (Medium)
- **Desktop-to-Mobile Pairing:** Added `mobile_pairing.rs`, `DesktopPairMobileModal` (+ tests), and enhanced `mobile_sync.rs`, `vault.rs`, `prefs.rs`, and `OneKeySessionSection` for seamless desktop-mobile pairing.

### `v1.4.2` (Minor)
- **Navigation & Shortcuts:** Added `navigationHistory.ts` (+ tests) and `BackButton.tsx`, refined `TitleBar`, `MobileTopBar`, `SubpageHeader`, `AppShell`, `PlayerBar`, and keyboard shortcut handling (`useKeyboardShortcuts.ts`).

### `v1.4.1` (Minor)
- **CI/CD Fix:** Fixed `.github/workflows/release.yml` so `cargo tauri build` skips re-running `beforeBuildCommand` (preventing `BitChord-main/web/app` resolution error) and enforces strict PowerShell error handling.

### `v1.4.0` (Medium)
- **Cast & Discovery Enhancements:** Upgraded CastV2 protocol, device discovery, and media relay (`castv2.rs`, `discovery.rs`, `relay.rs`), alongside `CastModal` UI and test improvements.
- **Updater & Focus Modality:** Refined `updater.rs` and `UpdateBannerAndGate`, added keyboard/mouse `focusModality` tracking (`focusModality.ts`), and polished `AudioOutputModal`, `ShortcutsModal`, `TitleBar`, and `DeveloperWatermark`.

### `v1.3.1` (Minor)
- **Build & Toolchain Fix:** Updated `crates/core-playback/build.rs`, `.cargo/` configuration, and `.agents/skills/bitchord-release-build/SKILL.md`.

### `v1.3.0` (Medium)
- **Cast & Discovery Upgrades:** Enhanced Cast device discovery and probing (`discovery.rs`, `probe.rs`), upgraded `CastModal` UI, and added cast/tray tests (`castAndTray.test.tsx`).
- **Updater, Release Notes & Routing:** Improved `updater.rs`, `UpdateBannerAndGate`, `ReleaseNotesMarkdown`, `AppShell`, `PlayerBar`, and `routes.tsx` (+ `routes.test.tsx`).

### `v1.2.0` (Medium)
- **Quick Sign-In & One-Key Session:** Added QR-based Quick Sign-In (`quick_login.rs`, `QuickSignInModal`, `QrCodeSvg`), One-Key Session key (`session_key.rs`, `OneKeySessionSection`), and enhanced DPAPI vault & auth flows (`vault.rs`, `youtube.rs`, `spotify.rs`).

### `v1.1.1`
- **Session & Output Defaults:** Refined session & audio output defaults (`player.ts`, `sessionAndOutputDefaults.test.ts`), `useScrubber`, `AppShell`, `routes.tsx`, and Tauri `lib.rs` initialization.
- **Workspace Customizations:** Added `.agents/rules/push-and-release.md` and `.agents/skills/bitchord-release-build/SKILL.md`.

### `v1.1.0`
- **Auto-Updater & Release Notes:** Enhanced `updater.rs` and `UpdateBannerAndGate` with rich Markdown release notes rendering (`ReleaseNotesMarkdown`), `TitleBar` update indicator, and `.github/` workflow support.

### `v1.0.0`
- **Full Desktop Release:** Production-ready Windows installers (`.msi` and `.exe` NSIS).
- **Audio & Playback:** ASIO & DSD/DoP support, Bit-Perfect bypass mode, audio device hotplugging, audio tap worklet, direct stream resolver, and seamless source switching / quality upgrade.
- **Casting & External Sources:** CastV2 & DLNA casting (`CastModal`), `core-sources` (WebDAV, SMB, JioSaavn, FLAC addon), and system tray preferences.
- **Sync, Updates & UI:** Mobile playback/stats sync (`mobile_sync.rs`), built-in auto-updater / version gate (`updater.rs`), customizable shortcuts (`ShortcutsModal`), collapsible sidebar, Developer Watermark, and custom scrollbar styling.

### `v0.8.0-beta.808`
- **Audio & Playback:** Added ASIO output (`asio.rs`) and DSD/DoP enhancements (`dsd.rs`), Bit-Perfect bypass mode (disables Web Audio EQ & software volume for bit-exact DAC output), audio device hotplugging, audio tap worklet, direct stream resolver, and seamless source switching / quality upgrade.
- **Casting & External Sources:** Added CastV2 & DLNA casting (`CastModal`), `core-sources` (WebDAV, SMB, JioSaavn, FLAC addon via `scripts/run-flac-addon.ps1`), and system tray close-behavior preferences.
- **UI & Shell:** Added Developer Watermark, collapsible sidebar toggle with keyboard shortcut (`SidebarToggleButton`), customizable keyboard shortcuts modal (`ShortcutsModal`), refined `TitleBar`, `AppShell`, `FullScreenPlayer`, and custom scrollbar styling.
- **Sync & Updates:** Added mobile playback/stats sync (`mobile_sync.rs`) and built-in auto-updater / version gate (`updater.rs`, `UpdateBannerAndGate`).

### `v0.1.0-beta.1`
- Initial desktop pre-release for Windows.
- Implemented Rust audio pipeline (`core-playback`), WASAPI low-latency output, audio device hotplugging, and 10-band Web Audio EQ.
- Integrated synced lyrics (LRCLIB, Kugou, YouTube captions) with side panel & full-screen view.
- Added Windows SMTC media transport keys and DPAPI credential protection.
- Added SQLite listening tracker (`core-stats`) and interactive Replay cards.
- Integrated search shortcut navigation, context menu system, and queue timeline.

---

## 📜 License

This project is licensed under the [GNU General Public License v3.0](LICENSE).
