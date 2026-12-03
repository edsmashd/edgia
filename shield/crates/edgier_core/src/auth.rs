use crate::paths::atomic_write;
use crate::protocol::QuarantineReason;
use hmac::{Hmac, Mac};
use ring::rand::{SecureRandom, SystemRandom};
use sha2::Sha256;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

type HmacSha256 = Hmac<Sha256>;

pub fn random_hex(num_bytes: usize) -> anyhow::Result<String> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; num_bytes];
    rng.fill(&mut buf)
        .map_err(|_| anyhow::anyhow!("CSPRNG failure"))?;
    Ok(hex::encode(buf))
}

pub fn random_bytes<const N: usize>() -> anyhow::Result<[u8; N]> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; N];
    rng.fill(&mut buf)
        .map_err(|_| anyhow::anyhow!("CSPRNG failure"))?;
    Ok(buf)
}

pub fn is_valid_hex_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn load_or_create_auth_token(path: &Path) -> anyhow::Result<String> {
    if path.exists() {
        let content = fs::read_to_string(path)?;
        let trimmed = content.trim();
        if is_valid_hex_token(trimmed) {
            return Ok(trimmed.to_ascii_lowercase());
        }
    }
    let token = random_hex(32)?;
    atomic_write(path, token.as_bytes())?;
    Ok(token)
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

#[derive(Debug, Clone)]
pub struct PendingDecision {
    pub host: String,
    pub canonical_host: Option<String>,
    pub reason: QuarantineReason,
    pub target_url: String,
    pub expires_at: Instant,
}

#[derive(Debug, thiserror::Error)]
pub enum DecisionTokenError {
    #[error("decision token is invalid or already used")]
    InvalidOrUsed,
    #[error("decision token expired")]
    Expired,
    #[error("decision token host mismatch")]
    HostMismatch,
}

pub struct DecisionTokenStore {
    hmac_key: [u8; 32],
    pending: Mutex<HashMap<String, PendingDecision>>,
}

impl DecisionTokenStore {
    pub fn new() -> anyhow::Result<Self> {
        Ok(Self {
            hmac_key: random_bytes::<32>()?,
            pending: Mutex::new(HashMap::new()),
        })
    }

    fn compute_mac(&self, nonce: &str, host: &str, reason: QuarantineReason, target_url: &str) -> String {
        let mut mac =
            HmacSha256::new_from_slice(&self.hmac_key).expect("HMAC accepts 32-byte key");
        mac.update(nonce.as_bytes());
        mac.update(b"|");
        mac.update(host.to_ascii_lowercase().as_bytes());
        mac.update(b"|");
        mac.update(reason.as_str().as_bytes());
        mac.update(b"|");
        mac.update(target_url.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    pub fn issue(
        &self,
        host: &str,
        canonical_host: Option<&str>,
        reason: QuarantineReason,
        target_url: &str,
        ttl: Duration,
    ) -> anyhow::Result<String> {
        let nonce = random_hex(16)?;
        let normalized_host = host.to_ascii_lowercase();
        let sig = self.compute_mac(&nonce, &normalized_host, reason, target_url);
        let token = format!("{nonce}.{sig}");

        let now = Instant::now();
        let mut guard = self.pending.lock().expect("decision token mutex poisoned");
        guard.retain(|_, v| v.expires_at > now);
        guard.insert(
            token.clone(),
            PendingDecision {
                host: normalized_host,
                canonical_host: canonical_host.map(|s| s.to_ascii_lowercase()),
                reason,
                target_url: target_url.to_string(),
                expires_at: now + ttl,
            },
        );
        Ok(token)
    }

    pub fn verify_and_consume(
        &self,
        token: &str,
        host: &str,
    ) -> Result<PendingDecision, DecisionTokenError> {
        let Some((nonce, sig_hex)) = token.split_once('.') else {
            return Err(DecisionTokenError::InvalidOrUsed);
        };
        let Ok(sig_bytes) = hex::decode(sig_hex) else {
            return Err(DecisionTokenError::InvalidOrUsed);
        };

        let mut guard = self.pending.lock().expect("decision token mutex poisoned");
        let Some(record) = guard.get(token).cloned() else {
            return Err(DecisionTokenError::InvalidOrUsed);
        };

        if !record.host.eq_ignore_ascii_case(host) {
            return Err(DecisionTokenError::HostMismatch);
        }

        let mut mac =
            HmacSha256::new_from_slice(&self.hmac_key).expect("HMAC accepts 32-byte key");
        mac.update(nonce.as_bytes());
        mac.update(b"|");
        mac.update(record.host.as_bytes());
        mac.update(b"|");
        mac.update(record.reason.as_str().as_bytes());
        mac.update(b"|");
        mac.update(record.target_url.as_bytes());
        if mac.verify_slice(&sig_bytes).is_err() {
            return Err(DecisionTokenError::InvalidOrUsed);
        }

        // Single-use consumption.
        guard.remove(token);

        if Instant::now() > record.expires_at {
            return Err(DecisionTokenError::Expired);
        }

        Ok(record)
    }
}
