use crate::auth::{constant_time_eq, DecisionTokenError};
use crate::protocol::{
    extension_identity, ConfigPatch, HealthPayload, QuarantineAction, QuarantineDecision,
    QuarantineReason, VaultEntryInput, VaultQueryRequest, ZapRuleInput, PROTOCOL_VERSION,
};
use crate::state::AppState;
use crate::vault::{hash_pin, verify_pin, VaultError};
use axum::body::Bytes;
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use std::convert::Infallible;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tower_http::cors::{AllowOrigin, CorsLayer};

pub fn build_router(state: Arc<AppState>) -> Router {
    let ext = extension_identity();
    let allowed_origin = format!("chrome-extension://{}", ext.extension_id);
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::exact(
            HeaderValue::from_str(&allowed_origin).expect("valid extension origin header"),
        ))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);

    let public_routes = Router::new()
        .route("/health", get(get_health))
        .route("/v1/quarantine/decide", post(post_quarantine_decide));

    let sse_routes = Router::new()
        .route("/v1/stats/stream", get(get_stats_stream))
        .route("/v1/agent/commands/stream", get(get_agent_commands_stream));

    let protected_routes = Router::new()
        .route("/v1/stats", get(get_stats))
        .route("/v1/config", get(get_config).patch(patch_config))
        .route("/v1/rules/zap", get(get_zap_rules).post(post_zap_rule))
        .route("/v1/rules/zap/{id}", delete(delete_zap_rule))
        .route("/v1/rules/lists/status", get(get_filter_lists_status))
        .route("/v1/rules/lists/update", post(post_filter_lists_update))
        .route("/v1/pin/status", get(get_pin_status))
        .route("/v1/pin/set", post(post_pin_set))
        .route("/v1/pin/verify", post(post_pin_verify))
        .route("/v1/pin/disable", post(post_pin_disable))
        .route("/v1/vault/status", get(get_vault_status))
        .route("/v1/vault/init", post(post_vault_init))
        .route("/v1/vault/unlock", post(post_vault_unlock))
        .route("/v1/vault/lock", post(post_vault_lock))
        .route("/v1/vault/query", post(post_vault_query))
        .route("/v1/vault/entry", post(post_vault_entry))
        .route("/v1/vault/entry/{id}", delete(delete_vault_entry))
        .route("/v1/vault/import", post(post_vault_import))
        .route("/v1/vault/export", get(get_vault_export))
        .route("/v1/inprivate/sessions/status", get(get_inprivate_sessions_status))
        .route("/v1/inprivate/sessions/unlock", post(post_inprivate_sessions_unlock))
        .route("/v1/inprivate/sessions/lock", post(post_inprivate_sessions_lock))
        .route("/v1/inprivate/sessions/save", post(post_inprivate_sessions_save))
        .route("/v1/inprivate/sessions/restore", get(get_inprivate_sessions_restore))
        .route("/v1/inprivate/sessions/delete", post(post_inprivate_sessions_delete))
        .route("/v1/inprivate/sessions/clear", post(post_inprivate_sessions_clear))
        .route("/v1/media/detected", get(get_media_detected))
        .route("/v1/media/download", post(post_media_download))
        .route("/v1/media/downloads", get(get_media_downloads))
        .route("/v1/qos/meet", post(post_qos_meet))
        .route("/v1/qos/video", post(post_qos_video))
        .route("/v1/nav/classify", post(post_nav_classify))
        .route("/v1/preconnect", post(post_preconnect))
        .route("/v1/system/startup", get(get_system_startup).patch(patch_system_startup))
        .route("/v1/updates/status", get(get_updates_status))
        .route("/v1/updates/config", patch(patch_updates_config))
        .route("/v1/updates/check", post(post_updates_check))
        .route("/v1/updates/stage", post(post_updates_stage))
        .route("/v1/updates/cancel", post(post_updates_cancel))
        .route("/v1/updates/apply-restart", post(post_updates_apply_restart))
        .route("/v1/accounts", get(get_accounts))
        .route("/v1/accounts/whoami", get(get_accounts_whoami))
        .route("/v1/accounts/open", post(post_accounts_open))
        .route("/v1/accounts/{id}", patch(patch_account).delete(delete_account))
        .route("/v1/agent/capabilities", get(get_agent_capabilities))
        .route("/v1/agent/fetch", post(post_agent_fetch))
        .route("/v1/agent/tabs", get(get_agent_tabs))
        .route("/v1/agent/snapshot", post(post_agent_snapshot))
        .route("/v1/agent/act", post(post_agent_act))
        .route("/v1/agent/commands/{id}/result", post(post_agent_command_result))
        .route("/v1/agent/mcp", post(post_agent_mcp))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            require_bearer_auth,
        ));

    Router::new()
        .merge(public_routes)
        .merge(sse_routes)
        .merge(protected_routes)
        .layer(cors)
        .with_state(state)
}

pub async fn bind_api(
    state: Arc<AppState>,
    addr: SocketAddr,
) -> anyhow::Result<(SocketAddr, Pin<Box<dyn Future<Output = ()> + Send>>)> {
    let listener = TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    let app = build_router(state);
    let fut = Box::pin(async move {
        if let Err(err) = axum::serve(listener, app).await {
            tracing::error!("Control API server error: {err}");
        }
    });
    Ok((local_addr, fut))
}

async fn require_bearer_auth(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    if req.method() == Method::OPTIONS {
        return next.run(req).await;
    }
    if extract_bearer_token(req.headers())
        .map(|tok| constant_time_eq(tok, &state.auth_token))
        .unwrap_or(false)
    {
        next.run(req).await
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "unauthorized" })),
        )
            .into_response()
    }
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = raw.strip_prefix("Bearer ")?.trim();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

async fn get_health(State(state): State<Arc<AppState>>) -> Json<HealthPayload> {
    let cfg = state.config.read().expect("config lock poisoned");
    Json(HealthPayload {
        ok: true,
        version: PROTOCOL_VERSION.to_string(),
        proxy_port: state.proxy_port,
        proxy_mode: cfg.proxy_mode,
        vault_locked: state.vault.is_locked(),
        desktop_name: crate::win_taskbar::current_desktop_name(),
    })
}

async fn get_stats(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.stats_snapshot())
}

#[derive(Deserialize)]
struct StreamQuery {
    token: Option<String>,
}

