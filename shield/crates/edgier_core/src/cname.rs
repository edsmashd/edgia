use hickory_resolver::config::ResolverConfig;
use hickory_resolver::name_server::TokioConnectionProvider;
use hickory_resolver::proto::rr::RecordType;
use hickory_resolver::TokioResolver;
use moka::future::Cache;
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::time::Duration;

#[derive(Clone)]
pub struct CnameResolver {
    cache: Cache<String, Option<String>>,
    resolver: TokioResolver,
    static_override: Option<HashMap<String, String>>,
    env_override: Option<HashMap<String, String>>,
}

impl CnameResolver {
    pub fn new() -> anyhow::Result<Self> {
        let resolver = TokioResolver::builder_with_config(
            ResolverConfig::cloudflare_https(),
            TokioConnectionProvider::default(),
        )
        .build();
        let cache = Cache::builder()
            .max_capacity(4096)
            .time_to_live(Duration::from_secs(1800))
            .build();
        // Read test override map once at boot instead of calling std::env::var on every HTTP request
        let env_override = std::env::var("EDGIER_TEST_CNAME_MAP")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(&raw).ok());
        Ok(Self {
            cache,
            resolver,
            static_override: None,
            env_override,
        })
    }

    pub fn with_override_map(map: HashMap<String, String>) -> anyhow::Result<Self> {
        let mut s = Self::new()?;
        s.static_override = Some(map);
        Ok(s)
    }

    pub async fn resolve_canonical(&self, host: &str) -> Option<String> {
        let norm = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if norm.is_empty() || norm.parse::<IpAddr>().is_ok() {
            return None;
        }

        // 1. Explicit test override map (preserves exact None on miss).
        if let Some(map) = &self.static_override {
            return follow_map_chain(&norm, map);
        }

        // 2. Environment-based test override map (parsed once at boot).
        if let Some(map) = &self.env_override {
            if let Some(hit) = follow_map_chain(&norm, map) {
                return Some(hit);
            }
        }

        // Never query external DoH for local/test pseudo-TLDs, apex 2-label domains (RFC 1034),
        // or known first-party / CDN infrastructure domains.
        if norm == "localhost"
            || norm.ends_with(".local")
            || norm.ends_with(".test")
            || norm.ends_with(".internal")
            || !norm.contains('.')
            || norm.split('.').count() <= 2
            || is_first_party_infra_host(&norm)
        {
            return None;
        }

        // Fast-path cache check (0ms). On cold cache miss, return None immediately and
        // warm the CNAME cache asynchronously so page loads never stall on DoH round-trips.
        if let Some(cached) = self.cache.get(&norm).await {
            return cached;
        }

        self.cache.insert(norm.clone(), None).await;
        let resolver = self.resolver.clone();
        let cache = self.cache.clone();
        tokio::spawn(async move {
            if let Some(canon) = resolve_doh_chain_with(&resolver, &norm).await {
                cache.insert(norm, Some(canon)).await;
            }
        });
        None
    }
}

fn is_first_party_infra_host(norm: &str) -> bool {
    const INFRA_SUFFIXES: &[&str] = &[
        ".google.com",
        ".googleapis.com",
        ".gstatic.com",
        ".googleusercontent.com",
        ".googlevideo.com",
        ".youtube.com",
        ".ytimg.com",
        ".ggpht.com",
        ".microsoft.com",
        ".live.com",
        ".office.com",
        ".github.com",
        ".githubusercontent.com",
        ".x.com",
        ".twimg.com",
        ".chatgpt.com",
        ".openai.com",
        ".wikipedia.org",
        ".wikimedia.org",
        ".cloudflare.com",
        ".fastly.net",
        ".akamaized.net",
        ".oaistatic.com",
        ".oaiusercontent.com",
        ".cloudfront.net",
        ".abs.twimg.com",
        ".pbs.twimg.com",
    ];
    INFRA_SUFFIXES.iter().any(|suf| norm.ends_with(suf))
}

async fn resolve_doh_chain_with(resolver: &TokioResolver, start_host: &str) -> Option<String> {
    let mut current = start_host.to_string();
    let mut visited = HashSet::new();
    visited.insert(current.clone());

    for _ in 0..3 {
        let lookup_fut = resolver.lookup(&current, RecordType::CNAME);
        let Ok(Ok(lookup)) = tokio::time::timeout(Duration::from_millis(220), lookup_fut).await
        else {
            break;
        };
        let next_target = lookup
            .iter()
            .filter_map(|rdata| rdata.as_cname())
            .map(|cname| cname.to_utf8().trim_end_matches('.').to_ascii_lowercase())
            .next();
        let Some(next) = next_target else {
            break;
        };
        if !visited.insert(next.clone()) {
            break;
        }
        current = next;
    }

    if current != start_host {
        Some(current)
    } else {
        None
    }
}

fn follow_map_chain(start_host: &str, map: &HashMap<String, String>) -> Option<String> {
    let lower_map: HashMap<String, String> = map
        .iter()
        .map(|(k, v)| {
            (
                k.trim().trim_end_matches('.').to_ascii_lowercase(),
                v.trim().trim_end_matches('.').to_ascii_lowercase(),
            )
        })
        .collect();

    let mut current = start_host.to_string();
    let mut visited = HashSet::new();
    visited.insert(current.clone());

    for _ in 0..8 {
        let Some(next) = lower_map.get(&current) else {
            break;
        };
        if !visited.insert(next.clone()) {
            break;
        }
        current = next.clone();
    }

    if current != start_host {
        Some(current)
    } else {
        None
    }
}
