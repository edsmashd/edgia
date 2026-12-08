use bytes::{Bytes, BytesMut};
use dashmap::DashMap;
use moka::policy::EvictionPolicy;
use moka::sync::Cache;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Notify, Semaphore};
use url::Url;

pub const PREFETCH_CHUNK_SIZE: u64 = 4 * 1024 * 1024; // 4 MiB aligned chunks
pub const MAX_CACHED_CHUNKS: u64 = 48; // 192 MiB bounded ceiling (6-stream lookahead + pinned chunk 0)
pub const MAX_HLS_SEGMENTS: u64 = 48;
pub const MAX_HLS_SEGMENT_BYTES: usize = 12 * 1024 * 1024;
pub const PREFETCH_AHEAD_CHUNKS: u64 = 6;
pub const MAX_ADAPTIVE_STREAMS: u64 = 6;
pub const HLS_PREFETCH_AHEAD: usize = 6;
pub const THROTTLED_THROUGHPUT_BPS: u64 = 2_500_000; // < 2.5 MB/s single-stream -> ramp 1->2->4->6
pub const FAST_THROUGHPUT_BPS: u64 = 6_000_000;      // >= 6.0 MB/s single-stream -> stay lean at 2
pub const BACKOFF_DURATION_SECS: u64 = 60;

#[derive(Debug, Clone)]
pub struct AdaptiveStreamState {
    pub target_streams: u64,
    pub ema_bps: u64,
    pub completed_chunks: u64,
    pub backoff_until: Option<Instant>,
    pub seek_generation: u64,
}