async fn get_stats_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<StreamQuery>,
) -> Response {
    let authorized = extract_bearer_token(&headers)
        .map(|t| constant_time_eq(t, &state.auth_token))
        .or_else(|| {
            query
                .token
                .as_deref()
                .map(|t| constant_time_eq(t.trim(), &state.auth_token))
        })
        .unwrap_or(false);

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "unauthorized" })),
        )
            .into_response();
    }

    let initial_payload = serde_json::to_string(&state.stats_snapshot()).unwrap_or_default();
    let initial = tokio_stream::once(Ok::<Event, Infallible>(
        Event::default().data(initial_payload),
    ));

    let rx = state.stats_tx.subscribe();
    let updates = BroadcastStream::new(rx).filter_map(|res| match res {
        Ok(payload) => serde_json::to_string(&payload)
            .ok()
            .map(|data| Ok::<Event, Infallible>(Event::default().data(data))),
        Err(_) => None,
    });

    let stream = initial.chain(updates);
    Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ping"))
        .into_response()
}

async fn get_config(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = Arc::clone(&*state.config.read().expect("config lock poisoned"));
    Json((*cfg).clone())
}

async fn patch_config(
    State(state): State<Arc<AppState>>,
    Json(patch): Json<ConfigPatch>,
) -> Response {
    match state.patch_config(patch) {
        Ok(updated) => Json(updated).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_zap_rules(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let rules = Arc::clone(&*state.zap_rules.read().expect("zap_rules lock poisoned"));
    Json(json!({ "rules": *rules }))
}

async fn post_zap_rule(
    State(state): State<Arc<AppState>>,
    Json(input): Json<ZapRuleInput>,
) -> Response {
    match state.upsert_zap_rule(input) {
        Ok(rule) => Json(rule).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn delete_zap_rule(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    match state.delete_zap_rule(&id) {
        Ok(true) => Json(json!({ "ok": true, "id": id })).into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "rule not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Debug, Deserialize)]
struct QuarantineDecisionForm {
    token: String,
    host: String,
    #[serde(default)]
    canonical_host: Option<String>,
    reason: QuarantineReason,
    #[serde(default)]
    domain_age_days: Option<String>,
    action: QuarantineAction,
    #[serde(default)]
    target_url: Option<String>,
}

async fn post_quarantine_decide(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let is_form = ct.contains("application/x-www-form-urlencoded");
    let decision: QuarantineDecision = if is_form {
        let Ok(form) = serde_json::from_value::<QuarantineDecisionForm>(
            form_urlencoded_to_json(&body),
        ) else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": "invalid form payload" })),
            )
                .into_response();
        };
        QuarantineDecision {
            token: form.token,
            host: form.host,
            canonical_host: form.canonical_host.filter(|s| !s.trim().is_empty()),
            reason: form.reason,
            domain_age_days: form
                .domain_age_days
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|s| s.parse::<u64>().ok()),
            action: form.action,
            target_url: form.target_url.filter(|s| !s.trim().is_empty()),
        }
    } else {
        match serde_json::from_slice::<QuarantineDecision>(&body) {
            Ok(d) => d,
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "error": format!("invalid json payload: {err}") })),
                )
                    .into_response();
            }
        }
    };

    let record = match state
        .decision_tokens
        .verify_and_consume(&decision.token, &decision.host)
    {
        Ok(r) => r,
        Err(err) => {
            let status = match err {
                DecisionTokenError::InvalidOrUsed
                | DecisionTokenError::Expired
                | DecisionTokenError::HostMismatch => StatusCode::FORBIDDEN,
            };
            return (status, Json(json!({ "ok": false, "error": err.to_string() }))).into_response();
        }
    };

    let redirect_url = if record.target_url.is_empty() {
        format!("https://{}/", record.host)
    } else {
        record.target_url.clone()
    };

    match decision.action {
        QuarantineAction::BlockForever => {
            state.quarantine.clear_proceed_once(&record.host);
            if let Err(err) =
                state.add_block_forever(&record.host, record.canonical_host.as_deref())
            {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": err.to_string() })),
                )
                    .into_response();
            }
            state.push_event(
                "quarantine_block_forever",
                &record.host,
                "Added domain to block_forever",
            );
            if is_form {
                Html(format!(
                    "<!doctype html><html><body style='background:#0b0e14;color:#e6edf3;font-family:sans-serif;padding:40px'><h2>Blocked Forever</h2><p><code>{}</code> has been permanently blocked by Edgier Shield.</p></body></html>",
                    record.host
                ))
                .into_response()
            } else {
                Json(json!({
                    "ok": true,
                    "action": "block_forever",
                    "redirect_url": redirect_url
                }))
                .into_response()
            }
        }
        QuarantineAction::ProceedOnce => {
            state
                .quarantine
                .allow_proceed_once(&record.host, Duration::from_secs(900));
            state.push_event(
                "quarantine_proceed_once",
                &record.host,
                "Temporary proceed_once granted",
            );
            if is_form {
                Redirect::to(&redirect_url).into_response()
            } else {
                Json(json!({
                    "ok": true,
                    "action": "proceed_once",
                    "redirect_url": redirect_url
                }))
                .into_response()
            }
        }
    }
}

fn form_urlencoded_to_json(body: &[u8]) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    for (k, v) in url::form_urlencoded::parse(body) {
        map.insert(k.into_owned(), serde_json::Value::String(v.into_owned()));
    }
    serde_json::Value::Object(map)
}

#[derive(Deserialize)]
struct PinPayload {
    pin: String,
    #[serde(default)]
    current_pin: Option<String>,
}

async fn get_pin_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = state.config.read().expect("config lock poisoned");
    let configured = cfg.pin_hash_phc.is_some();
    let enabled = cfg.pin_lock_enabled && configured;
    Json(json!({
        "ok": true,
        "enabled": enabled,
        "configured": configured,
        "idle_seconds": cfg.pin_idle_seconds,
        "lock_on_minimize": cfg.pin_lock_on_minimize
    }))
}

