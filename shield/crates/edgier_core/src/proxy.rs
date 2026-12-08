use crate::filter::{is_bypass_host, BlockKind, FilterEngine, FilterVerdict};
use crate::media_accel::{
    detect_drm_in_m3u8, extract_hls_segment_urls, is_hls_playlist, is_hls_segment_url,
    is_media_url, is_video_content_type, parse_content_range, parse_range_header,
    spawn_hls_prefetch, spawn_hls_prefetch_with_delay, spawn_range_prefetch, CachedCorsHeaders,
    RequestContextHeaders, HLS_PREFETCH_AHEAD, PREFETCH_CHUNK_SIZE,
};
use crate::protocol::{resolve_site_level, EdgierConfig, ProxyMode, SiteProtectionLevel};
use crate::quarantine::render_quarantine_html;
use crate::scrub::{decode_body, scrub_html};
use crate::state::AppState;
use bytes::{Bytes, BytesMut};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode, Uri};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Empty, Full};
use hyper::body::{Body, Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::upgrade::Upgraded;
use hyper_util::client::legacy::connect::{Connected, Connection};
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use moka::future::Cache;
use rustls::pki_types::ServerName;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::client::TlsStream;
use tokio_rustls::{TlsAcceptor, TlsConnector};
use tokio_socks::tcp::Socks5Stream;
use url::Url;

type ProxyBody = BoxBody<Bytes, hyper::Error>;

const MAX_HTML_SCRUB_BYTES: u64 = 2 * 1024 * 1024;
const MAX_M3U8_SCAN_BYTES: u64 = 1024 * 1024;

pub struct SimpleUpstreamResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub content_range: Option<String>,
    pub content_encoding: Option<String>,
    pub no_store: bool,
    pub cors: CachedCorsHeaders,
    pub body: Bytes,
}

enum UpstreamStream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for UpstreamStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            UpstreamStream::Plain(s) => Pin::new(s).poll_read(cx, buf),
            UpstreamStream::Tls(s) => Pin::new(s).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for UpstreamStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            UpstreamStream::Plain(s) => Pin::new(s).poll_write(cx, buf),
            UpstreamStream::Tls(s) => Pin::new(s).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            UpstreamStream::Plain(s) => Pin::new(s).poll_flush(cx),
            UpstreamStream::Tls(s) => Pin::new(s).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            UpstreamStream::Plain(s) => Pin::new(s).poll_shutdown(cx),
            UpstreamStream::Tls(s) => Pin::new(s).poll_shutdown(cx),
        }
    }
}

struct PooledIo {
    io: TokioIo<UpstreamStream>,
    is_h2: bool,
}

impl hyper::rt::Read for PooledIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: hyper::rt::ReadBufCursor<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl hyper::rt::Write for PooledIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

impl Connection for PooledIo {
    fn connected(&self) -> Connected {
        if self.is_h2 {
            Connected::new().negotiated_h2()
        } else {
            Connected::new()
        }
    }
}

#[derive(Clone)]
struct DirectEdgierConnector {
    tls_cfg: Arc<rustls::ClientConfig>,
}

impl DirectEdgierConnector {
    fn new() -> anyhow::Result<Self> {
        Ok(Self {
            tls_cfg: build_upstream_tls_config()?,
        })
    }
}

impl tower_service::Service<Uri> for DirectEdgierConnector {
    type Response = PooledIo;
    type Error = anyhow::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, dst: Uri) -> Self::Future {
        let tls_cfg = Arc::clone(&self.tls_cfg);
        Box::pin(async move {
            let scheme = dst.scheme_str().unwrap_or("http");
            let host = dst
                .host()
                .ok_or_else(|| anyhow::anyhow!("missing host in URI"))?
                .to_ascii_lowercase();
            let default_port = if scheme == "https" { 443 } else { 80 };
            let port = dst.port_u16().unwrap_or(default_port);

            let tcp = tokio::time::timeout(
                Duration::from_secs(5),
                connect_upstream_tcp(&host, port, None),
            )
            .await
            .map_err(|_| anyhow::anyhow!("upstream TCP connect timed out for {host}:{port}"))??;
            let (stream, is_h2) = if scheme == "https" {
                let effective_tls = match std::env::var("EDGIER_TEST_UPSTREAM_CA") {
                    Ok(v) if !v.trim().is_empty() => build_upstream_tls_config()?,
                    _ => tls_cfg,
                };
                let connector = TlsConnector::from(effective_tls);
                let server_name = ServerName::try_from(host)?;
                let tls_stream = tokio::time::timeout(
                    Duration::from_secs(6),
                    connector.connect(server_name, tcp),
                )
                .await
                .map_err(|_| anyhow::anyhow!("upstream TLS handshake timed out"))??;
                let h2 = tls_stream.get_ref().1.alpn_protocol() == Some(b"h2");
                (UpstreamStream::Tls(Box::new(tls_stream)), h2)
            } else {
                (UpstreamStream::Plain(tcp), false)
            };
            Ok(PooledIo {
                io: TokioIo::new(stream),
                is_h2,
            })
        })
    }
}

static SHARED_POOL_CLIENT: OnceLock<Client<DirectEdgierConnector, ProxyBody>> = OnceLock::new();
/// Independent TCP connection pool used strictly for tail-latency hedged media GETs
/// so a Wi-Fi packet loss / TCP RTO on the primary socket can never head-of-line-block the hedge.
static HEDGE_POOL_CLIENT: OnceLock<Client<DirectEdgierConnector, ProxyBody>> = OnceLock::new();
static DNS_CACHE: OnceLock<Cache<(String, u16), Vec<SocketAddr>>> = OnceLock::new();

const MEDIA_HEDGE_DELAY_MS: u64 = 650;

fn dns_cache() -> &'static Cache<(String, u16), Vec<SocketAddr>> {
    DNS_CACHE.get_or_init(|| {
        Cache::builder()
            .max_capacity(2048)
            .time_to_live(Duration::from_secs(60))
            .build()
    })
}

fn build_tuned_pool_client(max_idle_per_host: usize) -> anyhow::Result<Client<DirectEdgierConnector, ProxyBody>> {
    let connector = DirectEdgierConnector::new()?;
    // NOTE (Hyper 1.13.0): NEVER combine http2_adaptive_window(true) with static initial window sizes,
    // because calling one after the other silently resets or disables the other. Use explicit large
    // static windows (8 MiB stream / 32 MiB conn / 2 MiB send buffer) for full-speed 4K streaming.
    Ok(Client::builder(TokioExecutor::new())
        .timer(TokioTimer::new())
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(max_idle_per_host)
        .http2_initial_stream_window_size(Some(8 * 1024 * 1024))
        .http2_initial_connection_window_size(Some(32 * 1024 * 1024))
        .http2_max_frame_size(Some(64 * 1024))
        .http2_max_send_buf_size(2 * 1024 * 1024)
        .http2_max_header_list_size(512 * 1024)
        .http2_keep_alive_interval(Some(Duration::from_secs(15)))
        .http2_keep_alive_timeout(Duration::from_secs(10))
        .http2_keep_alive_while_idle(true)
        .build(connector))
}

fn shared_pool_client() -> anyhow::Result<&'static Client<DirectEdgierConnector, ProxyBody>> {
    if let Some(c) = SHARED_POOL_CLIENT.get() {
        return Ok(c);
    }
    let client = build_tuned_pool_client(32)?;
    let _ = SHARED_POOL_CLIENT.set(client);
    Ok(SHARED_POOL_CLIENT.get().expect("client initialized"))
}

fn hedge_pool_client() -> anyhow::Result<&'static Client<DirectEdgierConnector, ProxyBody>> {
    if let Some(c) = HEDGE_POOL_CLIENT.get() {
        return Ok(c);
    }
    let client = build_tuned_pool_client(8)?;
    let _ = HEDGE_POOL_CLIENT.set(client);
    Ok(HEDGE_POOL_CLIENT.get().expect("hedge client initialized"))
}

/// Only hedge bounded idempotent media fetches (HLS playlists/segments, DASH init/chunks,
/// or closed Range requests <= 8 MiB). Never hedge open-ended `Range: bytes=0-` full-file
/// progressive MP4 downloads so connection-limited video CDNs are never hit with duplicate
/// multi-hundred-MB streams that trigger per-IP rate limiting.
fn should_hedge_media_request(
    method: &Method,
    full_url: &str,
    parsed_req_range: Option<(u64, Option<u64>)>,
) -> bool {
    if *method != Method::GET {
        return false;
    }
    if is_hls_playlist(full_url, "") || is_hls_segment_url(full_url) {
        return true;
    }
    if let Some((start, Some(end))) = parsed_req_range {
        return end >= start && (end - start) <= 8 * 1024 * 1024;
    }
    if matches!(parsed_req_range, Some((_, None))) {
        return false;
    }
    let path = Url::parse(full_url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default();
    path.ends_with(".mpd") || path.ends_with(".m4v") || path.ends_with(".m4a")
}

/// Executes an idempotent media GET with tail-latency hedging across an independent TCP socket.
/// On healthy Wi-Fi (< hedge_delay TTFB): 0ms overhead, 0 extra requests.
/// On 5x Wi-Fi jitter / packet-loss TCP RTO blackout (> hedge_delay TTFB): races a fresh socket
/// from HEDGE_POOL_CLIENT and returns whichever delivers headers first.
async fn send_hedged_media_request<F>(
    primary_client: &Client<DirectEdgierConnector, ProxyBody>,
    hedge_client: &Client<DirectEdgierConnector, ProxyBody>,
    primary_req: Request<ProxyBody>,
    build_hedge_req: F,
    hedge_delay: Duration,
) -> Result<Response<Incoming>, hyper_util::client::legacy::Error>
where
    F: Fn() -> Option<Request<ProxyBody>>,
{
    let primary_fut = primary_client.request(primary_req);
    tokio::pin!(primary_fut);

    let hedge_timer = tokio::time::sleep(hedge_delay);
    tokio::pin!(hedge_timer);

    tokio::select! {
        res = &mut primary_fut => {
            match res {
                Ok(resp) => Ok(resp),
                Err(err) if !err.is_connect() => {
                    if let Some(retry_req) = build_hedge_req() {
                        hedge_client.request(retry_req).await
                    } else {
                        Err(err)
                    }
                }
                Err(err) => Err(err),
            }
        }
        _ = &mut hedge_timer => {
            let Some(hedge_req) = build_hedge_req() else {
                return primary_fut.await;
            };
            let hedge_fut = hedge_client.request(hedge_req);
            tokio::pin!(hedge_fut);
            tokio::select! {
                p_res = &mut primary_fut => {
                    match p_res {
                        Ok(resp) => Ok(resp),
                        Err(_) => hedge_fut.await,
                    }
                }
                h_res = &mut hedge_fut => {
                    match h_res {
                        Ok(resp) => Ok(resp),
                        Err(_) => primary_fut.await,
                    }
                }
            }
        }
    }
}

pub fn spawn_preconnect_urls(urls: Vec<String>) -> usize {
    let mut targets: Vec<(String, String, u16)> = Vec::new();
    let mut seen: HashSet<(String, String, u16)> = HashSet::new();
    for raw in urls {
        let Ok(u) = Url::parse(raw.trim()) else {
            continue;
        };
        let scheme = u.scheme().to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            continue;
        }
        let Some(host) = u.host_str().map(|h| h.to_ascii_lowercase()) else {
            continue;
        };
        if matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1") {
            continue;
        }
        let port = u.port_or_known_default().unwrap_or(if scheme == "https" { 443 } else { 80 });
        let key = (scheme, host, port);
        if seen.insert(key.clone()) {
            targets.push(key);
            if targets.len() >= 12 {
                break;
            }
        }
    }
    let count = targets.len();
    for (scheme, host, port) in targets {
        tokio::spawn(async move {
            let default_port = if scheme == "https" { 443 } else { 80 };
            let uri_str = if port == default_port {
                format!("{scheme}://{host}/")
            } else {
                format!("{scheme}://{host}:{port}/")
            };
            let host_hdr = if port == default_port {
                host.clone()
            } else {
                format!("{host}:{port}")
            };
            if let (Ok(uri), Ok(client)) = (uri_str.parse::<Uri>(), shared_pool_client()) {
                if let Ok(req) = Request::builder()
                    .method(Method::HEAD)
                    .uri(uri)
                    .header(http::header::HOST, host_hdr)
                    .header(http::header::USER_AGENT, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/158.0.0.0")
                    .body(empty_body())
                {
                    let _ = tokio::time::timeout(Duration::from_millis(2500), client.request(req)).await;
                }
            }
        });
    }
    count
}

