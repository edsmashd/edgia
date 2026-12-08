use crate::auth::{load_or_create_auth_token, DecisionTokenStore};
use crate::cname::CnameResolver;
use crate::filter::PureFilterEngine;
use crate::inprivate_sessions::InPrivateSessionManager;
use crate::media_accel::MediaAccelerator;
use crate::media_dl::MediaDownloader;
use crate::paths::{atomic_write, EdgierPaths};
use crate::protocol::{
    BlocklistOverrides, ConfigPatch, EdgierConfig, StatsEvent, StatsPayload, ZapRule,
    ZapRuleInput,
};
use crate::quarantine::QuarantineEngine;
use crate::tls_ca::TlsCa;
use crate::vault::VaultManager;
use chrono::Utc;
use std::collections::VecDeque;
use std::fs;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio::sync::broadcast;
use uuid::Uuid;

#[derive(Default)]
pub struct StatsCounters {
    pub blocked_total: AtomicU64,
    pub ads_blocked: AtomicU64,
    pub trackers_blocked: AtomicU64,
    pub cnames_uncloaked: AtomicU64,
    pub params_stripped: AtomicU64,
    pub shadow_scripts_stripped: AtomicU64,
    pub quarantined_total: AtomicU64,
    pub bytes_saved: AtomicU64,
}

pub struct AppState {
    pub paths: EdgierPaths,
    pub auth_token: String,
    pub proxy_port: u16,
    pub api_port: u16,
    pub config: RwLock<Arc<EdgierConfig>>,
    pub zap_rules: RwLock<Arc<Vec<ZapRule>>>,
    pub overrides: RwLock<Arc<BlocklistOverrides>>,
    pub counters: StatsCounters,
    pub recent_events: Mutex<VecDeque<StatsEvent>>,
    pub last_stats_notify_ms: AtomicU64,
    pub stats_tx: broadcast::Sender<StatsPayload>,
    pub tls_ca: Arc<TlsCa>,
    pub filter: RwLock<Arc<PureFilterEngine>>,
    pub cname: CnameResolver,
    pub quarantine: QuarantineEngine,
    pub decision_tokens: DecisionTokenStore,
    pub vault: VaultManager,
    pub inprivate_sessions: InPrivateSessionManager,
    pub media_accel: Arc<MediaAccelerator>,
    pub media_dl: Arc<MediaDownloader>,
    pub meet_priority_active: AtomicBool,
    pub video_qos_mode: AtomicU8,
    pub agent: crate::agent::AgentBridgeState,
    pub accounts: crate::accounts::AccountManager,
    pub updater: crate::updater::UpdateManager,
}

impl AppState {
    pub fn bootstrap(
        paths: EdgierPaths,
        proxy_port: u16,
        api_port: u16,
    ) -> anyhow::Result<Arc<Self>> {
        paths.ensure_dirs()?;
        let auth_token = load_or_create_auth_token(&paths.auth_token_path())?;
        let config = load_or_create_config(&paths)?;
        let zap_rules = load_json_or_default::<Vec<ZapRule>>(&paths.zap_rules_path())?;
        let overrides =
            load_json_or_default::<BlocklistOverrides>(&paths.blocklist_overrides_path())?;
        let tls_ca = Arc::new(TlsCa::load_or_create(&paths)?);
        let filter = Arc::new(PureFilterEngine::from_bundled_and_dir(&paths.lists_dir()));
        let cname = CnameResolver::new()?;
        let quarantine = QuarantineEngine::load(&paths.rdap_cache_path());
        let decision_tokens = DecisionTokenStore::new()?;
        let vault = VaultManager::new(paths.vault_path(), config.vault_idle_seconds);
        let inprivate_sessions = InPrivateSessionManager::new(
            paths.inprivate_sessions_path(),
            paths.inprivate_sessions_key_path(),
        );
        let media_accel = Arc::new(MediaAccelerator::new());
        let media_dl = Arc::new(MediaDownloader::new());
        let accounts = crate::accounts::AccountManager::load(paths.accounts_path());
        let updater = crate::updater::UpdateManager::load(paths.clone());
        let (stats_tx, _) = broadcast::channel(64);

        Ok(Arc::new(Self {
            paths,
            auth_token,
            proxy_port,
            api_port,
            config: RwLock::new(Arc::new(config)),
            zap_rules: RwLock::new(Arc::new(zap_rules)),
            overrides: RwLock::new(Arc::new(overrides)),
            counters: StatsCounters::default(),
            recent_events: Mutex::new(VecDeque::with_capacity(25)),
            last_stats_notify_ms: AtomicU64::new(0),
            stats_tx,
            tls_ca,
            filter: RwLock::new(filter),
            cname,
            quarantine,
            decision_tokens,
            vault,
            inprivate_sessions,
            media_accel,
            media_dl,
            meet_priority_active: AtomicBool::new(false),
            video_qos_mode: AtomicU8::new(0),
            agent: crate::agent::AgentBridgeState::new(),
            accounts,
            updater,
        }))
    }

