# Unified Rust App Installer — Architecture & Build Blueprint

A blueprint for building a single desktop application in **Rust** that catalogs, downloads, verifies, installs, updates, launches, and uninstalls all of your applications from one place (similar to *JetBrains Toolbox*, *Steam*, or *Epic Games Launcher*).

---

## 1. High-Level Architecture

The cleanest way to build this is to split the project into two layers:
1. **`installer-core` (Rust library):** Handles manifests, downloads, checksum verification, extraction/installation, local state tracking, and OS shortcuts.
2. **UI Frontend (Tauri v2 or pure Rust GUI):** Renders your app catalog, progress bars, install/update/launch buttons, and settings.

```mermaid
flowchart LR
    subgraph Remote["Remote Hosting (GitHub Releases / R2 / S3)"]
        Catalog["catalog.json (App Index + Checksums)"]
        Artifacts["App Binaries (.zip / .msi / .exe)"]
    end

    subgraph Hub["Rust Installer Hub"]
        UI["Desktop UI (Tauri v2 or egui/iced)"]
        Core["installer-core (Async Engine)"]
        State["Local State (installed.json / SQLite)"]
    end

    subgraph OS["Local Machine"]
        AppsDir["Managed Apps Folder"]
        Shortcuts["Start Menu / Desktop Shortcuts"]
    end

    Catalog -->|1. Fetch & Verify| Core
    Core -->|2. Diff versions| State
    UI <-->|3. Commands & Progress Events| Core
    Artifacts -->|4. Stream Download + SHA-256| Core
    Core -->|5. Extract / Run Installer| AppsDir
    Core -->|6. Create Shortcuts| Shortcuts
```

---

## 2. Choosing the UI Stack in Rust

You have three strong options depending on how polished you want the UI to look versus keeping the codebase 100% Rust:

| Approach | Crates / Tools | Pros | Cons | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **Tauri v2** *(Recommended)* | `tauri`, `tauri-plugin-updater`, HTML/CSS/TS (or Svelte/React) | Modern, polished UI (cards, animations, themes), tiny binary (~5–10 MB), built-in self-updater & IPC streaming channels | Requires a small web frontend alongside Rust | A consumer-ready app store / launcher feel |
| **Pure Rust GUI** | `eframe` (`egui`) or `iced` | 100% Rust, single binary, fast compile/runtime, zero JS tooling | Harder to style like a modern storefront | Internal tools, developer utilities, minimal footprint |
| **CLI / TUI** | `clap`, `ratatui`, `indicatif` | Scriptable, great for automation/CI, very fast to build | Not ideal for non-technical end users | Power users or as a secondary interface sharing `installer-core` |

> **Tip:** Because all heavy lifting lives in `installer-core`, you can start with a CLI to test the entire install pipeline, then drop Tauri v2 or `egui` on top without rewriting core logic.

---

## 3. Recommended Cargo Workspace Layout

```text
app-installer/
├── Cargo.toml                 # Workspace root
├── crates/
│   └── installer-core/        # Pure Rust engine (no UI dependencies)
│       ├── src/
│       │   ├── lib.rs
│       │   ├── catalog.rs     # Remote manifest schema & fetching
│       │   ├── download.rs    # Streaming downloads, retries, cancellation
│       │   ├── verify.rs      # SHA-256 & optional Ed25519 signature checks
│       │   ├── install.rs     # Archive extraction, silent MSI/EXE runners
│       │   ├── state.rs       # Local installed-apps registry (JSON/SQLite)
│       │   ├── os.rs          # Shortcuts, PATH, registry, app launching
│       │   └── error.rs       # Typed errors (thiserror)
│       └── Cargo.toml
├── apps/
│   ├── installer-cli/         # Optional CLI for testing & automation
│   └── installer-gui/         # Tauri v2 (src-tauri + frontend) OR egui app
└── catalog-example.json       # Sample remote catalog manifest
```

---

## 4. What's Needed: Core Building Blocks

### A. Remote Catalog Manifest (`catalog.json`)
Your installer needs a single source of truth hosted over HTTPS that describes every app you offer. When the hub opens, it fetches this file and compares it against what's installed locally.