fn empty_body() -> ProxyBody {
    Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed()
}

fn full_body(bytes: impl Into<Bytes>) -> ProxyBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

pub(crate) async fn fetch_url_for_agent(
    raw_url: &str,
    max_bytes: usize,
) -> anyhow::Result<(String, http::StatusCode, http::HeaderMap, Vec<u8>)> {
    let client = shared_pool_client()?;
    let mut current_url = Url::parse(raw_url.trim())?;
    for _hop in 0..5 {
        let scheme = current_url.scheme().to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            anyhow::bail!("unsupported URL scheme: {scheme}");
        }
        let uri: Uri = current_url.as_str().parse()?;
        let req = hyper::Request::builder()
            .method(hyper::Method::GET)
            .uri(uri)
            .header(http::header::USER_AGENT, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) EdgierAgent/1.0")
            .header(http::header::ACCEPT, "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5")
            .header(http::header::ACCEPT_ENCODING, "gzip, deflate, br")
            .body(empty_body())?;

        let resp = tokio::time::timeout(Duration::from_secs(12), client.request(req))
            .await
            .map_err(|_| anyhow::anyhow!("upstream fetch timed out"))??;

        let status = resp.status();
        if status.is_redirection() {
            if let Some(loc) = resp.headers().get(http::header::LOCATION).and_then(|v| v.to_str().ok()) {
                if let Ok(next_url) = current_url.join(loc.trim()) {
                    current_url = next_url;
                    continue;
                }
            }
        }

        let headers = resp.headers().clone();
        let mut body = resp.into_body();
        let mut out = Vec::new();
        while let Some(frame_res) = body.frame().await {
            let frame = frame_res?;
            if let Some(data) = frame.data_ref() {
                if out.len() + data.len() > max_bytes {
                    let take = max_bytes.saturating_sub(out.len());
                    out.extend_from_slice(&data[..take]);
                    break;
                }
                out.extend_from_slice(data);
            }
        }
        return Ok((current_url.to_string(), status, headers, out));
    }
    anyhow::bail!("too many redirects")
}

struct TeeBody {
    rx: tokio::sync::mpsc::Receiver<Result<Frame<Bytes>, hyper::Error>>,
}

impl Body for TeeBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        Pin::new(&mut self.rx).poll_recv(cx)
    }
}

fn tee_and_cache_206_body(
    mut upstream_body: Incoming,
    media_accel: Arc<crate::media_accel::MediaAccelerator>,
    url: String,
    chunk_idx: u64,
    cache_first_chunk_only: bool,
) -> ProxyBody {
    let (tx, rx) = tokio::sync::mpsc::channel(32);
    tokio::spawn(async move {
        let target_len = PREFETCH_CHUNK_SIZE as usize;
        let mut accum = BytesMut::with_capacity(target_len.min(256 * 1024));
        let mut cached = false;
        let mut overflow = false;
        let mut ok = true;
        while let Some(res) = upstream_body.frame().await {
            match res {
                Ok(frame) => {
                    if let Some(data) = frame.data_ref() {
                        if !cached && !overflow {
                            if cache_first_chunk_only {
                                let remaining = target_len.saturating_sub(accum.len());
                                let take = remaining.min(data.len());
                                if take > 0 {
                                    accum.extend_from_slice(&data[..take]);
                                }
                                if accum.len() == target_len {
                                    media_accel.cache_chunk(&url, chunk_idx, accum.split().freeze());
                                    cached = true;
                                }
                            } else if accum.len() + data.len() <= target_len {
                                accum.extend_from_slice(data);
                            } else {
                                overflow = true;
                                accum.clear();
                            }
                        }
                    }
                    if tx.send(Ok(frame)).await.is_err() {
                        ok = false;
                        break;
                    }
                }
                Err(err) => {
                    ok = false;
                    let _ = tx.send(Err(err)).await;
                    break;
                }
            }
        }
        if ok && !cached && !overflow && !accum.is_empty() {
            if cache_first_chunk_only || accum.len() == target_len {
                media_accel.cache_chunk(&url, chunk_idx, accum.freeze());
            }
        }
    });
    TeeBody { rx }.boxed()
}

pub async fn bind_proxy(
    state: Arc<AppState>,
    addr: SocketAddr,
) -> anyhow::Result<(SocketAddr, Pin<Box<dyn Future<Output = ()> + Send>>)> {
    let listener = TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    let fut = Box::pin(async move {
        loop {
            let Ok((stream, _peer)) = listener.accept().await else {
                break;
            };
            let _ = stream.set_nodelay(true);
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<Incoming>| {
                    let st_req = Arc::clone(&st);
                    async move { handle_outer_request(st_req, req).await }
                });
                if let Err(err) = http1::Builder::new()
                    .preserve_header_case(true)
                    .title_case_headers(true)
                    .serve_connection(io, svc)
                    .with_upgrades()
                    .await
                {
                    tracing::debug!("proxy outer connection ended: {err}");
                }
            });
        }
    });
    Ok((local_addr, fut))
}

async fn handle_outer_request(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Result<Response<ProxyBody>, hyper::Error> {
    if req.method() == Method::CONNECT {
        return Ok(handle_connect(state, req).await);
    }

    let uri = req.uri().clone();
    let (host, port) = extract_host_port(&uri, req.headers(), 80);
    if host.is_empty() {
        return Ok(simple_response(
            StatusCode::BAD_REQUEST,
            "text/plain; charset=utf-8",
            "Missing Host in proxy request",
        ));
    }

    let scheme = uri.scheme_str().unwrap_or("http");
    Ok(handle_http_exchange(state, scheme, &host, port, req, None).await)
}

fn is_distinct_media_host(host: &str, referer: Option<&str>) -> bool {
    let Some(raw) = referer else {
        return true;
    };
    let Ok(parsed) = url::Url::parse(raw) else {
        return true;
    };
    let Some(ref_host) = parsed.host_str() else {
        return true;
    };
    !host
        .trim()
        .trim_end_matches('.')
        .eq_ignore_ascii_case(ref_host.trim().trim_end_matches('.'))
}

fn is_clean_static_cdn_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    if matches!(
        h.as_str(),
        "cdn.mos.cms.futurecdn.net"
            | "static.independent.co.uk"
            | "fonts.gstatic.com"
            | "fonts.googleapis.com"
            | "cdnjs.cloudflare.com"
            | "cdn.jsdelivr.net"
            | "unpkg.com"
            | "ajax.googleapis.com"
            | "images.unsplash.com"
            | "i.ytimg.com"
            | "yt3.ggpht.com"
            | "pbs.twimg.com"
            | "abs.twimg.com"
            | "video.twimg.com"
            | "avatars.githubusercontent.com"
            | "media.licdn.com"
            | "static.licdn.com"
            | "assets.skool.com"
            | "assets2.skool.com"
            | "v.redd.it"
    ) {
        return true;
    }
    // Clean video / media / workspace asset CDN suffixes (still checked against blocklist before bypass).
    // Direct TCP tunnel avoids double-TLS overhead and preserves native HTTP/2 range-seek behavior
    // on Google Drive video, YouTube, Loom, Vimeo, Mux, Wistia, Cloudflare Stream, Twitch, X, and Skool embeds.
    const CLEAN_MEDIA_SUFFIXES: &[&str] = &[
        ".googleusercontent.com",
        ".c.drive.google.com",
        ".googlevideo.com",
        ".ytimg.com",
        ".ggpht.com",
        ".vimeocdn.com",
        ".mux.com",
        ".wistia.com",
        ".wistia.net",
        ".b-cdn.net",
        ".fbcdn.net",
        ".cdninstagram.com",
        ".cloudflarestream.com",
        ".videodelivery.net",
        ".ttvnw.net",
        ".live-video.net",
        ".nflxvideo.net",
        ".tiktokcdn.com",
        ".jwpcdn.com",
        ".boltdns.net",
        ".dmcdn.net",
    ];
    CLEAN_MEDIA_SUFFIXES.iter().any(|suf| h.ends_with(suf))
}

fn is_authenticated_or_signed_media(url: &str, ctx: &RequestContextHeaders) -> bool {
    if ctx.cookie.is_some() || ctx.authorization.is_some() {
        return true;
    }
    let lower = url.to_ascii_lowercase();
    for needle in [
        "signature=",
        "x-amz-signature=",
        "x-amz-credential=",
        "key-pair-id=",
        "sig=",
        "policy=",
        "expire=",
        "expires=",
        "token=",
        "authuser=",
        "auth=",
        "hash=",
        "md5=",
        "hmac=",
        "hdnts=",
        "hdnea=",
        "hdntl=",
        "wmsauthsign=",
        "jwt=",
        "validto=",
        "validfrom=",
        "?st=",
        "&st=",
        "?e=",
        "&e=",
        "?exp=",
        "&exp=",
        "/eyj",
        "/sec/",
    ] {
        if lower.contains(needle) {
            return true;
        }
    }
    false
}