    pub fn filter_snapshot(&self) -> Arc<PureFilterEngine> {
        Arc::clone(&*self.filter.read().expect("filter lock poisoned"))
    }

    pub fn reload_filter(&self) -> Arc<PureFilterEngine> {
        let fresh = Arc::new(PureFilterEngine::from_bundled_and_dir(&self.paths.lists_dir()));
        let mut guard = self.filter.write().expect("filter lock poisoned");
        *guard = Arc::clone(&fresh);
        fresh
    }

    pub fn stats_snapshot(&self) -> StatsPayload {
        let cfg = self.config.read().expect("config lock poisoned").clone();
        let events: Vec<StatsEvent> = self
            .recent_events
            .lock()
            .expect("recent_events lock poisoned")
            .iter()
            .cloned()
            .collect();

        StatsPayload {
            blocked_total: self.counters.blocked_total.load(Ordering::Relaxed),
            ads_blocked: self.counters.ads_blocked.load(Ordering::Relaxed),
            trackers_blocked: self.counters.trackers_blocked.load(Ordering::Relaxed),
            cnames_uncloaked: self.counters.cnames_uncloaked.load(Ordering::Relaxed),
            params_stripped: self.counters.params_stripped.load(Ordering::Relaxed),
            shadow_scripts_stripped: self
                .counters
                .shadow_scripts_stripped
                .load(Ordering::Relaxed),
            quarantined_total: self.counters.quarantined_total.load(Ordering::Relaxed),
            bytes_saved: self.counters.bytes_saved.load(Ordering::Relaxed),
            proxy_mode: cfg.proxy_mode,
            ca_trusted: self.tls_ca.ca_trusted,
            vault_locked: self.vault.is_locked(),
            socks_upstream: cfg.socks_upstream.clone(),
            meet_priority_active: self.meet_priority_active.load(Ordering::Relaxed),
            recent_events: events,
        }
    }

    pub fn push_event(&self, kind: impl Into<String>, host: impl Into<String>, detail: impl Into<String>) {
        let ev = StatsEvent {
            ts_ms: Utc::now().timestamp_millis(),
            kind: kind.into(),
            host: host.into(),
            detail: detail.into(),
        };
        {
            let mut guard = self.recent_events.lock().expect("recent_events lock poisoned");
            if guard.len() >= 25 {
                guard.pop_back();
            }
            guard.push_front(ev);
        }
        if self.stats_tx.receiver_count() > 0 {
            let now_ms = Utc::now().timestamp_millis().max(0) as u64;
            let prev = self.last_stats_notify_ms.load(Ordering::Relaxed);
            if now_ms.saturating_sub(prev) >= 250
                && self
                    .last_stats_notify_ms
                    .compare_exchange(prev, now_ms, Ordering::Relaxed, Ordering::Relaxed)
                    .is_ok()
            {
                let _ = self.stats_tx.send(self.stats_snapshot());
            }
        }
    }

    pub fn notify_stats(&self) {
        if self.stats_tx.receiver_count() > 0 {
            let now_ms = Utc::now().timestamp_millis().max(0) as u64;
            let prev = self.last_stats_notify_ms.load(Ordering::Relaxed);
            if now_ms.saturating_sub(prev) >= 250
                && self
                    .last_stats_notify_ms
                    .compare_exchange(prev, now_ms, Ordering::Relaxed, Ordering::Relaxed)
                    .is_ok()
            {
                let _ = self.stats_tx.send(self.stats_snapshot());
            }
        }
    }

