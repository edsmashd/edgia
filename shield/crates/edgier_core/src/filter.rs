use crate::protocol::{BlocklistOverrides, ZapRule, ZapRuleType};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use url::Url;

pub const DEFAULT_FILTER_RULES_TXT: &str =
    include_str!("../../../../shared/default-filter-rules.txt");
pub const DEFAULT_TRACKER_PARAMS_JSON: &str =
    include_str!("../../../../shared/default-tracker-params.json");
pub const DEFAULT_BYPASS_MITM_TXT: &str =
    include_str!("../../../../shared/default-bypass-mitm.txt");

pub const TRUSTED_REDIRECT_HOSTS: &[&str] = &[
    "t.co",
    "youtu.be",
    "lnkd.in",
    "g.co",
    "goo.gl",
    "aka.ms",
    "redd.it",
    "out.reddit.com",
    "bit.ly",
    "tinyurl.com",
    "amzn.to",
    "l.instagram.com",
    "l.facebook.com",
    "lm.facebook.com",
    "l.threads.net",
];

pub fn is_trusted_redirect_host(host: &str) -> bool {
    let norm = host.trim().trim_end_matches('.').to_ascii_lowercase();
    TRUSTED_REDIRECT_HOSTS.contains(&norm.as_str())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockKind {
    Ad,
    Tracker,
    Threat,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterVerdict {
    Allow,
    Block { rule: String, kind: BlockKind },
}

pub trait FilterEngine: Send + Sync {
    fn check_url(
        &self,
        raw_url: &str,
        host: &str,
        zap_rules: &[ZapRule],
        overrides: &BlocklistOverrides,
    ) -> FilterVerdict;

    fn is_blocked_host(
        &self,
        host: &str,
        overrides: &BlocklistOverrides,
    ) -> Option<(String, BlockKind)>;

    fn strip_tracking_params(&self, raw_url: &str) -> Option<(String, usize)>;
}

#[derive(Debug, Default)]
struct DomainTrieNode {
    children: HashMap<String, DomainTrieNode>,
    // Empty string means entire domain subtree is blocked; non-empty strings are required path prefixes.
    path_prefixes: Vec<String>,
    blocked_whole_domain: bool,
    rule_text: Option<String>,
}

#[derive(Debug, Default)]
pub struct DomainTrie {
    root: DomainTrieNode,
}

impl DomainTrie {
    pub fn insert(&mut self, domain: &str, path_prefix: Option<&str>, rule_text: String) {
        let labels: Vec<&str> = domain
            .trim()
            .trim_end_matches('.')
            .split('.')
            .filter(|s| !s.is_empty())
            .collect();
        if labels.is_empty() {
            return;
        }
        let mut node = &mut self.root;
        for label in labels.into_iter().rev() {
            node = node
                .children
                .entry(label.to_ascii_lowercase())
                .or_default();
        }
        match path_prefix {
            Some(prefix) if !prefix.is_empty() => {
                node.path_prefixes.push(prefix.to_string());
                if node.rule_text.is_none() {
                    node.rule_text = Some(rule_text);
                }
            }
            _ => {
                node.blocked_whole_domain = true;
                node.rule_text = Some(rule_text);
            }
        }
    }

    pub fn matches(&self, host: &str, path_and_query: &str) -> Option<&str> {
        let trimmed = host.trim().trim_end_matches('.');
        if trimmed.is_empty() {
            return None;
        }
        let mut node = &self.root;
        let mut matched = false;
        for label in trimmed.rsplit('.') {
            if label.is_empty() {
                continue;
            }
            matched = true;
            let key: Cow<'_, str> = if label.bytes().any(|b| b.is_ascii_uppercase()) {
                Cow::Owned(label.to_ascii_lowercase())
            } else {
                Cow::Borrowed(label)
            };
            let Some(next) = node.children.get(key.as_ref()) else {
                return None;
            };
            node = next;
            if node.blocked_whole_domain {
                return node.rule_text.as_deref();
            }
            for prefix in &node.path_prefixes {
                if path_and_query.starts_with(prefix) {
                    return node.rule_text.as_deref();
                }
            }
        }
        if !matched {
            return None;
        }
        None
    }
}

#[derive(Debug, Clone)]
struct WildcardPattern {
    raw: String,
    parts: Vec<String>,
    anchored_start: bool,
    anchored_end: bool,
}

impl WildcardPattern {
    fn compile(pattern: &str) -> Self {
        let mut s = pattern.trim().to_string();
        let anchored_start = s.starts_with('|') && !s.starts_with("||");
        if anchored_start {
            s = s[1..].to_string();
        }
        let anchored_end = s.ends_with('|') || s.ends_with('^');
        if s.ends_with('|') {
            s.pop();
        }
        let parts = s
            .split('*')
            .filter(|p| !p.is_empty())
            .map(|p| p.to_ascii_lowercase())
            .collect();
        Self {
            raw: pattern.to_string(),
            parts,
            anchored_start,
            anchored_end,
        }
    }

    fn matches_lower(&self, lower: &str) -> bool {
        if self.parts.is_empty() {
            return false;
        }
        let mut pos = 0usize;
        for (idx, part) in self.parts.iter().enumerate() {
            let pat = part.trim_end_matches('^');
            if idx == 0 && self.anchored_start {
                if !lower.starts_with(pat) {
                    return false;
                }
                pos = pat.len();
                continue;
            }
            if let Some(found) = lower[pos..].find(pat) {
                pos += found + pat.len();
            } else {
                return false;
            }
        }
        if self.anchored_end && !self.parts.last().map(|p| p.ends_with('^')).unwrap_or(false) {
            if let Some(last) = self.parts.last() {
                return lower.ends_with(last);
            }
        }
        true
    }

    fn matches(&self, hay: &str) -> bool {
        if self.parts.is_empty() {
            return false;
        }
        if hay.bytes().any(|b| b.is_ascii_uppercase()) {
            let lower = hay.to_ascii_lowercase();
            self.matches_lower(&lower)
        } else {
            self.matches_lower(hay)
        }
    }
}

pub struct PureFilterEngine {
    domain_trie: DomainTrie,
    patterns: Vec<WildcardPattern>,
    cosmetic_selectors: Vec<String>,
    tracker_params: HashSet<String>,
}

impl PureFilterEngine {
    pub fn from_bundled() -> Self {
        let tracker_vec: Vec<String> =
            serde_json::from_str(DEFAULT_TRACKER_PARAMS_JSON).unwrap_or_default();
        Self::new(DEFAULT_FILTER_RULES_TXT, tracker_vec)
    }

    pub fn from_bundled_and_dir(lists_dir: &Path) -> Self {
        let tracker_vec: Vec<String> =
            serde_json::from_str(DEFAULT_TRACKER_PARAMS_JSON).unwrap_or_default();
        let mut combined = String::from(DEFAULT_FILTER_RULES_TXT);
        if lists_dir.is_dir() {
            if let Ok(entries) = fs::read_dir(lists_dir) {
                let mut files: Vec<_> = entries
                    .filter_map(|e| e.ok())
                    .map(|e| e.path())
                    .filter(|p| p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("txt"))
                    .collect();
                files.sort();
                for path in files {
                    if let Ok(text) = fs::read_to_string(&path) {
                        combined.push('\n');
                        combined.push_str(&text);
                    }
                }
            }
        }
        Self::new(&combined, tracker_vec)
    }

    pub fn new(rules_txt: &str, tracker_params: Vec<String>) -> Self {
        let mut domain_trie = DomainTrie::default();
        let mut patterns = Vec::new();
        let mut cosmetic_selectors = Vec::new();

        for raw_line in rules_txt.lines() {
            let line = raw_line.trim();
            if line.is_empty()
                || line.starts_with('!')
                || line.starts_with('#')
                || line.starts_with('[')
                || line.starts_with("@@")
            {
                continue;
            }
            if let Some(sel) = line.strip_prefix("##") {
                if !sel.trim().is_empty() {
                    cosmetic_selectors.push(sel.trim().to_string());
                }
                continue;
            }
            if line.contains("#@#") || line.contains("#?#") || line.contains("##") {
                continue;
            }

            if let Some(rest) = line.strip_prefix("||") {
                let (rule_body, options) = match rest.split_once('$') {
                    Some((b, opts)) => (b, Some(opts)),
                    None => (rest, None),
                };
                // Skip complex modifier rules (e.g. $third-party, $domain=...) unless purely broad blocking
                if let Some(opts) = options {
                    let o = opts.to_ascii_lowercase();
                    if o != "all" && o != "important" && o != "document" && o != "popup" {
                        continue;
                    }
                }
                let cleaned = rule_body.trim_end_matches('^');
                if !cleaned.contains('*') && !cleaned.is_empty() {
                    if let Some((dom, path)) = cleaned.split_once('/') {
                        if is_valid_domain(dom) {
                            domain_trie.insert(dom, Some(&format!("/{path}")), line.to_string());
                        }
                    } else if is_valid_domain(cleaned) {
                        domain_trie.insert(cleaned, None, line.to_string());
                    }
                    continue;
                }
                if !cleaned.is_empty() {
                    patterns.push(WildcardPattern::compile(line));
                }
                continue;
            }

            // Hosts-file syntax: "0.0.0.0 ad.example.com" or "127.0.0.1 ad.example.com"
            if let Some(host) = parse_hosts_line(line) {
                domain_trie.insert(&host, None, line.to_string());
                continue;
            }

            // Plain domain-per-line syntax: "ad.example.com"
            let no_comment = line.split('#').next().unwrap_or("").trim();
            if is_valid_domain(no_comment) && no_comment.contains('.') {
                domain_trie.insert(no_comment, None, no_comment.to_string());
                continue;
            }

            patterns.push(WildcardPattern::compile(line));
        }

        Self {
            domain_trie,
            patterns,
            cosmetic_selectors,
            tracker_params: tracker_params.into_iter().collect(),
        }
    }

    pub fn cosmetic_selectors(&self) -> &[String] {
        &self.cosmetic_selectors
    }
}

impl FilterEngine for PureFilterEngine {
    fn check_url(
        &self,
        raw_url: &str,
        host: &str,
        zap_rules: &[ZapRule],
        overrides: &BlocklistOverrides,
    ) -> FilterVerdict {
        let norm_host = host.trim().to_ascii_lowercase();

        if overrides
            .block_forever
            .iter()
            .any(|h| host_matches_pattern(&norm_host, h))
        {
            return FilterVerdict::Block {
                rule: format!("block_forever:{norm_host}"),
                kind: BlockKind::Threat,
            };
        }

        if overrides
            .allow
            .iter()
            .any(|h| host_matches_pattern(&norm_host, h))
        {
            return FilterVerdict::Allow;
        }

        if is_trusted_redirect_host(&norm_host) {
            return FilterVerdict::Allow;
        }

        // Check active Zap URL rules.
        for rule in zap_rules {
            if !rule.enabled || rule.rule_type != ZapRuleType::Url {
                continue;
            }
            if !rule.domain.is_empty() && !host_matches_pattern(&norm_host, &rule.domain) {
                continue;
            }
            if let Some(pat) = &rule.url_pattern {
                if WildcardPattern::compile(pat).matches(raw_url)
                    || raw_url.to_ascii_lowercase().contains(&pat.to_ascii_lowercase())
                {
                    return FilterVerdict::Block {
                        rule: format!("zap:{}", rule.id),
                        kind: classify_rule_kind(pat, raw_url, &norm_host),
                    };
                }
            }
        }

        let path_and_query = fast_path_and_query(raw_url);

        if let Some(rule) = self.domain_trie.matches(&norm_host, path_and_query) {
            return FilterVerdict::Block {
                rule: rule.to_string(),
                kind: classify_rule_kind(rule, raw_url, &norm_host),
            };
        }

        if !self.patterns.is_empty() {
            let lower_url: Cow<'_, str> = if raw_url.bytes().any(|b| b.is_ascii_uppercase()) {
                Cow::Owned(raw_url.to_ascii_lowercase())
            } else {
                Cow::Borrowed(raw_url)
            };
            for pat in &self.patterns {
                if pat.matches_lower(lower_url.as_ref()) {
                    return FilterVerdict::Block {
                        rule: pat.raw.clone(),
                        kind: classify_rule_kind(&pat.raw, raw_url, &norm_host),
                    };
                }
            }
        }

        FilterVerdict::Allow
    }

    fn is_blocked_host(
        &self,
        host: &str,
        overrides: &BlocklistOverrides,
    ) -> Option<(String, BlockKind)> {
        let norm_host = host.trim().to_ascii_lowercase();
        if overrides
            .block_forever
            .iter()
            .any(|h| host_matches_pattern(&norm_host, h))
        {
            return Some((format!("block_forever:{norm_host}"), BlockKind::Threat));
        }
        if overrides
            .allow
            .iter()
            .any(|h| host_matches_pattern(&norm_host, h))
        {
            return None;
        }
        if is_trusted_redirect_host(&norm_host) {
            return None;
        }
        self.domain_trie
            .matches(&norm_host, "/")
            .map(|rule| (rule.to_string(), classify_rule_kind(rule, "", &norm_host)))
    }

    fn strip_tracking_params(&self, raw_url: &str) -> Option<(String, usize)> {
        let mut parsed = Url::parse(raw_url).ok()?;
        let has_query = parsed.query().is_some();
        if !has_query {
            return None;
        }

        let mut kept: Vec<(String, String)> = Vec::new();
        let mut stripped = 0usize;
        for (k, v) in parsed.query_pairs() {
            if self.tracker_params.contains(k.as_ref()) {
                stripped += 1;
            } else {
                kept.push((k.into_owned(), v.into_owned()));
            }
        }

        if stripped == 0 {
            return None;
        }

        if kept.is_empty() {
            parsed.set_query(None);
        } else {
            let mut pairs = parsed.query_pairs_mut();
            pairs.clear();
            for (k, v) in kept {
                pairs.append_pair(&k, &v);
            }
        }
        Some((parsed.to_string(), stripped))
    }
}

