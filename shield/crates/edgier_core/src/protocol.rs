use serde::{Deserialize, Deserializer, Serialize};
use std::collections::HashMap;
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const PROTOCOL_VERSION: &str = "0.1.0";
pub const EXTENSION_IDENTITY_JSON: &str = include_str!("../../../../shared/extension-identity.json");

#[derive(Debug, Clone, Deserialize)]
pub struct ExtensionIdentity {
    pub extension_id: String,
    pub manifest_key: String,
}

pub fn extension_identity() -> ExtensionIdentity {
    serde_json::from_str(EXTENSION_IDENTITY_JSON)
        .expect("bundled shared/extension-identity.json must be valid JSON")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProxyMode {
    Scrub,
    Passthrough,
}

impl Default for ProxyMode {
    fn default() -> Self {
        Self::Scrub
    }
}

fn default_video_height() -> u32 {
    1080
}

pub fn default_startup_pinned_urls() -> Vec<String> {
    vec![
        "https://calendar.google.com/calendar/u/0/r/week".to_string(),
        "https://gemini.google.com/".to_string(),
        "https://chatgpt.com/".to_string(),
        "https://mail.google.com/mail/u/0/#inbox".to_string(),
        "https://x.com/home".to_string(),
        "https://github.com/".to_string(),
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SiteProtectionLevel {
    #[default]
    Aggressive,
    Lighter,
    Normal,
    Native,
}

impl SiteProtectionLevel {
    /// Returns numeric relaxation rank (`Aggressive`=0 < `Lighter`=1 < `Normal`=2 < `Native`=3).
    pub fn relax_rank(self) -> u8 {
        match self {
            Self::Aggressive => 0,
            Self::Lighter => 1,
            Self::Normal => 2,
            Self::Native => 3,
        }
    }
}

/// Normalizes a domain key so `www.example.com` maps cleanly to `example.com`.
pub fn normalize_site_key(raw: &str) -> String {
    let mut s = raw
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    while let Some(stripped) = s.strip_prefix("*.") {
        s = stripped.to_string();
    }
    if let Some(without_www) = s.strip_prefix("www.") {
        if without_www.contains('.') {
            return without_www.to_string();
        }
    }
    s
}

/// Resolves the effective site protection tier by exact host, normalized key, then parent suffixes.
pub fn resolve_site_level(
    host: &str,
    profiles: &HashMap<String, SiteProtectionLevel>,
) -> SiteProtectionLevel {
    if profiles.is_empty() {
        return SiteProtectionLevel::Aggressive;
    }
    let norm = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if norm.is_empty() {
        return SiteProtectionLevel::Aggressive;
    }
    if let Some(&lvl) = profiles.get(&norm) {
        return lvl;
    }
    let canonical = normalize_site_key(&norm);
    if !canonical.is_empty() {
        if let Some(&lvl) = profiles.get(&canonical) {
            return lvl;
        }
    }
    let mut cur = norm.as_str();
    while let Some(dot_idx) = cur.find('.') {
        cur = &cur[dot_idx + 1..];
        if !cur.contains('.') {
            break;
        }
        if let Some(&lvl) = profiles.get(cur) {
            return lvl;
        }
    }
    SiteProtectionLevel::Aggressive
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgierConfig {
    pub proxy_mode: ProxyMode,
    pub bypass_mitm: Vec<String>,
    pub dark_excluded: Vec<String>,
    #[serde(default)]
    pub site_profiles: HashMap<String, SiteProtectionLevel>,
    #[serde(default)]
    pub socks_upstream: Option<String>,
    #[serde(default)]
    pub pin_hash_phc: Option<String>,
    pub pin_idle_seconds: u64,
    pub pin_lock_on_minimize: bool,
    pub vault_idle_seconds: u64,
    pub nrd_threshold_days: u64,
    #[serde(default = "default_video_height")]
    pub preferred_video_height: u32,
    #[serde(default = "default_true")]
    pub startup_boost_enabled: bool,
    #[serde(default = "default_true")]
    pub background_mode_enabled: bool,
    #[serde(default = "default_startup_pinned_urls")]
    pub startup_pinned_urls: Vec<String>,
}

impl Default for EdgierConfig {
    fn default() -> Self {
        Self {
            proxy_mode: ProxyMode::Scrub,
            bypass_mitm: crate::filter::default_bypass_mitm(),
            dark_excluded: Vec::new(),
            site_profiles: HashMap::new(),
            socks_upstream: None,
            pin_hash_phc: None,
            pin_idle_seconds: 300,
            pin_lock_on_minimize: true,
            vault_idle_seconds: 900,
            nrd_threshold_days: 14,
            preferred_video_height: 1080,
            startup_boost_enabled: true,
            background_mode_enabled: true,
            startup_pinned_urls: default_startup_pinned_urls(),
        }
    }
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ConfigPatch {
    pub proxy_mode: Option<ProxyMode>,
    pub bypass_mitm: Option<Vec<String>>,
    pub dark_excluded: Option<Vec<String>>,
    pub site_profiles: Option<HashMap<String, SiteProtectionLevel>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub socks_upstream: Option<Option<String>>,
    pub pin_idle_seconds: Option<u64>,
    pub pin_lock_on_minimize: Option<bool>,
    pub vault_idle_seconds: Option<u64>,
    pub nrd_threshold_days: Option<u64>,
    pub preferred_video_height: Option<u32>,
    pub startup_boost_enabled: Option<bool>,
    pub background_mode_enabled: Option<bool>,
    pub startup_pinned_urls: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthPayload {
    pub ok: bool,
    pub version: String,
    pub proxy_port: u16,
    pub proxy_mode: ProxyMode,
    pub vault_locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatsEvent {
    pub ts_ms: i64,
    pub kind: String,
    pub host: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatsPayload {
    pub blocked_total: u64,
    pub ads_blocked: u64,
    pub trackers_blocked: u64,
    pub cnames_uncloaked: u64,
    pub params_stripped: u64,
    pub shadow_scripts_stripped: u64,
    pub quarantined_total: u64,
    pub bytes_saved: u64,
    pub proxy_mode: ProxyMode,
    pub ca_trusted: bool,
    pub vault_locked: bool,
    pub socks_upstream: Option<String>,
    #[serde(default)]
    pub meet_priority_active: bool,
    pub recent_events: Vec<StatsEvent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ZapRuleType {
    Css,
    Url,
    ScriptSig,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ZapRuleSource {
    Llm,
    Heuristic,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZapRule {
    pub id: String,
    pub domain: String,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub url_pattern: Option<String>,
    pub rule_type: ZapRuleType,
    pub source: ZapRuleSource,
    pub enabled: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ZapRuleInput {
    #[serde(default)]
    pub id: Option<String>,
    pub domain: String,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub url_pattern: Option<String>,
    pub rule_type: ZapRuleType,
    #[serde(default = "default_zap_source")]
    pub source: ZapRuleSource,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub created_at: Option<String>,
}

fn default_zap_source() -> ZapRuleSource {
    ZapRuleSource::Heuristic
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuarantineReason {
    Blocklist,
    Nrd,
    RedirectAnomaly,
}

impl QuarantineReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Blocklist => "blocklist",
            Self::Nrd => "nrd",
            Self::RedirectAnomaly => "redirect_anomaly",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuarantineAction {
    BlockForever,
    ProceedOnce,
}

impl QuarantineAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BlockForever => "block_forever",
            Self::ProceedOnce => "proceed_once",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuarantineDecision {
    pub token: String,
    pub host: String,
    #[serde(default)]
    pub canonical_host: Option<String>,
    pub reason: QuarantineReason,
    #[serde(default)]
    pub domain_age_days: Option<u64>,
    pub action: QuarantineAction,
    #[serde(default)]
    pub target_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BlocklistOverrides {
    #[serde(default)]
    pub allow: Vec<String>,
    #[serde(default)]
    pub block_forever: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct VaultEntry {
    pub id: String,
    pub origin: String,
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub totp_secret: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultEntryPublic {
    pub id: String,
    pub origin: String,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default)]
    pub totp_secret: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl VaultEntry {
    pub fn to_public(&self, include_secret: bool) -> VaultEntryPublic {
        VaultEntryPublic {
            id: self.id.clone(),
            origin: self.origin.clone(),
            username: self.username.clone(),
            password: if include_secret {
                Some(self.password.clone())
            } else {
                None
            },
            totp_secret: if include_secret {
                self.totp_secret.clone()
            } else {
                None
            },
            notes: self.notes.clone(),
            created_at: self.created_at.clone(),
            updated_at: self.updated_at.clone(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct VaultEntryInput {
    #[serde(default)]
    pub id: Option<String>,
    pub origin: String,
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub totp_secret: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultStatusPayload {
    pub initialized: bool,
    pub locked: bool,
    pub count: usize,
    pub expires_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultQueryRequest {
    pub origin: String,
    #[serde(default)]
    pub include_secret: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultQueryResponse {
    pub exact_matches: Vec<VaultEntryPublic>,
    pub has_subdomain_warning: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeMessageEnvelope {
    pub id: String,
    pub op: String,
    #[serde(default)]
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeResponseEnvelope {
    pub id: String,
    pub ok: bool,
    pub data: Option<serde_json::Value>,
    pub error: Option<NativeError>,
}

impl NativeResponseEnvelope {
    pub fn ok(id: impl Into<String>, data: serde_json::Value) -> Self {
        Self {
            id: id.into(),
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(
        id: impl Into<String>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            id: id.into(),
            ok: false,
            data: None,
            error: Some(NativeError {
                code: code.into(),
                message: message.into(),
            }),
        }
    }
}
