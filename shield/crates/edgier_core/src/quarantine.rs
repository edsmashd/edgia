use crate::filter::{host_matches_pattern, BlockKind, FilterEngine};
use crate::paths::atomic_write;
use crate::protocol::{BlocklistOverrides, EdgierConfig, QuarantineReason};
use bytes::Bytes;
use chrono::{DateTime, Utc};
use http_body_util::{BodyExt, Empty};
use http::HeaderValue;
use hyper::Request;
use hyper_util::rt::TokioIo;
use moka::future::Cache;
use rustls::pki_types::ServerName;
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use url::Url;

pub const QUARANTINE_HTML_TEMPLATE: &str = include_str!("../../../resources/quarantine.html");

#[derive(Debug, Clone)]
pub struct QuarantineHit {
    pub host: String,
    pub canonical_host: Option<String>,
    pub reason: QuarantineReason,
    pub domain_age_days: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct RdapResponse {
    #[serde(default)]
    events: Vec<RdapEvent>,
}

#[derive(Debug, Deserialize)]
struct RdapEvent {
    #[serde(rename = "eventAction")]
    event_action: Option<String>,
    #[serde(rename = "eventDate")]
    event_date: Option<String>,
}

pub struct QuarantineEngine {
    rdap_cache_path: Arc<PathBuf>,
    rdap_cache: Arc<RwLock<HashMap<String, i64>>>,
    rdap_mem_cache: Cache<String, Option<i64>>,
    proceed_once: RwLock<HashMap<String, Instant>>,
}

impl QuarantineEngine {
    pub fn load(rdap_cache_path: &Path) -> Self {
        let cache: HashMap<String, i64> = if rdap_cache_path.exists() {
            fs::read_to_string(rdap_cache_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        } else {
            HashMap::new()
        };
        let rdap_mem_cache = Cache::builder()
            .max_capacity(4096)
            .time_to_live(Duration::from_secs(6 * 3600))
            .build();
        Self {
            rdap_cache_path: Arc::new(rdap_cache_path.to_path_buf()),
            rdap_cache: Arc::new(RwLock::new(cache)),
            rdap_mem_cache,
            proceed_once: RwLock::new(HashMap::new()),
        }
    }

    pub fn allow_proceed_once(&self, host: &str, ttl: Duration) {
        let norm = host.trim().to_ascii_lowercase();
        let mut guard = self.proceed_once.write().expect("proceed_once lock poisoned");
        guard.insert(norm, Instant::now() + ttl);
    }

    pub fn clear_proceed_once(&self, host: &str) {
        let norm = host.trim().to_ascii_lowercase();
        let mut guard = self.proceed_once.write().expect("proceed_once lock poisoned");
        guard.remove(&norm);
    }

    pub fn is_proceed_once_allowed(&self, host: &str) -> bool {
        let norm = host.trim().to_ascii_lowercase();
        let now = Instant::now();
        {
            let guard = self.proceed_once.read().expect("proceed_once lock poisoned");
            if guard.is_empty() {
                return false;
            }
            match guard.get(&norm) {
                Some(exp) if *exp > now => return true,
                None => return false,
                Some(_) => {}
            }
        }
        let mut guard = self.proceed_once.write().expect("proceed_once lock poisoned");
        guard.retain(|_, exp| *exp > now);
        guard.contains_key(&norm)
    }

    pub fn cached_domain_age_days(&self, host: &str) -> Option<u64> {
        let norm = host.trim().trim_end_matches('.').to_ascii_lowercase();
        let registrable = registrable_domain(&norm);
        let guard = self.rdap_cache.read().expect("rdap cache lock poisoned");
        let created_ts = *guard.get(&registrable)?;
        let age_secs = Utc::now().timestamp().saturating_sub(created_ts);
        if age_secs < 0 {
            return None;
        }
        Some((age_secs / 86_400) as u64)
    }

    pub async fn check_host(
        &self,
        host: &str,
        canonical_host: Option<&str>,
        config: &EdgierConfig,
        overrides: &BlocklistOverrides,
        filter: &dyn FilterEngine,
        check_nrd: bool,
    ) -> Option<QuarantineHit> {
        let norm = host.trim().trim_end_matches('.').to_ascii_lowercase();
        let canon = canonical_host.map(|s| s.trim().trim_end_matches('.').to_ascii_lowercase());

        // 1. Explicit block_forever takes top priority.
        if overrides
            .block_forever
            .iter()
            .any(|p| host_matches_pattern(&norm, p))
            || canon
                .as_deref()
                .map(|c| overrides.block_forever.iter().any(|p| host_matches_pattern(c, p)))
                .unwrap_or(false)
        {
            return Some(QuarantineHit {
                host: norm,
                canonical_host: canon,
                reason: QuarantineReason::Blocklist,
                domain_age_days: None,
            });
        }

        // 2. Explicit allowlist or single-use proceed_once bypasses quarantine.
        if overrides.allow.iter().any(|p| host_matches_pattern(&norm, p))
            || self.is_proceed_once_allowed(&norm)
        {
            return None;
        }

        // 3. Threat-intel blocklist hits (e.g. blocked-threat.test.local).
        if let Some((_, BlockKind::Threat)) = filter.is_blocked_host(&norm, overrides) {
            return Some(QuarantineHit {
                host: norm,
                canonical_host: canon,
                reason: QuarantineReason::Blocklist,
                domain_age_days: None,
            });
        }
        if let Some(c) = &canon {
            if let Some((_, BlockKind::Threat)) = filter.is_blocked_host(c, overrides) {
                return Some(QuarantineHit {
                    host: norm,
                    canonical_host: canon,
                    reason: QuarantineReason::Blocklist,
                    domain_age_days: None,
                });
            }
        }

        // 4. Newly Registered Domain (NRD) check (only when check_nrd is enabled).
        if check_nrd {
            let check_domain = canon.as_deref().unwrap_or(&norm);
            if let Some(age_days) = self.lookup_domain_age_days(check_domain).await {
                if age_days < config.nrd_threshold_days {
                    return Some(QuarantineHit {
                        host: norm,
                        canonical_host: canon,
                        reason: QuarantineReason::Nrd,
                        domain_age_days: Some(age_days),
                    });
                }
            }
        }

        None
    }

    pub fn has_cached_rdap(&self, host: &str) -> bool {
        let reg_domain = registrable_domain(host);
        self.rdap_cache
            .read()
            .ok()
            .map(|c| c.contains_key(&reg_domain))
            .unwrap_or(false)
    }

    async fn lookup_domain_age_days(&self, host: &str) -> Option<u64> {
        if host.parse::<IpAddr>().is_ok() || host == "localhost" || !host.contains('.') {
            return None;
        }

        let is_test_nrd = is_in_test_nrd_hosts(host);
        let rdap_base = std::env::var("EDGIER_RDAP_BASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());

        let is_local_pseudo = host.ends_with(".local") || host.ends_with(".test");
        if is_local_pseudo && rdap_base.is_none() && !is_test_nrd {
            return None;
        }

        let reg_domain = registrable_domain(host);

        // Fast-path RAM / persisted cache hit (0ms)
        if rdap_base.is_none() {
            if let Some(reg_ts) = self.rdap_cache.read().ok().and_then(|c| c.get(&reg_domain).copied()) {
                let age = (Utc::now().timestamp() - reg_ts).max(0) as u64 / 86400;
                return Some(age);
            }
            if let Some(cached) = self.rdap_mem_cache.get(&reg_domain).await {
                return cached.map(|reg_ts| (Utc::now().timestamp() - reg_ts).max(0) as u64 / 86400);
            }
        }

        if let Some(base) = rdap_base {
            let query_url = format!("{}{}", base.trim_end_matches('/'), format!("/{reg_domain}"));
            if let Ok(Some(reg_ts)) = fetch_rdap_registration_ts(&query_url).await {
                persist_rdap_cache(&self.rdap_cache, &self.rdap_cache_path, &reg_domain, reg_ts);
                let age = (Utc::now().timestamp() - reg_ts).max(0) as u64 / 86400;
                return Some(age);
            }
            if is_test_nrd {
                return Some(2);
            }
            return None;
        }

        if is_test_nrd {
            return Some(2);
        }

        if is_local_pseudo {
            return None;
        }

        // Non-blocking background live RDAP check so page loads never stall on rdap.org.
        // Insert negative placeholder immediately so concurrent requests do not stampede.
        self.rdap_mem_cache.insert(reg_domain.clone(), None).await;
        let mem_cache = self.rdap_mem_cache.clone();
        let disk_cache = Arc::clone(&self.rdap_cache);
        let disk_path = Arc::clone(&self.rdap_cache_path);
        tokio::spawn(async move {
            let live_url = format!("https://rdap.org/domain/{reg_domain}");
            if let Ok(Some(reg_ts)) = fetch_rdap_registration_ts(&live_url).await {
                mem_cache.insert(reg_domain.clone(), Some(reg_ts)).await;
                let _ = tokio::task::spawn_blocking(move || {
                    persist_rdap_cache(&disk_cache, &disk_path, &reg_domain, reg_ts);
                })
                .await;
            }
        });

        None
    }
}

fn persist_rdap_cache(
    rdap_cache: &RwLock<HashMap<String, i64>>,
    rdap_cache_path: &Path,
    domain: &str,
    reg_ts: i64,
) {
    // Drop the global RwLock BEFORE performing synchronous disk I/O so Tokio
    // workers reading RDAP cache entries are never blocked on filesystem flushes.
    let serialized = {
        let Ok(mut guard) = rdap_cache.write() else {
            return;
        };
        guard.insert(domain.to_string(), reg_ts);
        serde_json::to_vec_pretty(&*guard).ok()
    };
    if let Some(json) = serialized {
        let _ = atomic_write(rdap_cache_path, &json);
    }
}

pub fn render_quarantine_html(
    hit: &QuarantineHit,
    target_url: &str,
    api_port: u16,
    decision_token: &str,
) -> String {
    let canon_raw = hit.canonical_host.as_deref().unwrap_or("");
    let canon_display = if canon_raw.is_empty() {
        "none (direct)"
    } else {
        canon_raw
    };
    let age_raw = hit
        .domain_age_days
        .map(|d| d.to_string())
        .unwrap_or_default();
    let age_display = if age_raw.is_empty() {
        "unknown".to_string()
    } else {
        age_raw.clone()
    };

    QUARANTINE_HTML_TEMPLATE
        .replace("{{HOST}}", &html_escape(&hit.host))
        .replace("{{CANONICAL_HOST}}", &html_escape(canon_display))
        .replace("{{CANONICAL_HOST_RAW}}", &html_escape(canon_raw))
        .replace("{{REASON}}", hit.reason.as_str())
        .replace("{{DOMAIN_AGE_DAYS}}", &html_escape(&age_display))
        .replace("{{DOMAIN_AGE_DAYS_RAW}}", &html_escape(&age_raw))
        .replace("{{TARGET_URL}}", &html_escape(target_url))
        .replace("{{API_PORT}}", &api_port.to_string())
        .replace("{{DECISION_TOKEN}}", &html_escape(decision_token))
}

fn html_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#x27;")
}

fn is_in_test_nrd_hosts(host: &str) -> bool {
    let Ok(val) = std::env::var("EDGIER_TEST_NRD_HOSTS") else {
        return false;
    };
    val.split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .any(|pat| host_matches_pattern(host, &pat))
}

fn registrable_domain(host: &str) -> String {
    let parts: Vec<&str> = host.trim_end_matches('.').split('.').collect();
    if parts.len() >= 3 && (parts[parts.len() - 1] == "local" || parts[parts.len() - 1] == "test") {
        // Keep 3 labels for *.test.local fixtures so distinct test domains don't collide.
        parts[parts.len() - 3..].join(".")
    } else if parts.len() >= 2 {
        parts[parts.len() - 2..].join(".")
    } else {
        host.to_string()
    }
}

async fn fetch_rdap_registration_ts(initial_url: &str) -> anyhow::Result<Option<i64>> {
    let mut current_url = initial_url.to_string();
    for _ in 0..2 {
        let url = Url::parse(&current_url)?;
        let host = url
            .host_str()
            .ok_or_else(|| anyhow::anyhow!("RDAP URL missing host"))?
            .to_string();
        let port = url.port_or_known_default().unwrap_or(80);
        let path_and_query = match url.query() {
            Some(q) => format!("{}?{q}", url.path()),
            None => url.path().to_string(),
        };

        let fut = async {
            let tcp = TcpStream::connect((host.as_str(), port)).await?;
            let host_hdr = if url.port().is_some() {
                format!("{host}:{port}")
            } else {
                host.clone()
            };
            let req = Request::builder()
                .method("GET")
                .uri(&path_and_query)
                .header("Host", host_hdr)
                .header("Accept", "application/rdap+json, application/json")
                .header("User-Agent", "Edgier-Shield/0.1.0")
                .header("Connection", HeaderValue::from_static("close"))
                .body(Empty::<Bytes>::new())?;

            let resp = if url.scheme() == "https" {
                let mut root_store = rustls::RootCertStore::empty();
                root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
                let tls_cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
                    rustls::crypto::ring::default_provider(),
                ))
                .with_safe_default_protocol_versions()?
                .with_root_certificates(root_store)
                .with_no_client_auth();
                let connector = TlsConnector::from(Arc::new(tls_cfg));
                let server_name = ServerName::try_from(host.clone())?;
                let tls = connector.connect(server_name, tcp).await?;
                let (mut sender, conn) =
                    hyper::client::conn::http1::handshake(TokioIo::new(tls)).await?;
                tokio::spawn(async move {
                    let _ = conn.await;
                });
                sender.send_request(req).await?
            } else {
                let (mut sender, conn) =
                    hyper::client::conn::http1::handshake(TokioIo::new(tcp)).await?;
                tokio::spawn(async move {
                    let _ = conn.await;
                });
                sender.send_request(req).await?
            };

            if resp.status().is_redirection() {
                if let Some(loc) = resp
                    .headers()
                    .get(http::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                {
                    if let Ok(next_u) = url.join(loc) {
                        return Ok::<_, anyhow::Error>(RdapFetchOutcome::Redirect(next_u.to_string()));
                    }
                }
                return Ok(RdapFetchOutcome::Done(None));
            }
            if !resp.status().is_success() {
                return Ok(RdapFetchOutcome::Done(None));
            }
            let body_bytes = resp.into_body().collect().await?.to_bytes();
            let parsed: RdapResponse = serde_json::from_slice(&body_bytes)?;
            for ev in parsed.events {
                if ev.event_action.as_deref() == Some("registration") {
                    if let Some(date_str) = ev.event_date {
                        if let Ok(dt) = DateTime::parse_from_rfc3339(&date_str) {
                            return Ok(RdapFetchOutcome::Done(Some(dt.timestamp())));
                        }
                    }
                }
            }
            Ok(RdapFetchOutcome::Done(None))
        };

        match tokio::time::timeout(Duration::from_millis(1500), fut).await {
            Ok(Ok(RdapFetchOutcome::Redirect(next))) => current_url = next,
            Ok(Ok(RdapFetchOutcome::Done(val))) => return Ok(val),
            _ => return Ok(None),
        }
    }
    Ok(None)
}

enum RdapFetchOutcome {
    Redirect(String),
    Done(Option<i64>),
}