pub fn default_bypass_mitm() -> Vec<String> {
    DEFAULT_BYPASS_MITM_TXT
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(ToString::to_string)
        .collect()
}

#[inline]
fn ends_with_subdomain_ignore_ascii_case(host: &str, suffix: &str) -> bool {
    let hb = host.as_bytes();
    let sb = suffix.as_bytes();
    if hb.len() == sb.len() {
        return hb.eq_ignore_ascii_case(sb);
    }
    if hb.len() > sb.len() {
        let split = hb.len() - sb.len();
        return hb[split - 1] == b'.' && hb[split..].eq_ignore_ascii_case(sb);
    }
    false
}

pub fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let h = host.trim().trim_end_matches('.');
    let p = pattern.trim().trim_end_matches('.');
    if p.is_empty() {
        return false;
    }
    let suffix = p.strip_prefix("*.").unwrap_or(p);
    ends_with_subdomain_ignore_ascii_case(h, suffix)
}

pub fn is_bypass_host(host: &str, bypass_list: &[String]) -> bool {
    let h = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if h.eq_ignore_ascii_case("127.0.0.1")
        || h.eq_ignore_ascii_case("localhost")
        || h == "::1"
    {
        return true;
    }
    bypass_list.iter().any(|pat| {
        let p = pat.trim().trim_end_matches('.');
        if let Some(suffix) = p.strip_prefix("*.") {
            ends_with_subdomain_ignore_ascii_case(h, suffix)
        } else {
            h.eq_ignore_ascii_case(p)
        }
    })
}

