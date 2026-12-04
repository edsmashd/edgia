use crate::filter::{host_matches_pattern, BlockKind, FilterEngine, FilterVerdict};
use crate::protocol::{BlocklistOverrides, ZapRule, ZapRuleType};
use brotli::Decompressor;
use flate2::read::{DeflateDecoder, GzDecoder, ZlibDecoder};
use flate2::write::GzEncoder;
use flate2::Compression;
use http::HeaderMap;
use lol_html::{element, rewrite_str, text, RewriteStrSettings};
use std::cell::RefCell;
use std::collections::HashSet;
use std::io::{Read, Write};
use std::rc::Rc;
use url::Url;

const BUILTIN_SCRIPT_SIGNATURES: &[&str] = &[
    "adsbygoogle",
    "googletag.cmd",
    "edgier-ad-loader",
    "__edgier_shadow_ad__",
    "fbq('init'",
    "fbq(\"init\"",
    "window.adloader",
];

#[derive(Debug, Default, Clone)]
pub struct ScrubStats {
    pub shadow_scripts_stripped: u64,
    pub ads_blocked: u64,
    pub trackers_blocked: u64,
    pub bytes_saved: u64,
    pub inline_scrubbed: bool,
}

pub fn decode_body(raw: &[u8], content_encoding: Option<&str>) -> anyhow::Result<Vec<u8>> {
    let enc = content_encoding
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if enc.is_empty() || enc == "identity" {
        return Ok(raw.to_vec());
    }
    if enc.contains("gzip") {
        let mut decoder = GzDecoder::new(raw);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out)?;
        return Ok(out);
    }
    if enc.contains("deflate") {
        let mut z = ZlibDecoder::new(raw);
        let mut out = Vec::new();
        if z.read_to_end(&mut out).is_ok() {
            return Ok(out);
        }
        let mut d = DeflateDecoder::new(raw);
        let mut out2 = Vec::new();
        d.read_to_end(&mut out2)?;
        return Ok(out2);
    }
    if enc.contains("br") {
        let mut decoder = Decompressor::new(raw, 4096);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out)?;
        return Ok(out);
    }
    Ok(raw.to_vec())
}