async fn post_pin_set(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<PinPayload>,
) -> Response {
    if payload.pin.trim().len() < 4 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "PIN must be at least 4 characters" })),
        )
            .into_response();
    }
    let existing = {
        let cfg = state.config.read().expect("config lock poisoned");
        if cfg.pin_lock_enabled {
            cfg.pin_hash_phc.clone()
        } else {
            None
        }
    };
    if let Some(existing_phc) = existing {
        let cur = payload.current_pin.as_deref().unwrap_or("");
        if cur.is_empty() || !verify_pin(cur, &existing_phc) {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({ "ok": false, "error": "Current PIN required to change PIN" })),
            )
                .into_response();
        }
    }
    match hash_pin(&payload.pin).and_then(|phc| state.set_pin_hash(phc)) {
        Ok(()) => Json(json!({ "ok": true, "configured": true, "enabled": true })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn post_pin_verify(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<PinPayload>,
) -> Response {
    let phc = state
        .config
        .read()
        .expect("config lock poisoned")
        .pin_hash_phc
        .clone();
    let configured = phc.is_some();
    let valid = phc
        .as_deref()
        .map(|hash| verify_pin(&payload.pin, hash))
        .unwrap_or(false);
    Json(json!({ "ok": true, "valid": valid, "configured": configured })).into_response()
}

async fn post_pin_disable(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<PinPayload>,
) -> Response {
    let existing = {
        let cfg = state.config.read().expect("config lock poisoned");
        cfg.pin_hash_phc.clone()
    };
    if let Some(existing_phc) = existing {
        if payload.pin.is_empty() || !verify_pin(&payload.pin, &existing_phc) {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({ "ok": false, "error": "Invalid PIN" })),
            )
                .into_response();
        }
    }
    match state.clear_pin_and_disable() {
        Ok(()) => Json(json!({ "ok": true, "enabled": false, "configured": false })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_vault_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.vault.status())
}

#[derive(Deserialize)]
struct VaultPasswordPayload {
    master_password: String,
}

async fn post_vault_init(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<VaultPasswordPayload>,
) -> Response {
    match state.vault.init(&payload.master_password) {
        Ok(()) => {
            state.notify_stats();
            Json(json!({ "ok": true, "locked": false })).into_response()
        }
        Err(err) => map_vault_error(err),
    }
}

async fn post_vault_unlock(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<VaultPasswordPayload>,
) -> Response {
    match state.vault.unlock(&payload.master_password) {
        Ok(count) => {
            state.notify_stats();
            Json(json!({ "ok": true, "locked": false, "count": count })).into_response()
        }
        Err(err) => map_vault_error(err),
    }
}

async fn post_vault_lock(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.vault.lock();
    state.notify_stats();
    Json(json!({ "ok": true, "locked": true }))
}

async fn post_vault_query(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<VaultQueryRequest>,
) -> Response {
    match state.vault.query(&payload.origin, payload.include_secret) {
        Ok(res) => Json(res).into_response(),
        Err(err) => map_vault_error(err),
    }
}

async fn post_vault_entry(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<VaultEntryInput>,
) -> Response {
    match state.vault.upsert(payload) {
        Ok(entry) => Json(json!({ "ok": true, "entry": entry })).into_response(),
        Err(err) => map_vault_error(err),
    }
}

async fn delete_vault_entry(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    match state.vault.delete(&id) {
        Ok(()) => Json(json!({ "ok": true, "id": id })).into_response(),
        Err(err) => map_vault_error(err),
    }
}

#[derive(Deserialize)]
struct VaultImportPayload {
    format: String,
    data: String,
}

async fn post_vault_import(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<VaultImportPayload>,
) -> Response {
    match state.vault.import_data(&payload.format, &payload.data) {
        Ok(imported) => Json(json!({ "ok": true, "imported": imported })).into_response(),
        Err(err) => map_vault_error(err),
    }
}

#[derive(Deserialize)]
struct VaultExportQuery {
    #[serde(default = "default_export_fmt")]
    format: String,
}

fn default_export_fmt() -> String {
    "json".to_string()
}

async fn get_vault_export(
    State(state): State<Arc<AppState>>,
    Query(query): Query<VaultExportQuery>,
) -> Response {
    match state.vault.export_data(&query.format) {
        Ok(data) => Json(json!({ "format": query.format, "data": data })).into_response(),
        Err(err) => map_vault_error(err),
    }
}

fn map_vault_error(err: VaultError) -> Response {
    let status = match &err {
        VaultError::NotInitialized => StatusCode::PRECONDITION_FAILED,
        VaultError::AlreadyInitialized => StatusCode::CONFLICT,
        VaultError::Locked => StatusCode::LOCKED,
        VaultError::InvalidPasswordOrCorrupt => StatusCode::FORBIDDEN,
        VaultError::InvalidOrigin(_) | VaultError::Format(_) => StatusCode::BAD_REQUEST,
        VaultError::NotFound(_) => StatusCode::NOT_FOUND,
        VaultError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (
        status,
        Json(json!({ "ok": false, "error": err.to_string() })),
    )
        .into_response()
}

#[derive(Deserialize)]
struct MediaDetectedQuery {
    host: Option<String>,
}

async fn get_media_detected(
    State(state): State<Arc<AppState>>,
    Query(query): Query<MediaDetectedQuery>,
) -> Response {
    let items = state.media_dl.list_detected(query.host.as_deref());
    Json(json!({
        "items": items,
        "downloads_dir": state.media_dl.downloads_dir().to_string_lossy()
    }))
    .into_response()
}

#[derive(Deserialize)]
struct MediaDownloadRequest {
    media_id: Option<String>,
    url: Option<String>,
    filename: Option<String>,
    referer: Option<String>,
    kind: Option<String>,
}

async fn post_media_download(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<MediaDownloadRequest>,
) -> Response {
    let socks = state
        .config
        .read()
        .expect("config lock poisoned")
        .socks_upstream
        .clone();
    match state.media_dl.start_download(
        payload.media_id.as_deref(),
        payload.url.as_deref(),
        payload.filename.as_deref(),
        payload.referer.as_deref(),
        payload.kind.as_deref(),
        socks,
    ) {
        Ok(job) => Json(json!({ "ok": true, "job": job })).into_response(),
        Err((status, msg)) => (status, Json(json!({ "ok": false, "error": msg }))).into_response(),
    }
}

async fn get_media_downloads(State(state): State<Arc<AppState>>) -> Response {
    let jobs = state.media_dl.list_jobs();
    Json(json!({
        "jobs": jobs,
        "downloads_dir": state.media_dl.downloads_dir().to_string_lossy()
    }))
    .into_response()
}

#[derive(Deserialize)]
struct MeetQosPayload {
    active: bool,
}

async fn post_qos_meet(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<MeetQosPayload>,
) -> Response {
    let prev = state
        .meet_priority_active
        .swap(payload.active, std::sync::atomic::Ordering::Relaxed);
    if prev != payload.active {
        state.push_event(
            "meet_qos",
            "meet.google.com",
            if payload.active {
                "Google Meet priority active (prefetch paused, Edge priority boosted)"
            } else {
                "Google Meet priority cleared (normal mode)"
            },
        );
        state.notify_stats();
    }

    crate::win_qos::trigger_qos_sweep_async(&state);

    Json(json!({
        "ok": true,
        "meet_priority_active": payload.active
    }))
    .into_response()
}

#[derive(Deserialize)]
struct VideoQosPayload {
    state: String,
}

async fn post_qos_video(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<VideoQosPayload>,
) -> Response {
    let mode = crate::win_qos::VideoQosMode::parse_str(&payload.state);
    let prev = state
        .video_qos_mode
        .swap(mode as u8, std::sync::atomic::Ordering::Relaxed);
    if prev != mode as u8 {
        crate::win_qos::trigger_qos_sweep_async(&state);
    }
    Json(json!({
        "ok": true,
        "video_qos_state": mode.as_str()
    }))
    .into_response()
}

#[derive(Deserialize)]
struct PreconnectPayload {
    urls: Vec<String>,
}

async fn post_preconnect(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<PreconnectPayload>,
) -> Response {
    if crate::win_qos::is_high_priority_session(&state) {
        return Json(json!({
            "ok": true,
            "count": 0,
            "deferred": true
        }))
        .into_response();
    }
    let count = crate::proxy::spawn_preconnect_urls(payload.urls);
    Json(json!({
        "ok": true,
        "count": count
    }))
    .into_response()
}

fn is_system_registry_allowed(state: &AppState) -> bool {
    if cfg!(test) {
        return false;
    }
    let no_env_override = std::env::var("EDGIER_DATA_DIR")
        .map(|v| v.trim().is_empty())
        .unwrap_or(true);
    no_env_override && state.paths.root == crate::paths::EdgierPaths::resolve().root
}

fn find_launch_script() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        let candidate = ancestor.join("launcher").join("edgier-launch.ps1");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[derive(Deserialize)]
struct SystemStartupPatch {
    startup_boost_enabled: Option<bool>,
    background_mode_enabled: Option<bool>,
    startup_pinned_urls: Option<Vec<String>>,
}

async fn get_system_startup(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config.read().expect("config lock poisoned").clone();
    let registry_backed = is_system_registry_allowed(&state);
    let launch_script = find_launch_script();
    let mut startup_boost = cfg.startup_boost_enabled;
    let mut background_mode = cfg.background_mode_enabled;

    if registry_backed {
        if let Some(hkcu_bg) = read_hkcu_background_mode() {
            background_mode = hkcu_bg;
        }
        if let Some(hkcu_sb) = read_hkcu_startup_boost() {
            startup_boost = hkcu_sb;
        }
    }

    Json(json!({
        "ok": true,
        "startup_boost_enabled": startup_boost,
        "background_mode_enabled": background_mode,
        "startup_pinned_urls": cfg.startup_pinned_urls,
        "launch_script_found": launch_script.is_some(),
        "registry_backed": registry_backed
    }))
    .into_response()
}

async fn patch_system_startup(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<SystemStartupPatch>,
) -> Response {
    let registry_backed = is_system_registry_allowed(&state);
    let launch_script = find_launch_script();

    if registry_backed {
        if let Some(bg) = payload.background_mode_enabled {
            if let Err(err) = write_hkcu_background_mode(bg) {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": err.to_string() })),
                )
                    .into_response();
            }
        }
        if let Some(sb) = payload.startup_boost_enabled {
            if sb {
                let Some(ref script_path) = launch_script else {
                    return (
                        StatusCode::PRECONDITION_FAILED,
                        Json(json!({ "ok": false, "error": "edgier-launch.ps1 not found near executable" })),
                    )
                        .into_response();
                };
                if let Err(err) = write_hkcu_startup_boost(true, script_path) {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "ok": false, "error": err.to_string() })),
                    )
                        .into_response();
                }
            } else {
                let dummy = std::path::Path::new("edgier-launch.ps1");
                if let Err(err) = write_hkcu_startup_boost(false, dummy) {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "ok": false, "error": err.to_string() })),
                    )
                        .into_response();
                }
            }
        }
    }

    let urls_updated = payload.startup_pinned_urls.is_some();
    let trigger_prewarm = urls_updated || payload.startup_boost_enabled == Some(true);

    let patch = ConfigPatch {
        startup_boost_enabled: payload.startup_boost_enabled,
        background_mode_enabled: payload.background_mode_enabled,
        startup_pinned_urls: payload.startup_pinned_urls,
        ..ConfigPatch::default()
    };

    let updated = match state.patch_config(patch) {
        Ok(cfg) => cfg,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": err.to_string() })),
            )
                .into_response();
        }
    };

    if registry_backed && urls_updated {
        sync_hkcu_sleeping_tabs_blocked_urls(&updated.startup_pinned_urls);
    }
    if trigger_prewarm && !updated.startup_pinned_urls.is_empty() {
        let _ = crate::proxy::spawn_preconnect_urls(updated.startup_pinned_urls.clone());
    }

    Json(json!({
        "ok": true,
        "startup_boost_enabled": updated.startup_boost_enabled,
        "background_mode_enabled": updated.background_mode_enabled,
        "startup_pinned_urls": updated.startup_pinned_urls,
        "launch_script_found": launch_script.is_some(),
        "registry_backed": registry_backed
    }))
    .into_response()
}