fn classify_rule_kind(rule: &str, url: &str, host: &str) -> BlockKind {
    let combined = format!(
        "{} {} {}",
        rule.to_ascii_lowercase(),
        url.to_ascii_lowercase(),
        host.to_ascii_lowercase()
    );
    if combined.contains("blocked-threat") || combined.contains("phish") || combined.contains("malware") {
        BlockKind::Threat
    } else if combined.contains("tracker")
        || combined.contains("pixel")
        || combined.contains("analytics")
        || combined.contains("telemetry")
        || combined.contains("fbevents")
        || combined.contains("hotjar")
        || combined.contains("mixpanel")
        || combined.contains("segment")
        || combined.contains("scorecardresearch")
        || combined.contains("quantserve")
        || combined.contains("sentry")
        || combined.contains("posthog")
        || combined.contains("amplitude")
        || combined.contains("intercom")
        || combined.contains("datadog")
        || combined.contains("fullstory")
        || combined.contains("clarity")
        || combined.contains("heap")
        || combined.contains("bugsnag")
        || combined.contains("rollbar")
        || combined.contains("branch.io")
        || combined.contains("adjust.com")
        || combined.contains("appsflyer")
        || combined.contains("metrics.")
        || combined.contains("stats.")
        || combined.contains("ct.")
        || combined.contains("events.")
        || combined.contains("beacon.")
        || combined.contains("collect.")
    {
        BlockKind::Tracker
    } else {
        BlockKind::Ad
    }
}