async fn handle_connect(state: Arc<AppState>, req: Request<Incoming>) -> Response<ProxyBody> {
    let authority = req
        .uri()
        .authority()
        .map(|a| a.as_str().to_string())
        .or_else(|| {
            req.headers()
                .get(http::header::HOST)
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string)
        });

    let Some(auth) = authority else {
        return simple_response(
            StatusCode::BAD_REQUEST,
            "text/plain; charset=utf-8",
            "CONNECT missing authority",
        );
    };

    let (host, port) = split_host_port(&auth, 443);
    let cfg = Arc::clone(&*state.config.read().expect("config lock poisoned"));
    let static_cdn_fast = (is_clean_static_cdn_host(&host)
        || state.media_accel.is_dynamic_media_bypass(&host))
        && {
            let overrides = state.overrides.read().expect("overrides lock poisoned");
            state.filter_snapshot().is_blocked_host(&host, &overrides).is_none()
        };
    let bypass = is_bypass_host(&host, &cfg.bypass_mitm)
        || resolve_site_level(&host, &cfg.site_profiles) == SiteProtectionLevel::Native
        || static_cdn_fast;

    if bypass {
        let state_clone = Arc::clone(&state);
        let host_clone = host.clone();
        tokio::spawn(async move {
            match hyper::upgrade::on(req).await {
                Ok(upgraded) => {
                    if let Err(err) =
                        tunnel_direct(&state_clone, &cfg, &host_clone, port, upgraded).await
                    {
                        tracing::debug!("bypass tunnel closed ({host_clone}:{port}): {err}");
                    }
                }
                Err(err) => tracing::debug!("CONNECT upgrade error: {err}"),
            }
        });
        return Response::builder()
            .status(StatusCode::OK)
            .body(empty_body())
            .unwrap_or_else(|_| fallback_502());
    }

    if cfg.proxy_mode == ProxyMode::Passthrough {
        let filter = state.filter_snapshot();
        let overrides = Arc::clone(&*state.overrides.read().expect("overrides lock poisoned"));
        let canonical = state.cname.resolve_canonical(&host).await;
        if let Some(canon) = &canonical {
            if filter.is_blocked_host(&host, &overrides).is_none()
                && filter.is_blocked_host(canon, &overrides).is_some()
            {
                state.counters.cnames_uncloaked.fetch_add(1, Ordering::Relaxed);
                state.counters.trackers_blocked.fetch_add(1, Ordering::Relaxed);
                state.counters.blocked_total.fetch_add(1, Ordering::Relaxed);
                state.push_event(
                    "cname_uncloak",
                    &host,
                    format!("Passthrough blocked CNAME -> {canon}"),
                );
                return simple_response(
                    StatusCode::FORBIDDEN,
                    "text/plain",
                    "Blocked by Edgia Shield",
                );
            }
        }
        if let Some((_, kind)) = filter.is_blocked_host(&host, &overrides) {
            record_block_stat(&state, kind, &host, "Passthrough host block");
            return simple_response(
                StatusCode::FORBIDDEN,
                "text/plain",
                "Blocked by Edgia Shield",
            );
        }
        if let Some(hit) = state
            .quarantine
            .check_host(
                &host,
                canonical.as_deref(),
                &cfg,
                &overrides,
                &*filter,
                should_check_nrd(&state, &host, None),
            )
            .await
        {
            state.counters.quarantined_total.fetch_add(1, Ordering::Relaxed);
            state.counters.blocked_total.fetch_add(1, Ordering::Relaxed);
            state.push_event(
                "quarantine",
                &hit.host,
                format!("Passthrough quarantined ({})", hit.reason.as_str()),
            );
            return simple_response(
                StatusCode::FORBIDDEN,
                "text/plain",
                "Quarantined by Edgia Shield",
            );
        }

        let state_clone = Arc::clone(&state);
        let host_clone = host.clone();
        tokio::spawn(async move {
            match hyper::upgrade::on(req).await {
                Ok(upgraded) => {
                    if let Err(err) =
                        tunnel_direct(&state_clone, &cfg, &host_clone, port, upgraded).await
                    {
                        tracing::debug!("passthrough tunnel closed ({host_clone}:{port}): {err}");
                    }
                }
                Err(err) => tracing::debug!("CONNECT upgrade error: {err}"),
            }
        });
        return Response::builder()
            .status(StatusCode::OK)
            .body(empty_body())
            .unwrap_or_else(|_| fallback_502());
    }

    // Scrub mode: MITM TLS with per-host leaf certificate (offload cold mint to blocking pool).
    let server_cfg = if let Some(cached) = state.tls_ca.cached_server_config_for_host(&host) {
        cached
    } else {
        let tls_ca = Arc::clone(&state.tls_ca);
        let host_for_cert = host.clone();
        match tokio::task::spawn_blocking(move || tls_ca.server_config_for_host(&host_for_cert)).await
        {
            Ok(Ok(c)) => c,
            Ok(Err(err)) => {
                tracing::error!("leaf cert error for {host}: {err}");
                return simple_response(
                    StatusCode::BAD_GATEWAY,
                    "text/plain",
                    "Failed to mint leaf certificate",
                );
            }
            Err(err) => {
                tracing::error!("leaf cert task join error for {host}: {err}");
                return simple_response(
                    StatusCode::BAD_GATEWAY,
                    "text/plain",
                    "Failed to mint leaf certificate",
                );
            }
        }
    };

    let state_clone = Arc::clone(&state);
    let host_clone = host.clone();
    tokio::spawn(async move {
        let Ok(upgraded) = hyper::upgrade::on(req).await else {
            return;
        };
        let acceptor = TlsAcceptor::from(server_cfg);
        let Ok(tls_stream) = acceptor.accept(TokioIo::new(upgraded)).await else {
            return;
        };
        let io = TokioIo::new(tls_stream);
        let retire_notify = Arc::new(tokio::sync::Notify::new());
        let retire_for_svc = Arc::clone(&retire_notify);
        let svc = service_fn(move |inner_req: Request<Incoming>| {
            let st_inner = Arc::clone(&state_clone);
            let h = host_clone.clone();
            let retire_req = Arc::clone(&retire_for_svc);
            async move {
                Ok::<_, hyper::Error>(
                    handle_http_exchange(st_inner, "https", &h, port, inner_req, Some(retire_req))
                        .await,
                )
            }
        });
        // CRITICAL (Hyper 1.13.0): Do NOT call .adaptive_window(true) after initial_*_window_size;
        // doing so silently resets BOTH stream and connection windows back to 64 KiB on loopback!
        let mut srv_builder = auto::Builder::new(TokioExecutor::new());
        srv_builder
            .http2()
            .initial_stream_window_size(Some(4 * 1024 * 1024))
            .initial_connection_window_size(Some(16 * 1024 * 1024))
            .max_frame_size(Some(64 * 1024))
            .max_send_buf_size(2 * 1024 * 1024)
            .max_header_list_size(512 * 1024);
        let conn = srv_builder.serve_connection_with_upgrades(io, svc);
        tokio::pin!(conn);
        let mut graceful_sent = false;
        let mut graceful_armed = false;
        let grace_sleep = tokio::time::sleep(Duration::from_secs(86400));
        tokio::pin!(grace_sleep);
        loop {
            tokio::select! {
                res = conn.as_mut() => {
                    if let Err(err) = res {
                        tracing::debug!("MITM inner HTTP connection closed: {err}");
                    }
                    break;
                }
                _ = retire_notify.notified(), if !graceful_armed && !graceful_sent => {
                    // Brief 25ms flush grace lets Hyper finish writing the .m3u8 response
                    // HEADERS+DATA frames before emitting H2 GOAWAY so clients never see a
                    // premature connection drain ahead of the playlist payload.
                    graceful_armed = true;
                    grace_sleep.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(25));
                }
                _ = &mut grace_sleep, if graceful_armed && !graceful_sent => {
                    graceful_sent = true;
                    // Clean H2 GOAWAY / H1 keep-alive close: lets every in-flight response finish
                    // with zero error while forcing the next segment/seek onto a fresh direct tunnel.
                    conn.as_mut().graceful_shutdown();
                }
            }
        }
    });

    Response::builder()
        .status(StatusCode::OK)
        .body(empty_body())
        .unwrap_or_else(|_| fallback_502())
}

async fn tunnel_direct(
    state: &AppState,
    cfg: &EdgierConfig,
    host: &str,
    port: u16,
    upgraded: Upgraded,
) -> anyhow::Result<()> {
    let mut upstream = connect_upstream_tcp(host, port, cfg.socks_upstream.as_deref()).await?;
    let mut client = TokioIo::new(upgraded);
    let _ = tokio::io::copy_bidirectional_with_sizes(&mut client, &mut upstream, 128 * 1024, 128 * 1024).await?;
    let _ = state;
    Ok(())
}