#[cfg(windows)]
const EDGE_POLICIES_REG_KEY: &str = r"HKCU\SOFTWARE\Policies\Microsoft\Edge";
#[cfg(windows)]
const EDGE_SLEEPING_BLOCKED_REG_KEY: &str =
    r"HKCU\SOFTWARE\Policies\Microsoft\Edge\SleepingTabsBlockedForUrls";
#[cfg(windows)]
const WIN_RUN_REG_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const STARTUP_BOOST_VALUE_NAME: &str = "EdgierStartupBoost";

#[cfg(windows)]
fn reg_command(args: &[&str]) -> std::io::Result<std::process::Output> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    std::process::Command::new("reg.exe")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
}

#[cfg(windows)]
fn read_hkcu_background_mode() -> Option<bool> {
    let out = reg_command(&["query", EDGE_POLICIES_REG_KEY, "/v", "BackgroundModeEnabled"]).ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        if line.contains("BackgroundModeEnabled") {
            let trimmed = line.trim().to_ascii_lowercase();
            if trimmed.ends_with("0x1") || trimmed.ends_with(" 1") {
                return Some(true);
            }
            if trimmed.ends_with("0x0") || trimmed.ends_with(" 0") {
                return Some(false);
            }
        }
    }
    None
}

#[cfg(windows)]
fn write_hkcu_background_mode(enabled: bool) -> anyhow::Result<()> {
    let val = if enabled { "1" } else { "0" };
    let out = reg_command(&[
        "add",
        EDGE_POLICIES_REG_KEY,
        "/v",
        "BackgroundModeEnabled",
        "/t",
        "REG_DWORD",
        "/d",
        val,
        "/f",
    ])?;
    if !out.status.success() {
        anyhow::bail!(
            "reg add BackgroundModeEnabled failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

#[cfg(windows)]
fn read_hkcu_startup_boost() -> Option<bool> {
    let out = reg_command(&["query", WIN_RUN_REG_KEY, "/v", STARTUP_BOOST_VALUE_NAME]).ok()?;
    Some(out.status.success())
}

#[cfg(windows)]
fn resolve_pwsh_path() -> String {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    if let Ok(out) = std::process::Command::new("where.exe")
        .arg("pwsh.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        if out.status.success() {
            if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                let t = first.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
        }
    }
    "powershell.exe".to_string()
}

#[cfg(windows)]
fn remove_stock_edge_autolaunch() {
    if let Ok(out) = reg_command(&["query", WIN_RUN_REG_KEY]) {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let trimmed = line.trim_start();
                if let Some(name) = trimmed.split_whitespace().next() {
                    if name.starts_with("MicrosoftEdgeAutoLaunch_") {
                        let _ = reg_command(&["delete", WIN_RUN_REG_KEY, "/v", name, "/f"]);
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
fn write_hkcu_startup_boost(enabled: bool, launch_script: &std::path::Path) -> anyhow::Result<()> {
    if enabled {
        let (launcher_exe, _) = crate::win_taskbar::find_launcher_assets();
        let cmd_str = if let Some(exe) = launcher_exe {
            format!("\"{}\" -StartupBoost", exe.display())
        } else {
            let pwsh = resolve_pwsh_path();
            format!(
                "\"{}\" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{}\" -StartupBoost",
                pwsh,
                launch_script.display()
            )
        };
        let out = reg_command(&[
            "add",
            WIN_RUN_REG_KEY,
            "/v",
            STARTUP_BOOST_VALUE_NAME,
            "/t",
            "REG_SZ",
            "/d",
            &cmd_str,
            "/f",
        ])?;
        if !out.status.success() {
            anyhow::bail!(
                "reg add EdgierStartupBoost failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        remove_stock_edge_autolaunch();
    } else {
        let out = reg_command(&[
            "delete",
            WIN_RUN_REG_KEY,
            "/v",
            STARTUP_BOOST_VALUE_NAME,
            "/f",
        ])?;
        // Exit code 1 can mean value did not exist; check stderr/status cleanly.
        if !out.status.success() {
            let exists = read_hkcu_startup_boost().unwrap_or(false);
            if exists {
                anyhow::bail!(
                    "reg delete EdgierStartupBoost failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                );
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn sync_hkcu_sleeping_tabs_blocked_urls(urls: &[String]) {
    let mut hosts = vec!["meet.google.com".to_string()];
    for raw in urls {
        if let Ok(parsed) = url::Url::parse(raw.trim()) {
            if let Some(h) = parsed.host_str() {
                let clean = h.trim().to_ascii_lowercase();
                if !clean.is_empty() && !hosts.iter().any(|x| x == &clean) {
                    hosts.push(clean);
                }
            }
        }
    }
    let _ = reg_command(&["delete", EDGE_SLEEPING_BLOCKED_REG_KEY, "/f"]);
    for (idx, host) in hosts.iter().enumerate() {
        let name = (idx + 1).to_string();
        let _ = reg_command(&[
            "add",
            EDGE_SLEEPING_BLOCKED_REG_KEY,
            "/v",
            &name,
            "/t",
            "REG_SZ",
            "/d",
            host,
            "/f",
        ]);
    }
}

#[cfg(not(windows))]
fn read_hkcu_background_mode() -> Option<bool> {
    None
}
#[cfg(not(windows))]
fn write_hkcu_background_mode(_enabled: bool) -> anyhow::Result<()> {
    Ok(())
}
#[cfg(not(windows))]
fn read_hkcu_startup_boost() -> Option<bool> {
    None
}
#[cfg(not(windows))]
fn write_hkcu_startup_boost(_enabled: bool, _launch_script: &std::path::Path) -> anyhow::Result<()> {
    Ok(())
}
#[cfg(not(windows))]
fn sync_hkcu_sleeping_tabs_blocked_urls(_urls: &[String]) {}

// --- Agent Optimization Endpoints & MCP Server ---

#[derive(Deserialize)]
struct AgentFetchPayload {
    url: String,
    max_chars: Option<usize>,
}

async fn get_agent_capabilities(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(crate::agent::build_capabilities_manifest(&state))
}

async fn post_agent_fetch(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<AgentFetchPayload>,
) -> Response {
    let max_chars = payload.max_chars.unwrap_or(12_000);
    match crate::agent::fetch_and_distill_url(Arc::clone(&state), &payload.url, max_chars).await {
        Ok(page) => Json(json!({ "ok": true, "page": page })).into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_agent_tabs(State(state): State<Arc<AppState>>) -> Response {
    match state
        .agent
        .dispatch("tabs.list", json!({}), Duration::from_secs(8))
        .await
    {
        Ok(res) => Json(json!({ "ok": res.ok, "data": res.data, "error": res.error })).into_response(),
        Err((status, msg)) => (status, Json(json!({ "ok": false, "error": msg }))).into_response(),
    }
}

async fn post_agent_snapshot(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    match state
        .agent
        .dispatch("tab.snapshot", payload, Duration::from_secs(12))
        .await
    {
        Ok(res) => Json(json!({ "ok": res.ok, "data": res.data, "error": res.error })).into_response(),
        Err((status, msg)) => (status, Json(json!({ "ok": false, "error": msg }))).into_response(),
    }
}

async fn post_agent_act(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    match state
        .agent
        .dispatch("tab.act", payload, Duration::from_secs(12))
        .await
    {
        Ok(res) => Json(json!({ "ok": res.ok, "data": res.data, "error": res.error })).into_response(),
        Err((status, msg)) => (status, Json(json!({ "ok": false, "error": msg }))).into_response(),
    }
}

async fn get_agent_commands_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<StreamQuery>,
) -> Response {
    let authorized = extract_bearer_token(&headers)
        .map(|t| constant_time_eq(t, &state.auth_token))
        .or_else(|| {
            query
                .token
                .as_deref()
                .map(|t| constant_time_eq(t.trim(), &state.auth_token))
        })
        .unwrap_or(false);

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "unauthorized" })),
        )
            .into_response();
    }

    state.agent.touch_heartbeat();
    let ready_payload = json!({ "type": "ready", "protocol": "edgia-agent/v1" }).to_string();
    let initial = tokio_stream::once(Ok::<Event, Infallible>(
        Event::default().data(ready_payload),
    ));
    let rx = state.agent.cmd_tx.subscribe();
    let updates = BroadcastStream::new(rx).filter_map(|res| match res {
        Ok(cmd) => serde_json::to_string(&cmd)
            .ok()
            .map(|data| Ok::<Event, Infallible>(Event::default().data(data))),
        Err(_) => None,
    });
    Sse::new(initial.chain(updates))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ping"))
        .into_response()
}

async fn post_agent_command_result(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(result): Json<crate::agent::AgentCommandResult>,
) -> Response {
    let matched = state.agent.resolve(&id, result);
    if matched {
        Json(json!({ "ok": true, "id": id })).into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "command request not pending" })),
        )
            .into_response()
    }
}

async fn post_agent_mcp(
    State(state): State<Arc<AppState>>,
    Json(req): Json<crate::agent::McpRequest>,
) -> impl IntoResponse {
    Json(crate::agent::handle_mcp_request(state, req).await)
}

async fn get_accounts(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "accounts": state.accounts.list()
    }))
}

async fn get_accounts_whoami(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "account": state.accounts.peek_recent_spawn()
    }))
}