impl Default for AdaptiveStreamState {
    fn default() -> Self {
        Self {
            target_streams: 1,
            ema_bps: 0,
            completed_chunks: 0,
            backoff_until: None,
            seek_generation: 0,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CachedCorsHeaders {
    pub allow_origin: Option<String>,
    pub allow_credentials: Option<String>,
    pub expose_headers: Option<String>,
    pub vary: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

impl CachedCorsHeaders {
    pub fn has_any(&self) -> bool {
        self.allow_origin.is_some()
            || self.allow_credentials.is_some()
            || self.expose_headers.is_some()
            || self.vary.is_some()
            || self.etag.is_some()
            || self.last_modified.is_some()
    }

    /// Ensures a cached CORS response is safe to serve for a request with `req_origin`.
    /// Prevents CORS rejections when an InPrivate or cross-origin embed requests a segment
    /// whose cached entry lacked `Access-Control-Allow-Origin` or belonged to another origin.
    pub fn allows_request_origin(&self, req_origin: Option<&str>) -> bool {
        let Some(origin) = req_origin.map(str::trim).filter(|s| !s.is_empty()) else {
            return true;
        };
        let Some(allowed) = self.allow_origin.as_deref().map(str::trim) else {
            return false;
        };
        allowed == "*" || allowed.eq_ignore_ascii_case(origin)
    }

    pub fn matches_if_range(&self, if_range: Option<&str>) -> bool {
        let Some(cond) = if_range.map(str::trim).filter(|s| !s.is_empty()) else {
            return true;
        };
        if let Some(ref etag) = self.etag {
            if etag.trim() == cond {
                return true;
            }
        }
        if let Some(ref lm) = self.last_modified {
            if lm.trim() == cond {
                return true;
            }
        }
        false
    }
}

#[derive(Debug, Clone)]
pub struct MediaMeta {
    pub total_bytes: u64,
    pub content_type: String,
    pub cors: CachedCorsHeaders,
}

#[derive(Debug, Clone)]
pub struct CachedHlsSegment {
    pub content_type: String,
    pub cors: CachedCorsHeaders,
    pub data: Bytes,
}

#[derive(Debug, Clone, Default)]
pub struct RequestContextHeaders {
    pub user_agent: Option<String>,
    pub referer: Option<String>,
    pub cookie: Option<String>,
    pub origin: Option<String>,
    pub authorization: Option<String>,
}

pub struct ForegroundMediaGuard {
    counter: Arc<AtomicU64>,
}

impl Drop for ForegroundMediaGuard {
    fn drop(&mut self) {
        let _ = self
            .counter
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
                Some(v.saturating_sub(1))
            });
    }
}

pub struct MediaAccelerator {
    pub chunks: Cache<(String, u64), Bytes>,
    pub pinned_chunk_0: Cache<String, Bytes>,
    pub meta: Cache<String, MediaMeta>,
    pub hls_segments: Cache<String, CachedHlsSegment>,
    pub hls_next_segments: Cache<String, Vec<String>>,
    /// RAM-only (never written to disk, InPrivate-safe) cache of clean video CDN hostnames
    /// automatically promoted to direct zero-MITM TCP passthrough after serving clean video/*.
    pub dynamic_media_bypass: Cache<String, ()>,
    /// Hosts whose HLS segments return Cache-Control: no-store/private; skip background prefetch
    /// so singleflight waiters never stall waiting on a segment that cannot be cached.
    pub no_store_hls_hosts: Cache<String, ()>,
    pub latest_chunk_per_url: DashMap<String, u64>,
    pub adaptive_state: DashMap<String, AdaptiveStreamState>,
    pub in_flight_chunks: DashMap<(String, u64), Arc<Notify>>,
    pub in_flight_hls: DashMap<String, Arc<Notify>>,
    pub range_prefetch_sem: Arc<Semaphore>,
    pub hls_prefetch_sem: Arc<Semaphore>,
    pub active_foreground_media: Arc<AtomicU64>,
    pub adaptive_ramp_events: AtomicU64,
    pub adaptive_backoff_events: AtomicU64,
    pub seek_cancel_events: AtomicU64,
    pub singleflight_hits: AtomicU64,
}

impl MediaAccelerator {
    pub fn new() -> Self {
        Self {
            chunks: Cache::builder()
                .eviction_policy(EvictionPolicy::lru())
                .max_capacity(MAX_CACHED_CHUNKS)
                .time_to_live(Duration::from_secs(180))
                .build(),
            pinned_chunk_0: Cache::builder()
                .eviction_policy(EvictionPolicy::lru())
                .max_capacity(32)
                .time_to_live(Duration::from_secs(300))
                .build(),
            meta: Cache::builder()
                .max_capacity(256)
                .time_to_live(Duration::from_secs(300))
                .build(),
            hls_segments: Cache::builder()
                .eviction_policy(EvictionPolicy::lru())
                .max_capacity(MAX_HLS_SEGMENTS)
                .time_to_live(Duration::from_secs(180))
                .build(),
            hls_next_segments: Cache::builder()
                .max_capacity(4096)
                .time_to_live(Duration::from_secs(300))
                .build(),
            dynamic_media_bypass: Cache::builder()
                .max_capacity(512)
                .time_to_live(Duration::from_secs(3600))
                .build(),
            no_store_hls_hosts: Cache::builder()
                .max_capacity(256)
                .time_to_live(Duration::from_secs(300))
                .build(),
            latest_chunk_per_url: DashMap::new(),
            adaptive_state: DashMap::new(),
            in_flight_chunks: DashMap::new(),
            in_flight_hls: DashMap::new(),
            range_prefetch_sem: Arc::new(Semaphore::new(MAX_ADAPTIVE_STREAMS as usize)),
            // Limit concurrent HLS prefetch to 1 gentle worker so lookahead warms RAM smoothly
            // without ever competing with foreground playback on bandwidth-capped or 5x-jitter Wi-Fi.
            hls_prefetch_sem: Arc::new(Semaphore::new(1)),
            active_foreground_media: Arc::new(AtomicU64::new(0)),
            adaptive_ramp_events: AtomicU64::new(0),
            adaptive_backoff_events: AtomicU64::new(0),
            seek_cancel_events: AtomicU64::new(0),
            singleflight_hits: AtomicU64::new(0),
        }
    }

    pub fn enter_foreground_media(&self) -> ForegroundMediaGuard {
        self.active_foreground_media.fetch_add(1, Ordering::Relaxed);
        ForegroundMediaGuard {
            counter: Arc::clone(&self.active_foreground_media),
        }
    }

    pub fn mark_dynamic_media_bypass(&self, host: &str) {
        let norm = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if !norm.is_empty() {
            self.dynamic_media_bypass.insert(norm, ());
        }
    }

    pub fn is_dynamic_media_bypass(&self, host: &str) -> bool {
        let norm = host.trim().trim_end_matches('.').to_ascii_lowercase();
        !norm.is_empty() && self.dynamic_media_bypass.get(&norm).is_some()
    }

    pub fn mark_no_store_hls(&self, host_key: &str) {
        if !host_key.is_empty() {
            self.no_store_hls_hosts.insert(host_key.to_string(), ());
        }
    }

    pub fn is_no_store_hls(&self, host_key: &str) -> bool {
        !host_key.is_empty() && self.no_store_hls_hosts.get(host_key).is_some()
    }

    pub fn foreground_media_busy(&self) -> bool {
        self.active_foreground_media.load(Ordering::Relaxed) > 0
    }

    /// Singleflight waiter: if a prefetcher is already downloading this HLS segment,
    /// wait briefly for it to land in RAM instead of firing a duplicate upstream GET.
    pub async fn wait_for_in_flight_hls(&self, url: &str, max_wait: Duration) -> Option<CachedHlsSegment> {
        if let Some(seg) = self.hls_segments.get(url) {
            return Some(seg);
        }
        let notify = self.in_flight_hls.get(url).map(|n| Arc::clone(&*n))?;
        let _ = tokio::time::timeout(max_wait, notify.notified()).await;
        let hit = self.hls_segments.get(url);
        if hit.is_some() {
            self.singleflight_hits.fetch_add(1, Ordering::Relaxed);
        }
        hit
    }

    /// Singleflight waiter for 4 MiB Range chunks: attaches foreground playback to an
    /// active prefetch download so both requests share a single upstream stream.
    pub async fn wait_for_in_flight_chunk(&self, url: &str, chunk_idx: u64, max_wait: Duration) -> bool {
        if self.get_chunk(url, chunk_idx).is_some() {
            return true;
        }
        let notify = match self.in_flight_chunks.get(&(url.to_string(), chunk_idx)) {
            Some(n) => Arc::clone(&*n),
            None => return false,
        };
        let _ = tokio::time::timeout(max_wait, notify.notified()).await;
        let hit = self.get_chunk(url, chunk_idx).is_some();
        if hit {
            self.singleflight_hits.fetch_add(1, Ordering::Relaxed);
        }
        hit
    }

    pub fn get_chunk(&self, url: &str, chunk_idx: u64) -> Option<Bytes> {
        if chunk_idx == 0 {
            if let Some(pinned) = self.pinned_chunk_0.get(url) {
                return Some(pinned);
            }
        }
        self.chunks.get(&(url.to_string(), chunk_idx))
    }

    pub fn note_active_chunk(&self, url: &str, chunk_idx: u64) {
        if self.latest_chunk_per_url.len() > 256 {
            self.latest_chunk_per_url.clear();
        }
        if self.adaptive_state.len() > 256 {
            self.adaptive_state.clear();
        }
        let prev = self.latest_chunk_per_url.insert(url.to_string(), chunk_idx);
        if let Some(prev_idx) = prev {
            if chunk_idx.abs_diff(prev_idx) > 2 {
                let mut entry = self.adaptive_state.entry(url.to_string()).or_default();
                entry.seek_generation = entry.seek_generation.saturating_add(1);
                self.seek_cancel_events.fetch_add(1, Ordering::Relaxed);
            } else if chunk_idx >= 3 {
                // Evict already-played chunks (never chunk 0, which is pinned separately)
                // so forward lookahead never competes with stale history for RAM slots.
                self.chunks.invalidate(&(url.to_string(), chunk_idx - 2));
            }
        }
    }

    pub fn is_in_backoff(&self, url: &str) -> bool {
        self.adaptive_state
            .get(url)
            .and_then(|st| st.backoff_until)
            .map(|until| Instant::now() < until)
            .unwrap_or(false)
    }

    pub fn effective_streams(&self, url: &str) -> u64 {
        let Some(st) = self.adaptive_state.get(url) else {
            return 1;
        };
        if let Some(until) = st.backoff_until {
            if Instant::now() < until {
                return 1;
            }
        }
        st.target_streams.clamp(1, MAX_ADAPTIVE_STREAMS)
    }

    pub fn current_seek_generation(&self, url: &str) -> u64 {
        self.adaptive_state
            .get(url)
            .map(|st| st.seek_generation)
            .unwrap_or(0)
    }

    pub fn record_chunk_success(&self, url: &str, bytes: u64, elapsed: Duration) -> u64 {
        let elapsed_ms = (elapsed.as_millis() as u64).max(1);
        let bps = bytes.saturating_mul(1000) / elapsed_ms;
        let mut st = self.adaptive_state.entry(url.to_string()).or_default();
        if let Some(until) = st.backoff_until {
            if Instant::now() < until {
                st.target_streams = 1;
                return 1;
            }
            st.backoff_until = None;
        }
        st.ema_bps = if st.completed_chunks == 0 {
            bps
        } else {
            (st.ema_bps.saturating_mul(3).saturating_add(bps)) / 4
        };
        st.completed_chunks = st.completed_chunks.saturating_add(1);

        let prev = st.target_streams;
        let next = if st.ema_bps < THROTTLED_THROUGHPUT_BPS {
            // Single stream is throttled (< 2.5 MB/s): ramp 1 -> 2 -> 4 -> 6
            match prev {
                0 | 1 => 2,
                2 => 4,
                _ => MAX_ADAPTIVE_STREAMS,
            }
        } else if st.ema_bps < FAST_THROUGHPUT_BPS {
            // Moderate speed (2.5 - 6 MB/s): gentle 3-stream lookahead
            (prev + 1).min(3)
        } else {
            // Fast CDN (>= 6 MB/s): stay lean at 2 streams (zero waste)
            2
        };
        st.target_streams = next.clamp(1, MAX_ADAPTIVE_STREAMS);
        if st.target_streams > prev {
            self.adaptive_ramp_events.fetch_add(1, Ordering::Relaxed);
        }
        st.target_streams
    }

    pub fn record_host_pushback(&self, url: &str) {
        let mut st = self.adaptive_state.entry(url.to_string()).or_default();
        st.target_streams = 1;
        st.backoff_until = Some(Instant::now() + Duration::from_secs(BACKOFF_DURATION_SECS));
        self.adaptive_backoff_events.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_hls_playlist_order(&self, segments: &[String]) {
        for (i, seg) in segments.iter().enumerate() {
            let next: Vec<String> = segments
                .iter()
                .skip(i + 1)
                .take(HLS_PREFETCH_AHEAD)
                .cloned()
                .collect();
            if !next.is_empty() {
                self.hls_next_segments.insert(seg.clone(), next);
            }
        }
    }

    pub fn next_hls_segments(&self, seg_url: &str) -> Vec<String> {
        self.hls_next_segments.get(seg_url).unwrap_or_default()
    }

    /// Serves a byte range straight from the local 4 MiB chunk cache.
    /// Closed requests that cross a chunk boundary are stitched only if every
    /// required chunk is warm (never silently truncated).
    pub fn try_serve_cached_range(
        &self,
        url: &str,
        req_start: u64,
        req_end: Option<u64>,
    ) -> Option<(Bytes, u64, u64, u64, String, CachedCorsHeaders)> {
        let meta = self.meta.get(url)?;
        if meta.total_bytes == 0 || req_start >= meta.total_bytes {
            return None;
        }

        if let Some(raw_end) = req_end {
            let desired_end = raw_end.min(meta.total_bytes - 1);
            if desired_end < req_start {
                return None;
            }
            let total_wanted = desired_end - req_start + 1;
            if total_wanted > 16 * 1024 * 1024 {
                return None;
            }

            let start_chunk = req_start / PREFETCH_CHUNK_SIZE;
            let end_chunk = desired_end / PREFETCH_CHUNK_SIZE;

            if start_chunk == end_chunk {
                let chunk_bytes = self.get_chunk(url, start_chunk)?;
                let chunk_base = start_chunk * PREFETCH_CHUNK_SIZE;
                let offset_in_chunk = (req_start - chunk_base) as usize;
                let end_in_chunk = (desired_end - chunk_base) as usize;
                if end_in_chunk >= chunk_bytes.len() || offset_in_chunk > end_in_chunk {
                    return None;
                }
                let slice = chunk_bytes.slice(offset_in_chunk..=end_in_chunk);
                return Some((
                    slice,
                    req_start,
                    desired_end,
                    meta.total_bytes,
                    meta.content_type,
                    meta.cors,
                ));
            }

            let mut out = BytesMut::with_capacity(total_wanted as usize);
            for idx in start_chunk..=end_chunk {
                let chunk_bytes = self.get_chunk(url, idx)?;
                let chunk_base = idx * PREFETCH_CHUNK_SIZE;
                if chunk_bytes.is_empty() {
                    return None;
                }
                let chunk_end_abs = chunk_base + chunk_bytes.len() as u64 - 1;
                let part_start = req_start.max(chunk_base);
                let part_end = desired_end.min(chunk_end_abs);
                if idx < end_chunk && chunk_end_abs < (idx + 1) * PREFETCH_CHUNK_SIZE - 1 {
                    return None;
                }
                if idx == end_chunk && chunk_end_abs < desired_end {
                    return None;
                }
                let slice_start = (part_start - chunk_base) as usize;
                let slice_end = (part_end - chunk_base) as usize;
                if slice_end >= chunk_bytes.len() || slice_start > slice_end {
                    return None;
                }
                out.extend_from_slice(&chunk_bytes[slice_start..=slice_end]);
            }

            if out.len() as u64 != total_wanted {
                return None;
            }
            return Some((
                out.freeze(),
                req_start,
                desired_end,
                meta.total_bytes,
                meta.content_type,
                meta.cors,
            ));
        }

        // Open-ended range request: serve from cache ONLY if we can deliver through EOF
        // or a contiguous 2-chunk (8 MiB) burst; otherwise let the browser stream continuously
        // from upstream without artificial 4 MiB reconnect stalls.
        let start_chunk = req_start / PREFETCH_CHUNK_SIZE;
        let first_chunk = self.get_chunk(url, start_chunk)?;
        let chunk_base = start_chunk * PREFETCH_CHUNK_SIZE;
        let offset_in_chunk = (req_start - chunk_base) as usize;
        if offset_in_chunk >= first_chunk.len() {
            return None;
        }
        let first_end_abs = (chunk_base + first_chunk.len() as u64 - 1).min(meta.total_bytes - 1);
        let first_avail = (first_end_abs - req_start) as usize + 1;

        if first_end_abs + 1 >= meta.total_bytes {
            let slice = first_chunk.slice(offset_in_chunk..offset_in_chunk + first_avail);
            return Some((
                slice,
                req_start,
                first_end_abs,
                meta.total_bytes,
                meta.content_type,
                meta.cors,
            ));
        }

        if first_chunk.len() as u64 == PREFETCH_CHUNK_SIZE {
            if let Some(second_chunk) = self.get_chunk(url, start_chunk + 1) {
                let second_base = (start_chunk + 1) * PREFETCH_CHUNK_SIZE;
                let second_end_abs =
                    (second_base + second_chunk.len() as u64 - 1).min(meta.total_bytes - 1);
                if second_end_abs >= second_base {
                    let second_avail = (second_end_abs - second_base) as usize + 1;
                    if first_avail + second_avail <= 8 * 1024 * 1024 {
                        let mut out = BytesMut::with_capacity(first_avail + second_avail);
                        out.extend_from_slice(&first_chunk[offset_in_chunk..offset_in_chunk + first_avail]);
                        out.extend_from_slice(&second_chunk[..second_avail]);
                        return Some((
                            out.freeze(),
                            req_start,
                            second_end_abs,
                            meta.total_bytes,
                            meta.content_type,
                            meta.cors,
                        ));
                    }
                }
            }
        }

        None
    }

    pub fn try_get_hls_segment(&self, url: &str) -> Option<CachedHlsSegment> {
        self.hls_segments.get(url)
    }

    pub fn record_meta(&self, url: &str, total_bytes: u64, content_type: &str) {
        self.record_meta_with_cors(url, total_bytes, content_type, CachedCorsHeaders::default());
    }

    pub fn record_meta_with_cors(
        &self,
        url: &str,
        total_bytes: u64,
        content_type: &str,
        cors: CachedCorsHeaders,
    ) {
        if total_bytes < PREFETCH_CHUNK_SIZE {
            return;
        }
        let merged_cors = if cors.has_any() {
            cors
        } else if let Some(prev) = self.meta.get(url) {
            prev.cors
        } else {
            cors
        };
        self.meta.insert(
            url.to_string(),
            MediaMeta {
                total_bytes,
                content_type: content_type.to_string(),
                cors: merged_cors,
            },
        );
    }

    pub fn cache_chunk(&self, url: &str, chunk_idx: u64, data: Bytes) {
        if !data.is_empty() && data.len() as u64 <= PREFETCH_CHUNK_SIZE {
            if chunk_idx == 0 {
                self.pinned_chunk_0.insert(url.to_string(), data.clone());
            }
            self.chunks.insert((url.to_string(), chunk_idx), data);
        }
    }

    pub fn cache_hls_segment(&self, url: &str, seg: CachedHlsSegment) {
        if !seg.data.is_empty() && seg.data.len() <= MAX_HLS_SEGMENT_BYTES {
            self.hls_segments.insert(url.to_string(), seg);
        }
    }
}

impl Default for MediaAccelerator {
    fn default() -> Self {
        Self::new()
    }
}

pub fn parse_range_header(raw: &str) -> Option<(u64, Option<u64>)> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("bytes=")?;
    // Ignore multi-range specs like "0-10,20-30"
    if rest.contains(',') {
        return None;
    }
    let (start_s, end_s) = rest.split_once('-')?;
    if start_s.trim().is_empty() {
        return None;
    }
    let start = start_s.trim().parse::<u64>().ok()?;
    let end = if end_s.trim().is_empty() {
        None
    } else {
        Some(end_s.trim().parse::<u64>().ok()?)
    };
    if let Some(e) = end {
        if e < start {
            return None;
        }
    }
    Some((start, end))
}

pub fn parse_content_range(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("bytes ")?;
    let (range_part, total_part) = rest.split_once('/')?;
    if total_part.trim() == "*" {
        return None;
    }
    let total = total_part.trim().parse::<u64>().ok()?;
    let (s, e) = range_part.split_once('-')?;
    let start = s.trim().parse::<u64>().ok()?;
    let end = e.trim().parse::<u64>().ok()?;
    Some((start, end, total))
}

pub fn is_media_url(raw_url: &str) -> bool {
    let path = Url::parse(raw_url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| raw_url.to_ascii_lowercase());
    path.ends_with(".mp4")
        || path.ends_with(".webm")
        || path.ends_with(".m4v")
        || path.ends_with(".m4s")
        || path.ends_with(".ts")
        || path.ends_with(".m3u8")
        || path.ends_with(".mkv")
}

pub fn is_video_content_type(ct: &str) -> bool {
    let lower = ct.to_ascii_lowercase();
    lower.starts_with("video/")
        || lower.contains("application/vnd.apple.mpegurl")
        || lower.contains("application/x-mpegurl")
}

pub fn is_hls_playlist(raw_url: &str, ct: &str) -> bool {
    let lower_ct = ct.to_ascii_lowercase();
    let path = Url::parse(raw_url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default();
    lower_ct.contains("mpegurl") || path.ends_with(".m3u8")
}

pub fn detect_drm_in_m3u8(body: &str) -> bool {
    let upper = body.to_ascii_uppercase();
    upper.contains("METHOD=SAMPLE-AES")
        || upper.contains("METHOD=SAMPLE-AES-CTR")
        || upper.contains("METHOD=SAMPLE-AES-CENC")
        || upper.contains("EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED") // Widevine
        || upper.contains("9A04F079-9840-4286-AB92-E65BE0885F95") // PlayReady
        || upper.contains("SKD://") // FairPlay
}

pub fn extract_hls_segment_urls(base_url: &str, m3u8_text: &str, limit: usize) -> Vec<String> {
    // Byte-range HLS playlists reuse one large .mp4/.ts URI with per-segment byte offsets;
    // prefetching those URIs without a Range header would download the entire multi-GB file.
    if m3u8_text.contains("#EXT-X-BYTERANGE") {
        return Vec::new();
    }
    let Ok(base) = Url::parse(base_url) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in m3u8_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // Only prefetch media segments, skip sub-playlists (.m3u8)
        if let Ok(resolved) = base.join(trimmed) {
            let p = resolved.path().to_ascii_lowercase();
            if !p.ends_with(".m3u8") {
                out.push(resolved.to_string());
                if out.len() >= limit {
                    break;
                }
            }
        }
    }
    out
}

pub fn is_hls_segment_url(raw_url: &str) -> bool {
    let path = Url::parse(raw_url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default();
    path.ends_with(".ts") || path.ends_with(".m4s")
}

/// Reorders an HLS master playlist so the variant matching (or closest below) `target_height`
/// sits first, while keeping all other quality levels available in the player menu.
pub fn reorder_hls_master_for_height(m3u8_text: &str, target_height: u32) -> Option<String> {
    if target_height == 0 || !m3u8_text.contains("#EXT-X-STREAM-INF") {
        return None;
    }

    let lines: Vec<&str> = m3u8_text.lines().collect();
    let mut prefix: Vec<String> = Vec::new();
    let mut suffix: Vec<String> = Vec::new();

    struct VariantBlock {
        height: Option<u32>,
        bandwidth: u64,
        lines: Vec<String>,
    }

    let mut variants: Vec<VariantBlock> = Vec::new();
    let mut i = 0usize;

    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.starts_with("#EXT-X-STREAM-INF:") {
            let stream_inf_line = trimmed;
            let mut block_lines = vec![lines[i].to_string()];
            i += 1;
            let mut uri_line = "";
            while i < lines.len() {
                let next_trim = lines[i].trim();
                block_lines.push(lines[i].to_string());
                i += 1;
                if !next_trim.is_empty() && !next_trim.starts_with('#') {
                    uri_line = next_trim;
                    break;
                }
            }
            let (height, bandwidth) = parse_stream_inf_attrs(stream_inf_line, uri_line);
            variants.push(VariantBlock {
                height,
                bandwidth,
                lines: block_lines,
            });
        } else if variants.is_empty()
            || trimmed.starts_with("#EXT-X-MEDIA:")
            || trimmed.starts_with("#EXT-X-INDEPENDENT-SEGMENTS")
            || trimmed.starts_with("#EXT-X-START:")
        {
            prefix.push(lines[i].to_string());
            i += 1;
        } else {
            suffix.push(lines[i].to_string());
            i += 1;
        }
    }

    if variants.len() < 2 {
        return None;
    }

    let best_idx = variants
        .iter()
        .enumerate()
        .min_by_key(|(_, v)| variant_rank(v.height, v.bandwidth, target_height))
        .map(|(idx, _)| idx)?;

    if best_idx == 0 {
        return None;
    }

    let winner = variants.remove(best_idx);
    variants.insert(0, winner);

    let mut out = Vec::new();
    out.extend(prefix);
    for v in variants {
        out.extend(v.lines);
    }
    out.extend(suffix);
    let mut joined = out.join("\n");
    if m3u8_text.ends_with('\n') {
        joined.push('\n');
    }
    Some(joined)
}

fn variant_rank(height: Option<u32>, bandwidth: u64, target: u32) -> (u8, u32, std::cmp::Reverse<u64>) {
    match height {
        Some(h) if h == target => (0, 0, std::cmp::Reverse(bandwidth)),
        Some(h) if h < target => (1, target - h, std::cmp::Reverse(bandwidth)),
        Some(h) => (2, h - target, std::cmp::Reverse(bandwidth)),
        None => (3, u32::MAX, std::cmp::Reverse(bandwidth)),
    }
}

fn parse_height_hint(text: &str) -> Option<u32> {
    let bytes = text.as_bytes();
    for &h in &[2160u32, 1440, 1080, 720, 540, 480, 360, 240] {
        let needle = h.to_string();
        let nb = needle.as_bytes();
        let mut search_from = 0usize;
        while let Some(rel) = text[search_from..].find(&needle) {
            let pos = search_from + rel;
            let prev_is_digit = pos > 0 && bytes[pos - 1].is_ascii_digit();
            let after = pos + nb.len();
            let next_is_digit = after < bytes.len() && bytes[after].is_ascii_digit();
            if !prev_is_digit && !next_is_digit {
                return Some(h);
            }
            search_from = pos + nb.len();
        }
    }
    None
}

fn parse_stream_inf_attrs(line: &str, uri_line: &str) -> (Option<u32>, u64) {
    let upper = line.to_ascii_uppercase();
    let mut height = None;
    if let Some(pos) = upper.find("RESOLUTION=") {
        let rest = &upper[pos + "RESOLUTION=".len()..];
        let token = rest.split([',', ' ', '\t']).next().unwrap_or("");
        if let Some((_, h_str)) = token.split_once('X') {
            height = h_str.trim().parse::<u32>().ok();
        }
    }
    if height.is_none() {
        if let Some(pos) = upper.find("NAME=") {
            let rest = &upper[pos + "NAME=".len()..];
            let token = rest.split(',').next().unwrap_or("").trim();
            height = parse_height_hint(token);
        }
    }
    if height.is_none() && !uri_line.is_empty() {
        height = parse_height_hint(uri_line);
    }
    let mut bandwidth = 0u64;
    if let Some(pos) = upper.find("BANDWIDTH=") {
        let rest = &upper[pos + "BANDWIDTH=".len()..];
        let token = rest.split([',', ' ', '\t']).next().unwrap_or("");
        bandwidth = token.trim().parse::<u64>().unwrap_or(0);
    }
    (height, bandwidth)
}

pub fn spawn_range_prefetch(
    accel: Arc<MediaAccelerator>,
    url: String,
    start_chunk_idx: u64,
    total_bytes: u64,
    headers: RequestContextHeaders,
    socks_upstream: Option<String>,
) {
    let max_chunk_idx = (total_bytes.saturating_sub(1)) / PREFETCH_CHUNK_SIZE;
    let ahead = accel.effective_streams(&url).clamp(1, MAX_ADAPTIVE_STREAMS);
    let spawn_gen = accel.current_seek_generation(&url);
    for offset in 1..=ahead {
        let idx = start_chunk_idx + offset;
        if idx > max_chunk_idx {
            break;
        }
        let key = (url.clone(), idx);
        if accel.get_chunk(&url, idx).is_some() || accel.in_flight_chunks.contains_key(&key) {
            continue;
        }
        let notify = Arc::new(Notify::new());
        if accel.in_flight_chunks.insert(key.clone(), Arc::clone(&notify)).is_some() {
            continue;
        }
        let accel_c = Arc::clone(&accel);
        let url_c = url.clone();
        let hdrs_c = headers.clone();
        let socks_c = socks_upstream.clone();
        tokio::spawn(async move {
            // Brief yield if a foreground playback request is actively starting on this host.
            if accel_c.foreground_media_busy() {
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
            if let Ok(_permit) = accel_c.range_prefetch_sem.acquire().await {
                let seeked = accel_c.current_seek_generation(&url_c) != spawn_gen;
                let stale = seeked
                    || accel_c
                        .latest_chunk_per_url
                        .get(&url_c)
                        .map(|cur| idx != 0 && (idx <= *cur || idx > *cur + MAX_ADAPTIVE_STREAMS))
                        .unwrap_or(false);
                if !stale {
                    let byte_start = idx * PREFETCH_CHUNK_SIZE;
                    let byte_end = ((idx + 1) * PREFETCH_CHUNK_SIZE - 1).min(total_bytes - 1);
                    let expected_len = byte_end - byte_start + 1;
                    let range_val = format!("bytes={byte_start}-{byte_end}");
                    let t0 = Instant::now();
                    let fetched = tokio::time::timeout(
                        Duration::from_secs(20),
                        crate::proxy::fetch_upstream_simple_capped(
                            "GET",
                            &url_c,
                            Some(&range_val),
                            &hdrs_c,
                            socks_c.as_deref(),
                            (PREFETCH_CHUNK_SIZE as usize) + 64 * 1024,
                        ),
                    )
                    .await;
                    match fetched {
                        Ok(Ok(resp)) if resp.status == 206 => {
                            let is_encoded = resp
                                .content_encoding
                                .as_deref()
                                .map(|e| !e.trim().is_empty() && !e.trim().eq_ignore_ascii_case("identity"))
                                .unwrap_or(false);
                            if !is_encoded && !resp.no_store {
                                if let Some((cs, ce, ct_total)) =
                                    resp.content_range.as_deref().and_then(parse_content_range)
                                {
                                    if cs == byte_start
                                        && ce >= cs
                                        && (ce - cs + 1) == expected_len
                                        && resp.body.len() as u64 == expected_len
                                    {
                                        accel_c.cache_chunk(&url_c, idx, resp.body);
                                        if resp.cors.has_any() {
                                            let ct = resp
                                                .content_type
                                                .unwrap_or_else(|| "video/mp4".to_string());
                                            accel_c.record_meta_with_cors(
                                                &url_c,
                                                ct_total,
                                                &ct,
                                                resp.cors,
                                            );
                                        }
                                        let prev_streams = accel_c.effective_streams(&url_c);
                                        let next_streams =
                                            accel_c.record_chunk_success(&url_c, expected_len, t0.elapsed());
                                        // If adaptive ramp unlocked more streams, immediately fill the new lookahead window
                                        if next_streams > prev_streams
                                            && accel_c.current_seek_generation(&url_c) == spawn_gen
                                        {
                                            let cur_active = accel_c
                                                .latest_chunk_per_url
                                                .get(&url_c)
                                                .map(|v| *v)
                                                .unwrap_or(start_chunk_idx);
                                            spawn_range_prefetch(
                                                Arc::clone(&accel_c),
                                                url_c.clone(),
                                                cur_active,
                                                total_bytes,
                                                hdrs_c,
                                                socks_c,
                                            );
                                        }
                                    }
                                }
                            }
                        }
                        Ok(Ok(resp)) if matches!(resp.status, 403 | 429 | 503) => {
                            accel_c.record_host_pushback(&url_c);
                        }
                        Ok(Err(_)) | Err(_) => {
                            accel_c.record_host_pushback(&url_c);
                        }
                        _ => {}
                    }
                }
            }
            accel_c.in_flight_chunks.remove(&(url_c, idx));
            notify.notify_waiters();
        });
    }
}

pub fn spawn_hls_prefetch(
    accel: Arc<MediaAccelerator>,
    segment_urls: Vec<String>,
    headers: RequestContextHeaders,
    socks_upstream: Option<String>,
) {
    spawn_hls_prefetch_with_delay(accel, segment_urls, headers, socks_upstream, 0);
}

pub fn spawn_hls_prefetch_with_delay(
    accel: Arc<MediaAccelerator>,
    segment_urls: Vec<String>,
    headers: RequestContextHeaders,
    socks_upstream: Option<String>,
    initial_delay_ms: u64,
) {
    let host_key = segment_urls
        .first()
        .and_then(|u| Url::parse(u).ok())
        .and_then(|u| u.host_str().map(|h| format!("hls://{h}")))
        .unwrap_or_else(|| "hls://default".to_string());
    if accel.is_no_store_hls(&host_key) {
        return;
    }
    let limit = if accel.is_in_backoff(&host_key) {
        1
    } else {
        segment_urls.len().min(HLS_PREFETCH_AHEAD)
    };
    for seg_url in segment_urls.into_iter().take(limit) {
        if accel.hls_segments.get(&seg_url).is_some()
            || accel.in_flight_hls.contains_key(&seg_url)
        {
            continue;
        }
        let notify = Arc::new(Notify::new());
        if accel.in_flight_hls.insert(seg_url.clone(), Arc::clone(&notify)).is_some() {
            continue;
        }
        let accel_c = Arc::clone(&accel);
        let hdrs_c = headers.clone();
        let socks_c = socks_upstream.clone();
        let hk = host_key.clone();
        tokio::spawn(async move {
            if initial_delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(initial_delay_ms)).await;
            }
            // Yield cleanly while foreground seg_0/media is actively downloading (up to 6s)
            // so background prefetch never splits airtime on bandwidth-capped or 5x-jitter Wi-Fi links.
            for _ in 0..60 {
                if !accel_c.foreground_media_busy() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if accel_c.is_no_store_hls(&hk) {
                accel_c.in_flight_hls.remove(&seg_url);
                notify.notify_waiters();
                return;
            }
            if let Ok(_permit) = accel_c.hls_prefetch_sem.acquire().await {
                let t0 = Instant::now();
                let fetched = tokio::time::timeout(
                    Duration::from_secs(20),
                    crate::proxy::fetch_upstream_simple_capped(
                        "GET",
                        &seg_url,
                        None,
                        &hdrs_c,
                        socks_c.as_deref(),
                        MAX_HLS_SEGMENT_BYTES,
                    ),
                )
                .await;
                match fetched {
                    Ok(Ok(resp)) if resp.status == 200 && resp.body.len() <= MAX_HLS_SEGMENT_BYTES => {
                        let is_encoded = resp
                            .content_encoding
                            .as_deref()
                            .map(|e| !e.trim().is_empty() && !e.trim().eq_ignore_ascii_case("identity"))
                            .unwrap_or(false);
                        if resp.no_store {
                            accel_c.mark_no_store_hls(&hk);
                        } else if !is_encoded {
                            let byte_len = resp.body.len() as u64;
                            let ct = resp
                                .content_type
                                .unwrap_or_else(|| "video/mp2t".to_string());
                            accel_c.cache_hls_segment(
                                &seg_url,
                                CachedHlsSegment {
                                    content_type: ct,
                                    cors: resp.cors,
                                    data: resp.body,
                                },
                            );
                            accel_c.record_chunk_success(&hk, byte_len, t0.elapsed());
                        }
                    }
                    Ok(Ok(resp)) if matches!(resp.status, 403 | 429 | 503) => {
                        accel_c.record_host_pushback(&hk);
                    }
                    Ok(Err(_)) | Err(_) => {
                        accel_c.record_host_pushback(&hk);
                    }
                    _ => {}
                }
            }
            accel_c.in_flight_hls.remove(&seg_url);
            notify.notify_waiters();
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{
        reorder_hls_master_for_height, MediaAccelerator, MAX_ADAPTIVE_STREAMS, PREFETCH_CHUNK_SIZE,
    };
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    #[test]
    fn hls_master_reorders_1080p_using_name_or_uri_when_resolution_missing() {
        let m3u8 = concat!(
            "#EXTM3U\n",
            "#EXT-X-STREAM-INF:BANDWIDTH=800000,NAME=\"480p\"\n",
            "low/index.m3u8\n",
            "#EXT-X-STREAM-INF:BANDWIDTH=5000000\n",
            "streams/1080p/index.m3u8\n",
            "#EXT-X-STREAM-INF:BANDWIDTH=2500000,NAME=\"720p\"\n",
            "mid/index.m3u8\n"
        );
        let reordered = reorder_hls_master_for_height(m3u8, 1080).expect("should reorder 1080p first");
        let first_uri = reordered
            .lines()
            .find(|l| !l.trim().is_empty() && !l.trim().starts_with('#'))
            .unwrap();
        assert_eq!(first_uri, "streams/1080p/index.m3u8");
    }

    #[test]
    fn adaptive_stream_ramps_1_to_6_on_throttled_host_and_backs_off_on_pushback() {
        let accel = MediaAccelerator::new();
        let url = "https://cdn.example.com/movie.mp4";
        assert_eq!(accel.effective_streams(url), 1);

        // Simulate throttled 1 MB/s chunks (4 MiB in 4s) -> ramps 1 -> 2 -> 4 -> 6
        assert_eq!(accel.record_chunk_success(url, PREFETCH_CHUNK_SIZE, Duration::from_secs(4)), 2);
        assert_eq!(accel.record_chunk_success(url, PREFETCH_CHUNK_SIZE, Duration::from_secs(4)), 4);
        assert_eq!(
            accel.record_chunk_success(url, PREFETCH_CHUNK_SIZE, Duration::from_secs(4)),
            MAX_ADAPTIVE_STREAMS
        );
        assert_eq!(accel.effective_streams(url), 6);
        assert!(accel.adaptive_ramp_events.load(Ordering::Relaxed) >= 3);

        // Host pushback (429/403/503) immediately clamps back to 1 stream
        accel.record_host_pushback(url);
        assert_eq!(accel.effective_streams(url), 1);
        assert_eq!(accel.adaptive_backoff_events.load(Ordering::Relaxed), 1);
        // Remains clamped at 1 during backoff window even if a chunk completes
        assert_eq!(accel.record_chunk_success(url, PREFETCH_CHUNK_SIZE, Duration::from_secs(4)), 1);
    }

    #[test]
    fn adaptive_stream_stays_lean_on_fast_cdn_and_cancels_on_seek() {
        let accel = MediaAccelerator::new();
        let url = "https://fast-cdn.example.com/clip.mp4";

        // 4 MiB in 200ms = 20 MB/s -> stays lean at 2 streams
        assert_eq!(accel.record_chunk_success(url, PREFETCH_CHUNK_SIZE, Duration::from_millis(200)), 2);
        assert_eq!(accel.record_chunk_success(url, PREFETCH_CHUNK_SIZE, Duration::from_millis(200)), 2);

        // Sequential playback (0 -> 1 -> 2) does not trigger seek cancellation
        accel.note_active_chunk(url, 0);
        accel.note_active_chunk(url, 1);
        assert_eq!(accel.current_seek_generation(url), 0);

        // Seeking forward (1 -> 12) bumps generation to cancel stale in-flight chunks
        accel.note_active_chunk(url, 12);
        assert_eq!(accel.current_seek_generation(url), 1);
        assert_eq!(accel.seek_cancel_events.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn cors_and_if_range_cache_gates_prevent_cross_origin_and_stale_hits() {
        let mut cors = super::CachedCorsHeaders::default();
        assert!(cors.allows_request_origin(None));
        assert!(!cors.allows_request_origin(Some("https://player.example")));

        cors.allow_origin = Some("https://player.example".to_string());
        assert!(cors.allows_request_origin(Some("https://player.example")));
        assert!(!cors.allows_request_origin(Some("https://other.example")));

        cors.allow_origin = Some("*".to_string());
        assert!(cors.allows_request_origin(Some("https://other.example")));

        cors.etag = Some("\"v1\"".to_string());
        assert!(cors.matches_if_range(None));
        assert!(cors.matches_if_range(Some("\"v1\"")));
        assert!(!cors.matches_if_range(Some("\"v2\"")));
    }

    #[test]
    fn extract_hls_skips_byterange_playlists_to_prevent_unbounded_download() {
        let byterange_m3u8 = concat!(
            "#EXTM3U\n",
            "#EXT-X-VERSION:4\n",
            "#EXT-X-TARGETDURATION:6\n",
            "#EXTINF:6.0,\n",
            "#EXT-X-BYTERANGE:500000@0\n",
            "full-movie.mp4\n",
            "#EXT-X-ENDLIST\n"
        );
        let segs = super::extract_hls_segment_urls(
            "https://cdn.example.com/playlist.m3u8",
            byterange_m3u8,
            50,
        );
        assert!(segs.is_empty(), "BYTERANGE playlists must never trigger unbounded full-file GETs");
    }

    #[tokio::test]
    async fn singleflight_coalesces_foreground_onto_inflight_hls_prefetch() {
        let accel = std::sync::Arc::new(MediaAccelerator::new());
        let seg_url = "https://cdn.example.com/seg1.ts".to_string();
        let notify = std::sync::Arc::new(tokio::sync::Notify::new());
        accel.in_flight_hls.insert(seg_url.clone(), std::sync::Arc::clone(&notify));

        let accel_bg = std::sync::Arc::clone(&accel);
        let seg_bg = seg_url.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(25)).await;
            accel_bg.cache_hls_segment(
                &seg_bg,
                super::CachedHlsSegment {
                    content_type: "video/mp2t".to_string(),
                    cors: super::CachedCorsHeaders::default(),
                    data: bytes::Bytes::from_static(b"TS_FRAME_DATA"),
                },
            );
            accel_bg.in_flight_hls.remove(&seg_bg);
            notify.notify_waiters();
        });

        let hit = accel
            .wait_for_in_flight_hls(&seg_url, Duration::from_secs(1))
            .await
            .expect("foreground should coalesce onto in-flight prefetcher");
        assert_eq!(&hit.data[..], b"TS_FRAME_DATA");
        assert_eq!(accel.singleflight_hits.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn pinned_chunk_zero_survives_cache_churn() {
        let accel = MediaAccelerator::new();
        let url = "https://cdn.example.com/instant.mp4";
        accel.cache_chunk(url, 0, bytes::Bytes::from_static(b"MOOV_INIT_HEADER"));
        assert!(accel.pinned_chunk_0.get(url).is_some());
        assert_eq!(
            accel.get_chunk(url, 0).as_deref(),
            Some(&b"MOOV_INIT_HEADER"[..])
        );
    }

    #[test]
    fn dynamic_media_bypass_promotes_clean_video_hosts_in_ram() {
        let accel = MediaAccelerator::new();
        assert!(!accel.is_dynamic_media_bypass("cdn-video.example.net"));
        accel.mark_dynamic_media_bypass("CDN-Video.Example.Net.");
        assert!(accel.is_dynamic_media_bypass("cdn-video.example.net"));
    }

    #[test]
    fn no_store_hls_hosts_suppress_wasted_prefetch() {
        let accel = MediaAccelerator::new();
        assert!(!accel.is_no_store_hls("hls://live.example.net"));
        accel.mark_no_store_hls("hls://live.example.net");
        assert!(accel.is_no_store_hls("hls://live.example.net"));
    }
}
