use crate::auth::random_bytes;
use crate::paths::atomic_write;
use crate::protocol::{
    VaultEntry, VaultEntryInput, VaultEntryPublic, VaultQueryResponse, VaultStatusPayload,
};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::password_hash::SaltString;
use argon2::{Algorithm, Argon2, Params, PasswordHash, PasswordHasher, PasswordVerifier, Version};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

pub const VAULT_MAGIC: &[u8; 8] = b"EDGRV1\0\0";
pub const ARGON2_M_KIB: u32 = 19456;
pub const ARGON2_T_COST: u32 = 2;
pub const ARGON2_P_COST: u32 = 1;

#[derive(Debug, thiserror::Error)]
pub enum VaultError {
    #[error("vault is not initialized")]
    NotInitialized,
    #[error("vault is already initialized")]
    AlreadyInitialized,
    #[error("vault is locked")]
    Locked,
    #[error("invalid master password or corrupted vault")]
    InvalidPasswordOrCorrupt,
    #[error("invalid origin: {0}")]
    InvalidOrigin(String),
    #[error("entry not found: {0}")]
    NotFound(String),
    #[error("import/export error: {0}")]
    Format(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Serialize, Deserialize)]
struct VaultPlaintext {
    version: u32,
    entries: Vec<VaultEntry>,
}

struct UnlockedVault {
    entries: Zeroizing<Vec<VaultEntry>>,
    master_key: Zeroizing<[u8; 32]>,
    salt: [u8; 16],
    expires_at: Instant,
    expires_at_ms: i64,
}

pub struct VaultManager {
    path: PathBuf,
    idle_seconds: Mutex<u64>,
    state: Mutex<Option<UnlockedVault>>,
}

impl VaultManager {
    pub fn new(path: PathBuf, idle_seconds: u64) -> Self {
        Self {
            path,
            idle_seconds: Mutex::new(idle_seconds.max(30)),
            state: Mutex::new(None),
        }
    }

    pub fn set_idle_seconds(&self, seconds: u64) {
        let mut g = self.idle_seconds.lock().expect("idle_seconds lock poisoned");
        *g = seconds.max(30);
    }

    fn current_idle_duration(&self) -> Duration {
        let secs = *self.idle_seconds.lock().expect("idle_seconds lock poisoned");
        Duration::from_secs(secs)
    }

    pub fn is_initialized(&self) -> bool {
        self.path.exists()
    }

    pub fn is_locked(&self) -> bool {
        self.reap_if_expired();
        self.state.lock().expect("vault lock poisoned").is_none()
    }

    pub fn reap_if_expired(&self) -> bool {
        let mut guard = self.state.lock().expect("vault lock poisoned");
        if let Some(unlocked) = guard.as_ref() {
            if Instant::now() >= unlocked.expires_at {
                *guard = None;
                return true;
            }
        }
        false
    }

    pub fn status(&self) -> VaultStatusPayload {
        self.reap_if_expired();
        let guard = self.state.lock().expect("vault lock poisoned");
        match guard.as_ref() {
            Some(u) => VaultStatusPayload {
                initialized: self.is_initialized(),
                locked: false,
                count: u.entries.len(),
                expires_at_ms: Some(u.expires_at_ms),
            },
            None => VaultStatusPayload {
                initialized: self.is_initialized(),
                locked: true,
                count: 0,
                expires_at_ms: None,
            },
        }
    }

    pub fn init(&self, master_password: &str) -> Result<(), VaultError> {
        if self.path.exists() {
            return Err(VaultError::AlreadyInitialized);
        }
        if master_password.is_empty() {
            return Err(VaultError::InvalidPasswordOrCorrupt);
        }

        let salt: [u8; 16] = random_bytes::<16>().map_err(|e| VaultError::Format(e.to_string()))?;
        let key = derive_key(master_password, &salt, ARGON2_M_KIB, ARGON2_T_COST, ARGON2_P_COST)?;
        let entries = Zeroizing::new(Vec::new());
        persist_vault_file(&self.path, &salt, &key, &entries)?;

        let ttl = self.current_idle_duration();
        let (expires_at, expires_at_ms) = compute_deadlines(ttl);
        let mut guard = self.state.lock().expect("vault lock poisoned");
        *guard = Some(UnlockedVault {
            entries,
            master_key: key,
            salt,
            expires_at,
            expires_at_ms,
        });
        Ok(())
    }

