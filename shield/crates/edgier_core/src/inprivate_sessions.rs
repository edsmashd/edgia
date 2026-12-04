use crate::auth::random_bytes;
use crate::paths::atomic_write;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use url::Url;
use zeroize::Zeroizing;

pub const INPRIVATE_SESSIONS_MAGIC: &[u8; 8] = b"EDGRIPS1";
const ARGON2_M_KIB: u32 = 19456;
const ARGON2_T_COST: u32 = 2;
const ARGON2_P_COST: u32 = 1;
const DEFAULT_PASSPHRASE: &str = "edgia-inprivate-dpapi-v1";

#[derive(Debug, thiserror::Error)]
pub enum InPrivateSessionError {
    #[error("inprivate session store is locked")]
    Locked,
    #[error("invalid passphrase or corrupted inprivate session store")]
    InvalidPassphraseOrCorrupt,
    #[error("invalid origin: {0}")]
    InvalidOrigin(String),
    #[error("crypto error: {0}")]
    Crypto(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InPrivateCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    #[serde(default)]
    pub secure: bool,
    #[serde(default)]
    pub http_only: bool,
    #[serde(default)]
    pub same_site: Option<String>,
    #[serde(default)]
    pub expiration_date: Option<f64>,
    #[serde(default)]
    pub host_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InPrivateSiteSession {
    pub origin: String,
    pub host: String,
    pub cookies: Vec<InPrivateCookie>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InPrivateSiteSummary {
    pub origin: String,
    pub host: String,
    pub cookie_count: usize,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InPrivateStoreStatus {
    pub initialized: bool,
    pub locked: bool,
    pub site_count: usize,
    pub sites: Vec<InPrivateSiteSummary>,
}

#[derive(Debug, Serialize, Deserialize)]
struct StorePlaintext {
    version: u32,
    sites: BTreeMap<String, InPrivateSiteSession>,
}

struct UnlockedStore {
    sites: BTreeMap<String, InPrivateSiteSession>,
    key: Zeroizing<[u8; 32]>,
    salt: [u8; 16],
}

pub struct InPrivateSessionManager {
    data_path: PathBuf,
    pepper_path: PathBuf,
    state: Mutex<Option<UnlockedStore>>,
}

impl InPrivateSessionManager {
    pub fn new(data_path: PathBuf, pepper_path: PathBuf) -> Self {
        Self {
            data_path,
            pepper_path,
            state: Mutex::new(None),
        }
    }

    pub fn is_initialized(&self) -> bool {
        self.data_path.exists()
    }

    pub fn status(&self) -> InPrivateStoreStatus {
        let guard = self.state.lock().expect("inprivate sessions lock poisoned");
        match guard.as_ref() {
            Some(u) => {
                let sites = u
                    .sites
                    .values()
                    .map(|s| InPrivateSiteSummary {
                        origin: s.origin.clone(),
                        host: s.host.clone(),
                        cookie_count: s.cookies.len(),
                        updated_at_ms: s.updated_at_ms,
                    })
                    .collect::<Vec<_>>();
                InPrivateStoreStatus {
                    initialized: self.is_initialized(),
                    locked: false,
                    site_count: sites.len(),
                    sites,
                }
            }
            None => InPrivateStoreStatus {
                initialized: self.is_initialized(),
                locked: true,
                site_count: 0,
                sites: Vec::new(),
            },
        }
    }

    pub fn unlock(&self, passphrase: Option<&str>) -> Result<InPrivateStoreStatus, InPrivateSessionError> {
        let pass = passphrase
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_PASSPHRASE);
        let pepper = self.load_or_create_pepper()?;

        if !self.data_path.exists() {
            let salt = random_bytes::<16>()
                .map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?;
            let key = derive_store_key(pass, &pepper, &salt)?;
            let sites = BTreeMap::new();
            persist_store(&self.data_path, &salt, &key, &sites)?;
            let mut guard = self.state.lock().expect("inprivate sessions lock poisoned");
            *guard = Some(UnlockedStore { sites, key, salt });
            drop(guard);
            return Ok(self.status());
        }

        let raw = fs::read(&self.data_path)?;
        let (salt, key, sites) = decrypt_store(&raw, pass, &pepper)?;
        let mut guard = self.state.lock().expect("inprivate sessions lock poisoned");
        *guard = Some(UnlockedStore { sites, key, salt });
        drop(guard);
        Ok(self.status())
    }

    pub fn lock(&self) {
        let mut guard = self.state.lock().expect("inprivate sessions lock poisoned");
        if let Some(mut unlocked) = guard.take() {
            unlocked.sites.clear();
            // `unlocked.key` is `Zeroizing<[u8; 32]>` and wiped on drop.
        }
    }

    pub fn save_site(
        &self,
        origin_raw: &str,
        cookies: Vec<InPrivateCookie>,
    ) -> Result<InPrivateSiteSummary, InPrivateSessionError> {
        let (origin, host) = normalize_origin(origin_raw)?;
        let mut guard = self.state.lock().expect("inprivate sessions lock poisoned");
        let unlocked = guard.as_mut().ok_or(InPrivateSessionError::Locked)?;
        let now_ms = Utc::now().timestamp_millis();
        let summary = InPrivateSiteSummary {
            origin: origin.clone(),
            host: host.clone(),
            cookie_count: cookies.len(),
            updated_at_ms: now_ms,
        };
        unlocked.sites.insert(
            origin.clone(),
            InPrivateSiteSession {
                origin,
                host,
                cookies,
                updated_at_ms: now_ms,
            },
        );
        persist_store(&self.data_path, &unlocked.salt, &unlocked.key, &unlocked.sites)?;
        Ok(summary)
    }

    pub fn get_all_sessions(&self) -> Result<Vec<InPrivateSiteSession>, InPrivateSessionError> {
        let guard = self.state.lock().expect("inprivate sessions lock poisoned");
        let unlocked = guard.as_ref().ok_or(InPrivateSessionError::Locked)?;
        Ok(unlocked.sites.values().cloned().collect())
    }

    pub fn delete_site(&self, origin_raw: &str) -> Result<bool, InPrivateSessionError> {
        let (origin, _) = normalize_origin(origin_raw)?;
        let mut guard = self.state.lock().expect("inprivate sessions lock poisoned");
        let unlocked = guard.as_mut().ok_or(InPrivateSessionError::Locked)?;
        let removed = unlocked.sites.remove(&origin).is_some();
        if removed {
            persist_store(&self.data_path, &unlocked.salt, &unlocked.key, &unlocked.sites)?;
        }
        Ok(removed)
    }

    pub fn clear_all(&self) -> Result<(), InPrivateSessionError> {
        self.lock();
        if self.data_path.exists() {
            let _ = fs::remove_file(&self.data_path);
        }
        Ok(())
    }

    fn load_or_create_pepper(&self) -> Result<Zeroizing<[u8; 32]>, InPrivateSessionError> {
        if self.pepper_path.exists() {
            let blob = fs::read(&self.pepper_path)?;
            if let Ok(plain) = unprotect_machine_secret(&blob) {
                if plain.len() == 32 {
                    let mut out = Zeroizing::new([0u8; 32]);
                    out.copy_from_slice(&plain);
                    return Ok(out);
                }
            }
        }
        let secret = random_bytes::<32>()
            .map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?;
        let wrapped = protect_machine_secret(&secret)?;
        atomic_write(&self.pepper_path, &wrapped)?;
        Ok(Zeroizing::new(secret))
    }
}

fn normalize_origin(raw: &str) -> Result<(String, String), InPrivateSessionError> {
    let parsed = Url::parse(raw.trim())
        .map_err(|_| InPrivateSessionError::InvalidOrigin(raw.to_string()))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(InPrivateSessionError::InvalidOrigin(raw.to_string()));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| InPrivateSessionError::InvalidOrigin(raw.to_string()))?
        .to_ascii_lowercase();
    let origin = match parsed.port() {
        Some(p) => format!("{}://{}:{}", parsed.scheme(), host, p),
        None => format!("{}://{}", parsed.scheme(), host),
    };
    Ok((origin, host))
}

fn derive_store_key(
    passphrase: &str,
    pepper: &[u8; 32],
    salt: &[u8; 16],
) -> Result<Zeroizing<[u8; 32]>, InPrivateSessionError> {
    let mut combined = Zeroizing::new(Vec::with_capacity(passphrase.len() + 1 + 64));
    combined.extend_from_slice(passphrase.as_bytes());
    combined.push(b':');
    combined.extend_from_slice(hex::encode(pepper).as_bytes());

    let params = Params::new(ARGON2_M_KIB, ARGON2_T_COST, ARGON2_P_COST, Some(32))
        .map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into(&combined, salt, &mut *key)
        .map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?;
    Ok(key)
}

fn persist_store(
    path: &Path,
    salt: &[u8; 16],
    key: &[u8; 32],
    sites: &BTreeMap<String, InPrivateSiteSession>,
) -> Result<(), InPrivateSessionError> {
    let payload = StorePlaintext {
        version: 1,
        sites: sites.clone(),
    };
    let json = Zeroizing::new(
        serde_json::to_vec(&payload).map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?,
    );
    let nonce_bytes =
        random_bytes::<12>().map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?;
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), json.as_slice())
        .map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?;