async fn post_accounts_open(
    State(state): State<Arc<AppState>>,
    Json(req): Json<crate::accounts::OpenAccountRequest>,
) -> Response {
    let valid_url = match crate::accounts::validate_open_url(req.url.as_deref()) {
        Ok(u) => u,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": err })),
            )
                .into_response();
        }
    };

    let account = match state.accounts.get_or_create(
        req.account_id.as_deref(),
        req.label.as_deref(),
        req.create_new.unwrap_or(false),
    ) {
        Ok(a) => a,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": err.to_string() })),
            )
                .into_response();
        }
    };

    if let Err(err) = crate::accounts::seed_isolated_profile_preferences(
        &state.paths.profile_dir,
        &account.profile_dir,
        &account.label,
    ) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response();
    }

    state.accounts.record_recent_spawn(&account);

    let skip_spawn = std::env::var("EDGIER_TEST_NO_SPAWN")
        .map(|v| v.trim() == "1")
        .unwrap_or(false);
    if !skip_spawn {
        if let Err(err) = crate::accounts::spawn_isolated_account_window(
            &state.paths.profile_dir,
            &account,
            valid_url.as_deref(),
            req.bounds.as_ref(),
        ) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "error": err.to_string() })),
            )
                .into_response();
        }
    }

    Json(json!({
        "ok": true,
        "account": account
    }))
    .into_response()
}