    pub fn unlock(&self, master_password: &str) -> Result<usize, VaultError> {
        if !self.path.exists() {
            return Err(VaultError::NotInitialized);
        }
        let raw = fs::read(&self.path)?;
        let (salt, key, entries) = decrypt_vault_bytes(&raw, master_password)?;
        let count = entries.len();
        let ttl = self.current_idle_duration();
        let (expires_at, expires_at_ms) = compute_deadlines(ttl);
        let mut guard = self.state.lock().expect("vault lock poisoned");
        *guard = Some(UnlockedVault {
            entries,
            master_key: key,
            salt,
            expires_at,
            expires_at_ms,
        });
        Ok(count)
    }

    pub fn lock(&self) {
        let mut guard = self.state.lock().expect("vault lock poisoned");
        *guard = None;
    }

    pub fn query(&self, raw_origin: &str, include_secret: bool) -> Result<VaultQueryResponse, VaultError> {
        self.reap_if_expired();
        let norm_origin = normalize_origin(raw_origin)?;
        let query_url = Url::parse(&norm_origin).map_err(|_| VaultError::InvalidOrigin(raw_origin.to_string()))?;
        let query_host = query_url.host_str().unwrap_or("").to_ascii_lowercase();

        let ttl = self.current_idle_duration();
        let mut guard = self.state.lock().expect("vault lock poisoned");
        let unlocked = guard.as_mut().ok_or(VaultError::Locked)?;
        refresh_deadlines(unlocked, ttl);

        let exact_matches: Vec<VaultEntryPublic> = unlocked
            .entries
            .iter()
            .filter(|e| e.origin == norm_origin)
            .map(|e| e.to_public(include_secret))
            .collect();

        let has_subdomain_warning = if exact_matches.is_empty() {
            unlocked.entries.iter().any(|e| {
                let Ok(eu) = Url::parse(&e.origin) else {
                    return false;
                };
                let entry_host = eu.host_str().unwrap_or("").to_ascii_lowercase();
                is_subdomain_or_lookalike(&query_host, &entry_host, &norm_origin, &e.origin)
            })
        } else {
            false
        };

        Ok(VaultQueryResponse {
            exact_matches,
            has_subdomain_warning,
        })
    }

    pub fn upsert(&self, input: VaultEntryInput) -> Result<VaultEntryPublic, VaultError> {
        self.reap_if_expired();
        let norm_origin = normalize_origin(&input.origin)?;
        let now_str = Utc::now().to_rfc3339();
        let ttl = self.current_idle_duration();

        let mut guard = self.state.lock().expect("vault lock poisoned");
        let unlocked = guard.as_mut().ok_or(VaultError::Locked)?;
        refresh_deadlines(unlocked, ttl);

        let saved = if let Some(existing_id) = input.id.as_deref().filter(|s| !s.is_empty()) {
            if let Some(entry) = unlocked.entries.iter_mut().find(|e| e.id == existing_id) {
                entry.origin = norm_origin;
                entry.username = input.username;
                entry.password = input.password;
                entry.totp_secret = input.totp_secret;
                entry.notes = input.notes;
                entry.updated_at = now_str;
                entry.clone()
            } else {
                let new_entry = VaultEntry {
                    id: existing_id.to_string(),
                    origin: norm_origin,
                    username: input.username,
                    password: input.password,
                    totp_secret: input.totp_secret,
                    notes: input.notes,
                    created_at: now_str.clone(),
                    updated_at: now_str,
                };
                unlocked.entries.push(new_entry.clone());
                new_entry
            }
        } else if let Some(entry) = unlocked
            .entries
            .iter_mut()
            .find(|e| e.origin == norm_origin && e.username == input.username)
        {
            entry.password = input.password;
            entry.totp_secret = input.totp_secret;
            entry.notes = input.notes;
            entry.updated_at = now_str;
            entry.clone()
        } else {
            let new_entry = VaultEntry {
                id: Uuid::new_v4().to_string(),
                origin: norm_origin,
                username: input.username,
                password: input.password,
                totp_secret: input.totp_secret,
                notes: input.notes,
                created_at: now_str.clone(),
                updated_at: now_str,
            };
            unlocked.entries.push(new_entry.clone());
            new_entry
        };

        persist_vault_file(
            &self.path,
            &unlocked.salt,
            &unlocked.master_key,
            &unlocked.entries,
        )?;
        Ok(saved.to_public(false))
    }

