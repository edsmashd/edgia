# Edgia — Agent & Operator Setup Guide

This document is the machine-friendly setup, build, and runtime control guide for **AI coding agents** and automation harnesses running **Edgia** on Windows 11.

## Version & Auto-Update Release Policy

- **Single source of truth:** `extension/manifest.json` `"version"` (`X.Y.Z` -> GitHub Release tag `vX.Y.Z`).
- **Immediate release:** Pushing a bumped `"version"` in `extension/manifest.json` to `main` immediately triggers `.github/workflows/release.yml` to build Windows release binaries, verify tests/invariants, and publish `edgia-win64.zip`, `checksums.txt`, and `latest.json` to GitHub Releases.
- **Midnight daily rollover:** If commits were pushed to `main` during the day without a version bump, `.github/workflows/release.yml` automatically ticks the patch version at `00:00 UTC+7` (`17:00 UTC`) and publishes the release. If zero commits landed since the last release tag, the version does **not** tick over.
- **Agent disclosure rule:** When reporting changes to the owner, always state explicitly whether a change bumped the release version (or whether it should be a new version now vs. waiting for the midnight rollover).
- **Client auto-updater:** Defaults to `enabled: true, mode: "automatic"` (stages verified SHA-256 updates in the background and applies atomically in `edgier-launcher.exe` on next cold start — never interrupts active tabs/calls). Users can switch to `scheduled` (daily/weekly at a chosen local time), `manual`, or `off` in Edgia Settings.

Edgia pairs an isolated, debloated `msedge.exe` profile with a loopback-only Rust network sidecar (`edgier-shield.exe`) and a Manifest V3 browser companion (`extension/`). Agents can control Edgia in **two ways**:
1. **Built-in Local MCP + HTTP Agent Bridge** (`http://127.0.0.1:18421/v1/agent/mcp`, JSON-RPC 2.0) — works on live browser sessions even without launching `-AgentMode`, **and** includes a Rust-side HTML-to-Markdown distiller (`edgia_fetch_markdown`) that strips ads/trackers on the wire without opening a tab.
2. **Localhost CDP** (`http://127.0.0.1:9222`) when launched with `-AgentMode`, with background timer/renderer throttling disabled.

---

## 1. Prerequisites (Windows 11)

- Microsoft Edge (`msedge.exe`) installed
- PowerShell 7+ (`pwsh`) or Windows PowerShell 5.1
- **Fast path (no Rust required):** Pre-built binaries ship in every GitHub Release (`edgia-win64.zip` + `checksums.txt`) via `install.ps1`
- **Source build path:** Rust toolchain (`cargo`) + MSVC build tools, plus Node.js 20+ (optional, for `extension/tests/unit.test.mjs`)

---

## 2. Fast Pre-Built Install (Zero Compilation)

```powershell
# Preview install plan first (-DryRun)
irm https://raw.githubusercontent.com/edsmashd/edgia/main/install.ps1 -OutFile "$env:TEMP\install-edgia.ps1"
pwsh -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\install-edgia.ps1" -IncludeAgentShortcut -SkipDefaultBrowser -SkipLaunch -DryRun

# Install verified pre-built release to %LOCALAPPDATA%\Edgia
pwsh -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\install-edgia.ps1" -IncludeAgentShortcut -SkipDefaultBrowser -SkipLaunch
```

Or build from source:

```powershell
git clone https://github.com/edsmashd/edgia.git
cd edgia

# Build Release binaries cleanly (keep CARGO_BUILD_JOBS gentle on busy hosts)
$env:CARGO_BUILD_JOBS = "2"
cargo build --release --manifest-path shield\Cargo.toml
```

Expected binaries:
- `shield\target\release\edgier-shield.exe` (loopback proxy `:18420`, Control & MCP API `:18421`)
- `shield\target\release\edgier-host.exe` (Native Messaging host `com.edgier.shield`)
- `shield\target\release\edgier-launcher.exe` (native silent launcher shim)

---

## 3. Preview & Run Non-Interactive Setup

Always inspect system changes first using `-DryRun`:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\edgier-setup.ps1 -DryRun
```

Then run non-interactive setup (registers CurrentUser Edge policies, installs per-machine Root CA into `Cert:\CurrentUser\Root`, registers Native Messaging host, and creates Desktop shortcuts including **Edgia (AI Agent)**):

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\edgier-setup.ps1 -IncludeAgentShortcut -SkipDefaultBrowser
```

### Ephemeral / Isolated Agent Sandbox Mode (Zero Host Mutation)