#[derive(Deserialize)]
struct PatchAccountRequest {
    label: String,
}

async fn patch_account(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<PatchAccountRequest>,
) -> Response {
    match state
        .accounts
        .rename(&state.paths.profile_dir, &id, &req.label)
    {
        Ok(Some(account)) => Json(json!({ "ok": true, "account": account })).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "account not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn delete_account(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    match state.accounts.delete(&id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "account not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

fn collect_filter_list_files(lists_dir: &std::path::Path) -> Vec<serde_json::Value> {
    let mut items: Vec<(String, u64, i64)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(lists_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let is_txt = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("txt"))
                .unwrap_or(false);
            if !is_txt {
                continue;
            }
            let name = match path.file_name().and_then(|n| n.to_str()) {
                Some(n) => n.to_string(),
                None => continue,
            };
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            items.push((name, meta.len(), modified_ms));
        }
    }
    items.sort_by(|a, b| a.0.cmp(&b.0));
    items
        .into_iter()
        .map(|(name, bytes, modified_ms)| {
            json!({
                "name": name,
                "bytes": bytes,
                "modified_ms": modified_ms
            })
        })
        .collect()
}

fn resolve_filter_list_sources() -> Vec<(String, String)> {
    if let Ok(raw) = std::env::var("EDGIER_TEST_LIST_SOURCES") {
        if let Ok(map) = serde_json::from_str::<std::collections::HashMap<String, String>>(&raw) {
            let mut out: Vec<(String, String)> = map
                .into_iter()
                .filter(|(k, v)| {
                    !k.is_empty()
                        && !k.contains('/')
                        && !k.contains('\\')
                        && !k.contains("..")
                        && k.ends_with(".txt")
                        && (v.starts_with("http://") || v.starts_with("https://"))
                })
                .collect();
            out.sort_by(|a, b| a.0.cmp(&b.0));
            return out;
        }
    }
    vec![
        (
            "peter-lowe-hosts.txt".to_string(),
            "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=hosts&showintro=0&mimetype=plaintext".to_string(),
        ),
        (
            "hagezi-light.txt".to_string(),
            "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/light.txt".to_string(),
        ),
        (
            "adguard-dns.txt".to_string(),
            "https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt".to_string(),
        ),
    ]
}

async fn get_filter_lists_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let lists_dir = state.paths.lists_dir();
    let lists = collect_filter_list_files(&lists_dir);
    Json(json!({
        "ok": true,
        "lists": lists
    }))
}