async fn handle_http_exchange(
    state: Arc<AppState>,
    scheme: &str,
    host: &str,
    port: u16,
    mut req: Request<Incoming>,
    _retire_mitm: Option<Arc<tokio::sync::Notify>>,
) -> Response<ProxyBody> {
    let cfg = Arc::clone(&*state.config.read().expect("config lock poisoned"));
    let overrides = Arc::clone(&*state.overrides.read().expect("overrides lock poisoned"));
    let zap_rules = Arc::clone(&*state.zap_rules.read().expect("zap_rules lock poisoned"));
    let is_doc_dest = is_html_document_dest(req.headers());
    let is_ws_upgrade = is_websocket_upgrade(req.method(), req.headers());
    let client_accepts_gzip = req
        .headers()
        .get(http::header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase().contains("gzip"))
        .unwrap_or(false);

    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    let default_port = if scheme == "https" { 443 } else { 80 };
    let mut full_url = if port == default_port {
        format!("{scheme}://{host}{path_and_query}")
    } else {
        format!("{scheme}://{host}:{port}{path_and_query}")
    };

    let page_host = extract_page_host(req.headers());
    let site_level = effective_site_level(host, page_host.as_deref(), &cfg.site_profiles);
    let is_native = site_level == SiteProtectionLevel::Native;
    let bypass = is_bypass_host(host, &cfg.bypass_mitm) || is_native;

    if cfg.proxy_mode == ProxyMode::Scrub
        && !bypass
        && req.method() == Method::GET
        && is_microsoft_edge_ntp_url(host, req.uri().path())
    {
        return Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(http::header::CACHE_CONTROL, "no-store")
            .header("X-Edgier-Ntp", "1")
            .body(full_body(render_edgier_newtab_html()))
            .unwrap_or_else(|_| fallback_502());
    }

    if cfg.proxy_mode == ProxyMode::Scrub && !bypass {
        let filter = state.filter_snapshot();
        // 1. Direct Ad/Tracker check BEFORE any network DoH/RDAP lookup (0.01ms fast-path)
        let direct_verdict = filter.check_url(&full_url, host, &zap_rules, &overrides);
        let is_force_blocked = overrides
            .block_forever
            .iter()
            .any(|p| crate::filter::host_matches_pattern(host, p));
        let same_site = page_host
            .as_deref()
            .map(|p| is_same_site_host(host, p))
            .unwrap_or(false);
        let should_block = match &direct_verdict {
            FilterVerdict::Allow => false,
            FilterVerdict::Block { kind, .. } => {
                if *kind == BlockKind::Threat || is_force_blocked {
                    true
                } else {
                    match site_level {
                        SiteProtectionLevel::Aggressive => true,
                        SiteProtectionLevel::Lighter => !same_site,
                        SiteProtectionLevel::Normal => !same_site && *kind == BlockKind::Ad,
                        SiteProtectionLevel::Native => false,
                    }
                }
            }
        };
        if should_block {
            if let FilterVerdict::Block { rule, kind } = &direct_verdict {
                if *kind != BlockKind::Threat && !is_force_blocked {
                    record_block_stat(&state, *kind, host, &format!("Blocked by rule: {rule}"));
                    return blocked_subresource_or_page(&req, &full_url);
                }
            }
        }

        let mut canonical = None;
        if site_level == SiteProtectionLevel::Aggressive {
            // 2. CNAME uncloaking (instant for apex/local hosts & cached subdomains)
            canonical = state.cname.resolve_canonical(host).await;

            // 3. Quarantine check (NRD check runs on navigations, cached RDAP hits, or test mode)
            let check_nrd = should_check_nrd(&state, host, Some(req.headers()));
            if let Some(hit) = state
                .quarantine
                .check_host(
                    host,
                    canonical.as_deref(),
                    &cfg,
                    &overrides,
                    &*filter,
                    check_nrd,
                )
                .await
            {
                state.counters.quarantined_total.fetch_add(1, Ordering::Relaxed);
                state.counters.blocked_total.fetch_add(1, Ordering::Relaxed);
                state.push_event(
                    "quarantine",
                    &hit.host,
                    format!("Quarantined ({})", hit.reason.as_str()),
                );

                match state.decision_tokens.issue(
                    &hit.host,
                    hit.canonical_host.as_deref(),
                    hit.reason,
                    &full_url,
                    Duration::from_secs(600),
                ) {
                    Ok(token) => {
                        let html = render_quarantine_html(&hit, &full_url, state.api_port, &token);
                        return Response::builder()
                            .status(StatusCode::OK)
                            .header(http::header::CONTENT_TYPE, "text/html; charset=utf-8")
                            .header(http::header::CACHE_CONTROL, "no-store")
                            .body(full_body(html))
                            .unwrap_or_else(|_| fallback_502());
                    }
                    Err(err) => {
                        tracing::error!("failed to issue decision token: {err}");
                        return simple_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "text/plain",
                            "Quarantine token failure",
                        );
                    }
                }
            }
        }

        if should_block {
            if let FilterVerdict::Block { rule, kind } = direct_verdict {
                record_block_stat(&state, kind, host, &format!("Blocked by rule: {rule}"));
                return blocked_subresource_or_page(&req, &full_url);
            }
        }

        if site_level == SiteProtectionLevel::Aggressive {
            // 4. Canonical CNAME Filter check
            if let Some(canon) = &canonical {
                let canon_url = if port == default_port {
                    format!("{scheme}://{canon}{path_and_query}")
                } else {
                    format!("{scheme}://{canon}:{port}{path_and_query}")
                };
                if let FilterVerdict::Block { rule, kind } =
                    filter.check_url(&canon_url, canon, &zap_rules, &overrides)
                {
                    state.counters.cnames_uncloaked.fetch_add(1, Ordering::Relaxed);
                    match kind {
                        BlockKind::Tracker => {
                            state.counters.trackers_blocked.fetch_add(1, Ordering::Relaxed);
                        }
                        BlockKind::Ad | BlockKind::Threat => {
                            state.counters.ads_blocked.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    state.counters.blocked_total.fetch_add(1, Ordering::Relaxed);
                    state.push_event(
                        "cname_uncloak",
                        host,
                        format!("Uncloaked {host} -> {canon} ({rule})"),
                    );
                    return blocked_subresource_or_page(&req, &full_url);
                }
            }

            // 5. Strip tracking query parameters (read navigations / GET / HEAD only; never API mutations, WS, or media URLs)
            if !is_ws_upgrade
                && !is_media_url(&full_url)
                && (req.method() == Method::GET || req.method() == Method::HEAD)
            {
                if let Some((cleaned_url, stripped_count)) = filter.strip_tracking_params(&full_url) {
                    state
                        .counters
                        .params_stripped
                        .fetch_add(stripped_count as u64, Ordering::Relaxed);
                    state.push_event(
                        "param_strip",
                        host,
                        format!("Stripped {stripped_count} tracking param(s)"),
                    );

                    if is_top_level_navigation(req.headers()) {
                        return Response::builder()
                            .status(StatusCode::TEMPORARY_REDIRECT)
                            .header(http::header::LOCATION, cleaned_url)
                            .header(http::header::CACHE_CONTROL, "no-store")
                            .body(empty_body())
                            .unwrap_or_else(|_| fallback_502());
                    } else if let Ok(parsed) = url::Url::parse(&cleaned_url) {
                        let new_pq = match parsed.query() {
                            Some(q) => format!("{}?{q}", parsed.path()),
                            None => parsed.path().to_string(),
                        };
                        if let Ok(new_uri) = new_pq.parse::<Uri>() {
                            *req.uri_mut() = new_uri;
                        }
                        full_url = cleaned_url;
                    }
                }
            }
        }
    }

    if is_ws_upgrade {
        return handle_websocket_upgrade(scheme, host, port, req, &cfg).await;
    }

    let method = req.method().clone();
    let ctx_headers = extract_ctx_headers(req.headers());
    let req_range_hdr = req
        .headers()
        .get(http::header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    let req_if_range_hdr = req
        .headers()
        .get(http::header::IF_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    // 6. Serve warm HLS segment or 4K video Range chunk directly from localhost RAM
    // (including singleflight coalescing onto in-flight prefetchers so foreground playback
    // never fires a duplicate upstream GET on the same H2 socket).
    let meet_qos = state.meet_priority_active.load(Ordering::Relaxed);
    let signed_or_auth_media = is_authenticated_or_signed_media(&full_url, &ctx_headers);
    let parsed_req_range = req_range_hdr.as_deref().and_then(parse_range_header);
    let req_is_open_ended = matches!(parsed_req_range, Some((_, None)));
    if method == Method::GET && !is_native && !signed_or_auth_media {
        if req_range_hdr.is_none() && is_hls_segment_url(&full_url) {
            let maybe_seg = match state.media_accel.try_get_hls_segment(&full_url) {
                Some(s) => Some(s),
                None => {
                    state
                        .media_accel
                        .wait_for_in_flight_hls(&full_url, Duration::from_millis(2500))
                        .await
                }
            };
            if let Some(seg) = maybe_seg {
                if seg.cors.allows_request_origin(ctx_headers.origin.as_deref()) {
                    if !meet_qos {
                        let next_segs = state.media_accel.next_hls_segments(&full_url);
                        if !next_segs.is_empty() {
                            spawn_hls_prefetch(
                                Arc::clone(&state.media_accel),
                                next_segs,
                                ctx_headers.clone(),
                                cfg.socks_upstream.clone(),
                            );
                        }
                    }
                    let len = seg.data.len();
                    let builder = Response::builder()
                        .status(StatusCode::OK)
                        .header(http::header::CONTENT_TYPE, seg.content_type)
                        .header(http::header::CONTENT_LENGTH, len.to_string())
                        .header("X-Edgier-Cache", "HIT");
                    let builder = apply_cached_cors_headers(builder, &seg.cors);
                    return builder.body(full_body(seg.data)).unwrap_or_else(|_| fallback_502());
                }
            }
        }
        if let Some((req_start, req_end)) = parsed_req_range {
            if is_media_url(&full_url) {
                let mut cached_range = state
                    .media_accel
                    .try_serve_cached_range(&full_url, req_start, req_end);
                if cached_range.is_none() && req_end.is_some() {
                    let start_chunk = req_start / PREFETCH_CHUNK_SIZE;
                    if state
                        .media_accel
                        .wait_for_in_flight_chunk(&full_url, start_chunk, Duration::from_millis(2500))
                        .await
                    {
                        cached_range = state
                            .media_accel
                            .try_serve_cached_range(&full_url, req_start, req_end);
                    }
                }
                if let Some((slice, actual_start, actual_end, total, ct, cors)) = cached_range {
                    if cors.allows_request_origin(ctx_headers.origin.as_deref())
                        && cors.matches_if_range(req_if_range_hdr.as_deref())
                    {
                        state
                            .media_accel
                            .note_active_chunk(&full_url, actual_end / PREFETCH_CHUNK_SIZE);
                        if !meet_qos && !req_is_open_ended {
                            spawn_range_prefetch(
                                Arc::clone(&state.media_accel),
                                full_url.clone(),
                                actual_end / PREFETCH_CHUNK_SIZE,
                                total,
                                ctx_headers.clone(),
                                cfg.socks_upstream.clone(),
                            );
                        }
                        let content_range = format!("bytes {actual_start}-{actual_end}/{total}");
                        let builder = Response::builder()
                            .status(StatusCode::PARTIAL_CONTENT)
                            .header(http::header::CONTENT_TYPE, ct)
                            .header(http::header::ACCEPT_RANGES, "bytes")
                            .header(http::header::CONTENT_RANGE, content_range)
                            .header(http::header::CONTENT_LENGTH, slice.len().to_string())
                            .header("X-Edgier-Cache", "HIT");
                        let builder = apply_cached_cors_headers(builder, &cors);
                        return builder.body(full_body(slice)).unwrap_or_else(|_| fallback_502());
                    }
                }
            }
        }
    }

    let _fg_media_guard = if is_media_url(&full_url) {
        Some(state.media_accel.enter_foreground_media())
    } else {
        None
    };

    // 7. Forward upstream (zero-copy request & response streaming, keep-alive pooled)
    let mut forward_pq = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    if forward_pq.is_empty() {
        forward_pq = "/".to_string();
    }

    let mut headers = req.headers().clone();
    strip_hop_by_hop_headers(&mut headers);
    normalize_http1_cookies(&mut headers);

    let keep_raw_encoding =
        (req_range_hdr.is_some() || is_media_url(&full_url)) && !is_hls_playlist(&full_url, "");
    if cfg.proxy_mode == ProxyMode::Scrub && !bypass && !keep_raw_encoding {
        strip_unsupported_encodings(&mut headers);
    }

    let body_stream: ProxyBody = req.into_body().boxed();

    let upstream_resp = if cfg.socks_upstream.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
        if !headers.contains_key(http::header::HOST) {
            let host_val = if port == default_port {
                host.to_string()
            } else {
                format!("{host}:{port}")
            };
            if let Ok(hv) = HeaderValue::from_str(&host_val) {
                headers.insert(http::header::HOST, hv);
            }
        }
        let mut out_req_builder = Request::builder().method(method).uri(&forward_pq);
        for (k, v) in headers.iter() {
            out_req_builder = out_req_builder.header(k, v);
        }
        let Ok(out_req) = out_req_builder.body(body_stream) else {
            return simple_response(StatusCode::INTERNAL_SERVER_ERROR, "text/plain", "Failed building upstream request");
        };
        send_via_socks_direct(scheme, host, port, cfg.socks_upstream.as_deref(), out_req).await
    } else {
        // Hyper sets Host (HTTP/1.1) or :authority (HTTP/2) directly from abs_uri.
        headers.remove(http::header::HOST);
        let Ok(abs_uri) = full_url.parse::<Uri>() else {
            return simple_response(StatusCode::BAD_REQUEST, "text/plain", "Invalid upstream URI");
        };
        let build_pool_req = |body: ProxyBody| -> Option<Request<ProxyBody>> {
            let mut b = Request::builder().method(method.clone()).uri(abs_uri.clone());
            for (k, v) in headers.iter() {
                b = b.header(k, v);
            }
            b.body(body).ok()
        };
        let Some(out_req) = build_pool_req(body_stream) else {
            return simple_response(StatusCode::INTERNAL_SERVER_ERROR, "text/plain", "Failed building upstream request");
        };
        let Ok(client) = shared_pool_client() else {
            return simple_response(StatusCode::INTERNAL_SERVER_ERROR, "text/plain", "Pool init failed");
        };
        let is_idempotent_empty = method == Method::GET || method == Method::HEAD;
        let should_hedge_media = should_hedge_media_request(&method, &full_url, parsed_req_range);
        if should_hedge_media {
            if let Ok(hedge_client) = hedge_pool_client() {
                send_hedged_media_request(
                    client,
                    hedge_client,
                    out_req,
                    || build_pool_req(empty_body()),
                    Duration::from_millis(MEDIA_HEDGE_DELAY_MS),
                )
                .await
                .map_err(|e| {
                    tracing::warn!("hedged media upstream request failed for {full_url}: {e:?}");
                    format!("Upstream request failed: {e}")
                })
            } else {
                client.request(out_req).await.map_err(|e| {
                    tracing::warn!("upstream request failed for {full_url}: {e:?}");
                    format!("Upstream request failed: {e}")
                })
            }
        } else {
            match client.request(out_req).await {
                Ok(resp) => Ok(resp),
                Err(err) if is_idempotent_empty && !err.is_connect() => {
                    tracing::debug!("retrying idempotent upstream request after {err:?} for {full_url}");
                    if let Some(retry_req) = build_pool_req(empty_body()) {
                        client.request(retry_req).await.map_err(|e| {
                            tracing::warn!("upstream request failed on retry for {full_url}: {e:?}");
                            format!("Upstream request failed: {e}")
                        })
                    } else {
                        tracing::warn!("upstream request failed for {full_url}: {err:?}");
                        Err(format!("Upstream request failed: {err}"))
                    }
                }
                Err(err) => {
                    tracing::warn!("upstream request failed for {full_url}: {err:?}");
                    Err(format!("Upstream request failed: {err}"))
                }
            }
        }
    };

    let upstream_resp = match upstream_resp {
        Ok(r) => r,
        Err(err) => return simple_response(StatusCode::BAD_GATEWAY, "text/plain", &err),
    };

    let status = upstream_resp.status();
    let mut resp_headers = upstream_resp.headers().clone();
    strip_hop_by_hop_headers(&mut resp_headers);
    if cfg.proxy_mode == ProxyMode::Scrub && !bypass {
        resp_headers.remove("alt-svc");
    }

    let ct_str = resp_headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let content_len = resp_headers
        .get(http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let content_range_hdr = resp_headers
        .get(http::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    let is_html = ct_str.to_ascii_lowercase().contains("text/html");
    let has_host_script_zap = zap_rules.iter().any(|r| {
        r.enabled
            && r.rule_type == crate::protocol::ZapRuleType::ScriptSig
            && (r.domain.is_empty() || crate::filter::host_matches_pattern(host, &r.domain))
    });
    let is_local_test_host = host == "localhost"
        || host == "127.0.0.1"
        || host.ends_with(".local")
        || host.ends_with(".test");
    // Stream large/chunked live HTML directly to Edge with 0ms added TTFB (keeping original Brotli/gzip)
    // so Edge's HTML preload scanner starts immediately; keep buffered lol_html scrubbing for small docs,
    // test hosts, and hosts with user ScriptSig zap rules.
    let small_enough_for_inline_scrub = is_local_test_host
        || has_host_script_zap
        || content_len.map(|l| l <= 64 * 1024).unwrap_or(false);
    let should_scrub_html = cfg.proxy_mode == ProxyMode::Scrub
        && !bypass
        && site_level == SiteProtectionLevel::Aggressive
        && is_html
        && status == StatusCode::OK
        && is_doc_dest
        && !is_streaming_app_host(host)
        && small_enough_for_inline_scrub
        && content_len.map(|l| l <= MAX_HTML_SCRUB_BYTES).unwrap_or(true);

    if should_scrub_html {
        let raw_bytes = match upstream_resp.into_body().collect().await {
            Ok(b) => b.to_bytes(),
            Err(err) => {
                return simple_response(
                    StatusCode::BAD_GATEWAY,
                    "text/plain",
                    &format!("Failed reading HTML body: {err}"),
                );
            }
        };
        let enc = resp_headers
            .get(http::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);

        let filter_arc = state.filter_snapshot();
        let zap_arc = Arc::clone(&zap_rules);
        let overrides_arc = Arc::clone(&overrides);
        let full_url_owned = full_url.clone();
        let host_owned = host.to_string();
        let raw_for_task = raw_bytes.clone();

        let scrub_res = tokio::task::spawn_blocking(move || {
            decode_body(&raw_for_task, enc.as_deref()).map(|decoded| {
                let (scrubbed, st) = scrub_html(
                    &decoded,
                    &full_url_owned,
                    &host_owned,
                    &*filter_arc,
                    &zap_arc,
                    &overrides_arc,
                );
                let did_modify = st.shadow_scripts_stripped > 0
                    || st.ads_blocked > 0
                    || st.trackers_blocked > 0
                    || st.inline_scrubbed;
                if !did_modify {
                    return (None, st, None);
                }
                if client_accepts_gzip && scrubbed.len() >= 1024 {
                    if let Some(gz) = crate::scrub::encode_gzip_fast(&scrubbed) {
                        if gz.len() < scrubbed.len() {
                            return (Some(gz), st, Some("gzip"));
                        }
                    }
                }
                (Some(scrubbed), st, None)
            })
        })
        .await;

        let final_bytes = match scrub_res {
            Ok(Ok((Some(out_bytes), st, out_enc))) => {
                if st.shadow_scripts_stripped > 0
                    || st.ads_blocked > 0
                    || st.trackers_blocked > 0
                {
                    state
                        .counters
                        .shadow_scripts_stripped
                        .fetch_add(st.shadow_scripts_stripped, Ordering::Relaxed);
                    state
                        .counters
                        .ads_blocked
                        .fetch_add(st.ads_blocked, Ordering::Relaxed);
                    state
                        .counters
                        .trackers_blocked
                        .fetch_add(st.trackers_blocked, Ordering::Relaxed);
                    state
                        .counters
                        .blocked_total
                        .fetch_add(st.ads_blocked + st.trackers_blocked, Ordering::Relaxed);
                    state
                        .counters
                        .bytes_saved
                        .fetch_add(st.bytes_saved, Ordering::Relaxed);
                    state.push_event(
                        "html_scrub",
                        host,
                        format!(
                            "Stripped {} script(s), {} pixel(s), saved {}B",
                            st.shadow_scripts_stripped, st.trackers_blocked, st.bytes_saved
                        ),
                    );
                }
                crate::scrub::update_scrubbed_headers_with_encoding(
                    &mut resp_headers,
                    out_bytes.len(),
                    st.inline_scrubbed,
                    out_enc,
                );
                Bytes::from(out_bytes)
            }
            // Nothing modified or decode error: preserve original compressed upstream bytes & headers intact!
            _ => raw_bytes,
        };

        let mut builder = Response::builder().status(status);
        for (k, v) in resp_headers.iter() {
            builder = builder.header(k, v);
        }
        return builder.body(full_body(final_bytes)).unwrap_or_else(|_| fallback_502());
    }

    // Small HLS playlist inspection (DRM check + lookahead segment prefetch + Media catalog)
    if !is_native
        && is_hls_playlist(&full_url, &ct_str)
        && status == StatusCode::OK
        && content_len.map(|l| l <= MAX_M3U8_SCAN_BYTES).unwrap_or(true)
    {
        let raw_bytes = match upstream_resp.into_body().collect().await {
            Ok(b) => b.to_bytes(),
            Err(err) => {
                return simple_response(
                    StatusCode::BAD_GATEWAY,
                    "text/plain",
                    &format!("Failed reading HLS playlist: {err}"),
                );
            }
        };
        let enc = resp_headers
            .get(http::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);
        let decoded = decode_body(&raw_bytes, enc.as_deref()).unwrap_or_else(|_| raw_bytes.to_vec());
        let text = String::from_utf8_lossy(&decoded);
        let drm = detect_drm_in_m3u8(&text);
        let ct_recorded = if ct_str.is_empty() {
            "application/vnd.apple.mpegurl".to_string()
        } else {
            ct_str.clone()
        };
        state.media_dl.record_detected(
            &full_url,
            host,
            &ct_recorded,
            Some(raw_bytes.len() as u64),
            drm,
            ctx_headers.clone(),
        );
        let promoted_hls_cdn = !is_local_test_host
            && !drm
            && is_distinct_media_host(host, ctx_headers.referer.as_deref());
        let resp_no_store = resp_headers
            .get(http::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .map(|cc| {
                let low = cc.to_ascii_lowercase();
                low.contains("no-store") || low.contains("private")
            })
            .unwrap_or(false);
        if promoted_hls_cdn {
            // Promote dedicated external HLS media CDN hosts to direct passthrough for all
            // subsequent connections, WITHOUT sending GOAWAY on the already-warm master.m3u8
            // HTTP/2 socket (so media.m3u8 and seg_0.ts never pay a second 500ms+ cold TCP+TLS
            // handshake to high-RTT overseas CDNs before the first frame paints).
            state.media_accel.mark_dynamic_media_bypass(host);
        }
        if !drm && !promoted_hls_cdn && !resp_no_store {
            // Move playlist segment parsing & lookahead scheduling off the HTTP response critical path
            // so the player receives the .m3u8 manifest with 0ms added latency and starts seg0 immediately.
            // Prefetch yields while foreground seg0 downloads, then warms seg1+ into RAM for 1ms delivery.
            if !signed_or_auth_media {
                let text_owned = text.into_owned();
                let url_owned = full_url.clone();
                let accel_bg = Arc::clone(&state.media_accel);
                let socks_bg = cfg.socks_upstream.clone();
                tokio::spawn(async move {
                    let all_segs = extract_hls_segment_urls(&url_owned, &text_owned, 2000);
                    if !all_segs.is_empty() {
                        accel_bg.record_hls_playlist_order(&all_segs);
                        if !meet_qos {
                            let initial_segs: Vec<String> = all_segs
                                .into_iter()
                                .skip(1)
                                .take(HLS_PREFETCH_AHEAD.min(2))
                                .collect();
                            if !initial_segs.is_empty() {
                                spawn_hls_prefetch_with_delay(
                                    accel_bg,
                                    initial_segs,
                                    ctx_headers,
                                    socks_bg,
                                    150,
                                );
                            }
                        }
                    }
                });
            }
        }
        let mut builder = Response::builder().status(status);
        for (k, v) in resp_headers.iter() {
            builder = builder.header(k, v);
        }
        return builder.body(full_body(raw_bytes)).unwrap_or_else(|_| fallback_502());
    }

    // Non-HTML streaming response: sniff non-DRM video & trigger 4K Range prefetch if 206
    if !is_native
        && (status == StatusCode::OK || status == StatusCode::PARTIAL_CONTENT)
        && (is_video_content_type(&ct_str) || is_media_url(&full_url))
    {
        let parsed_cr = content_range_hdr.as_deref().and_then(parse_content_range);
        let total_bytes = parsed_cr.map(|(_, _, t)| t).or(content_len);
        // Dynamic Clean-Media Auto-Bypass (hardware-agnostic & generalizable to EVERY video CDN):
        // Once any distinct non-blocklisted external host serves a clean video stream (>= 1 MiB)
        // or HLS media segment (>= 64 KiB), promote that host in RAM-only cache and gracefully
        // retire this MITM socket (H2 GOAWAY / H1 close) so even the current video's next segment
        // or seek switches immediately to 128 KiB direct passthrough (never persisted to disk).
        let is_promotable_video = is_video_content_type(&ct_str)
            && total_bytes.map(|b| b >= 1024 * 1024).unwrap_or(false);
        let is_promotable_hls_seg = is_hls_segment_url(&full_url)
            && total_bytes.map(|b| b >= 64 * 1024).unwrap_or(false);
        if !is_local_test_host
            && is_distinct_media_host(host, ctx_headers.referer.as_deref())
            && (is_promotable_video || is_promotable_hls_seg)
        {
            // Promote clean external media CDN hosts for all future connections WITHOUT sending
            // a mid-stream GOAWAY on the active playing video's already-warm HTTP/2 socket.
            state.media_accel.mark_dynamic_media_bypass(host);
        }
        // Never spam global media_dl catalog with individual .ts/.m4s segments (only real video files/manifests).
        if !is_hls_segment_url(&full_url) {
            state.media_dl.record_detected(
                &full_url,
                host,
                &ct_str,
                total_bytes,
                false,
                ctx_headers.clone(),
            );
        }

        if status == StatusCode::OK
            && req_range_hdr.is_none()
            && is_hls_segment_url(&full_url)
            && !meet_qos
            && !signed_or_auth_media
        {
            let next_segs = state.media_accel.next_hls_segments(&full_url);
            if !next_segs.is_empty() {
                spawn_hls_prefetch(
                    Arc::clone(&state.media_accel),
                    next_segs,
                    ctx_headers.clone(),
                    cfg.socks_upstream.clone(),
                );
            }
        }

        if status == StatusCode::PARTIAL_CONTENT {
            let resp_no_store = resp_headers
                .get(http::header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok())
                .map(|cc| {
                    let low = cc.to_ascii_lowercase();
                    low.contains("no-store") || low.contains("private")
                })
                .unwrap_or(false);
            if let Some((start, end, total)) = parsed_cr {
                if total >= PREFETCH_CHUNK_SIZE && !resp_no_store && !signed_or_auth_media {
                    let cors = extract_cors_headers(&resp_headers);
                    state
                        .media_accel
                        .record_meta_with_cors(&full_url, total, &ct_str, cors);
                    state
                        .media_accel
                        .note_active_chunk(&full_url, start / PREFETCH_CHUNK_SIZE);
                    // Only launch parallel lookahead prefetch for closed-range players; on open-ended
                    // `Range: bytes=X-` streams Chromium is ALREADY downloading continuously on this socket,
                    // so spawning background Range fetches would double bandwidth on the same H2 socket!
                    if !meet_qos && !req_is_open_ended {
                        spawn_range_prefetch(
                            Arc::clone(&state.media_accel),
                            full_url.clone(),
                            start / PREFETCH_CHUNK_SIZE,
                            total,
                            ctx_headers,
                            cfg.socks_upstream.clone(),
                        );
                    }
                    // Only tee exact 4 MiB closed chunks; NEVER wrap huge open-ended progressive MP4s
                    // (e.g. 200-800 MB `Range: bytes=0-`) in an extra Tokio channel task — let them
                    // stream 100% zero-copy straight from upstream to Edge just like Native Edge!
                    let exact_chunk = start % PREFETCH_CHUNK_SIZE == 0
                        && end >= start
                        && (end - start + 1) == PREFETCH_CHUNK_SIZE
                        && !req_is_open_ended;
                    if exact_chunk {
                        let teed_body = tee_and_cache_206_body(
                            upstream_resp.into_body(),
                            Arc::clone(&state.media_accel),
                            full_url.clone(),
                            start / PREFETCH_CHUNK_SIZE,
                            false,
                        );
                        let mut builder = Response::builder().status(status);
                        for (k, v) in resp_headers.iter() {
                            builder = builder.header(k, v);
                        }
                        return builder.body(teed_body).unwrap_or_else(|_| fallback_502());
                    }
                }
            }
        }
    }

    // ZERO-COPY STREAMING: forward upstream response body directly without collecting!
    let mut builder = Response::builder().status(status);
    for (k, v) in resp_headers.iter() {
        builder = builder.header(k, v);
    }
    builder.body(upstream_resp.into_body().boxed()).unwrap_or_else(|_| fallback_502())
}

async fn send_via_socks_direct(
    scheme: &str,
    host: &str,
    port: u16,
    socks_upstream: Option<&str>,
    req: Request<ProxyBody>,
) -> Result<Response<Incoming>, String> {
    let tcp = connect_upstream_tcp(host, port, socks_upstream)
        .await
        .map_err(|e| format!("Upstream connect failed for {host}:{port}: {e}"))?;
    if scheme == "https" {
        let tls_cfg = build_upstream_tls_config()
            .map_err(|e| format!("Upstream TLS config failed: {e}"))?;
        let connector = TlsConnector::from(tls_cfg);
        let server_name =
            ServerName::try_from(host.to_string()).map_err(|_| "Invalid upstream host".to_string())?;
        let tls_stream = connector
            .connect(server_name, tcp)
            .await
            .map_err(|e| format!("Upstream TLS handshake failed for {host}:{port}: {e}"))?;
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tls_stream))
            .await
            .map_err(|_| "Upstream HTTP1 handshake failed".to_string())?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        sender
            .send_request(req)
            .await
            .map_err(|e| format!("Upstream request failed: {e}"))
    } else {
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tcp))
            .await
            .map_err(|_| "Upstream HTTP1 handshake failed".to_string())?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        sender
            .send_request(req)
            .await
            .map_err(|e| format!("Upstream request failed: {e}"))
    }
}

/// Shared pooled HTTP/HTTPS fetcher used by 4K Range prefetcher & 6x media downloader.
pub async fn fetch_upstream_simple(
    method_str: &str,
    raw_url: &str,
    range_hdr: Option<&str>,
    ctx_headers: &RequestContextHeaders,
    socks_upstream: Option<&str>,
) -> anyhow::Result<SimpleUpstreamResponse> {
    fetch_upstream_simple_capped(
        method_str,
        raw_url,
        range_hdr,
        ctx_headers,
        socks_upstream,
        64 * 1024 * 1024,
    )
    .await
}

/// Byte-capped variant used by background media prefetchers to prevent unbounded RAM allocation.
pub async fn fetch_upstream_simple_capped(
    method_str: &str,
    raw_url: &str,
    range_hdr: Option<&str>,
    ctx_headers: &RequestContextHeaders,
    socks_upstream: Option<&str>,
    max_bytes: usize,
) -> anyhow::Result<SimpleUpstreamResponse> {
    let mut cur_url = raw_url.to_string();
    for _hop in 0..=5 {
        let parsed = Url::parse(&cur_url)?;
        let scheme = parsed.scheme();
        let host = parsed
            .host_str()
            .ok_or_else(|| anyhow::anyhow!("missing host in {cur_url}"))?
            .to_string();
        let default_port = if scheme == "https" { 443 } else { 80 };
        let port = parsed.port().unwrap_or(default_port);

        let method = Method::from_bytes(method_str.as_bytes())?;
        let build_req = || -> anyhow::Result<http::request::Builder> {
            let mut builder = Request::builder()
                .method(method.clone())
                .header(http::header::ACCEPT_ENCODING, "identity");
            if let Some(ref ua) = ctx_headers.user_agent {
                if let Ok(hv) = HeaderValue::from_str(ua) {
                    builder = builder.header(http::header::USER_AGENT, hv);
                }
            }
            if let Some(ref rf) = ctx_headers.referer {
                if let Ok(hv) = HeaderValue::from_str(rf) {
                    builder = builder.header(http::header::REFERER, hv);
                }
            }
            if let Some(ref ck) = ctx_headers.cookie {
                if let Ok(hv) = HeaderValue::from_str(ck) {
                    builder = builder.header(http::header::COOKIE, hv);
                }
            }
            if let Some(ref orig) = ctx_headers.origin {
                if let Ok(hv) = HeaderValue::from_str(orig) {
                    builder = builder.header(http::header::ORIGIN, hv);
                }
            }
            if let Some(ref auth) = ctx_headers.authorization {
                if let Ok(hv) = HeaderValue::from_str(auth) {
                    builder = builder.header(http::header::AUTHORIZATION, hv);
                }
            }
            if let Some(r) = range_hdr {
                builder = builder.header(http::header::RANGE, HeaderValue::from_str(r)?);
            }
            Ok(builder)
        };

        let resp = if socks_upstream.map(|s| !s.trim().is_empty()).unwrap_or(false) {
            let pq = match parsed.query() {
                Some(q) => format!("{}?{q}", parsed.path()),
                None => parsed.path().to_string(),
            };
            let host_hdr = if port == default_port {
                host.clone()
            } else {
                format!("{host}:{port}")
            };
            let req = build_req()?
                .uri(pq)
                .header(http::header::HOST, host_hdr)
                .body(empty_body())?;
            send_via_socks_direct(scheme, &host, port, socks_upstream, req)
                .await
                .map_err(|e| anyhow::anyhow!(e))?
        } else {
            let uri: Uri = cur_url.parse()?;
            let req = build_req()?.uri(uri.clone()).body(empty_body())?;
            let client = shared_pool_client()?;
            if method == Method::GET {
                if let Ok(hedge_client) = hedge_pool_client() {
                    send_hedged_media_request(
                        client,
                        hedge_client,
                        req,
                        || build_req().ok().and_then(|b| b.uri(uri.clone()).body(empty_body()).ok()),
                        Duration::from_millis(MEDIA_HEDGE_DELAY_MS),
                    )
                    .await?
                } else {
                    client.request(req).await?
                }
            } else {
                match client.request(req).await {
                    Ok(r) => r,
                    Err(err) if !err.is_connect() => {
                        let retry_req = build_req()?.uri(uri).body(empty_body())?;
                        client.request(retry_req).await?
                    }
                    Err(err) => return Err(err.into()),
                }
            }
        };

        let status = resp.status();
        if status.is_redirection() {
            if let Some(loc) = resp
                .headers()
                .get(http::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            {
                cur_url = parsed.join(loc)?.to_string();
                continue;
            }
        }

        let cors = extract_cors_headers(resp.headers());
        let content_type = resp
            .headers()
            .get(http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);
        let content_range = resp
            .headers()
            .get(http::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);
        let content_encoding = resp
            .headers()
            .get(http::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);
        let no_store = resp
            .headers()
            .get(http::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .map(|cc| {
                let low = cc.to_ascii_lowercase();
                low.contains("no-store") || low.contains("private")
            })
            .unwrap_or(false);
        if let Some(cl) = resp
            .headers()
            .get(http::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<usize>().ok())
        {
            if cl > max_bytes {
                anyhow::bail!("upstream body ({cl} bytes) exceeds cap ({max_bytes} bytes)");
            }
        }
        let mut body_stream = resp.into_body();
        let mut accum = BytesMut::new();
        while let Some(frame_res) = body_stream.frame().await {
            let frame = frame_res?;
            if let Some(data) = frame.data_ref() {
                if accum.len().saturating_add(data.len()) > max_bytes {
                    anyhow::bail!("upstream streaming body exceeded cap ({max_bytes} bytes)");
                }
                accum.extend_from_slice(data);
            }
        }

        return Ok(SimpleUpstreamResponse {
            status: status.as_u16(),
            content_type,
            content_range,
            content_encoding,
            no_store,
            cors,
            body: accum.freeze(),
        });
    }
    anyhow::bail!("Too many redirects for {raw_url}")
}

fn header_str(headers: &HeaderMap, name: &HeaderName) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string)
}

fn extract_cors_headers(headers: &HeaderMap) -> CachedCorsHeaders {
    CachedCorsHeaders {
        allow_origin: header_str(headers, &http::header::ACCESS_CONTROL_ALLOW_ORIGIN),
        allow_credentials: header_str(headers, &http::header::ACCESS_CONTROL_ALLOW_CREDENTIALS),
        expose_headers: header_str(headers, &http::header::ACCESS_CONTROL_EXPOSE_HEADERS),
        vary: header_str(headers, &http::header::VARY),
        etag: header_str(headers, &http::header::ETAG),
        last_modified: header_str(headers, &http::header::LAST_MODIFIED),
    }
}

fn apply_cached_cors_headers(
    mut builder: http::response::Builder,
    cors: &CachedCorsHeaders,
) -> http::response::Builder {
    let pairs: [(HeaderName, &Option<String>); 6] = [
        (http::header::ACCESS_CONTROL_ALLOW_ORIGIN, &cors.allow_origin),
        (http::header::ACCESS_CONTROL_ALLOW_CREDENTIALS, &cors.allow_credentials),
        (http::header::ACCESS_CONTROL_EXPOSE_HEADERS, &cors.expose_headers),
        (http::header::VARY, &cors.vary),
        (http::header::ETAG, &cors.etag),
        (http::header::LAST_MODIFIED, &cors.last_modified),
    ];
    for (name, val_opt) in pairs {
        if let Some(val) = val_opt {
            if let Ok(hv) = HeaderValue::from_str(val) {
                builder = builder.header(name, hv);
            }
        }
    }
    builder
}

fn extract_ctx_headers(headers: &HeaderMap) -> RequestContextHeaders {
    RequestContextHeaders {
        user_agent: headers
            .get(http::header::USER_AGENT)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string),
        referer: headers
            .get(http::header::REFERER)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string),
        cookie: join_cookie_headers(headers)
            .and_then(|v| v.to_str().ok().map(ToString::to_string)),
        origin: headers
            .get(http::header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string),
        authorization: headers
            .get(http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string),
    }
}