    pub fn delete(&self, id: &str) -> Result<(), VaultError> {
        self.reap_if_expired();
        let ttl = self.current_idle_duration();
        let mut guard = self.state.lock().expect("vault lock poisoned");
        let unlocked = guard.as_mut().ok_or(VaultError::Locked)?;
        refresh_deadlines(unlocked, ttl);

        let before = unlocked.entries.len();
        unlocked.entries.retain(|e| e.id != id);
        if unlocked.entries.len() == before {
            return Err(VaultError::NotFound(id.to_string()));
        }
        persist_vault_file(
            &self.path,
            &unlocked.salt,
            &unlocked.master_key,
            &unlocked.entries,
        )?;
        Ok(())
    }

    pub fn import_data(&self, format: &str, data: &str) -> Result<usize, VaultError> {
        self.reap_if_expired();
        let parsed_inputs = match format.trim().to_ascii_lowercase().as_str() {
            "json" => parse_json_import(data)?,
            "csv" => parse_bitwarden_csv_import(data)?,
            other => return Err(VaultError::Format(format!("unsupported import format: {other}"))),
        };

        let ttl = self.current_idle_duration();
        let mut guard = self.state.lock().expect("vault lock poisoned");
        let unlocked = guard.as_mut().ok_or(VaultError::Locked)?;
        refresh_deadlines(unlocked, ttl);

        let now_str = Utc::now().to_rfc3339();
        let mut imported = 0usize;
        for item in parsed_inputs {
            let Ok(norm_origin) = normalize_origin(&item.origin) else {
                continue;
            };
            if let Some(existing) = unlocked
                .entries
                .iter_mut()
                .find(|e| e.origin == norm_origin && e.username == item.username)
            {
                existing.password = item.password;
                existing.totp_secret = item.totp_secret;
                existing.notes = item.notes;
                existing.updated_at = now_str.clone();
            } else {
                unlocked.entries.push(VaultEntry {
                    id: item.id.unwrap_or_else(|| Uuid::new_v4().to_string()),
                    origin: norm_origin,
                    username: item.username,
                    password: item.password,
                    totp_secret: item.totp_secret,
                    notes: item.notes,
                    created_at: now_str.clone(),
                    updated_at: now_str.clone(),
                });
            }
            imported += 1;
        }

        persist_vault_file(
            &self.path,
            &unlocked.salt,
            &unlocked.master_key,
            &unlocked.entries,
        )?;
        Ok(imported)
    }

    pub fn export_data(&self, format: &str) -> Result<String, VaultError> {
        self.reap_if_expired();
        let ttl = self.current_idle_duration();
        let mut guard = self.state.lock().expect("vault lock poisoned");
        let unlocked = guard.as_mut().ok_or(VaultError::Locked)?;
        refresh_deadlines(unlocked, ttl);

        match format.trim().to_ascii_lowercase().as_str() {
            "json" => {
                let payload = VaultPlaintext {
                    version: 1,
                    entries: unlocked.entries.to_vec(),
                };
                serde_json::to_string_pretty(&payload)
                    .map_err(|e| VaultError::Format(e.to_string()))
            }
            "csv" => export_bitwarden_csv(&unlocked.entries),
            other => Err(VaultError::Format(format!("unsupported export format: {other}"))),
        }
    }
}

pub fn normalize_origin(raw: &str) -> Result<String, VaultError> {
    let parsed = Url::parse(raw.trim()).map_err(|_| VaultError::InvalidOrigin(raw.to_string()))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(VaultError::InvalidOrigin(raw.to_string()));
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| VaultError::InvalidOrigin(raw.to_string()))?
        .to_ascii_lowercase();
    match parsed.port() {
        Some(port) => Ok(format!("{scheme}://{host}:{port}")),
        None => Ok(format!("{scheme}://{host}")),
    }
}

fn is_subdomain_or_lookalike(
    query_host: &str,
    entry_host: &str,
    query_origin: &str,
    entry_origin: &str,
) -> bool {
    if query_host.is_empty() || entry_host.is_empty() {
        return false;
    }
    if query_host == entry_host && query_origin != entry_origin {
        return true;
    }
    if query_host.ends_with(&format!(".{entry_host}"))
        || entry_host.ends_with(&format!(".{query_host}"))
        || query_host.starts_with(&format!("{entry_host}."))
        || query_host.contains(&format!(".{entry_host}."))
    {
        return true;
    }
    if base_domain_label(query_host) == base_domain_label(entry_host) {
        return true;
    }
    levenshtein(query_host, entry_host) <= 2
}

fn base_domain_label(host: &str) -> String {
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() >= 2 {
        format!("{}.{}", parts[parts.len() - 2], parts[parts.len() - 1])
    } else {
        host.to_string()
    }
}

