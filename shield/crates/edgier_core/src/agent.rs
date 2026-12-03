use crate::scrub::{decode_body, scrub_html};
use crate::state::AppState;
use http::{header, StatusCode};
use lol_html::{element, rewrite_str, text, RewriteStrSettings};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, oneshot};
use url::Url;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentCommandEnvelope {
    pub id: String,
    pub op: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentCommandResult {
    pub ok: bool,
    #[serde(default)]
    pub data: Value,
    #[serde(default)]
    pub error: Option<String>,
}

pub struct AgentBridgeState {
    pub cmd_tx: broadcast::Sender<AgentCommandEnvelope>,
    pub pending: Mutex<HashMap<String, oneshot::Sender<AgentCommandResult>>>,
    pub last_stream_seen_ms: AtomicU64,
}

impl AgentBridgeState {
    pub fn new() -> Self {
        let (cmd_tx, _) = broadcast::channel(64);
        Self {
            cmd_tx,
            pending: Mutex::new(HashMap::new()),
            last_stream_seen_ms: AtomicU64::new(0),
        }
    }

    pub fn subscriber_count(&self) -> usize {
        self.cmd_tx.receiver_count()
    }

    pub fn touch_heartbeat(&self) {
        let now = chrono::Utc::now().timestamp_millis().max(0) as u64;
        self.last_stream_seen_ms.store(now, Ordering::Relaxed);
    }

    pub async fn dispatch(
        &self,
        op: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<AgentCommandResult, (StatusCode, String)> {
        if self.cmd_tx.receiver_count() == 0 {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "Extension agent bridge is not connected. Ensure Edgia is open with Edgia Companion running.".to_string(),
            ));
        }

        let req_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().expect("agent pending lock poisoned");
            guard.insert(req_id.clone(), tx);
        }

        let env = AgentCommandEnvelope {
            id: req_id.clone(),
            op: op.to_string(),
            payload,
        };
        if self.cmd_tx.send(env).is_err() {
            let mut guard = self.pending.lock().expect("agent pending lock poisoned");
            guard.remove(&req_id);
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "Failed to deliver command to extension bridge".to_string(),
            ));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => Ok(res),
            Ok(Err(_)) => {
                let mut guard = self.pending.lock().expect("agent pending lock poisoned");
                guard.remove(&req_id);
                Err((
                    StatusCode::BAD_GATEWAY,
                    "Extension bridge dropped response channel".to_string(),
                ))
            }
            Err(_) => {
                let mut guard = self.pending.lock().expect("agent pending lock poisoned");
                guard.remove(&req_id);
                Err((
                    StatusCode::GATEWAY_TIMEOUT,
                    format!("Timed out waiting for extension response to {op}"),
                ))
            }
        }
    }

    pub fn resolve(&self, req_id: &str, result: AgentCommandResult) -> bool {
        let sender = {
            let mut guard = self.pending.lock().expect("agent pending lock poisoned");
            guard.remove(req_id)
        };
        if let Some(tx) = sender {
            let _ = tx.send(result);
            true
        } else {
            false
        }
    }
}