fn record_block_stat(state: &AppState, kind: BlockKind, host: &str, detail: &str) {
    state.counters.blocked_total.fetch_add(1, Ordering::Relaxed);
    let event_kind = match kind {
        BlockKind::Ad => {
            state.counters.ads_blocked.fetch_add(1, Ordering::Relaxed);
            "ad_block"
        }
        BlockKind::Tracker => {
            state.counters.trackers_blocked.fetch_add(1, Ordering::Relaxed);
            "tracker_block"
        }
        BlockKind::Threat => {
            state.counters.ads_blocked.fetch_add(1, Ordering::Relaxed);
            "threat_block"
        }
    };
    state.push_event(event_kind, host, detail);
}

fn blocked_response_for_dest(dest: &str, full_url: &str) -> Response<ProxyBody> {
    let lower = full_url.to_ascii_lowercase();
    let dest_lower = dest.to_ascii_lowercase();
    let is_pixel_or_img = dest_lower == "image"
        || lower.contains("/pixel")
        || lower.ends_with(".gif")
        || lower.ends_with(".png")
        || lower.ends_with(".jpg");
    if is_pixel_or_img {
        Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(http::header::CACHE_CONTROL, "no-store")
            .body(empty_body())
            .unwrap_or_else(|_| fallback_502())
    } else if dest_lower == "iframe" {
        // Return a clean empty HTML document for blocked third-party ad iframes instead of 403
        // so ad-network retry loops never spam 403 console storms or error frames during playback.
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(http::header::CACHE_CONTROL, "no-store")
            .body(empty_body())
            .unwrap_or_else(|_| fallback_502())
    } else {
        simple_response(
            StatusCode::FORBIDDEN,
            "text/plain; charset=utf-8",
            "Blocked by Edgia Shield",
        )
    }
}