    let mut out = Vec::with_capacity(8 + 16 + 12 + ciphertext.len());
    out.extend_from_slice(INPRIVATE_SESSIONS_MAGIC);
    out.extend_from_slice(salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    atomic_write(path, &out)?;
    Ok(())
}

fn decrypt_store(
    raw: &[u8],
    passphrase: &str,
    pepper: &[u8; 32],
) -> Result<([u8; 16], Zeroizing<[u8; 32]>, BTreeMap<String, InPrivateSiteSession>), InPrivateSessionError>
{
    if raw.len() < 8 + 16 + 12 + 16 || &raw[0..8] != INPRIVATE_SESSIONS_MAGIC {
        return Err(InPrivateSessionError::InvalidPassphraseOrCorrupt);
    }
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&raw[8..24]);
    let nonce = &raw[24..36];
    let ct = &raw[36..];
    let key = derive_store_key(passphrase, pepper, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&*key)
        .map_err(|e| InPrivateSessionError::Crypto(e.to_string()))?;
    let plain = Zeroizing::new(
        cipher
            .decrypt(Nonce::from_slice(nonce), ct)
            .map_err(|_| InPrivateSessionError::InvalidPassphraseOrCorrupt)?,
    );
    let parsed: StorePlaintext = serde_json::from_slice(&plain)
        .map_err(|_| InPrivateSessionError::InvalidPassphraseOrCorrupt)?;
    Ok((salt, key, parsed.sites))
}