impl Default for AgentBridgeState {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DistilledActionRef {
    pub r#ref: String,
    pub role: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
    pub consequential: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DistilledPage {
    pub url: String,
    pub title: String,
    pub markdown: String,
    pub actions: Vec<DistilledActionRef>,
    pub raw_html_bytes: usize,
    pub distilled_chars: usize,
    pub ad_elements_stripped: u64,
}

fn is_consequential_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "delete",
        "remove",
        "destroy",
        "revoke",
        "purchase",
        "buy now",
        "checkout",
        "place order",
        "pay ",
        "transfer",
        "unsubscribe",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn distill_html_to_markdown(html_bytes: &[u8], page_url: &str, max_chars: usize) -> DistilledPage {
    let html_str = String::from_utf8_lossy(html_bytes);
    let base_url = Url::parse(page_url).ok();

    let title = Rc::new(RefCell::new(String::new()));
    let current_heading = Rc::new(RefCell::new((0u8, String::new())));
    let current_para = Rc::new(RefCell::new(String::new()));
    let current_link = Rc::new(RefCell::new(Option::<(String, String)>::None));
    let current_btn = Rc::new(RefCell::new(Option::<String>::None));
    let lines = Rc::new(RefCell::new(Vec::<String>::new()));
    let actions = Rc::new(RefCell::new(Vec::<DistilledActionRef>::new()));
    let next_idx = Rc::new(RefCell::new(0usize));

    let t_title = Rc::clone(&title);
    let c_head = Rc::clone(&current_heading);
    let c_para = Rc::clone(&current_para);
    let c_link = Rc::clone(&current_link);
    let c_btn = Rc::clone(&current_btn);
    let out_lines = Rc::clone(&lines);
    let out_actions = Rc::clone(&actions);
    let idx_ref = Rc::clone(&next_idx);

    let title_buf = Rc::clone(&title);
    let head_buf = Rc::clone(&current_heading);
    let head_lines = Rc::clone(&lines);
    let para_buf = Rc::clone(&current_para);
    let para_lines = Rc::clone(&lines);
    let link_buf = Rc::clone(&current_link);
    let link_lines = Rc::clone(&lines);
    let link_actions = Rc::clone(&actions);
    let link_idx = Rc::clone(&next_idx);
    let btn_lines = Rc::clone(&lines);
    let btn_actions = Rc::clone(&actions);
    let btn_idx = Rc::clone(&next_idx);
    let in_btn_buf = Rc::clone(&current_btn);
    let input_lines = Rc::clone(&lines);
    let input_actions = Rc::clone(&actions);
    let input_idx = Rc::clone(&next_idx);

    let base_link = base_url.clone();

    let _ = rewrite_str(
        &html_str,
        RewriteStrSettings {
            element_content_handlers: vec![
                element!("script, style, noscript, template, svg", |el| {
                    el.remove();
                    Ok(())
                }),
                element!("title", move |el| {
                    let tb = Rc::clone(&t_title);
                    let h: lol_html::EndTagHandler<'static> = Box::new(move |_| {
                        let cleaned = collapse_ws(&tb.borrow());
                        *tb.borrow_mut() = cleaned;
                        Ok(())
                    });
                    let _ = el.on_end_tag(h);
                    Ok(())
                }),
                text!("title", move |t| {
                    title_buf.borrow_mut().push_str(t.as_str());
                    Ok(())
                }),
                element!("h1, h2, h3, h4", move |el| {
                    let level = el
                        .tag_name()
                        .chars()
                        .nth(1)
                        .and_then(|c| c.to_digit(10))
                        .unwrap_or(2) as u8;
                    *c_head.borrow_mut() = (level, String::new());
                    let hb = Rc::clone(&c_head);
                    let hl = Rc::clone(&head_lines);
                    let h: lol_html::EndTagHandler<'static> = Box::new(move |_| {
                        let (lvl, txt) = hb.borrow().clone();
                        let clean = collapse_ws(&txt);
                        if !clean.is_empty() {
                            let hashes = "#".repeat(lvl.clamp(1, 4) as usize);
                            hl.borrow_mut().push(format!("\n{hashes} {clean}"));
                        }
                        hb.borrow_mut().1.clear();
                        Ok(())
                    });
                    let _ = el.on_end_tag(h);
                    Ok(())
                }),
                text!("h1, h2, h3, h4", move |t| {
                    head_buf.borrow_mut().1.push_str(t.as_str());
                    Ok(())
                }),
                element!("p, li", move |el| {
                    let is_li = el.tag_name().eq_ignore_ascii_case("li");
                    c_para.borrow_mut().clear();
                    let pb = Rc::clone(&c_para);
                    let pl = Rc::clone(&para_lines);
                    let h: lol_html::EndTagHandler<'static> = Box::new(move |_| {
                        let clean = collapse_ws(&pb.borrow());
                        if clean.len() >= 2 {
                            if is_li {
                                pl.borrow_mut().push(format!("* {clean}"));
                            } else {
                                pl.borrow_mut().push(clean);
                            }
                        }
                        pb.borrow_mut().clear();
                        Ok(())
                    });
                    let _ = el.on_end_tag(h);
                    Ok(())
                }),
                text!("p, li", move |t| {
                    para_buf.borrow_mut().push_str(t.as_str());
                    Ok(())
                }),
                element!("a[href]", move |el| {
                    let raw_href = el.get_attribute("href").unwrap_or_default();
                    let resolved = base_link
                        .as_ref()
                        .and_then(|b| b.join(raw_href.trim()).ok())
                        .map(|u| u.to_string())
                        .unwrap_or_else(|| raw_href.trim().to_string());
                    *c_link.borrow_mut() = Some((resolved, String::new()));

                    let lb = Rc::clone(&c_link);
                    let ll = Rc::clone(&link_lines);
                    let la = Rc::clone(&link_actions);
                    let li = Rc::clone(&link_idx);
                    let h: lol_html::EndTagHandler<'static> = Box::new(move |_| {
                        if let Some((href, txt)) = lb.borrow_mut().take() {
                            let clean = collapse_ws(&txt);
                            if !clean.is_empty() && !href.starts_with("javascript:") {
                                let mut n = li.borrow_mut();
                                if *n < 200 {
                                    *n += 1;
                                    let r = format!("e{}", *n);
                                    let cons = is_consequential_text(&clean);
                                    ll.borrow_mut().push(format!("- [{r}: link \"{clean}\"]({href})"));
                                    la.borrow_mut().push(DistilledActionRef {
                                        r#ref: r,
                                        role: "link".to_string(),
                                        label: clean,
                                        href: Some(href),
                                        consequential: cons,
                                    });
                                }
                            }
                        }
                        Ok(())
                    });
                    let _ = el.on_end_tag(h);
                    Ok(())
                }),
                text!("a[href]", move |t| {
                    if let Some((_, ref mut buf)) = *link_buf.borrow_mut() {
                        buf.push_str(t.as_str());
                    }
                    Ok(())
                }),
                element!("button", move |el| {
                    let aria = el.get_attribute("aria-label").unwrap_or_default();
                    *c_btn.borrow_mut() = Some(aria);
                    let bb = Rc::clone(&c_btn);
                    let bl = Rc::clone(&btn_lines);
                    let ba = Rc::clone(&btn_actions);
                    let bi = Rc::clone(&btn_idx);
                    let h: lol_html::EndTagHandler<'static> = Box::new(move |_| {
                        if let Some(txt) = bb.borrow_mut().take() {
                            let clean = collapse_ws(&txt);
                            if !clean.is_empty() {
                                let mut n = bi.borrow_mut();
                                if *n < 200 {
                                    *n += 1;
                                    let r = format!("e{}", *n);
                                    let cons = is_consequential_text(&clean);
                                    bl.borrow_mut().push(format!(
                                        "- [{r}: button \"{clean}\"{}]",
                                        if cons { " !consequential" } else { "" }
                                    ));
                                    ba.borrow_mut().push(DistilledActionRef {
                                        r#ref: r,
                                        role: "button".to_string(),
                                        label: clean,
                                        href: None,
                                        consequential: cons,
                                    });
                                }
                            }
                        }
                        Ok(())
                    });
                    let _ = el.on_end_tag(h);
                    Ok(())
                }),
                text!("button", move |t| {
                    if let Some(ref mut buf) = *in_btn_buf.borrow_mut() {
                        if !buf.is_empty() {
                            buf.push(' ');
                        }
                        buf.push_str(t.as_str());
                    }
                    Ok(())
                }),
                element!("input:not([type='hidden']), textarea, select", move |el| {
                    let mut n = input_idx.borrow_mut();
                    if *n >= 200 {
                        return Ok(());
                    }
                    *n += 1;
                    let r = format!("e{}", *n);
                    let ty = el.get_attribute("type").unwrap_or_default().to_ascii_lowercase();
                    let role = if el.tag_name().eq_ignore_ascii_case("select") {
                        "combobox"
                    } else if ty == "password" {
                        "password"
                    } else if ty == "search" {
                        "searchbox"
                    } else if ty == "checkbox" {
                        "checkbox"
                    } else if ty == "radio" {
                        "radio"
                    } else if ty == "submit" || ty == "button" {
                        "button"
                    } else {
                        "textbox"
                    };
                    let label = collapse_ws(
                        &el.get_attribute("aria-label")
                            .or_else(|| el.get_attribute("placeholder"))
                            .or_else(|| el.get_attribute("name"))
                            .or_else(|| el.get_attribute("value"))
                            .unwrap_or_default(),
                    );
                    let cons = is_consequential_text(&label);
                    input_lines.borrow_mut().push(format!("- [{r}: {role} \"{label}\"]"));
                    input_actions.borrow_mut().push(DistilledActionRef {
                        r#ref: r,
                        role: role.to_string(),
                        label,
                        href: None,
                        consequential: cons,
                    });
                    Ok(())
                }),
            ],
            ..RewriteStrSettings::new()
        },
    );

    let _ = out_lines;
    let _ = out_actions;
    let _ = idx_ref;

    let mut md = lines.borrow().join("\n").trim().to_string();
    if md.len() > max_chars {
        md.truncate(max_chars);
        md.push_str("\n...[truncated]");
    }
    let out_title = title.borrow().clone();
    let out_actions = actions.borrow().clone();
    let distilled_chars = md.len();

    DistilledPage {
        url: page_url.to_string(),
        title: out_title,
        markdown: md,
        actions: out_actions,
        raw_html_bytes: html_bytes.len(),
        distilled_chars,
        ad_elements_stripped: 0,
    }
}