fn blocked_subresource_or_page(req: &Request<Incoming>, full_url: &str) -> Response<ProxyBody> {
    let dest = req
        .headers()
        .get("sec-fetch-dest")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    blocked_response_for_dest(dest, full_url)
}

fn should_check_nrd(state: &AppState, host: &str, headers: Option<&HeaderMap>) -> bool {
    // Only run NRD quarantine checks on top-level document navigations (never on video chunks/subresources)
    // unless test harnesses explicitly inject RDAP/NRD env vars.
    if let Some(hdrs) = headers {
        if is_top_level_navigation(hdrs) {
            return true;
        }
        return std::env::var("EDGIER_RDAP_BASE_URL")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
            || std::env::var("EDGIER_TEST_NRD_HOSTS")
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
    }
    if state.quarantine.has_cached_rdap(host) {
        return true;
    }
    std::env::var("EDGIER_RDAP_BASE_URL")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
        || std::env::var("EDGIER_TEST_NRD_HOSTS")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
}

fn is_top_level_navigation(headers: &HeaderMap) -> bool {
    if let Some(mode) = headers.get("sec-fetch-mode").and_then(|v| v.to_str().ok()) {
        if mode.eq_ignore_ascii_case("navigate") {
            return true;
        }
    }
    if let Some(dest) = headers.get("sec-fetch-dest").and_then(|v| v.to_str().ok()) {
        if dest.eq_ignore_ascii_case("document") {
            return true;
        }
    }
    headers
        .get(http::header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase().contains("text/html"))
        .unwrap_or(false)
}

fn join_cookie_headers(headers: &HeaderMap) -> Option<HeaderValue> {
    let mut combined: Vec<u8> = Vec::new();
    for val in headers.get_all(http::header::COOKIE) {
        let trimmed = val.as_bytes().trim_ascii();
        if trimmed.is_empty() {
            continue;
        }
        if !combined.is_empty() {
            combined.extend_from_slice(b"; ");
        }
        combined.extend_from_slice(trimmed);
    }
    if combined.is_empty() {
        None
    } else {
        HeaderValue::from_bytes(&combined).ok()
    }
}

fn normalize_http1_cookies(headers: &mut HeaderMap) {
    if headers.get_all(http::header::COOKIE).iter().count() > 1 {
        if let Some(joined) = join_cookie_headers(headers) {
            headers.insert(http::header::COOKIE, joined);
        }
    }
}

