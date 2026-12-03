# Project `Edgier` — Canonical IPC, Network & Storage Protocol (`v0.1.0`)

This document is the **single source of truth** across `debloat/`, `shield/`, `extension/`, `launcher/`, and `benchmarks/`.

---

## 1. Local State Directory
Default location: `%LOCALAPPDATA%\Edgier\`
Override for isolated testing: `EDGIER_DATA_DIR` environment variable.

Layout inside `<DATA_DIR>`:
- `auth.token` — 64-char hex (32-byte CSPRNG), created by `edgier-shield` on startup if absent, ACL-restricted to current Windows user.
- `config.json` — Runtime configuration matching `shared/schemas/config.schema.json`.
- `ca/edgier-ca.pem` — Root CA certificate (PEM).
- `ca/edgier-ca.key` — Root CA private key (PKCS#8 PEM, never leaves machine).
- `ca/edgier-ca.cer` — Root CA DER bytes (for `Cert:\CurrentUser\Root`).
- `ca/edgier-ca.spki` — Base64 SHA-256 of SubjectPublicKeyInfo (for Edge `--ignore-certificate-errors-spki-list`).
- `vault.enc` — Encrypted local password vault:
  `MAGIC("EDGRV1\0\0", 8B) || salt(16B) || nonce(12B) || m_kib(u32 LE) || t_cost(u32 LE) || p_cost(u32 LE) || AES-256-GCM(UTF-8 JSON { "version": 1, "entries": VaultEntry[] } + 16B tag)`.
- `rules/zap-rules.json` — Persisted Zap & Learn rules (`ZapRule[]`).
- `rules/blocklist-overrides.json` — User `block_forever` / allow overrides.
- `rules/rdap-cache.json` — Cached RDAP domain registration timestamps.
- `native-host/com.edgier.shield.json` — Native Messaging Host manifest.
- `backups/` — Registry policy snapshots created by `debloat/install-policies.ps1`.
- `profile/` — Default isolated Edge `--user-data-dir` used by `launcher/edgier-launch.ps1`.

---

## 2. Ports, Binding & Authentication
- **HTTP/HTTPS Proxy:** `127.0.0.1:18420` (overrideable via `EDGIER_PROXY_PORT`). Always loopback-only.
- **Control / Telemetry API:** `127.0.0.1:18421` (overrideable via `EDGIER_API_PORT`). Always loopback-only.
  - **CORS:** Allows `chrome-extension://<EDGIER_EXTENSION_ID>` (loaded from `shared/extension-identity.json`).
  - **Authentication:** `Authorization: Bearer <64-hex-token>` from `auth.token`.
  - **Exempt Endpoints (no Bearer token):**
    - `GET /health` -> returns `{ "ok": true, "version": "0.1.0", "proxy_port": 18420, "proxy_mode": "scrub"|"passthrough", "vault_locked": bool }` (never leaks secrets).
    - `POST /v1/quarantine/decide` -> validates single-use HMAC-SHA256 `decision_token` embedded inside the served Quarantine Interstitial HTML (`application/x-www-form-urlencoded` OR `application/json`).

### Extension Token Bootstrap Flow
1. On Service Worker startup, extension calls:
   `chrome.runtime.sendNativeMessage('com.edgier.shield', { id: uuid, op: 'auth.bootstrap', payload: {} })`
2. `edgier-host.exe` reads `auth.token` (and launches `edgier-shield.exe` if `/health` is unreachable, if available alongside it) and responds with `{ token, api_base, proxy_port }`.
3. Extension stores `token` **exclusively in `chrome.storage.session`** (RAM-only, never `chrome.storage.local`).
4. In isolated Playwright test harnesses where HKCU NativeMessagingHosts is intentionally not mutated, `chrome.storage.session` can also be seeded directly or via options/test bootstrap.

---

## 3. Control API Endpoints (`http://127.0.0.1:<api_port>`)