pub async fn fetch_and_distill_url(
    state: Arc<AppState>,
    raw_url: &str,
    max_chars: usize,
) -> anyhow::Result<DistilledPage> {
    let (final_url, status, headers, raw_bytes) =
        crate::proxy::fetch_url_for_agent(raw_url, 4 * 1024 * 1024).await?;
    if !status.is_success() {
        anyhow::bail!("HTTP {} fetching {}", status.as_u16(), final_url);
    }
    let encoding = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let decoded = decode_body(&raw_bytes, encoding.as_deref()).unwrap_or(raw_bytes);

    let parsed = Url::parse(&final_url)?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let zap_rules = Arc::clone(&*state.zap_rules.read().expect("zap_rules lock poisoned"));
    let overrides = Arc::clone(&*state.overrides.read().expect("overrides lock poisoned"));
    let (scrubbed, scrub_stats) =
        scrub_html(&decoded, &final_url, &host, &*state.filter_snapshot(), &zap_rules, &overrides);

    let mut page = distill_html_to_markdown(&scrubbed, &final_url, max_chars.clamp(500, 40_000));
    page.ad_elements_stripped =
        scrub_stats.shadow_scripts_stripped + scrub_stats.ads_blocked + scrub_stats.trackers_blocked;
    Ok(page)
}