fn strip_unsupported_encodings(headers: &mut HeaderMap) {
    let Some(raw_str) = headers
        .get(http::header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
    else {
        return;
    };
    let filtered: Vec<&str> = raw_str
        .split(',')
        .map(str::trim)
        .filter(|tok| {
            let name = tok.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
            !name.is_empty() && name != "zstd" && name != "dcb" && name != "dcz"
        })
        .collect();
    if filtered.is_empty() {
        headers.remove(http::header::ACCEPT_ENCODING);
    } else if let Ok(hv) = HeaderValue::from_str(&filtered.join(", ")) {
        headers.insert(http::header::ACCEPT_ENCODING, hv);
    }
}

fn strip_hop_by_hop_headers(headers: &mut HeaderMap) {
    for name in [
        "proxy-connection",
        "proxy-authenticate",
        "proxy-authorization",
        "connection",
        "keep-alive",
        "transfer-encoding",
        "te",
        "trailers",
        "upgrade",
    ] {
        if let Ok(hn) = HeaderName::from_bytes(name.as_bytes()) {
            headers.remove(hn);
        }
    }
}

fn header_contains_token_ascii(headers: &HeaderMap, name: HeaderName, token: &str) -> bool {
    headers.get_all(name).iter().any(|val| {
        val.to_str()
            .ok()
            .map(|s| s.split(',').any(|part| part.trim().eq_ignore_ascii_case(token)))
            .unwrap_or(false)
    })
}

/// Returns true for HTTP/1.1 WebSocket upgrade requests (`GET` + `Upgrade: websocket`).
fn is_websocket_upgrade(method: &Method, headers: &HeaderMap) -> bool {
    method == Method::GET
        && header_contains_token_ascii(headers, http::header::UPGRADE, "websocket")
        && (header_contains_token_ascii(headers, http::header::CONNECTION, "upgrade")
            || headers.contains_key("sec-websocket-key"))
}

/// Strips proxy hop-by-hop headers while preserving `Connection`, `Upgrade`, and `Sec-WebSocket-*`.
fn strip_ws_proxy_headers(headers: &mut HeaderMap) {
    for name in [
        "proxy-connection",
        "proxy-authenticate",
        "proxy-authorization",
        "keep-alive",
        "transfer-encoding",
        "te",
        "trailers",
    ] {
        if let Ok(hn) = HeaderName::from_bytes(name.as_bytes()) {
            headers.remove(hn);
        }
    }
}

/// Relays an RFC 6455 WebSocket upgrade over dedicated upstream HTTP/1.1 + bidirectional tunnel.
async fn handle_websocket_upgrade(
    scheme: &str,
    host: &str,
    port: u16,
    req: Request<Incoming>,
    cfg: &EdgierConfig,
) -> Response<ProxyBody> {
    let default_port = if scheme == "https" { 443 } else { 80 };
    let mut forward_pq = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    if forward_pq.is_empty() {
        forward_pq = "/".to_string();
    }

    let mut headers = req.headers().clone();
    strip_ws_proxy_headers(&mut headers);
    normalize_http1_cookies(&mut headers);
    if !headers.contains_key(http::header::HOST) {
        let host_val = if port == default_port {
            host.to_string()
        } else {
            format!("{host}:{port}")
        };
        if let Ok(hv) = HeaderValue::from_str(&host_val) {
            headers.insert(http::header::HOST, hv);
        }
    }

    let mut out_req_builder = Request::builder().method(Method::GET).uri(&forward_pq);
    for (k, v) in headers.iter() {
        out_req_builder = out_req_builder.header(k, v);
    }
    let Ok(out_req) = out_req_builder.body(empty_body()) else {
        return simple_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "text/plain",
            "Failed building upstream WebSocket request",
        );
    };

    let tcp = match connect_upstream_tcp(host, port, cfg.socks_upstream.as_deref()).await {
        Ok(s) => s,
        Err(err) => {
            return simple_response(
                StatusCode::BAD_GATEWAY,
                "text/plain",
                &format!("Upstream WS connect failed for {host}:{port}: {err}"),
            );
        }
    };

    let stream = if scheme == "https" {
        let tls_cfg = match build_upstream_tls_config_http1() {
            Ok(c) => c,
            Err(err) => {
                return simple_response(
                    StatusCode::BAD_GATEWAY,
                    "text/plain",
                    &format!("Upstream WS TLS config failed: {err}"),
                );
            }
        };
        let connector = TlsConnector::from(tls_cfg);
        let Ok(server_name) = ServerName::try_from(host.to_string()) else {
            return simple_response(StatusCode::BAD_GATEWAY, "text/plain", "Invalid upstream host");
        };
        match connector.connect(server_name, tcp).await {
            Ok(s) => UpstreamStream::Tls(Box::new(s)),
            Err(err) => {
                return simple_response(
                    StatusCode::BAD_GATEWAY,
                    "text/plain",
                    &format!("Upstream WS TLS handshake failed for {host}:{port}: {err}"),
                );
            }
        }
    } else {
        UpstreamStream::Plain(tcp)
    };

    let (mut sender, conn) = match hyper::client::conn::http1::Builder::new()
        .preserve_header_case(true)
        .title_case_headers(true)
        .handshake(TokioIo::new(stream))
        .await
    {
        Ok(pair) => pair,
        Err(err) => {
            return simple_response(
                StatusCode::BAD_GATEWAY,
                "text/plain",
                &format!("Upstream WS HTTP/1.1 handshake failed: {err}"),
            );
        }
    };
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });

    let upstream_resp = match sender.send_request(out_req).await {
        Ok(r) => r,
        Err(err) => {
            return simple_response(
                StatusCode::BAD_GATEWAY,
                "text/plain",
                &format!("Upstream WS upgrade request failed: {err}"),
            );
        }
    };

    let status = upstream_resp.status();
    let mut resp_headers = upstream_resp.headers().clone();

    if status == StatusCode::SWITCHING_PROTOCOLS {
        strip_ws_proxy_headers(&mut resp_headers);
        let client_upgrade = hyper::upgrade::on(req);
        let upstream_upgrade = hyper::upgrade::on(upstream_resp);
        tokio::spawn(async move {
            match tokio::try_join!(client_upgrade, upstream_upgrade) {
                Ok((client_io, upstream_io)) => {
                    let mut c = TokioIo::new(client_io);
                    let mut u = TokioIo::new(upstream_io);
                    let _ = tokio::io::copy_bidirectional_with_sizes(&mut c, &mut u, 128 * 1024, 128 * 1024).await;
                }
                Err(err) => tracing::debug!("WebSocket upgrade tunnel error: {err}"),
            }
        });

        let mut builder = Response::builder().status(StatusCode::SWITCHING_PROTOCOLS);
        for (k, v) in resp_headers.iter() {
            builder = builder.header(k, v);
        }
        return builder.body(empty_body()).unwrap_or_else(|_| fallback_502());
    }

    strip_hop_by_hop_headers(&mut resp_headers);
    let mut builder = Response::builder().status(status);
    for (k, v) in resp_headers.iter() {
        builder = builder.header(k, v);
    }
    builder.body(upstream_resp.into_body().boxed()).unwrap_or_else(|_| fallback_502())
}

fn fallback_502() -> Response<ProxyBody> {
    let mut fallback = Response::new(full_body(b"Bad Gateway".to_vec()));
    *fallback.status_mut() = StatusCode::BAD_GATEWAY;
    fallback
}

fn simple_response(status: StatusCode, content_type: &str, msg: &str) -> Response<ProxyBody> {
    Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, content_type)
        .body(full_body(msg.as_bytes().to_vec()))
        .unwrap_or_else(|_| fallback_502())
}

fn extract_host_port(uri: &Uri, headers: &HeaderMap, default_port: u16) -> (String, u16) {
    if let Some(auth) = uri.authority() {
        return split_host_port(auth.as_str(), default_port);
    }
    if let Some(host_hdr) = headers.get(http::header::HOST).and_then(|v| v.to_str().ok()) {
        return split_host_port(host_hdr, default_port);
    }
    (String::new(), default_port)
}

fn split_host_port(authority: &str, default_port: u16) -> (String, u16) {
    let trimmed = authority.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some((host, after)) = rest.split_once(']') {
            let port = after
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(default_port);
            return (host.to_ascii_lowercase(), port);
        }
    }
    if let Some((h, p)) = trimmed.rsplit_once(':') {
        if let Ok(port) = p.parse::<u16>() {
            return (h.to_ascii_lowercase(), port);
        }
    }
    (trimmed.to_ascii_lowercase(), default_port)
}

/// RFC 8305-style staggered Happy Eyeballs TCP connect across candidate IPs.
/// Eliminates 5s-21s blackholed-IP stalls on multi-IP CDNs (Fastly, OVH, Cloudflare, Akamai)
/// by racing up to 6 addresses with a 200ms stagger and returning the winning address first.
async fn connect_happy_eyeballs(
    addrs: &[SocketAddr],
    stagger: Duration,
) -> io::Result<(SocketAddr, TcpStream)> {
    let candidates: Vec<SocketAddr> = addrs.iter().copied().take(6).collect();
    if candidates.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::AddrNotAvailable,
            "no candidate socket addresses",
        ));
    }
    let mut join_set: tokio::task::JoinSet<(SocketAddr, io::Result<TcpStream>)> =
        tokio::task::JoinSet::new();
    let mut next_idx = 0usize;
    let mut last_err: Option<io::Error> = None;

    let spawn_next = |set: &mut tokio::task::JoinSet<(SocketAddr, io::Result<TcpStream>)>,
                      idx: &mut usize| {
        if *idx < candidates.len() {
            let addr = candidates[*idx];
            *idx += 1;
            set.spawn(async move { (addr, TcpStream::connect(addr).await) });
        }
    };

    spawn_next(&mut join_set, &mut next_idx);

    while !join_set.is_empty() || next_idx < candidates.len() {
        if next_idx < candidates.len() {
            match tokio::time::timeout(stagger, join_set.join_next()).await {
                Ok(Some(Ok((addr, Ok(stream))))) => {
                    join_set.abort_all();
                    return Ok((addr, stream));
                }
                Ok(Some(Ok((_addr, Err(err))))) => {
                    last_err = Some(err);
                    // Immediate failover to the next IP when an attempt fails fast (e.g. ECONNREFUSED)
                    spawn_next(&mut join_set, &mut next_idx);
                }
                Ok(Some(Err(_join_err))) => {
                    spawn_next(&mut join_set, &mut next_idx);
                }
                Ok(None) | Err(_) => {
                    // Stagger elapsed while earlier attempt is still pending: race the next IP
                    spawn_next(&mut join_set, &mut next_idx);
                }
            }
        } else {
            match join_set.join_next().await {
                Some(Ok((addr, Ok(stream)))) => {
                    join_set.abort_all();
                    return Ok((addr, stream));
                }
                Some(Ok((_addr, Err(err)))) => {
                    last_err = Some(err);
                }
                Some(Err(_)) => {}
                None => break,
            }
        }
    }

    Err(last_err.unwrap_or_else(|| {
        io::Error::new(io::ErrorKind::TimedOut, "all upstream TCP connect attempts failed")
    }))
}

