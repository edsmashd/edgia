# Edgia

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-4cc2ff.svg)](LICENSE)
![Platform: Windows 11](https://img.shields.io/badge/Platform-Windows%2011-0f172a.svg)
![Agent Ready: MCP + CDP](https://img.shields.io/badge/Agent%20Ready-MCP%20%2B%20CDP-10b981.svg)

**A fast, debloated, agent-optimized Windows 11 browser powered by a local Rust privacy shield, perceptual OKLCH dark mode, zero-gap cosmetic ad collapsing, and an encrypted local vault.**

<p align="center">
  <a href="https://github.com/edsmashd/edgia/releases/latest">
    <img src="docs/launch-poster.jpg" alt="Watch the Edgia Launch Video (Zero ads. Content shunts up.)" width="760">
  </a>
  <br>
  <em><a href="https://github.com/edsmashd/edgia/releases/latest">Watch the 1080p 60fps Launch Video &amp; Download Pre-Built Windows 11 Bundle (v0.1.1)</a></em>
</p>

Edgia hardens Microsoft Edge (`msedge.exe`) on Windows 11 without maintaining a custom Chromium fork or breaking web/call compatibility.

---

## Why Edgia?

1. **Debloated at the Policy & Network Layer (`debloat/` + `shield/`)**
   - Strips Copilot sidebars, Bing Discover/NTP clutter, Shopping, Rewards, First-Run prompts, and browser telemetry via reversible Windows Registry policies (`debloat/install-policies.ps1` / `debloat/rollback-policies.ps1`).
   - Intercepts traffic on loopback (`127.0.0.1:18420`) through **`edgier-shield.exe`**: ad/tracker blocking (`shared/default-filter-rules.txt`), `lol_html` shadow-HTML scrubbing, tracking query parameter stripping (`shared/default-tracker-params.json`), DoH CNAME uncloaking (`hickory-resolver`), and native bidirectional RFC 6455 WebSocket relaying (`101 Switching Protocols`).
   - **Zero-Gap Ad Collapsing ("Content Shunts Up")**: Blocked ad frames, sponsored labels, and empty wrapper containers up to 3 levels deep collapse cleanly (`display: none; height: 0`), pulling real articles and feeds straight up into view.

2. **Perceptual OKLCH Dark Mode (`extension/content/dark-color-engine.js` & `dark-exclude.js`)**
   - Instead of Chromium's crude `--enable-features=WebContentsForceDark` pixel inversion, Edgia transforms CSSOM rules, cross-origin sheets, CSS custom properties, and inline styles in perceptual **OKLCH** space.
   - **Preserves Brand Accents & Flourishes**: Keeps CTA hues/chroma vibrant (`#2563eb`, `#10b981`, `#dc2626`, `#f59e0b`, `#7c3aed`), leaves chromatic gradients and multi-color brand SVGs untouched, lifts monochrome dark icons, protects CSS play-triangle borders, and keeps media volume knobs, range sliders, and toggle thumbs intact.
   - **Surface Elevation & Readability**: Builds layered slate depth (`#15171b` canvas upward through cards/panels) with halation-free off-white typography (`#e4e7ec`), live split-rule contrast rescue, and automatic `native-dark` stand-down on already-dark SPAs and sites.

3. **4-Tier Per-Site Protection Tuning (`extension/popup/`, `extension/options/`)**
   - Tune any site on the fly between **Aggressive** (default full Shield + cosmetic/cookie/HTML scrub), **Lighter** (skip HTML scrub & cookie auto-clicks for complex web apps), **Normal** (ad/tracker blocking only), or **Native** (zero restrictions & native light mode).

4. **Built-in Agent Optimization (`shield/crates/edgier_core/src/agent.rs` + `extension/content/agent-dom.js`)**
   - **Local MCP Server**: `http://127.0.0.1:18421/v1/agent/mcp` speaks JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`) over an authenticated SSE command bridge to live tabs.
   - **Zero-Screenshot Semantic Snapshots**: Indexes interactive DOM + open Shadow DOM controls (`[e1]..[eN]`), builds clean token-efficient Markdown outlines and `<form>` manifests, redacts password inputs (`[REDACTED]`), and gates destructive/checkout actions behind `confirm_consequential: true`.
   - **Wire-Level Markdown Distillation**: `edgia_fetch_markdown` fetches and scrubs any public HTTP/HTTPS page directly in Rust into Markdown + action refs in milliseconds without spawning a tab.
   - **`-AgentMode` Launcher**: Adds `--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1` alongside anti-throttling flags while preserving Shield ad/tracker filtering.

5. **Ergonomic Daily-Driver Craft**
   - **Customizable New Tab Page**: Built-in search engine selector (DuckDuckGo, Google, Brave, Kagi, Perplexity, Bing, Startpage, Ecosia, or Custom `%s`), solid colour swatches, 7 offline procedural textures, and compressed local/URL wallpapers with scrim dim and blur.
   - **Minimal Fluent Right-Click Menu & Flick Gestures**: Clean dark context menu with clean link copying (tracking parameters stripped), `Copy image`, `Copy`, plus quick right-click mouse gestures (`↘` close tab, `↖` reopen tab, `←/→` back/forward; hold `Shift + Right-click` anytime for the full Edge menu).
   - **Encrypted Local Vault & Private-Session PIN**: Argon2id + AES-256-GCM credential storage (`vault.enc`), `Zeroizing` RAM buffers, idle auto-lock, and Private/Incognito curtain lock.
   - **State-Separate Multi-Account Windows**: Pulling a tab out into a new window silently keeps your current sign-ins by default (zero pop-up). When you click **Sign out / Log out** in a secondary window while another window is open, Edgia keeps the other window signed in and hands the secondary window off to a fresh state-separate profile window (`--profile-directory` via Shield's `/v1/accounts/open`), with 1-click switching in Control Center → Privacy, `Alt+Shift+A`, and full Create/Rename/Delete management in Settings.
   - **Live Filter List Auto-Updater & Settings Backup**: Update community DNS/ad/tracker blocklists (`peter-lowe`, `hagezi-light`, `adguard-dns`) from Settings with zero browser restart, and export/import all non-secret settings + Zap rules as JSON (passwords, vault, PINs, API keys, and tokens are never exported).
   - **Keyboard Shortcuts**: `Alt+Shift+A` (open in separate isolated account window), `Alt+Shift+D` (toggle dark/daylight for current site), `Alt+Shift+Z` (start Zap & Learn picker), `Alt+Shift+L` (lock all Private/Incognito windows).
   - **Quick-Confirm Pinned Tab Close**: Clicking the toolbar `X` or using the `↘` close gesture on a pinned tab shows a fast 1-click confirmation instead of silently failing or accidentally closing it.
   - **Meet QoS Priority**: Detects active Google Meet calls and pauses background prefetch while boosting browser priority.

---

## Architecture Overview

| Layer | Directory | Key Components |
| :--- | :--- | :--- |
| **Policies** | `debloat/` | Curated Windows Registry hardening (`policies.json`, install & rollback scripts with backup snapshots) |
| **Rust Sidecar** | `shield/` | `edgier_core`, `edgier-shield.exe` (MITM proxy `:18420`, Axum REST + SSE + MCP `:18421`, Argon2id/AES-GCM Vault), `edgier-host.exe` (Native Messaging), `edgier-launcher.exe` |
| **MV3 Extensions** | `extension/` (+ dark/close helpers) | Perceptual OKLCH Dark Engine, Cosmetic Ad-Box Collapser & Cookie Hybrid, Agent DOM/Action Engine, Minimal Context Menu & Gestures, New Tab & Fluent Options/Popup |
| **Launcher & Setup** | `launcher/`, `edgier-setup.ps1` | Non-admin CurrentUser CA install, Native Host registration, Desktop shortcuts, `-AgentMode` & `-DryRun` launcher |

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for full schemas and isolated environment variables.

---

## Human Quick Start (Windows 11)

### Option A: 1-Click Magic Installer (Recommended — Zero Rust, Git, or Admin Required)

Open PowerShell on Windows 11 and run:

```powershell
irm https://raw.githubusercontent.com/edsmashd/edgia/main/install.ps1 | iex
```

This downloads the pre-built `edgia-win64.zip` from GitHub Releases, verifies its SHA-256 checksum against `checksums.txt`, installs to `%LOCALAPPDATA%\Edgia`, configures CurrentUser policies/CA/shortcuts, and launches Edgia automatically.

Or download **`edgia-win64.zip`** directly from [GitHub Releases](https://github.com/edsmashd/edgia/releases/latest), unzip it, and double-click **`Install-Edgia.cmd`**.

To uninstall cleanly at any time:

```powershell
& "$env:LOCALAPPDATA\Edgia\install.ps1" -Uninstall
```

### Option B: Build from Source

#### Prerequisites
- Windows 11 with Microsoft Edge installed
- PowerShell 7+ (`pwsh`) or Windows PowerShell 5.1
- Rust toolchain (`cargo`) with MSVC build tools (for building `shield/`)

#### 1. Clone & Build Shield

```powershell
git clone https://github.com/edsmashd/edgia.git
cd edgia
cargo build --release --manifest-path shield\Cargo.toml
```

#### 2. Preview & Run Guided Setup

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\edgier-setup.ps1 -DryRun
pwsh -NoProfile -ExecutionPolicy Bypass -File .\edgier-setup.ps1 -IncludeAgentShortcut
```

Optional flags: `-Scope LocalMachine`, `-SkipPolicies`, `-SkipCA`, `-SkipShortcut`, `-SkipDefaultBrowser`.

> **InPrivate Note:** To enable Edgia in InPrivate windows, open `edge://extensions`, click **Details** on **Edgia Companion**, and toggle **Allow in InPrivate**.

#### 3. Launch Edgia

Use the **Edgia** Desktop shortcut, `launcher\edgier.cmd`, or PowerShell:

```powershell
# Default scrubbed browsing + Perceptual OKLCH Dark Mode
pwsh -NoProfile -ExecutionPolicy Bypass -File .\launcher\edgier-launch.ps1

# AI Agent mode (localhost CDP 127.0.0.1:9222 + Shield MCP 127.0.0.1:18421/v1/agent/mcp)
pwsh -NoProfile -ExecutionPolicy Bypass -File .\launcher\edgier-launch.ps1 -AgentMode
```

---

## For AI Agents: Download, Build & Connect

Full copy-paste setup, isolation flags, MCP tool schemas, and safety rules live in **[AGENTS.md](AGENTS.md)**.

**Quick MCP client snippet** (read `<TOKEN>` from `%LOCALAPPDATA%\Edgier\auth.token`):

```json
{
  "mcpServers": {
    "edgia": {
      "url": "http://127.0.0.1:18421/v1/agent/mcp",
      "headers": {
        "Authorization": "Bearer <VALUE_OF_%LOCALAPPDATA%\\Edgier\\auth.token>"
      }
    }
  }
}
```

Tools exposed immediately on `/v1/agent/mcp`:
- `edgia_capabilities` — server URLs, live bridge status, and safety guarantees
- `edgia_fetch_markdown` — Rust wire-level fetch + ad scrub → clean Markdown & refs without opening a tab
- `edgia_tabs_list` — open tab inventory
- `edgia_tab_snapshot` — semantic Markdown outline + numbered `[e1]..[eN]` interactive refs + `<form>` manifests + redacted passwords
- `edgia_tab_act` — deterministic `click`, React-safe `type`, `select`, `check`, `scroll`, `press`, `navigate`, and `new_tab` with `confirm_consequential` gating

---

## Security & Privacy Model

- **Local Root CA (`Cert:\CurrentUser\Root`)**: Generated per machine inside `%LOCALAPPDATA%\Edgier\ca\`; private key never leaves the device, installed strictly per-user without admin elevation (`launcher/setup-ca.ps1`). Pin-sensitive hosts listed in `shared/default-bypass-mitm.txt` bypass MITM inspection cleanly.
- **Vault Encryption (`EDGRV1`)**: Argon2id KDF + AES-256-GCM (`vault.enc`), `Zeroizing` RAM buffers, idle auto-lock, and strict exact-origin matching.
- **Loopback-Only Control**: Proxy (`18420`), Control & MCP API (`127.0.0.1:18421`), and Agent CDP (`127.0.0.1:9222`) bind strictly to `127.0.0.1` with Bearer token auth stored RAM-only in `chrome.storage.session`.

---

## Rollback & Uninstall

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\launcher\remove-native-host.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File .\launcher\remove-ca.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File .\debloat\rollback-policies.ps1
```

Delete Desktop shortcuts (`Edgia.lnk`, `Edgia (AI Agent).lnk`) and `%LOCALAPPDATA%\Edgier\` for full removal.

---

## Verification

```powershell
# Launcher & setup dry-run suite (run separately from live browser tests)
pwsh -NoProfile -ExecutionPolicy Bypass -File .\launcher\tests\test-launcher.ps1

# Extension unit tests (Dark OKLCH, Agent DOM, Cosmetic Collapse, Site Profiles, New Tab)
node --test extension\tests\unit.test.mjs

# Rust Shield unit + acceptance tests
cargo test --manifest-path shield\Cargo.toml
```

---

## License

Licensed under the MIT + NO CLAUDE License (MITNC-1.0) — see [LICENSE](LICENSE).