#[cfg(windows)]
fn protect_machine_secret(plain: &[u8]) -> Result<Vec<u8>, InPrivateSessionError> {
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut core::ffi::c_void,
            p_prompt_struct: *mut core::ffi::c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }

    let mut input = plain.to_vec();
    let in_blob = DataBlob {
        cb_data: input.len() as u32,
        pb_data: input.as_mut_ptr(),
    };
    let mut out_blob = DataBlob {
        cb_data: 0,
        pb_data: ptr::null_mut(),
    };
    // CRYPTPROTECT_UI_FORBIDDEN = 0x1
    let ok = unsafe {
        CryptProtectData(
            &in_blob,
            ptr::null(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null_mut(),
            0x1,
            &mut out_blob,
        )
    };
    if ok == 0 || out_blob.pb_data.is_null() {
        return Err(InPrivateSessionError::Crypto(
            "DPAPI CryptProtectData failed".to_string(),
        ));
    }
    let slice = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
    let res = slice.to_vec();
    unsafe {
        LocalFree(out_blob.pb_data as *mut core::ffi::c_void);
    }
    Ok(res)
}

#[cfg(windows)]
fn unprotect_machine_secret(blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, InPrivateSessionError> {
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut core::ffi::c_void,
            p_prompt_struct: *mut core::ffi::c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }

    let mut input = blob.to_vec();
    let in_blob = DataBlob {
        cb_data: input.len() as u32,
        pb_data: input.as_mut_ptr(),
    };
    let mut out_blob = DataBlob {
        cb_data: 0,
        pb_data: ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            ptr::null_mut(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null_mut(),
            0x1,
            &mut out_blob,
        )
    };
    if ok == 0 || out_blob.pb_data.is_null() {
        return Err(InPrivateSessionError::Crypto(
            "DPAPI CryptUnprotectData failed".to_string(),
        ));
    }
    let slice = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
    let res = Zeroizing::new(slice.to_vec());
    unsafe {
        LocalFree(out_blob.pb_data as *mut core::ffi::c_void);
    }
    Ok(res)
}

#[cfg(not(windows))]
fn protect_machine_secret(plain: &[u8]) -> Result<Vec<u8>, InPrivateSessionError> {
    Ok(plain.to_vec())
}

#[cfg(not(windows))]
fn unprotect_machine_secret(blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, InPrivateSessionError> {
    Ok(Zeroizing::new(blob.to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn encrypts_persists_restores_and_zeroizes_inprivate_sessions() {
        let dir = tempdir().unwrap();
        let data_path = dir.path().join("inprivate-sessions.enc");
        let key_path = dir.path().join("inprivate-sessions.key");
        let mgr = InPrivateSessionManager::new(data_path.clone(), key_path.clone());

        assert!(mgr.status().locked);
        let st = mgr.unlock(Some("4829")).unwrap();
        assert!(!st.locked);
        assert_eq!(st.site_count, 0);

        let cookie = InPrivateCookie {
            name: "auth_token".to_string(),
            value: "secret-session-xyz".to_string(),
            domain: ".example.com".to_string(),
            path: "/".to_string(),
            secure: true,
            http_only: true,
            same_site: Some("lax".to_string()),
            expiration_date: Some(1_900_000_000.0),
            host_only: false,
        };
        mgr.save_site("https://example.com/login", vec![cookie])
            .unwrap();

        // Disk file must be encrypted (plaintext cookie value must NOT appear on disk).
        let on_disk = fs::read(&data_path).unwrap();
        assert!(on_disk.starts_with(INPRIVATE_SESSIONS_MAGIC));
        assert!(!on_disk
            .windows(b"secret-session-xyz".len())
            .any(|w| w == b"secret-session-xyz"));

        // Lock wipes RAM state; wrong PIN must fail.
        mgr.lock();
        assert!(mgr.status().locked);
        assert!(mgr.get_all_sessions().is_err());
        assert!(mgr.unlock(Some("9999")).is_err());

        // Correct PIN restores exact session cookies.
        let st2 = mgr.unlock(Some("4829")).unwrap();
        assert_eq!(st2.site_count, 1);
        let restored = mgr.get_all_sessions().unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].origin, "https://example.com");
        assert_eq!(restored[0].cookies[0].value, "secret-session-xyz");

        // Delete & clear_all
        assert!(mgr.delete_site("https://example.com").unwrap());
        assert_eq!(mgr.status().site_count, 0);
        mgr.clear_all().unwrap();
        assert!(!data_path.exists());
    }
}