pub fn scrub_html(
    html_bytes: &[u8],
    page_url: &str,
    page_host: &str,
    filter: &dyn FilterEngine,
    zap_rules: &[ZapRule],
    overrides: &BlocklistOverrides,
) -> (Vec<u8>, ScrubStats) {
    let html_str = String::from_utf8_lossy(html_bytes);
    let base_url = Url::parse(page_url).ok();
    let base_url_img = base_url.clone();

    let surviving_idx = Rc::new(RefCell::new(0usize));
    let current_idx = Rc::new(RefCell::new(0usize));
    let current_removed = Rc::new(RefCell::new(false));
    let current_has_src = Rc::new(RefCell::new(false));
    let inline_buf = Rc::new(RefCell::new(String::new()));
    let inline_matches = Rc::new(RefCell::new(HashSet::<usize>::new()));
    let stats = Rc::new(RefCell::new(ScrubStats::default()));

    let script_sigs: Vec<String> = zap_rules
        .iter()
        .filter(|r| {
            r.enabled
                && r.rule_type == ZapRuleType::ScriptSig
                && (r.domain.is_empty() || host_matches_pattern(page_host, &r.domain))
        })
        .filter_map(|r| r.selector.clone().or_else(|| r.url_pattern.clone()))
        .collect();

    let s_idx = Rc::clone(&surviving_idx);
    let c_idx = Rc::clone(&current_idx);
    let c_rem = Rc::clone(&current_removed);
    let c_src = Rc::clone(&current_has_src);
    let i_buf = Rc::clone(&inline_buf);
    let stats_script = Rc::clone(&stats);

    let t_rem = Rc::clone(&current_removed);
    let t_src = Rc::clone(&current_has_src);
    let t_idx = Rc::clone(&current_idx);
    let t_buf = Rc::clone(&inline_buf);
    let t_matches = Rc::clone(&inline_matches);

    let stats_img = Rc::clone(&stats);

    let pass1 = rewrite_str(
        &html_str,
        RewriteStrSettings {
            element_content_handlers: vec![
                element!("script", move |el| {
                    *c_rem.borrow_mut() = false;
                    *c_src.borrow_mut() = false;
                    i_buf.borrow_mut().clear();

                    if el.has_attribute("data-edgier-ad") {
                        el.remove();
                        *c_rem.borrow_mut() = true;
                        let mut st = stats_script.borrow_mut();
                        st.shadow_scripts_stripped += 1;
                        st.ads_blocked += 1;
                        st.inline_scrubbed = true;
                        return Ok(());
                    }

                    if let Some(src) = el.get_attribute("src") {
                        *c_src.borrow_mut() = true;
                        let resolved = resolve_attr_url(base_url.as_ref(), &src, page_host);
                        let src_host = resolved
                            .as_ref()
                            .and_then(|u| u.host_str().map(ToString::to_string))
                            .unwrap_or_else(|| page_host.to_string());
                        let check_target = resolved
                            .as_ref()
                            .map(|u| u.as_str())
                            .unwrap_or(src.as_str());

                        if let FilterVerdict::Block { kind, .. } =
                            filter.check_url(check_target, &src_host, zap_rules, overrides)
                        {
                            el.remove();
                            *c_rem.borrow_mut() = true;
                            let mut st = stats_script.borrow_mut();
                            st.shadow_scripts_stripped += 1;
                            match kind {
                                BlockKind::Tracker => st.trackers_blocked += 1,
                                BlockKind::Ad | BlockKind::Threat => st.ads_blocked += 1,
                            }
                            return Ok(());
                        }
                    }

                    // Only increment surviving index for scripts NOT removed in pass 1.
                    let idx = *s_idx.borrow();
                    *s_idx.borrow_mut() = idx + 1;
                    *c_idx.borrow_mut() = idx;
                    Ok(())
                }),
                text!("script", move |t| {
                    if *t_rem.borrow() || *t_src.borrow() {
                        return Ok(());
                    }
                    {
                        let mut buf = t_buf.borrow_mut();
                        if buf.len() < 131_072 {
                            buf.push_str(t.as_str());
                        }
                    }
                    if t.last_in_text_node() {
                        let body = t_buf.borrow();
                        if matches_script_signature(&body, &script_sigs) {
                            t_matches.borrow_mut().insert(*t_idx.borrow());
                        }
                    }
                    Ok(())
                }),
                element!("img", move |el| {
                    let is_1x1 = is_tracking_pixel_attrs(
                        el.get_attribute("width").as_deref(),
                        el.get_attribute("height").as_deref(),
                        el.get_attribute("style").as_deref(),
                    );
                    if is_1x1 {
                        el.remove();
                        stats_img.borrow_mut().trackers_blocked += 1;
                        return Ok(());
                    }
                    if let Some(src) = el.get_attribute("src") {
                        let resolved = resolve_attr_url(base_url_img.as_ref(), &src, page_host);
                        let src_host = resolved
                            .as_ref()
                            .and_then(|u| u.host_str().map(ToString::to_string))
                            .unwrap_or_else(|| page_host.to_string());
                        let check_target = resolved
                            .as_ref()
                            .map(|u| u.as_str())
                            .unwrap_or(src.as_str());

                        let is_blocked = matches!(
                            filter.check_url(check_target, &src_host, zap_rules, overrides),
                            FilterVerdict::Block { .. }
                        ) || is_pixel_url(check_target);

                        if is_blocked {
                            el.remove();
                            stats_img.borrow_mut().trackers_blocked += 1;
                        }
                    }
                    Ok(())
                }),
            ],
            ..RewriteStrSettings::new()
        },
    );

    let mut final_html = match pass1 {
        Ok(s) => s,
        Err(_) => return (html_bytes.to_vec(), ScrubStats::default()),
    };

    let matched = inline_matches.borrow().clone();
    if !matched.is_empty() {
        let p2_idx = Rc::new(RefCell::new(0usize));
        let p2_stats = Rc::clone(&stats);
        if let Ok(pass2) = rewrite_str(
            &final_html,
            RewriteStrSettings {
                element_content_handlers: vec![element!("script", move |el| {
                    let idx = *p2_idx.borrow();
                    *p2_idx.borrow_mut() = idx + 1;
                    if matched.contains(&idx) {
                        el.remove();
                        let mut st = p2_stats.borrow_mut();
                        st.shadow_scripts_stripped += 1;
                        st.ads_blocked += 1;
                        st.inline_scrubbed = true;
                    }
                    Ok(())
                })],
                ..RewriteStrSettings::new()
            },
        ) {
            final_html = pass2;
        }
    }

    let mut result_stats = stats.borrow().clone();
    let out_bytes = final_html.into_bytes();
    result_stats.bytes_saved = (html_bytes.len().saturating_sub(out_bytes.len())) as u64;
    (out_bytes, result_stats)
}