    pub fn patch_config(&self, patch: ConfigPatch) -> anyhow::Result<EdgierConfig> {
        let updated = {
            let mut guard = self.config.write().expect("config lock poisoned");
            let mut cfg = (**guard).clone();
            if let Some(m) = patch.proxy_mode {
                cfg.proxy_mode = m;
            }
            if let Some(b) = patch.bypass_mitm {
                cfg.bypass_mitm = b;
            }
            if let Some(d) = patch.dark_excluded {
                cfg.dark_excluded = d;
            }
            if let Some(raw_map) = patch.site_profiles {
                let mut clean = std::collections::HashMap::new();
                for (raw_k, lvl) in raw_map {
                    let norm_k = crate::protocol::normalize_site_key(&raw_k);
                    if !norm_k.is_empty() && lvl != crate::protocol::SiteProtectionLevel::Aggressive {
                        clean.insert(norm_k, lvl);
                    }
                }
                cfg.site_profiles = clean;
            }
            if let Some(socks_opt) = patch.socks_upstream {
                cfg.socks_upstream = socks_opt.filter(|s| !s.trim().is_empty());
            }
            if let Some(lock_en) = patch.pin_lock_enabled {
                if lock_en && cfg.pin_hash_phc.is_none() {
                    anyhow::bail!("cannot enable private lock before setting a PIN");
                }
                if !lock_en && cfg.pin_hash_phc.is_some() && cfg.pin_lock_enabled {
                    anyhow::bail!("use /v1/pin/disable with current PIN to disable private lock");
                }
                cfg.pin_lock_enabled = lock_en;
            }
            if let Some(idle) = patch.pin_idle_seconds {
                if idle < 10 {
                    anyhow::bail!("pin_idle_seconds must be >= 10");
                }
                cfg.pin_idle_seconds = idle;
            }
            if let Some(min_lock) = patch.pin_lock_on_minimize {
                cfg.pin_lock_on_minimize = min_lock;
            }
            if let Some(v_idle) = patch.vault_idle_seconds {
                if v_idle < 30 {
                    anyhow::bail!("vault_idle_seconds must be >= 30");
                }
                cfg.vault_idle_seconds = v_idle;
                self.vault.set_idle_seconds(v_idle);
            }
            if let Some(nrd) = patch.nrd_threshold_days {
                if nrd < 1 {
                    anyhow::bail!("nrd_threshold_days must be >= 1");
                }
                cfg.nrd_threshold_days = nrd;
            }
            if let Some(h) = patch.preferred_video_height {
                cfg.preferred_video_height = h;
            }
            if let Some(sb) = patch.startup_boost_enabled {
                cfg.startup_boost_enabled = sb;
            }
            if let Some(bg) = patch.background_mode_enabled {
                cfg.background_mode_enabled = bg;
            }
            if let Some(urls) = patch.startup_pinned_urls {
                let mut clean = Vec::new();
                for raw in urls {
                    let trimmed = raw.trim();
                    if let Ok(parsed) = url::Url::parse(trimmed) {
                        if matches!(parsed.scheme(), "http" | "https") && !clean.iter().any(|x| x == trimmed) {
                            clean.push(trimmed.to_string());
                        }
                    }
                }
                cfg.startup_pinned_urls = clean;
            }
            *guard = Arc::new(cfg.clone());
            cfg
        };
        let bytes = serde_json::to_vec_pretty(&updated)?;
        atomic_write(&self.paths.config_path(), &bytes)?;
        self.notify_stats();
        Ok(updated)
    }

    pub fn set_pin_hash(&self, phc: String) -> anyhow::Result<()> {
        let updated = {
            let mut guard = self.config.write().expect("config lock poisoned");
            let mut cfg = (**guard).clone();
            cfg.pin_hash_phc = Some(phc);
            cfg.pin_lock_enabled = true;
            *guard = Arc::new(cfg.clone());
            cfg
        };
        let bytes = serde_json::to_vec_pretty(&updated)?;
        atomic_write(&self.paths.config_path(), &bytes)?;
        Ok(())
    }