```json
{
  "schema_version": 1,
  "updated_at": "2026-12-08T12:00:00Z",
  "apps": [
    {
      "id": "my-video-tool",
      "name": "My Video Tool",
      "summary": "Fast local video transcoder",
      "category": "Media",
      "icon_url": "https://cdn.example.com/icons/my-video-tool.png",
      "latest_version": "1.4.2",
      "releases": {
        "windows-x86_64": {
          "url": "https://cdn.example.com/releases/my-video-tool-1.4.2-win64.zip",
          "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          "size_bytes": 48234496,
          "install_type": "portable_zip",
          "entrypoint": "my-video-tool.exe"
        }
      }
    },
    {
      "id": "my-legacy-app",
      "name": "Legacy Suite",
      "summary": "App packaged as an MSI installer",
      "category": "Utilities",
      "icon_url": "https://cdn.example.com/icons/legacy.png",
      "latest_version": "2.1.0",
      "releases": {
        "windows-x86_64": {
          "url": "https://cdn.example.com/releases/legacy-2.1.0.msi",
          "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
          "size_bytes": 24117248,
          "install_type": "msi",
          "requires_elevation": true,
          "silent_args": ["/i", "{file}", "/qn", "/norestart"],
          "detect": {
            "registry_display_name": "Legacy Suite",
            "executable_rel_path": "LegacySuite.exe"
          }
        }
      }
    }
  ]
}
```

### B. Hosting, Distribution & Live Download Counts
You need somewhere to host `catalog.json` and your app archives/installers:
- **Existing Site (`design-demo.co.uk`):** Your site already serves `https://design-demo.co.uk/programs/index.json` (which includes `downloads` per app) and tracks downloads via `https://design-demo.co.uk/download_program.php?id=<app_id>`.
  - **Displaying counts:** Deserialize the `downloads: u64` field from `index.json` into each app card and sum it for a Total Suite Downloads stat.
  - **Incrementing counts automatically:** Have `installer-core` download binaries through `download_program.php?id=<app_id>` (following redirects with `reqwest`) so installs from the Rust Hub increment your website's live counter just like browser downloads, and optimistically bump the count in the UI immediately.
- **Alternative Hosts (if you ever scale out):** GitHub Releases, Cloudflare R2 / AWS S3 + CDN, or any static HTTPS server.

### C. Async Download Manager
Downloading large apps requires streaming directly to disk (never loading a 500 MB installer into RAM):
- **Streaming chunks:** Use `reqwest` with `Response::chunk()` and `tokio::fs::File`.
- **Progress reporting:** Emit `{ downloaded_bytes, total_bytes, speed_bps }` events to the UI (e.g., via `tauri::ipc::Channel` in Tauri v2, or a `tokio::sync::mpsc` channel in `egui`).
- **Concurrency & Queueing:** Allow queuing multiple app installs with a `tokio::sync::Semaphore` (e.g., max 2–3 concurrent downloads).
- **Resumable downloads (optional):** Support HTTP `Range` headers so interrupted downloads can resume from `.part` temp files.

#### Example: Streaming Download + On-the-Fly SHA-256 Verification
```rust
use sha2::{Digest, Sha256};
use std::path::Path;
use tokio::io::AsyncWriteExt;

pub async fn download_and_verify(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_sha256: &str,
    on_progress: impl Fn(u64, Option<u64>),
) -> Result<(), Box<dyn std::error::Error>> {
    let mut res = client.get(url).send().await?.error_for_status()?;
    let total_size = res.content_length();

    let mut file = tokio::fs::File::create(dest).await?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;

    while let Some(chunk) = res.chunk().await? {
        file.write_all(&chunk).await?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;
        on_progress(downloaded, total_size);
    }

    file.flush().await?;

    let actual_hash = hex::encode(hasher.finalize());
    if actual_hash != expected_sha256.to_lowercase() {
        let _ = tokio::fs::remove_file(dest).await;
        return Err(format!("Checksum mismatch: expected {expected_sha256}, got {actual_hash}").into());
    }

    Ok(())
}
```

### D. Security & Integrity
An installer downloads and executes code on users' machines—security is critical:
1. **HTTPS only:** Use `reqwest` with `rustls-tls` to enforce TLS.
2. **SHA-256 Verification:** Always verify every downloaded archive/binary against the hash in `catalog.json` before extracting or running it.
3. **Manifest Signing (Strongly Recommended):** Sign `catalog.json` with an **Ed25519** private key (kept in your CI/CD secrets) and embed the public key in your Rust installer. Verify the signature on `catalog.json` before trusting any download URLs or hashes.
4. **Zip-Slip Protection:** When extracting `.zip` or `.tar.gz` archives, always use safe path resolution (e.g., `zip::ZipArchive::enclosed_name()`) to prevent path traversal attacks.

### E. Installation Strategies (Portable, `.msi`, and `.exe`)
How your hub installs each app depends on how your apps are packaged:

1. **Managed Portable Archives (`.zip` / `.tar.zst`) & Standalone `.exe` — *Simplest UX***
   - Extract the archive (or copy the standalone `.exe`) into a user-writable directory (e.g., `%LOCALAPPDATA%\MyAppHub\apps\<app_id>\<version>`).
   - **No UAC admin prompts required.**
   - Clean, deterministic uninstall (delete the folder + Start Menu/Desktop `.lnk` shortcut).
   - **Atomic updates:** Extract new version into a staging folder → verify → switch the active version pointer → remove old version. If anything fails, the previous version still works.

2. **Prebuilt `.msi` Installers (Standardized via `msiexec.exe`)**
   - Download to a temp cache (`%TEMP%\MyAppHub\`), verify SHA-256, and invoke Windows Installer:
     - **Silent Install:** `msiexec /i "<path>\app.msi" /qn /norestart /l*v "<path>\install.log"` *(use `/qb` for a basic progress bar)*.
     - **Silent Uninstall:** `msiexec /x {PRODUCT-CODE-GUID} /qn /norestart`.
   - **Exit Codes:** `0` = success, `3010` = success (reboot recommended), anything else = failure (surface `install.log` for debugging).

3. **Prebuilt `.exe` Installers (Configured per App in `catalog.json`)**
   - `.exe` silent flags depend on the packager that built them:
     - **Inno Setup:** `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART`
     - **NSIS:** `/S` *(case-sensitive)*
     - **WiX Burn:** `/quiet /norestart`
     - **InstallShield:** `/s /v"/qn"`
     - **Interactive fallback:** If an `.exe` has no silent mode, launch it normally and wait for the process to exit.
   - Store each app's `silent_args` and `requires_elevation` flag in `catalog.json` so the Rust engine stays generic.

4. **Handling Windows UAC (Admin Elevation)**
   - Installers writing to `C:\Program Files\` require Administrator privileges; a normal `std::process::Command` call will fail with **OS Error 740 (`ERROR_ELEVATION_REQUIRED`)**.
   - **Three strategies:**
     1. **Per-user mode (zero UAC):** Pass per-user flags when supported (`MSIINSTALLPERUSER=1` for MSI, `/CURRENTUSER` for Inno Setup).
     2. **Per-app elevation:** Use Windows `ShellExecuteExW` with the `"runas"` verb (via the `windows` crate) and wait on the returned process handle (`WaitForSingleObject` + `GetExitCodeProcess`).
     3. **Single UAC prompt for batch installs *(Recommended for "Install All")*:** Spawn **one** elevated worker process (e.g., `my-hub-worker.exe --plan queue.json`) that executes all queued elevated `.msi`/`.exe` installs sequentially, so the user clicks **Yes** on UAC **once** instead of once per app.

5. **Detecting, Launching & Uninstalling `.msi`/`.exe` Apps**
   - **Detection & Version Check:** Query the Windows Uninstall registry keys (`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`, `HKLM\SOFTWARE\WOW6432Node\...\Uninstall`, and `HKCU\...`) using the `winreg` crate by `ProductCode` or `DisplayName`. This also detects apps already installed before the hub was used.
   - **Launching:** Resolve `InstallLocation` from the registry (or a known path in `catalog.json`) + `executable_rel_path`.
   - **Uninstalling:** Execute `QuietUninstallString` / `UninstallString` from the registry (or `msiexec /x {ProductCode} /qn`).

### F. Local State Management
Store what's currently installed in `%LOCALAPPDATA%\MyAppHub\state.json` (or SQLite via `rusqlite` if you want install history, logs, and settings):
- Installed `app_id`, `version`, `install_path`, `installed_at`, and `install_type`.
- On startup (and periodically), compare `state.json` versions against `catalog.json` using the `semver` crate to show **"Install"**, **"Update"**, or **"Launch"** buttons.
- **Health check:** Verify the expected executable still exists on disk in case the user manually deleted an app folder.

### G. OS Integration
- **Standard paths:** Use the `directories` crate (`ProjectDirs`) so config, cache, and app installs land in the proper OS locations (`%LOCALAPPDATA%` on Windows, `~/Library/Application Support` on macOS, `~/.local/share` on Linux).
- **Shortcuts:**
  - **Windows:** Create `.lnk` shortcuts in the Start Menu (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\<YourSuite>`) and optionally on the Desktop.
  - **Linux:** Write `.desktop` files to `~/.local/share/applications/`.
  - **macOS:** Place `.app` bundles in `~/Applications/`.
- **Launching:** Spawn the app with `std::process::Command::new(exe_path).spawn()`.
- **Uninstalling:** Check if the app process is running (warn/close it first), remove the app directory, remove shortcuts, and update local state.