async fn post_filter_lists_update(State(state): State<Arc<AppState>>) -> Response {
    const MAX_LIST_BYTES: usize = 15 * 1024 * 1024;
    let lists_dir = state.paths.lists_dir();
    if let Err(err) = std::fs::create_dir_all(&lists_dir) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response();
    }

    let socks = state
        .config
        .read()
        .expect("config lock poisoned")
        .socks_upstream
        .clone();
    let ctx = crate::media_accel::RequestContextHeaders {
        user_agent: Some("Edgia-Shield/0.1.1".to_string()),
        ..Default::default()
    };

    let sources = resolve_filter_list_sources();
    let mut updated: Vec<serde_json::Value> = Vec::new();
    let mut failed: Vec<serde_json::Value> = Vec::new();

    for (name, url) in sources {
        match crate::proxy::fetch_upstream_simple("GET", &url, None, &ctx, socks.as_deref()).await {
            Ok(resp) => {
                if !(200..300).contains(&resp.status) {
                    failed.push(json!({ "name": name, "error": format!("HTTP {}", resp.status) }));
                    continue;
                }
                if resp.body.is_empty() || resp.body.len() > MAX_LIST_BYTES {
                    failed.push(json!({
                        "name": name,
                        "error": format!("Unexpected payload size ({} bytes)", resp.body.len())
                    }));
                    continue;
                }
                let dest = lists_dir.join(&name);
                match crate::paths::atomic_write(&dest, &resp.body) {
                    Ok(()) => updated.push(json!({ "name": name, "bytes": resp.body.len() })),
                    Err(err) => failed.push(json!({ "name": name, "error": err.to_string() })),
                }
            }
            Err(err) => {
                failed.push(json!({ "name": name, "error": err.to_string() }));
            }
        }
    }

    state.reload_filter();
    if !updated.is_empty() {
        state.push_event(
            "lists_updated",
            "edgia.local",
            format!("Updated {} filter list(s)", updated.len()),
        );
    }

    let lists = collect_filter_list_files(&lists_dir);
    Json(json!({
        "ok": !updated.is_empty() || failed.is_empty(),
        "updated": updated,
        "failed": failed,
        "lists": lists
    }))
    .into_response()
}

#[derive(Deserialize)]
struct InPrivateUnlockBody {
    passphrase: Option<String>,
}

#[derive(Deserialize)]
struct InPrivateSaveBody {
    origin: String,
    cookies: Vec<crate::inprivate_sessions::InPrivateCookie>,
}

#[derive(Deserialize)]
struct InPrivateDeleteBody {
    origin: String,
}

async fn get_inprivate_sessions_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.inprivate_sessions.status())
}