fn levenshtein(a: &str, b: &str) -> usize {
    let a_bytes = a.as_bytes();
    let b_bytes = b.as_bytes();
    if a_bytes.len().abs_diff(b_bytes.len()) > 2 {
        return 3;
    }
    let mut prev: Vec<usize> = (0..=b_bytes.len()).collect();
    let mut curr = vec![0usize; b_bytes.len() + 1];
    for (i, &ca) in a_bytes.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &cb) in b_bytes.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b_bytes.len()]
}

fn compute_deadlines(ttl: Duration) -> (Instant, i64) {
    let instant = Instant::now() + ttl;
    let ms = Utc::now().timestamp_millis() + (ttl.as_millis() as i64);
    (instant, ms)
}

fn refresh_deadlines(unlocked: &mut UnlockedVault, ttl: Duration) {
    let (instant, ms) = compute_deadlines(ttl);
    unlocked.expires_at = instant;
    unlocked.expires_at_ms = ms;
}

fn derive_key(
    password: &str,
    salt: &[u8; 16],
    m_kib: u32,
    t_cost: u32,
    p_cost: u32,
) -> Result<Zeroizing<[u8; 32]>, VaultError> {
    let params = Params::new(m_kib, t_cost, p_cost, Some(32))
        .map_err(|e| VaultError::Format(format!("invalid argon2 params: {e}")))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(password.as_bytes(), salt, &mut *key)
        .map_err(|e| VaultError::Format(format!("argon2id derive error: {e}")))?;
    Ok(key)
}

fn persist_vault_file(
    path: &Path,
    salt: &[u8; 16],
    key: &[u8; 32],
    entries: &[VaultEntry],
) -> Result<(), VaultError> {
    let nonce_bytes: [u8; 12] = random_bytes::<12>().map_err(|e| VaultError::Format(e.to_string()))?;
    let plaintext = VaultPlaintext {
        version: 1,
        entries: entries.to_vec(),
    };
    let json_bytes = Zeroizing::new(
        serde_json::to_vec(&plaintext).map_err(|e| VaultError::Format(e.to_string()))?,
    );

    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| VaultError::Format(format!("aes key error: {e}")))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), json_bytes.as_slice())
        .map_err(|_| VaultError::Format("aes-gcm encryption failed".to_string()))?;

    let mut out = Vec::with_capacity(48 + ciphertext.len());
    out.extend_from_slice(VAULT_MAGIC);
    out.extend_from_slice(salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ARGON2_M_KIB.to_le_bytes());
    out.extend_from_slice(&ARGON2_T_COST.to_le_bytes());
    out.extend_from_slice(&ARGON2_P_COST.to_le_bytes());
    out.extend_from_slice(&ciphertext);

    atomic_write(path, &out)?;
    Ok(())
}

fn decrypt_vault_bytes(
    raw: &[u8],
    master_password: &str,
) -> Result<([u8; 16], Zeroizing<[u8; 32]>, Zeroizing<Vec<VaultEntry>>), VaultError> {
    if raw.len() < 48 + 16 || &raw[0..8] != VAULT_MAGIC {
        return Err(VaultError::InvalidPasswordOrCorrupt);
    }
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&raw[8..24]);
    let nonce = &raw[24..36];
    let m_kib = u32::from_le_bytes(raw[36..40].try_into().unwrap());
    let t_cost = u32::from_le_bytes(raw[40..44].try_into().unwrap());
    let p_cost = u32::from_le_bytes(raw[44..48].try_into().unwrap());
    let ciphertext = &raw[48..];

    let key = derive_key(master_password, &salt, m_kib, t_cost, p_cost)?;
    let cipher = Aes256Gcm::new_from_slice(&*key)
        .map_err(|_| VaultError::InvalidPasswordOrCorrupt)?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .map_err(|_| VaultError::InvalidPasswordOrCorrupt)?,
    );
    let parsed: VaultPlaintext = serde_json::from_slice(&plaintext)
        .map_err(|_| VaultError::InvalidPasswordOrCorrupt)?;
    Ok((salt, key, Zeroizing::new(parsed.entries)))
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum JsonImportShape {
    Wrapped { entries: Vec<VaultEntryInput> },
    List(Vec<VaultEntryInput>),
}

fn parse_json_import(data: &str) -> Result<Vec<VaultEntryInput>, VaultError> {
    let parsed: JsonImportShape =
        serde_json::from_str(data).map_err(|e| VaultError::Format(format!("invalid JSON: {e}")))?;
    Ok(match parsed {
        JsonImportShape::Wrapped { entries } => entries,
        JsonImportShape::List(entries) => entries,
    })
}