### H. Self-Updating the Installer Hub
Your installer app itself will need bug fixes and new features:
- **If using Tauri v2:** Use `tauri-plugin-updater` with `"createUpdaterArtifacts": true` in `tauri.conf.json`. It handles signed updates, progress channels, and automatic restarts out of the box.
- **If using Pure Rust (`egui`/`iced`):** Use the `self_update` crate or build a small updater helper that replaces the binary on restart.

### I. Code Signing & OS Trust (Windows / macOS)
If you distribute this installer to other people (not just yourself):
- **Windows:** Unsigned `.exe` / `.msi` installers trigger **Windows Defender SmartScreen** warnings ("Windows protected your PC"). To avoid this, sign both the hub and your apps using **Azure Trusted Signing** or an **OV/EV Code Signing Certificate**.
- **macOS:** Requires an **Apple Developer ID** certificate and Apple **Notarization** to pass Gatekeeper.

---

## 5. Recommended Rust Crates

| Responsibility | Crate(s) | Notes |
| :--- | :--- | :--- |
| Async Runtime | `tokio` | Multi-threaded async I/O, processes, channels |
| HTTP & Streaming | `reqwest` (`rustls-tls`) | Async downloads with `Response::chunk()` |
| Serialization | `serde`, `serde_json` | Parsing `catalog.json` and `state.json` |
| Version Comparison | `semver` | Comparing installed vs. latest versions |
| Hashing & Signing | `sha2`, `hex`, `ed25519-dalek` | File integrity & manifest signature verification |
| Archive Extraction | `zip`, `flate2`, `tar`, `zstd` | Unpacking portable app bundles |
| OS Paths | `directories` | Cross-platform AppData / config / cache paths |
| Windows Integration | `windows` or `mslnk`, `winreg` | Shortcuts, registry, ShellExecute (UAC) |
| Process Detection | `sysinfo` | Checking if an app is running before updating/uninstalling |
| Error Handling | `thiserror`, `anyhow` | Clean library errors (`thiserror`) & app errors (`anyhow`) |
| Logging | `tracing`, `tracing-subscriber` | Rotating log files for debugging install failures |
| GUI | `tauri` (v2) **or** `eframe` / `iced` | Desktop UI layer |

---

## 6. Phased Implementation Roadmap

### Phase 1 — Core Engine & CLI MVP
- [ ] Set up Cargo workspace (`installer-core` + `installer-cli`).
- [ ] Define `Catalog` and `InstalledState` structs with `serde`.
- [ ] Implement fetching `catalog.json`, streaming downloads with SHA-256 verification, and `.zip` extraction.
- [ ] Support `list`, `install <app>`, `update <app>`, `launch <app>`, and `uninstall <app>` from the CLI.

### Phase 2 — OS Integration & Safety
- [ ] Add atomic staging + rollback on failed extracts/updates.
- [ ] Add Windows Start Menu / Desktop shortcut creation and cleanup.
- [ ] Detect running apps before updating or uninstalling.
- [ ] Add Ed25519 signature verification for `catalog.json`.

### Phase 3 — Desktop GUI
- [ ] Build the UI (Tauri v2 or `egui`/`iced`) backed by `installer-core`.
- [ ] Views: **Catalog / Store**, **Installed Apps**, **Downloads Queue**, and **Settings** (install directory, concurrency).
- [ ] Real-time progress bars, cancel/retry buttons, and category/search filtering.

### Phase 4 — Packaging & Self-Update
- [ ] Package the hub itself into an installer (Tauri bundles `.msi`/NSIS `.exe` automatically; or use `cargo-wix` / Inno Setup for pure Rust).
- [ ] Wire up self-updating (`tauri-plugin-updater` or `self_update`).
- [ ] Add structured file logging (`tracing`) so users can share logs if an install fails.

### Phase 5 — Automation & Polish
- [ ] Build a small release script or GitHub Action that hashes your apps, uploads archives to your host, regenerates `catalog.json`, and signs it automatically.
- [ ] Add optional code signing (Azure Trusted Signing / Apple Notarization).
- [ ] Optional nice-to-haves: batch "Install All" profiles, release notes/changelogs in the UI, system tray background update checks.

---

## 7. Key Decisions to Nail Down Before Coding

1. **Target OSes:** Windows only, or cross-platform (Windows + macOS + Linux)?
2. **App Packaging:** Can your apps be distributed as portable `.zip` archives (easiest & cleanest), or do some require `.msi`/`.exe` installers with admin privileges?
3. **Access Control:** Are these apps public, or do users need to log in / enter a license key to download them?
4. **UI Preference:** Do you prefer **Tauri v2** (modern web-styled UI + Rust backend) or **100% pure Rust** (`egui` or `iced`)?
5. **Hosting:** Where do you want to store the app files (GitHub Releases, Cloudflare R2, S3, or your own server)?