async fn post_inprivate_sessions_unlock(
    State(state): State<Arc<AppState>>,
    body: Option<Json<InPrivateUnlockBody>>,
) -> Response {
    let pass = body.as_ref().and_then(|b| b.passphrase.as_deref());
    match state.inprivate_sessions.unlock(pass) {
        Ok(status) => Json(json!({ "ok": true, "status": status })).into_response(),
        Err(err) => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn post_inprivate_sessions_lock(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.inprivate_sessions.lock();
    Json(json!({ "ok": true, "status": state.inprivate_sessions.status() }))
}

async fn post_inprivate_sessions_save(
    State(state): State<Arc<AppState>>,
    Json(body): Json<InPrivateSaveBody>,
) -> Response {
    match state.inprivate_sessions.save_site(&body.origin, body.cookies) {
        Ok(site) => Json(json!({ "ok": true, "site": site })).into_response(),
        Err(crate::inprivate_sessions::InPrivateSessionError::Locked) => (
            StatusCode::LOCKED,
            Json(json!({ "ok": false, "error": "inprivate session store is locked" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_inprivate_sessions_restore(State(state): State<Arc<AppState>>) -> Response {
    match state.inprivate_sessions.get_all_sessions() {
        Ok(sessions) => Json(json!({ "ok": true, "sessions": sessions })).into_response(),
        Err(crate::inprivate_sessions::InPrivateSessionError::Locked) => (
            StatusCode::LOCKED,
            Json(json!({ "ok": false, "error": "inprivate session store is locked" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn post_inprivate_sessions_delete(
    State(state): State<Arc<AppState>>,
    Json(body): Json<InPrivateDeleteBody>,
) -> Response {
    match state.inprivate_sessions.delete_site(&body.origin) {
        Ok(removed) => Json(json!({ "ok": true, "removed": removed })).into_response(),
        Err(crate::inprivate_sessions::InPrivateSessionError::Locked) => (
            StatusCode::LOCKED,
            Json(json!({ "ok": false, "error": "inprivate session store is locked" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn post_inprivate_sessions_clear(State(state): State<Arc<AppState>>) -> Response {
    match state.inprivate_sessions.clear_all() {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize, Default)]
struct CheckUpdateBody {
    auto_stage: Option<bool>,
}

async fn get_updates_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.updater.status_response())
}

async fn patch_updates_config(
    State(state): State<Arc<AppState>>,
    Json(patch): Json<crate::updater::UpdateConfigPatch>,
) -> Response {
    match state.updater.update_config(patch) {
        Ok(cfg) => Json(json!({
            "ok": true,
            "config": cfg,
            "status": state.updater.status_response()
        }))
        .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn post_updates_check(
    State(state): State<Arc<AppState>>,
    body: Option<Json<CheckUpdateBody>>,
) -> Response {
    let cfg = state.updater.config_snapshot();
    let auto_stage = body
        .and_then(|b| b.0.auto_stage)
        .unwrap_or(cfg.enabled && cfg.mode == crate::updater::UpdateMode::Automatic);
    let socks = state
        .config
        .read()
        .expect("config lock poisoned")
        .socks_upstream
        .clone();
    match state
        .updater
        .check_updates(socks.as_deref(), auto_stage, None)
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({
                "ok": false,
                "error": err.to_string(),
                "status": state.updater.status_response()
            })),
        )
            .into_response(),
    }
}

async fn post_updates_stage(State(state): State<Arc<AppState>>) -> Response {
    let socks = state
        .config
        .read()
        .expect("config lock poisoned")
        .socks_upstream
        .clone();
    match state.updater.stage_update(socks.as_deref()).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({
                "ok": false,
                "error": err.to_string(),
                "status": state.updater.status_response()
            })),
        )
            .into_response(),
    }
}

async fn post_updates_cancel(State(state): State<Arc<AppState>>) -> Response {
    match state.updater.cancel_staged() {
        Ok(()) => Json(state.updater.status_response()).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn post_updates_apply_restart(State(state): State<Arc<AppState>>) -> Response {
    match state.updater.spawn_apply_and_restart() {
        Ok(target_version) => Json(json!({
            "ok": true,
            "restarting": true,
            "target_version": target_version
        }))
        .into_response(),
        Err(err) => (
            StatusCode::PRECONDITION_FAILED,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct NavClassifyRequest {
    source_url: Option<String>,
    target_url: String,
}

const POPUNDER_AD_DOMAINS: &[&str] = &[
    "popads.net",
    "popcash.net",
    "propellerads.com",
    "exoclick.com",
    "juicyads.com",
    "adsterra.com",
    "hilltopads.net",
    "monetag.com",
    "clickadu.com",
    "trafficjunky.net",
    "trafficstars.com",
    "realsrv.com",
    "twinrdsrv.com",
    "onclickalgo.com",
    "pushame.com",
    "highperformanceformat.com",
    "profitablegatecpm.com",
    "doubleclick.net",
    "googlesyndication.com",
    "outbrain.com",
    "taboola.com",
    "mgid.com",
    "revcontent.com",
];

fn is_popunder_bounce_url(parsed: &url::Url) -> bool {
    let path = parsed.path().to_ascii_lowercase();
    let looks_like_bounce_path = [
        "/click", "/pop", "/out", "/go/", "/jump", "/redirect", "/redir", "/track", "/r/",
        "/visit", "/offer", "/promo", "/adclick",
    ]
    .iter()
    .any(|seg| path.contains(seg));
    if !looks_like_bounce_path {
        return false;
    }
    let ad_param_hits = parsed
        .query_pairs()
        .filter(|(k, _)| {
            let kl = k.to_ascii_lowercase();
            matches!(
                kl.as_str(),
                "zoneid"
                    | "clickid"
                    | "click_id"
                    | "subid"
                    | "sub_id"
                    | "banid"
                    | "pubid"
                    | "popunder"
                    | "adurl"
                    | "aff_id"
                    | "affid"
                    | "campaign_id"
                    | "biddid"
                    | "zone"
            )
        })
        .count();
    ad_param_hits >= 2
}

pub(crate) fn classify_nav_destination(
    state: &AppState,
    source_url: Option<&str>,
    target_url: &str,
) -> serde_json::Value {
    let Ok(parsed) = url::Url::parse(target_url.trim()) else {
        return json!({
            "ok": true,
            "verdict": "allow",
            "threat": false,
            "reason_code": "non_http",
            "reason_label": "Non-HTTP URL"
        });
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return json!({
            "ok": true,
            "verdict": "allow",
            "threat": false,
            "reason_code": "non_http",
            "reason_label": "Non-HTTP URL"
        });
    }
    let Some(raw_host) = parsed.host_str() else {
        return json!({
            "ok": true,
            "verdict": "allow",
            "threat": false,
            "reason_code": "clean",
            "reason_label": "Clean destination"
        });
    };
    let host = raw_host.trim().trim_end_matches('.').to_ascii_lowercase();
    let same_origin = source_url
        .and_then(|s| url::Url::parse(s).ok())
        .map(|su| su.origin() == parsed.origin())
        .unwrap_or(false);

    let overrides = state
        .overrides
        .read()
        .expect("overrides lock poisoned")
        .clone();
    if overrides
        .block_forever
        .iter()
        .any(|p| crate::filter::host_matches_pattern(&host, p))
    {
        return json!({
            "ok": true,
            "verdict": "block",
            "threat": true,
            "host": host,
            "reason_code": "blocked_domain",
            "reason_label": "Blocked domain"
        });
    }
    if overrides
        .allow
        .iter()
        .any(|p| crate::filter::host_matches_pattern(&host, p))
        || state.quarantine.is_proceed_once_allowed(&host)
    {
        return json!({
            "ok": true,
            "verdict": "allow",
            "threat": false,
            "host": host,
            "reason_code": "allowlisted",
            "reason_label": "Allowlisted domain"
        });
    }

    if !same_origin {
        if POPUNDER_AD_DOMAINS
            .iter()
            .any(|d| host == *d || host.ends_with(&format!(".{d}")))
        {
            return json!({
                "ok": true,
                "verdict": "block",
                "threat": true,
                "host": host,
                "reason_code": "popunder_network",
                "reason_label": "Suspected popunder / ad network"
            });
        }

        let filter = state.filter_snapshot();
        if let Some((rule, kind)) =
            crate::filter::FilterEngine::is_blocked_host(filter.as_ref(), &host, &overrides)
        {
            let (code, label) = match kind {
                crate::filter::BlockKind::Threat => ("scam_threat_domain", "Suspected scam / threat domain"),
                crate::filter::BlockKind::Ad => ("ad_scam_domain", "Suspected ad / popunder domain"),
                crate::filter::BlockKind::Tracker => ("tracker_redirect", "Suspected ad-tracker redirect"),
            };
            return json!({
                "ok": true,
                "verdict": "block",
                "threat": true,
                "host": host,
                "rule": rule,
                "reason_code": code,
                "reason_label": label
            });
        }

        if is_popunder_bounce_url(&parsed) {
            return json!({
                "ok": true,
                "verdict": "block",
                "threat": true,
                "host": host,
                "reason_code": "popunder_bounce",
                "reason_label": "Suspected ad-redirect bounce"
            });
        }

        if let Some(age_days) = state.quarantine.cached_domain_age_days(&host) {
            if age_days < 14 {
                return json!({
                    "ok": true,
                    "verdict": "block",
                    "threat": true,
                    "host": host,
                    "domain_age_days": age_days,
                    "reason_code": "newly_registered_domain",
                    "reason_label": "Newly registered suspicious domain"
                });
            }
        }
    }

    json!({
        "ok": true,
        "verdict": "allow",
        "threat": false,
        "host": host,
        "reason_code": "clean",
        "reason_label": "Clean destination"
    })
}

async fn post_nav_classify(
    State(state): State<Arc<AppState>>,
    Json(req): Json<NavClassifyRequest>,
) -> impl IntoResponse {
    Json(classify_nav_destination(
        &state,
        req.source_url.as_deref(),
        &req.target_url,
    ))
}

#[cfg(test)]
mod nav_classify_tests {
    use super::*;
    use crate::paths::EdgierPaths;
    use tempfile::TempDir;

    #[test]
    fn nav_classify_blocks_popunder_and_bounce_and_allows_clean_links() {
        let tmp = TempDir::new().unwrap();
        let state = AppState::bootstrap(EdgierPaths::from_root(tmp.path().to_path_buf()), 0, 0).unwrap();

        let pop = classify_nav_destination(
            &state,
            Some("https://stream.example.com/watch"),
            "https://cdn.popads.net/click?zoneid=12",
        );
        assert_eq!(pop["verdict"], "block");
        assert_eq!(pop["threat"], true);

        let bounce = classify_nav_destination(
            &state,
            Some("https://stream.example.com/watch"),
            "https://random-promo.example/out/click?zoneid=99&clickid=abc123",
        );
        assert_eq!(bounce["verdict"], "block");
        assert_eq!(bounce["reason_code"], "popunder_bounce");

        let meet = classify_nav_destination(
            &state,
            Some("https://calendar.google.com/calendar/u/0/r"),
            "https://meet.google.com/abc-defg-hij",
        );
        assert_eq!(meet["verdict"], "allow");
        assert_eq!(meet["threat"], false);
    }
}