| Method & Path | Auth | Purpose | Request / Response |
| :--- | :--- | :--- | :--- |
| `GET /health` | None | Liveness probe | `{ ok, version, proxy_port, proxy_mode, vault_locked }` |
| `GET /v1/stats` | Bearer | Live counters + 25 recent events | `StatsPayload` |
| `GET /v1/stats/stream` | Bearer (or `?token=`) | SSE stream (`text/event-stream`) | `data: <StatsPayload JSON>\n\n` |
| `GET /v1/config` | Bearer | Current runtime config | `ConfigPayload` |
| `PATCH /v1/config` | Bearer | Partial update (`proxy_mode`, `bypass_mitm`, `dark_excluded`, `socks_upstream`, `pin_idle_seconds`, `pin_lock_on_minimize`, `vault_idle_seconds`, `nrd_threshold_days`) | Partial `ConfigPayload` -> `ConfigPayload` |
| `GET /v1/rules/zap` | Bearer | List persisted Zap rules | `{ rules: ZapRule[] }` |
| `POST /v1/rules/zap` | Bearer | Add/update Zap rule | `ZapRule` (optional `id`/`created_at`) -> `ZapRule` |
| `DELETE /v1/rules/zap/:id` | Bearer | Remove Zap rule | `{ ok, id }` |
| `POST /v1/quarantine/decide` | HMAC token | Process Quarantine interstitial action | `QuarantineDecision` -> `{ ok, action, redirect_url }` |
| `POST /v1/pin/set` | Bearer | Hash and store Private-Session PIN (Argon2id) | `{ pin }` -> `{ ok, configured: true }` |
| `POST /v1/pin/verify` | Bearer | Verify Private-Session PIN | `{ pin }` -> `{ ok, valid: bool }` |
| `GET /v1/vault/status` | Bearer | Vault status | `{ initialized, locked, count, expires_at_ms }` |
| `POST /v1/vault/init` | Bearer | Initialize new `vault.enc` | `{ master_password }` -> `{ ok, locked: false }` |
| `POST /v1/vault/unlock` | Bearer | Decrypt `vault.enc` into `Zeroizing` RAM | `{ master_password }` -> `{ ok, locked: false, count }` |
| `POST /v1/vault/lock` | Bearer | Zeroize RAM & lock vault | `{ ok, locked: true }` |
| `POST /v1/vault/query` | Bearer | Exact-origin credential lookup (`scheme://host[:port]`) | `{ origin }` -> `{ exact_matches: VaultEntryPublic[], has_subdomain_warning: bool }` |
| `POST /v1/vault/entry` | Bearer | Upsert vault entry (atomic write) | `VaultEntryInput` -> `{ ok, entry: VaultEntryPublic }` |
| `DELETE /v1/vault/entry/:id` | Bearer | Delete vault entry | `{ ok, id }` |
| `POST /v1/vault/import` | Bearer | Import Bitwarden CSV or Edgier JSON | `{ format: "csv"\|"json", data }` -> `{ ok, imported: number }` |
| `GET /v1/vault/export` | Bearer | Export unlocked entries (`"json"` or `"csv"`) | `?format=json\|csv` -> `{ format, data }` |

**Note on `VaultEntryPublic`:** Identical to `VaultEntry` when unlocked and matching exact `origin`, or omits `password` unless `include_secret: true` is passed to `/v1/vault/query` for explicit autofill. Mismatched origins / lookalike subdomains NEVER receive `password` and set `has_subdomain_warning: true`.

---

## 4. Native Messaging Protocol (`com.edgier.shield`)
- Registry key (user-invoked only): `HKCU:\SOFTWARE\Microsoft\Edge\NativeMessagingHosts\com.edgier.shield`
- Framing: 4-byte little-endian `u32` payload length + UTF-8 JSON body (`<= 1 MiB`).
- Request envelope: `{ "id": "string", "op": "auth.bootstrap" | "ping" | "stats.get" | "vault.status" | "vault.unlock" | "vault.lock" | "vault.query" | "vault.upsert", "payload": {} }`
- Response envelope: `{ "id": "string", "ok": boolean, "data": any | null, "error": { "code": "string", "message": "string" } | null }`

---

## 5. Deterministic Test Environment Overrides (for `benchmarks/` & `cargo test`)
- `EDGIER_DATA_DIR`: Isolates all state/certs/vault/rules from `%LOCALAPPDATA%\Edgier`.
- `EDGIER_PROXY_PORT` / `EDGIER_API_PORT`: Ephemeral ports for parallel/isolated test runs.
- `EDGIER_TEST_CNAME_MAP`: JSON map `{"alias.host": "canonical.tracker"}` for deterministic CNAME uncloaking tests without external DNS.
- `EDGIER_RDAP_BASE_URL`: Local mock RDAP URL prefix (e.g. `http://127.0.0.1:<port>/rdap/domain/`).
- `EDGIER_TEST_NRD_HOSTS`: Comma-separated hosts treated as `< 5` days old if RDAP is offline.
- `EDGIER_TEST_UPSTREAM_CA`: Path to local test fixture HTTPS CA PEM so `edgier-shield` trusts the local HTTPS fixture server cleanly.