fn parse_bitwarden_csv_import(data: &str) -> Result<Vec<VaultEntryInput>, VaultError> {
    let mut reader = csv::ReaderBuilder::new()
        .flexible(true)
        .from_reader(data.as_bytes());
    let headers = reader
        .headers()
        .map_err(|e| VaultError::Format(format!("invalid CSV headers: {e}")))?
        .clone();

    let idx_uri = headers.iter().position(|h| h.eq_ignore_ascii_case("login_uri") || h.eq_ignore_ascii_case("origin") || h.eq_ignore_ascii_case("url"));
    let idx_user = headers.iter().position(|h| h.eq_ignore_ascii_case("login_username") || h.eq_ignore_ascii_case("username"));
    let idx_pass = headers.iter().position(|h| h.eq_ignore_ascii_case("login_password") || h.eq_ignore_ascii_case("password"));
    let idx_totp = headers.iter().position(|h| h.eq_ignore_ascii_case("login_totp") || h.eq_ignore_ascii_case("totp_secret"));
    let idx_notes = headers.iter().position(|h| h.eq_ignore_ascii_case("notes"));
    let idx_type = headers.iter().position(|h| h.eq_ignore_ascii_case("type"));

    let (Some(u_i), Some(user_i), Some(pass_i)) = (idx_uri, idx_user, idx_pass) else {
        return Err(VaultError::Format(
            "CSV missing required login_uri/origin, login_username/username, or login_password/password columns".to_string(),
        ));
    };

    let mut out = Vec::new();
    for rec in reader.records() {
        let rec = rec.map_err(|e| VaultError::Format(format!("CSV row error: {e}")))?;
        if let Some(ti) = idx_type {
            let t = rec.get(ti).unwrap_or("").trim();
            if !t.is_empty() && !t.eq_ignore_ascii_case("login") {
                continue;
            }
        }
        let origin = rec.get(u_i).unwrap_or("").trim().to_string();
        if origin.is_empty() {
            continue;
        }
        let username = rec.get(user_i).unwrap_or("").to_string();
        let password = rec.get(pass_i).unwrap_or("").to_string();
        let totp_secret = idx_totp
            .and_then(|i| rec.get(i))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let notes = idx_notes
            .and_then(|i| rec.get(i))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        out.push(VaultEntryInput {
            id: None,
            origin,
            username,
            password,
            totp_secret,
            notes,
        });
    }
    Ok(out)
}

fn export_bitwarden_csv(entries: &[VaultEntry]) -> Result<String, VaultError> {
    let mut wtr = csv::Writer::from_writer(Vec::new());
    wtr.write_record([
        "folder",
        "favorite",
        "type",
        "name",
        "notes",
        "fields",
        "reprompt",
        "login_uri",
        "login_username",
        "login_password",
        "login_totp",
    ])
    .map_err(|e| VaultError::Format(e.to_string()))?;

    for e in entries {
        wtr.write_record([
            "",
            "",
            "login",
            &e.origin,
            e.notes.as_deref().unwrap_or(""),
            "",
            "0",
            &e.origin,
            &e.username,
            &e.password,
            e.totp_secret.as_deref().unwrap_or(""),
        ])
        .map_err(|err| VaultError::Format(err.to_string()))?;
    }
    let bytes = wtr
        .into_inner()
        .map_err(|e| VaultError::Format(e.to_string()))?;
    String::from_utf8(bytes).map_err(|e| VaultError::Format(e.to_string()))
}

pub fn hash_pin(pin: &str) -> anyhow::Result<String> {
    let salt_bytes = random_bytes::<16>()?;
    let salt = SaltString::encode_b64(&salt_bytes)
        .map_err(|e| anyhow::anyhow!("salt encode failed: {e}"))?;
    let params = Params::new(ARGON2_M_KIB, ARGON2_T_COST, ARGON2_P_COST, Some(32))
        .map_err(|e| anyhow::anyhow!("invalid argon2 params: {e}"))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let hash = argon2
        .hash_password(pin.as_bytes(), &salt)
        .map_err(|e| anyhow::anyhow!("argon2 hash failed: {e}"))?;
    Ok(hash.to_string())
}

pub fn verify_pin(pin: &str, phc: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(phc) else {
        return false;
    };
    Argon2::default()
        .verify_password(pin.as_bytes(), &parsed)
        .is_ok()
}