async fn connect_upstream_tcp(
    host: &str,
    port: u16,
    socks_upstream: Option<&str>,
) -> anyhow::Result<TcpStream> {
    let (resolved_host, resolved_port, has_test_override) = resolve_test_host_override(host, port);
    let is_loopback = matches!(resolved_host.as_str(), "127.0.0.1" | "localhost" | "::1");

    if let Some(socks) = socks_upstream.filter(|s| !s.trim().is_empty()) {
        if !is_loopback {
            let socks_addr = socks
                .trim()
                .trim_start_matches("socks5h://")
                .trim_start_matches("socks5://");
            let stream = Socks5Stream::connect(socks_addr, (resolved_host.as_str(), resolved_port))
                .await?
                .into_inner();
            let _ = stream.set_nodelay(true);
            return Ok(stream);
        }
    }

    if !has_test_override && !is_loopback {
        let key = (resolved_host.to_ascii_lowercase(), resolved_port);
        let cache = dns_cache();
        let mut addrs = if let Some(cached) = cache.get(&key).await {
            cached
        } else {
            let mut list: Vec<SocketAddr> =
                tokio::net::lookup_host((resolved_host.as_str(), resolved_port))
                    .await?
                    .collect();
            // Prefer IPv4 first to eliminate dual-stack IPv6 SYN timeout stalls on Windows.
            list.sort_by_key(|a| if a.is_ipv4() { 0 } else { 1 });
            if !list.is_empty() {
                cache.insert(key.clone(), list.clone()).await;
            }
            list
        };
        if !addrs.is_empty() {
            match connect_happy_eyeballs(&addrs, Duration::from_millis(75)).await {
                Ok((winner, stream)) => {
                    // Promote winning healthy IP to index 0 so future connections skip blackholed IPs.
                    if addrs.first().copied() != Some(winner) {
                        addrs.retain(|a| *a != winner);
                        addrs.insert(0, winner);
                        cache.insert(key, addrs).await;
                    }
                    let _ = stream.set_nodelay(true);
                    return Ok(stream);
                }
                Err(_) => {
                    cache.invalidate(&key).await;
                }
            }
        }
    }

    let fallback_addrs: Vec<SocketAddr> =
        tokio::net::lookup_host((resolved_host.as_str(), resolved_port))
            .await?
            .collect();
    let (_, stream) = connect_happy_eyeballs(&fallback_addrs, Duration::from_millis(75)).await?;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

fn resolve_test_host_override(host: &str, port: u16) -> (String, u16, bool) {
    if let Ok(raw) = std::env::var("EDGIER_TEST_HOST_MAP") {
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(&raw) {
            let key = host.to_ascii_lowercase();
            if let Some(target) = map.get(&key) {
                let (h, p) = split_host_port(target, port);
                return (h, p, true);
            }
        }
    }
    (host.to_string(), port, false)
}

fn is_streaming_app_host(host: &str) -> bool {
    let norm = host.trim().trim_end_matches('.').to_ascii_lowercase();
    matches!(
        norm.as_str(),
        "mail.google.com"
            | "calendar.google.com"
            | "docs.google.com"
            | "drive.google.com"
            | "sheets.google.com"
            | "slides.google.com"
            | "chat.google.com"
            | "gemini.google.com"
            | "www.youtube.com"
            | "m.youtube.com"
            | "music.youtube.com"
            | "studio.youtube.com"
            | "x.com"
            | "twitter.com"
            | "chatgpt.com"
            | "claude.ai"
            | "github.com"
            | "notion.so"
            | "www.notion.so"
            | "figma.com"
            | "www.figma.com"
            | "linear.app"
            | "discord.com"
            | "slack.com"
            | "app.slack.com"
    )
}

fn is_html_document_dest(headers: &HeaderMap) -> bool {
    match headers.get("sec-fetch-dest").and_then(|v| v.to_str().ok()) {
        None => true,
        Some(dest) => {
            dest.eq_ignore_ascii_case("document") || dest.eq_ignore_ascii_case("iframe")
        }
    }
}

fn is_microsoft_edge_ntp_url(host: &str, path: &str) -> bool {
    let norm = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let is_ntp_host = matches!(norm.as_str(), "ntp.msn.com" | "ntp.msn.cn");
    is_ntp_host && path.to_ascii_lowercase().starts_with("/edge/ntp")
}

fn render_edgier_newtab_html() -> &'static str {
    r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>New Tab</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      height: 100%;
      background: #181818;
      color: #f3f3f3;
      color-scheme: dark;
      font: 14px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
    }
    main {
      min-height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    form {
      width: 100%;
      max-width: 560px;
    }
    #q {
      width: 100%;
      padding: 13px 16px;
      border-radius: 8px;
      border: 1.5px solid #6e6e6e;
      border-bottom: 2px solid #8a8a8a;
      background: #2e2e2e;
      color: #f5f5f5;
      caret-color: #4cc2ff;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
      font: 14.5px/1.35 inherit;
      outline: none;
      transition: border-color 120ms ease, background 120ms ease, box-shadow 120ms ease;
    }
    #q::placeholder { color: #b4b4b4; opacity: 1; }
    #q:focus {
      background: #353535;
      border-color: #4cc2ff;
      border-bottom-color: #4cc2ff;
      box-shadow: 0 0 0 2px rgba(76, 194, 255, 0.25);
    }
  </style>
</head>
<body>
  <main>
    <form id="f" autocomplete="off">
      <input id="q" type="text" placeholder="Search DuckDuckGo or enter URL" autofocus spellcheck="false">
    </form>
  </main>
  <script>
    (() => {
      const f = document.getElementById('f');
      const q = document.getElementById('q');
      function toTarget(raw) {
        const s = raw.trim();
        if (!s) return null;
        if (/^(https?|edge|chrome|file):\/\//i.test(s)) return s;
        if (/^localhost(:\d+)?(\/|$)/i.test(s)) return 'http://' + s;
        if (!/\s/.test(s) && /^[^\s]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(s)) return 'https://' + s;
        return 'https://duckduckgo.com/?q=' + encodeURIComponent(s);
      }
      function navigateTop(dest) {
        try {
          if (window.top && window.top !== window) {
            window.top.location.href = dest;
            return;
          }
        } catch (_) {
          try {
            window.open(dest, '_top');
            return;
          } catch (__) {}
        }
        location.href = dest;
      }
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        const dest = toTarget(q.value);
        if (dest) navigateTop(dest);
      });
    })();
  </script>
</body>
</html>"#
}

fn build_upstream_tls_config_with_alpn(
    alpn_protocols: Vec<Vec<u8>>,
) -> anyhow::Result<Arc<rustls::ClientConfig>> {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    if let Ok(ca_path) = std::env::var("EDGIER_TEST_UPSTREAM_CA") {
        let trimmed = ca_path.trim();
        if !trimmed.is_empty() {
            let pem_bytes = fs::read(trimmed)?;
            let mut reader = std::io::Cursor::new(pem_bytes);
            for cert in rustls_pemfile::certs(&mut reader) {
                root_store.add(cert?)?;
            }
        }
    }

    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_root_certificates(root_store)
        .with_no_client_auth();
    cfg.alpn_protocols = alpn_protocols;
    Ok(Arc::new(cfg))
}

fn build_upstream_tls_config() -> anyhow::Result<Arc<rustls::ClientConfig>> {
    build_upstream_tls_config_with_alpn(vec![b"h2".to_vec(), b"http/1.1".to_vec()])
}

fn build_upstream_tls_config_http1() -> anyhow::Result<Arc<rustls::ClientConfig>> {
    build_upstream_tls_config_with_alpn(vec![b"http/1.1".to_vec()])
}

/// Extracts lowercase origin/page hostname from `Origin` header, falling back to `Referer`.
fn extract_page_host(headers: &HeaderMap) -> Option<String> {
    for hdr_name in [http::header::ORIGIN, http::header::REFERER] {
        let Some(raw) = headers.get(hdr_name).and_then(|v| v.to_str().ok()) else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
            continue;
        }
        if let Ok(parsed) = Url::parse(trimmed) {
            if let Some(h) = parsed.host_str() {
                let norm = h
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .trim_end_matches('.')
                    .to_ascii_lowercase();
                if !norm.is_empty() {
                    return Some(norm);
                }
            }
        }
    }
    None
}

fn registrable_root(host: &str) -> String {
    let norm = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let labels: Vec<&str> = norm.split('.').filter(|s| !s.is_empty()).collect();
    if labels.len() <= 2 {
        return labels.join(".");
    }
    let last2 = format!("{}.{}", labels[labels.len() - 2], labels[labels.len() - 1]);
    let take_n = if matches!(
        last2.as_str(),
        "co.uk" | "org.uk" | "gov.uk" | "ac.uk" | "com.au" | "net.au" | "co.jp" | "com.br" | "co.nz"
    ) && labels.len() >= 3
    {
        3
    } else {
        2
    };
    labels[labels.len() - take_n..].join(".")
}

fn is_same_site_host(host_a: &str, host_b: &str) -> bool {
    let a = registrable_root(host_a);
    let b = registrable_root(host_b);
    !a.is_empty() && a == b
}

fn effective_site_level(
    host: &str,
    page_host: Option<&str>,
    profiles: &HashMap<String, SiteProtectionLevel>,
) -> SiteProtectionLevel {
    let h_lvl = resolve_site_level(host, profiles);
    let p_lvl = page_host
        .map(|p| resolve_site_level(p, profiles))
        .unwrap_or(SiteProtectionLevel::Aggressive);
    if p_lvl.relax_rank() > h_lvl.relax_rank() {
        p_lvl
    } else {
        h_lvl
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinct_media_host_protects_page_origin_and_promotes_cdns() {
        assert!(!is_distinct_media_host(
            "example.com",
            Some("https://example.com/watch?v=1")
        ));
        assert!(!is_distinct_media_host(
            "EXAMPLE.COM.",
            Some("https://example.com/video/123")
        ));
        assert!(is_distinct_media_host(
            "cdn-media.storage.example.net",
            Some("https://example.com/video/123")
        ));
        assert!(is_distinct_media_host("cdn-media.storage.example.net", None));
    }

    #[test]
    fn blocked_subresource_silences_ad_iframes_and_pixels() {
        let img = blocked_response_for_dest("image", "https://ads.example/banner.png");
        assert_eq!(img.status(), StatusCode::NO_CONTENT);
        let ifr = blocked_response_for_dest("iframe", "https://ads.example/frame.html");
        assert_eq!(ifr.status(), StatusCode::OK);
        let doc = blocked_response_for_dest("document", "https://ads.example/landing");
        assert_eq!(doc.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn media_hedging_targets_bounded_segments_and_skips_open_ended_mp4() {
        assert!(should_hedge_media_request(
            &Method::GET,
            "https://cdn.example.net/master.m3u8",
            None
        ));
        assert!(should_hedge_media_request(
            &Method::GET,
            "https://cdn.example.net/seg_0.ts",
            None
        ));
        assert!(should_hedge_media_request(
            &Method::GET,
            "https://cdn.example.net/movie.mp4",
            Some((0, Some(4 * 1024 * 1024 - 1)))
        ));
        assert!(!should_hedge_media_request(
            &Method::GET,
            "https://cdn.example.net/movie.mp4",
            Some((0, None))
        ));
        assert!(!should_hedge_media_request(
            &Method::POST,
            "https://cdn.example.net/seg_0.ts",
            None
        ));
    }

    #[tokio::test]
    async fn hedged_media_request_defeats_hung_primary_socket() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);

        let srv = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let n = hits_srv.fetch_add(1, Ordering::SeqCst) + 1;
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut buf).await;
                    if n == 1 {
                        // First socket simulates a 2.5s Wi-Fi packet-drop / TCP RTO blackout
                        tokio::time::sleep(Duration::from_millis(2500)).await;
                    }
                    let resp = b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nFAST";
                    let _ = tokio::io::AsyncWriteExt::write_all(&mut sock, resp).await;
                });
            }
        });

        let primary_client = build_tuned_pool_client(4).expect("primary client");
        let hedge_client = build_tuned_pool_client(4).expect("hedge client");
        let uri: Uri = format!("http://{addr}/seg_0.ts").parse().expect("uri");
        let mk_req = || {
            Request::builder()
                .method(Method::GET)
                .uri(uri.clone())
                .body(empty_body())
                .ok()
        };
        let t0 = std::time::Instant::now();
        let resp = send_hedged_media_request(
            &primary_client,
            &hedge_client,
            mk_req().expect("req"),
            mk_req,
            Duration::from_millis(120),
        )
        .await
        .expect("hedged request should succeed");
        let elapsed = t0.elapsed();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(
            elapsed < Duration::from_millis(900),
            "hedge should beat 2500ms hung primary socket, elapsed={elapsed:?}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        srv.abort();
    }

    #[tokio::test]
    async fn happy_eyeballs_fails_over_past_dead_address() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind listener");
        let good_addr = listener.local_addr().expect("local addr");
        // Bind and immediately drop a second socket to get a guaranteed refused port
        let dead_port = {
            let tmp = TcpListener::bind("127.0.0.1:0").await.expect("bind temp");
            tmp.local_addr().expect("temp addr").port()
        };
        let dead_addr: SocketAddr = format!("127.0.0.1:{dead_port}").parse().expect("dead addr");
        let (winner, _stream) = connect_happy_eyeballs(&[dead_addr, good_addr], Duration::from_millis(50))
            .await
            .expect("happy eyeballs should connect to healthy second addr");
        assert_eq!(winner, good_addr);
    }
}