pub fn build_capabilities_manifest(state: &AppState) -> Value {
    json!({
        "ok": true,
        "protocol": "edgia-agent/v1",
        "server": {
            "api_base": format!("http://127.0.0.1:{}", state.api_port),
            "mcp_endpoint": format!("http://127.0.0.1:{}/v1/agent/mcp", state.api_port),
            "capabilities_url": format!("http://127.0.0.1:{}/v1/agent/capabilities", state.api_port),
            "cdp_default_url": "http://127.0.0.1:9222",
            "extension_bridge_connected": state.agent.subscriber_count() > 0,
            "shield_proxy_port": state.proxy_port,
        },
        "guarantees": {
            "localhost_only": true,
            "bearer_auth_required": true,
            "password_redaction": true,
            "consequential_action_confirmation": true,
            "ad_and_tracker_scrubbing": true
        },
        "tools": mcp_tool_definitions()
    })
}

pub fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "edgia_capabilities",
            "description": "Returns Edgia's active agent capabilities, endpoints, bridge connection status, and safety guardrails.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "edgia_fetch_markdown",
            "description": "Fetches a public http/https URL through Edgier Shield, strips ads/tracking clutter on the wire, and returns token-efficient Markdown + indexed interactive links/forms without opening a browser tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "http:// or https:// URL to fetch and distill" },
                    "max_chars": { "type": "integer", "description": "Optional max Markdown length (default 12000)" }
                },
                "required": ["url"]
            }
        },
        {
            "name": "edgia_tabs_list",
            "description": "Lists open browser tabs in Edgia with tabId, title, url, active, and pinned flags.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "edgia_tab_snapshot",
            "description": "Captures a structured semantic snapshot of a live browser tab: Markdown outline, indexed interactive elements (e1..eN), typed form manifests, landmarks, and redacted password values.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "integer", "description": "Optional Edge tab ID (defaults to active tab)" },
                    "max_elements": { "type": "integer", "description": "Max interactive elements to index (default 250)" },
                    "max_markdown_chars": { "type": "integer", "description": "Max Markdown output chars (default 12000)" },
                    "show_markers": { "type": "boolean", "description": "Temporarily render visual e1..eN ref badges on page" }
                }
            }
        },
        {
            "name": "edgia_tab_act",
            "description": "Executes a deterministic semantic action (click, type, select, check, scroll, press, navigate, new_tab) on an indexed ref or tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_id": { "type": "integer", "description": "Optional Edge tab ID (defaults to active tab)" },
                    "action": { "type": "string", "enum": ["click", "type", "select", "check", "scroll", "press", "navigate", "new_tab", "clear_markers"] },
                    "ref": { "type": "string", "description": "Target element ref from edgia_tab_snapshot (e.g. e3)" },
                    "text": { "type": "string", "description": "Text to type for action=type" },
                    "value": { "type": "string", "description": "Option value or label for action=select" },
                    "url": { "type": "string", "description": "Destination URL for navigate or new_tab" },
                    "key": { "type": "string", "description": "Key name for action=press (e.g. Enter, Escape)" },
                    "direction": { "type": "string", "enum": ["up", "down", "top", "bottom"] },
                    "submit": { "type": "boolean", "description": "Press Enter/submit after typing" },
                    "confirm_consequential": { "type": "boolean", "description": "Must be true to click elements tagged consequential: true" },
                    "allow_sensitive": { "type": "boolean", "description": "Must be true to type into password inputs" }
                },
                "required": ["action"]
            }
        }
    ])
}