    pub fn clear_pin_and_disable(&self) -> anyhow::Result<()> {
        let updated = {
            let mut guard = self.config.write().expect("config lock poisoned");
            let mut cfg = (**guard).clone();
            cfg.pin_hash_phc = None;
            cfg.pin_lock_enabled = false;
            *guard = Arc::new(cfg.clone());
            cfg
        };
        let bytes = serde_json::to_vec_pretty(&updated)?;
        atomic_write(&self.paths.config_path(), &bytes)?;
        Ok(())
    }

    pub fn upsert_zap_rule(&self, input: ZapRuleInput) -> anyhow::Result<ZapRule> {
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let created_at = input
            .created_at
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        let rule = ZapRule {
            id: id.clone(),
            domain: input.domain.trim().to_ascii_lowercase(),
            selector: input.selector,
            url_pattern: input.url_pattern,
            rule_type: input.rule_type,
            source: input.source,
            enabled: input.enabled,
            created_at,
        };

        let snapshot = {
            let mut guard = self.zap_rules.write().expect("zap_rules lock poisoned");
            let mut rules = (**guard).clone();
            if let Some(existing) = rules.iter_mut().find(|r| r.id == id) {
                *existing = rule.clone();
            } else {
                rules.push(rule.clone());
            }
            let arc_rules = Arc::new(rules);
            *guard = Arc::clone(&arc_rules);
            arc_rules
        };
        let bytes = serde_json::to_vec_pretty(&*snapshot)?;
        atomic_write(&self.paths.zap_rules_path(), &bytes)?;
        Ok(rule)
    }

    pub fn delete_zap_rule(&self, id: &str) -> anyhow::Result<bool> {
        let (removed, snapshot) = {
            let mut guard = self.zap_rules.write().expect("zap_rules lock poisoned");
            let mut rules = (**guard).clone();
            let before = rules.len();
            rules.retain(|r| r.id != id);
            let changed = rules.len() != before;
            let arc_rules = if changed {
                let a = Arc::new(rules);
                *guard = Arc::clone(&a);
                a
            } else {
                Arc::clone(&guard)
            };
            (changed, arc_rules)
        };
        if removed {
            let bytes = serde_json::to_vec_pretty(&*snapshot)?;
            atomic_write(&self.paths.zap_rules_path(), &bytes)?;
        }
        Ok(removed)
    }

    pub fn add_block_forever(&self, host: &str, canonical_host: Option<&str>) -> anyhow::Result<()> {
        let snapshot = {
            let mut guard = self.overrides.write().expect("overrides lock poisoned");
            let mut next = (**guard).clone();
            for h in std::iter::once(host).chain(canonical_host) {
                let norm = h.trim().to_ascii_lowercase();
                if norm.is_empty() {
                    continue;
                }
                next.allow.retain(|x| !x.eq_ignore_ascii_case(&norm));
                if !next
                    .block_forever
                    .iter()
                    .any(|x| x.eq_ignore_ascii_case(&norm))
                {
                    next.block_forever.push(norm);
                }
            }
            let arc_next = Arc::new(next);
            *guard = Arc::clone(&arc_next);
            arc_next
        };
        let bytes = serde_json::to_vec_pretty(&*snapshot)?;
        atomic_write(&self.paths.blocklist_overrides_path(), &bytes)?;
        Ok(())
    }
}

fn load_or_create_config(paths: &EdgierPaths) -> anyhow::Result<EdgierConfig> {
    let path = paths.config_path();
    if path.exists() {
        let raw = fs::read_to_string(&path)?;
        if let Ok(cfg) = serde_json::from_str::<EdgierConfig>(&raw) {
            return Ok(cfg);
        }
    }
    let cfg = EdgierConfig::default();
    let bytes = serde_json::to_vec_pretty(&cfg)?;
    atomic_write(&path, &bytes)?;
    Ok(cfg)
}

fn load_json_or_default<T>(path: &std::path::Path) -> anyhow::Result<T>
where
    T: serde::de::DeserializeOwned + Default,
{
    if path.exists() {
        let raw = fs::read_to_string(path)?;
        if let Ok(val) = serde_json::from_str::<T>(&raw) {
            return Ok(val);
        }
    }
    Ok(T::default())
}