If an agent needs complete isolation from the user's live profile, policies, certs, and ports:

```powershell
$env:EDGIER_DATA_DIR = "$env:TEMP\edgia-agent-sandbox"
$env:EDGIER_PROXY_PORT = "19420"
$env:EDGIER_API_PORT   = "19421"

pwsh -NoProfile -ExecutionPolicy Bypass -File .\launcher\edgier-launch.ps1 `
  -AgentMode `
  -ProxyPort 19420 `
  -ApiPort 19421 `
  -ProfileDir "$env:TEMP\edgia-agent-profile" `
  -DryRun
```

Remove `-DryRun` when ready to launch.

---

## 4. Connect Over MCP (`http://127.0.0.1:18421/v1/agent/mcp`)

Every `/v1/agent/*` endpoint requires the local per-machine Bearer token stored at:

```powershell
$token = (Get-Content "$env:LOCALAPPDATA\Edgier\auth.token" -Raw).Trim()
```

### MCP Client Configuration (Claude Code / Cursor / Antigravity)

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

### Self-Discovery Endpoint

Query capabilities and live extension bridge attachment before starting a workflow:

```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:18421/v1/agent/capabilities" `
  -Headers @{ Authorization = "Bearer $token" }
```

### Available MCP Tools (`tools/list` / `tools/call`)

| Tool | Execution Target | Purpose |
| :--- | :--- | :--- |
| `edgia_capabilities` | Rust Sidecar | Returns endpoints, active extension bridge status, and safety guarantees. |
| `edgia_fetch_markdown` | Rust Sidecar | Fetches an `http://` or `https://` URL through Shield, strips ads/tracking scripts on the wire via `lol_html`, and returns Markdown + indexed links/buttons/inputs (`e1..eN`) without opening a browser tab. |
| `edgia_tabs_list` | Live Extension Bridge | Lists open Edge tabs (`tabId`, `windowId`, `title`, `url`, `active`, `pinned`, `incognito`). |
| `edgia_tab_snapshot` | Live DOM + Open Shadow DOM | Captures Markdown outline, numbered interactive refs (`e1..eN`), typed `<form>` manifests, landmarks, and optional temporary on-page Set-of-Marks badges (`show_markers: true`). Redacts `type="password"` values as `[REDACTED]`. |
| `edgia_tab_act` | Live DOM / Tabs | Executes deterministic ref-based `click`, React/Vue-safe `type`, `select`, `check`, `scroll`, `press`, `navigate`, `new_tab`, and `clear_markers`. |

### Built-in Agent Safety Guardrails

1. **Password Redaction**: `edgia_tab_snapshot` never returns raw password/secret input values (`"[REDACTED]"`).
2. **Sensitive Input Gate**: `edgia_tab_act` blocks `action: "type"` on password inputs unless `"allow_sensitive": true` is explicitly supplied.
3. **Consequential Action Gate**: Controls matching destructive/financial actions (`delete`, `remove`, `destroy`, `revoke`, `purchase`, `buy`, `pay`, `checkout`, `place order`, `submit order`, `transfer`, `unsubscribe`, `close account`, `terminate`) are flagged `"consequential": true` in snapshots and blocked on `"click"` unless `"confirm_consequential": true` is passed.
4. **Loopback + Bearer Lock**: Both Control API/MCP (`127.0.0.1:18421`) and CDP (`127.0.0.1:9222`) bind strictly to localhost.

---

## 5. Direct REST Shortcuts (Equivalent to MCP Tools)

- `GET  /v1/agent/capabilities`
- `POST /v1/agent/fetch` — body: `{ "url": "https://example.com", "max_chars": 12000 }`
- `GET  /v1/agent/tabs`
- `POST /v1/agent/snapshot` — body: `{ "tab_id": 123, "max_elements": 250, "show_markers": false }`
- `POST /v1/agent/act` — body: `{ "tab_id": 123, "action": "click", "ref": "e3", "confirm_consequential": false }`

---

## 6. Automated Verification Suites

```powershell
# Launcher & setup dry-run checks + pure ASCII invariant (run separately from live Edge tests)
pwsh -NoProfile -ExecutionPolicy Bypass -File .\launcher\tests\test-launcher.ps1

# MV3 extension & Perceptual OKLCH Dark Mode unit tests
node --test extension\tests\unit.test.mjs

# Rust core unit tests & 20 end-to-end MITM proxy/vault/quarantine/agent acceptance tests
$env:CARGO_BUILD_JOBS = "2"
cargo test --manifest-path shield\Cargo.toml
```