fn parse_hosts_line(line: &str) -> Option<String> {
    let no_comment = line.split('#').next()?.trim();
    let mut parts = no_comment.split_whitespace();
    let ip = parts.next()?;
    if ip != "0.0.0.0" && ip != "127.0.0.1" && ip != "::" && ip != "::1" {
        return None;
    }
    let host = parts.next()?.trim().trim_end_matches('.').to_ascii_lowercase();
    if is_ignored_local_host(&host) || !is_valid_domain(&host) {
        return None;
    }
    Some(host)
}

fn fast_path_and_query(raw_url: &str) -> &str {
    let rest = match raw_url.find("://") {
        Some(idx) => &raw_url[idx + 3..],
        None => raw_url,
    };
    let without_frag = rest.split('#').next().unwrap_or(rest);
    match without_frag.find('/') {
        Some(slash) => &without_frag[slash..],
        None => "/",
    }
}

fn is_ignored_local_host(host: &str) -> bool {
    matches!(
        host,
        "localhost"
            | "localhost.localdomain"
            | "local"
            | "broadcasthost"
            | "ip6-localhost"
            | "ip6-loopback"
            | "0.0.0.0"
            | "127.0.0.1"
    )
}

fn is_valid_domain(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || is_ignored_local_host(host) {
        return false;
    }
    host.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_')
        && !host.starts_with('.')
        && !host.ends_with('.')
        && host.contains('.')
}