pub fn encode_gzip_fast(data: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::with_capacity(data.len() / 4), Compression::fast());
    encoder.write_all(data).ok()?;
    encoder.finish().ok()
}

pub fn update_scrubbed_headers(headers: &mut HeaderMap, new_len: usize, inline_scrubbed: bool) {
    update_scrubbed_headers_with_encoding(headers, new_len, inline_scrubbed, None);
}

pub fn update_scrubbed_headers_with_encoding(
    headers: &mut HeaderMap,
    new_len: usize,
    inline_scrubbed: bool,
    encoding: Option<&str>,
) {
    headers.remove(http::header::CONTENT_ENCODING);
    headers.remove(http::header::TRANSFER_ENCODING);
    if let Some(enc) = encoding {
        if let Ok(hv) = http::HeaderValue::from_str(enc) {
            headers.insert(http::header::CONTENT_ENCODING, hv);
        }
    }
    headers.insert(
        http::header::CONTENT_LENGTH,
        http::HeaderValue::from_str(&new_len.to_string()).unwrap(),
    );
    if inline_scrubbed {
        headers.remove("content-security-policy");
        headers.remove("content-security-policy-report-only");
    }
}

fn resolve_attr_url(base: Option<&Url>, raw: &str, fallback_host: &str) -> Option<Url> {
    if raw.starts_with("//") {
        let scheme = base.map(|b| b.scheme()).unwrap_or("https");
        return Url::parse(&format!("{scheme}:{raw}")).ok();
    }
    if let Ok(u) = Url::parse(raw) {
        return Some(u);
    }
    if let Some(b) = base {
        return b.join(raw).ok();
    }
    Url::parse(&format!("https://{fallback_host}/")).ok()?.join(raw).ok()
}

fn matches_script_signature(body: &str, extra_sigs: &[String]) -> bool {
    let lower = body.to_ascii_lowercase();
    if BUILTIN_SCRIPT_SIGNATURES
        .iter()
        .any(|sig| lower.contains(&sig.to_ascii_lowercase()))
    {
        return true;
    }
    extra_sigs
        .iter()
        .any(|sig| !sig.is_empty() && lower.contains(&sig.to_ascii_lowercase()))
}

fn is_tracking_pixel_attrs(width: Option<&str>, height: Option<&str>, style: Option<&str>) -> bool {
    let w1 = width
        .map(|w| w.trim().trim_end_matches("px") == "1")
        .unwrap_or(false);
    let h1 = height
        .map(|h| h.trim().trim_end_matches("px") == "1")
        .unwrap_or(false);
    if w1 && h1 {
        return true;
    }
    if let Some(st) = style {
        let normalized: String = st
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
            .to_ascii_lowercase();
        if normalized.contains("width:1px") && normalized.contains("height:1px") {
            return true;
        }
    }
    false
}

fn is_pixel_url(url_str: &str) -> bool {
    let lower = url_str.to_ascii_lowercase();
    lower.contains("/pixel")
        || lower.contains("/beacon")
        || lower.contains("1x1.gif")
        || lower.contains("tracking-pixel")
}