#[derive(Debug, Deserialize)]
pub struct McpRequest {
    pub jsonrpc: Option<String>,
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

pub async fn handle_mcp_request(state: Arc<AppState>, req: McpRequest) -> Value {
    let id = req.id.clone().unwrap_or(Value::Null);
    match req.method.as_str() {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": {
                    "name": "edgia-shield-agent",
                    "version": crate::protocol::PROTOCOL_VERSION
                }
            }
        }),
        "notifications/initialized" | "ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": mcp_tool_definitions()
            }
        }),
        "tools/call" => {
            let name = req.params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = req.params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let (is_err, payload) = match name {
                "edgia_capabilities" => (false, build_capabilities_manifest(&state)),
                "edgia_fetch_markdown" => {
                    let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("");
                    let max_chars = args.get("max_chars").and_then(|v| v.as_u64()).unwrap_or(12_000) as usize;
                    match fetch_and_distill_url(Arc::clone(&state), url, max_chars).await {
                        Ok(page) => (false, serde_json::to_value(page).unwrap_or_else(|_| json!({}))),
                        Err(err) => (true, json!({ "ok": false, "error": err.to_string() })),
                    }
                }
                "edgia_tabs_list" => {
                    match state.agent.dispatch("tabs.list", json!({}), Duration::from_secs(8)).await {
                        Ok(res) => (!res.ok, json!({ "ok": res.ok, "data": res.data, "error": res.error })),
                        Err((_status, err)) => (true, json!({ "ok": false, "error": err })),
                    }
                }
                "edgia_tab_snapshot" => {
                    match state.agent.dispatch("tab.snapshot", args, Duration::from_secs(12)).await {
                        Ok(res) => (!res.ok, json!({ "ok": res.ok, "data": res.data, "error": res.error })),
                        Err((_status, err)) => (true, json!({ "ok": false, "error": err })),
                    }
                }
                "edgia_tab_act" => {
                    match state.agent.dispatch("tab.act", args, Duration::from_secs(12)).await {
                        Ok(res) => (!res.ok, json!({ "ok": res.ok, "data": res.data, "error": res.error })),
                        Err((_status, err)) => (true, json!({ "ok": false, "error": err })),
                    }
                }
                other => (true, json!({ "ok": false, "error": format!("Unknown MCP tool: {other}") })),
            };

            let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string());
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": text }],
                    "structuredContent": payload,
                    "isError": is_err
                }
            })
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {other}")
            }
        }),
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::bind_api;
    use crate::paths::EdgierPaths;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn distills_html_with_indexed_actions_and_consequential_tags() {
        let html = br#"
        <!doctype html>
        <html>
          <head>
            <title>Workspace Dashboard</title>
            <script>window.__secretTracker = 1;</script>
            <style>body { color: red; }</style>
          </head>
          <body>
            <h1>Account Controls</h1>
            <p>Manage billing and sessions.</p>
            <a href="/pricing">Pricing Plans</a>
            <form>
              <input type="email" name="email" placeholder="Work Email" />
              <input type="password" name="password" placeholder="Secret Password" />
              <button type="submit">Save Profile</button>
              <button type="button">Delete Account</button>
            </form>
          </body>
        </html>"#;

        let distilled = distill_html_to_markdown(html, "https://app.example.com/settings", 8000);
        assert_eq!(distilled.title, "Workspace Dashboard");
        assert!(distilled.markdown.contains("# Account Controls"));
        assert!(distilled.markdown.contains("Manage billing and sessions."));
        assert!(!distilled.markdown.contains("__secretTracker"));
        assert!(!distilled.markdown.contains("color: red"));

        let link = distilled.actions.iter().find(|a| a.role == "link").expect("link action");
        assert_eq!(link.href.as_deref(), Some("https://app.example.com/pricing"));

        let pw = distilled.actions.iter().find(|a| a.role == "password").expect("password input");
        assert_eq!(pw.label, "Secret Password");

        let del = distilled
            .actions
            .iter()
            .find(|a| a.label == "Delete Account")
            .expect("delete button");
        assert!(del.consequential);

        let save = distilled
            .actions
            .iter()
            .find(|a| a.label == "Save Profile")
            .expect("save button");
        assert!(!save.consequential);
    }

    #[tokio::test]
    async fn agent_bridge_dispatch_and_resolve_roundtrip() {
        let bridge = AgentBridgeState::new();
        let unattached = bridge
            .dispatch("tabs.list", json!({}), Duration::from_millis(200))
            .await;
        assert!(unattached.is_err());

        let mut rx = bridge.cmd_tx.subscribe();
        let responder = tokio::spawn({
            async move {
                rx.recv().await.expect("command envelope")
            }
        });

        let bridge_arc = Arc::new(bridge);
        let bridge_wait = Arc::clone(&bridge_arc);
        let caller = tokio::spawn(async move {
            bridge_wait
                .dispatch("tabs.list", json!({}), Duration::from_secs(2))
                .await
        });

        let env = responder.await.expect("env");
        assert_eq!(env.op, "tabs.list");
        assert!(bridge_arc.resolve(
            &env.id,
            AgentCommandResult {
                ok: true,
                data: json!({ "tabs": [{ "tabId": 7, "title": "Edgia" }] }),
                error: None,
            }
        ));

        let res = caller.await.expect("caller join").expect("dispatch ok");
        assert!(res.ok);
        assert_eq!(res.data["tabs"][0]["tabId"], 7);
    }

    async fn send_raw_http(addr: std::net::SocketAddr, raw_req: &str) -> (u16, String) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.expect("connect");
        stream.write_all(raw_req.as_bytes()).await.expect("write");
        stream.flush().await.expect("flush");
        let mut resp = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut resp))
            .await
            .expect("http read timeout")
            .expect("read");
        let text = String::from_utf8_lossy(&resp).to_string();
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_str(), ""));
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(0);
        (status, body.to_string())
    }

    #[tokio::test]
    async fn agent_http_and_mcp_endpoints_enforce_auth_and_distill_upstream() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = EdgierPaths::from_root(tmp.path().to_path_buf());
        let state = AppState::bootstrap(paths, 18499, 18498).expect("bootstrap");
        let token = state.auth_token.clone();

        let (api_addr, api_fut) = bind_api(Arc::clone(&state), "127.0.0.1:0".parse().unwrap())
            .await
            .expect("bind api");
        tokio::spawn(api_fut);

        // Local mock HTML server for /v1/agent/fetch
        let html_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind html");
        let html_addr = html_listener.local_addr().expect("html addr");
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = html_listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = sock.read(&mut buf).await;
                    let body = "<html><head><title>Docs</title></head><body><h1>Agent Guide</h1><a href=\"/start\">Get Started</a></body></html>";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        // 1. Unauthorized call rejected
        let (st_unauth, _) = send_raw_http(
            api_addr,
            &format!(
                "GET /v1/agent/capabilities HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                api_addr.port()
            ),
        )
        .await;
        assert_eq!(st_unauth, 401);

        // 2. Authorized capabilities check
        let (st_cap, cap_body) = send_raw_http(
            api_addr,
            &format!(
                "GET /v1/agent/capabilities HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n",
                api_addr.port()
            ),
        )
        .await;
        assert_eq!(st_cap, 200);
        let cap_json: Value = serde_json::from_str(&cap_body).expect("cap json");
        assert_eq!(cap_json["protocol"], "edgia-agent/v1");
        assert_eq!(cap_json["tools"].as_array().map(|v| v.len()), Some(5));

        // 3. MCP initialize + tools/call (edgia_fetch_markdown)
        let mcp_req = json!({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": {
                "name": "edgia_fetch_markdown",
                "arguments": {
                    "url": format!("http://127.0.0.1:{}/guide", html_addr.port())
                }
            }
        })
        .to_string();
        let (st_mcp, mcp_body) = send_raw_http(
            api_addr,
            &format!(
                "POST /v1/agent/mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                api_addr.port(),
                mcp_req.len(),
                mcp_req
            ),
        )
        .await;
        assert_eq!(st_mcp, 200);
        let mcp_json: Value = serde_json::from_str(&mcp_body).expect("mcp json");
        assert_eq!(mcp_json["id"], 42);
        assert_eq!(mcp_json["result"]["isError"], false);
        assert_eq!(mcp_json["result"]["structuredContent"]["title"], "Docs");
        assert!(
            mcp_json["result"]["structuredContent"]["markdown"]
                .as_str()
                .unwrap_or("")
                .contains("# Agent Guide")
        );
    }
}
