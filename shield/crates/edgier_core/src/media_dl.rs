use crate::media_accel::{detect_drm_in_m3u8, parse_content_range, RequestContextHeaders};
use crate::proxy::fetch_upstream_simple;
use chrono::Utc;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::process::Command;
use tokio::sync::Semaphore;
use url::Url;
use uuid::Uuid;

const MAX_DETECTED_MEDIA: usize = 60;
const DETECTED_TTL_MS: i64 = 30 * 60 * 1000;
const PARALLEL_WORKERS: usize = 6;
const PARALLEL_MIN_BYTES: u64 = 2 * 1024 * 1024;
const PART_CHUNK_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MediaKind {
    Mp4,
    Webm,
    Hls,
    Image,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedMediaPublic {
    pub id: String,
    pub url: String,
    pub host: String,
    pub filename_hint: String,
    pub content_type: String,
    pub content_length: Option<u64>,
    pub kind: MediaKind,
    pub drm: bool,
    pub detected_at_ms: i64,
}

#[derive(Debug, Clone)]
struct DetectedMediaInternal {
    public: DetectedMediaPublic,
    headers: RequestContextHeaders,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DownloadStatus {
    Queued,
    Downloading,
    Remuxing,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadJob {
    pub id: String,
    pub url: String,
    pub filename: String,
    pub saved_path: Option<String>,
    pub sidecar_path: Option<String>,
    pub status: DownloadStatus,
    pub bytes_done: u64,
    pub total_bytes: Option<u64>,
    pub pct: f64,
    pub speed_mbps: f64,
    pub error: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScarletSidecar {
    pub source_url: String,
    pub saved_path: String,
    pub bytes: u64,
    pub duration_s: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub ready_for_scarlet: bool,
    pub created_at: String,
}

pub struct MediaDownloader {
    detected: Mutex<VecDeque<DetectedMediaInternal>>,
    jobs: DashMap<String, DownloadJob>,
    downloads_dir: PathBuf,
}

impl MediaDownloader {
    pub fn new() -> Self {
        Self {
            detected: Mutex::new(VecDeque::with_capacity(MAX_DETECTED_MEDIA)),
            jobs: DashMap::new(),
            downloads_dir: resolve_downloads_dir(),
        }
    }

    pub fn downloads_dir(&self) -> &Path {
        &self.downloads_dir
    }

    pub fn record_detected(
        &self,
        url: &str,
        host: &str,
        content_type: &str,
        content_length: Option<u64>,
        drm: bool,
        headers: RequestContextHeaders,
    ) {
        let Some(kind) = classify_media_kind(url, content_type) else {
            return;
        };
        if kind != MediaKind::Hls {
            if let Some(len) = content_length {
                if len < 100 * 1024 {
                    return;
                }
            }
        }
        let now_ms = Utc::now().timestamp_millis();
        let filename_hint = derive_filename_hint(url, &kind);

        let mut guard = self.detected.lock().expect("detected lock poisoned");
        guard.retain(|e| now_ms - e.public.detected_at_ms <= DETECTED_TTL_MS);

        if let Some(existing) = guard.iter_mut().find(|e| e.public.url == url) {
            existing.public.detected_at_ms = now_ms;
            if content_length.is_some() {
                existing.public.content_length = content_length;
            }
            if drm {
                existing.public.drm = true;
            }
            existing.headers = headers;
            return;
        }

        if guard.len() >= MAX_DETECTED_MEDIA {
            guard.pop_back();
        }
        guard.push_front(DetectedMediaInternal {
            public: DetectedMediaPublic {
                id: Uuid::new_v4().to_string(),
                url: url.to_string(),
                host: host.to_string(),
                filename_hint,
                content_type: content_type.to_string(),
                content_length,
                kind,
                drm,
                detected_at_ms: now_ms,
            },
            headers,
        });
    }

    pub fn list_detected(&self, host_filter: Option<&str>) -> Vec<DetectedMediaPublic> {
        let now_ms = Utc::now().timestamp_millis();
        let mut guard = self.detected.lock().expect("detected lock poisoned");
        guard.retain(|e| now_ms - e.public.detected_at_ms <= DETECTED_TTL_MS);

        let filter_norm = host_filter
            .map(|h| h.trim().to_ascii_lowercase())
            .filter(|h| !h.is_empty());

        let mut items: Vec<DetectedMediaPublic> = guard.iter().map(|e| e.public.clone()).collect();
        if let Some(f) = filter_norm {
            items.sort_by_key(|item| {
                let matches_host = item.host.eq_ignore_ascii_case(&f)
                    || item.host.ends_with(&format!(".{f}"));
                if matches_host {
                    0
                } else {
                    1
                }
            });
        }
        items
    }

    pub fn list_jobs(&self) -> Vec<DownloadJob> {
        let mut jobs: Vec<DownloadJob> = self.jobs.iter().map(|r| r.value().clone()).collect();
        jobs.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        jobs
    }

    pub fn start_download(
        self: &Arc<Self>,
        media_id: Option<&str>,
        raw_url: Option<&str>,
        filename_override: Option<&str>,
        referer_override: Option<&str>,
        kind_override: Option<&str>,
        socks_upstream: Option<String>,
    ) -> Result<DownloadJob, (axum::http::StatusCode, String)> {
        let (target_url, hint_name, kind_hint, drm, mut req_headers) =
            if let Some(id) = media_id.filter(|s| !s.trim().is_empty()) {
                let guard = self.detected.lock().expect("detected lock poisoned");
                let found = guard
                    .iter()
                    .find(|e| e.public.id == id.trim())
                    .cloned()
                    .ok_or((
                        axum::http::StatusCode::NOT_FOUND,
                        "Detected media ID not found or expired".to_string(),
                    ))?;
                (
                    found.public.url.clone(),
                    found.public.filename_hint.clone(),
                    found.public.kind.clone(),
                    found.public.drm,
                    found.headers.clone(),
                )
            } else if let Some(u) = raw_url.filter(|s| !s.trim().is_empty()) {
                let parsed = Url::parse(u.trim()).map_err(|_| {
                    (
                        axum::http::StatusCode::BAD_REQUEST,
                        "Invalid media URL".to_string(),
                    )
                })?;
                if parsed.scheme() != "http" && parsed.scheme() != "https" {
                    return Err((
                        axum::http::StatusCode::BAD_REQUEST,
                        "Only http/https media URLs are supported".to_string(),
                    ));
                }
                let k = match kind_override
                    .map(|s| s.trim().to_ascii_lowercase())
                    .as_deref()
                {
                    Some("image") => MediaKind::Image,
                    Some("hls") => MediaKind::Hls,
                    Some("webm") => MediaKind::Webm,
                    Some("mp4") => MediaKind::Mp4,
                    _ => classify_media_kind(u, "")
                        .or_else(|| classify_image_kind(u))
                        .unwrap_or(MediaKind::Mp4),
                };
                let hint = derive_filename_hint(u, &k);
                (
                    u.trim().to_string(),
                    hint,
                    k,
                    false,
                    RequestContextHeaders::default(),
                )
            } else {
                return Err((
                    axum::http::StatusCode::BAD_REQUEST,
                    "Either media_id or url is required".to_string(),
                ));
            };

        if drm {
            return Err((
                axum::http::StatusCode::BAD_REQUEST,
                "DRM-protected stream cannot be downloaded".to_string(),
            ));
        }

        if let Some(ref_val) = referer_override.filter(|s| !s.trim().is_empty()) {
            req_headers.referer = Some(ref_val.trim().to_string());
        }

        let safe_name = sanitize_filename(
            filename_override.unwrap_or(&hint_name),
            &kind_hint,
            &target_url,
        );
        let job_id = Uuid::new_v4().to_string();
        let job = DownloadJob {
            id: job_id.clone(),
            url: target_url.clone(),
            filename: safe_name.clone(),
            saved_path: None,
            sidecar_path: None,
            status: DownloadStatus::Queued,
            bytes_done: 0,
            total_bytes: None,
            pct: 0.0,
            speed_mbps: 0.0,
            error: None,
            created_at: Utc::now().to_rfc3339(),
        };
        self.jobs.insert(job_id.clone(), job.clone());

        let dl = Arc::clone(self);
        tokio::spawn(async move {
            dl.run_download_job(job_id, target_url, safe_name, kind_hint, req_headers, socks_upstream)
                .await;
        });

        Ok(job)
    }

    async fn run_download_job(
        self: Arc<Self>,
        job_id: String,
        url: String,
        filename: String,
        kind: MediaKind,
        headers: RequestContextHeaders,
        socks_upstream: Option<String>,
    ) {
        if let Err(err) = fs::create_dir_all(&self.downloads_dir) {
            self.fail_job(&job_id, format!("Failed creating downloads dir: {err}"));
            return;
        }
        let dest_path = unique_dest_path(&self.downloads_dir, &filename);
        let part_path = dest_path.with_extension(format!(
            "{}.part",
            dest_path.extension().and_then(|s| s.to_str()).unwrap_or("bin")
        ));

        let res = if kind == MediaKind::Hls {
            self.download_hls_job(&job_id, &url, &dest_path, &headers, socks_upstream.as_deref())
                .await
        } else {
            self.download_direct_job(
                &job_id,
                &url,
                &dest_path,
                &part_path,
                &headers,
                socks_upstream.as_deref(),
            )
            .await
        };

        match res {
            Ok(bytes) => {
                let sidecar =
                    write_scarlet_sidecar(&url, &dest_path, bytes, kind != MediaKind::Image)
                        .await
                        .ok();
                if let Some(mut j) = self.jobs.get_mut(&job_id) {
                    j.status = DownloadStatus::Completed;
                    j.bytes_done = bytes;
                    j.total_bytes = Some(bytes);
                    j.pct = 100.0;
                    j.saved_path = Some(dest_path.to_string_lossy().to_string());
                    j.sidecar_path = sidecar.map(|p| p.to_string_lossy().to_string());
                }
            }
            Err(err) => {
                let _ = fs::remove_file(&part_path);
                self.fail_job(&job_id, err);
            }
        }
    }

    async fn download_direct_job(
        &self,
        job_id: &str,
        url: &str,
        dest_path: &Path,
        part_path: &Path,
        headers: &RequestContextHeaders,
        socks_upstream: Option<&str>,
    ) -> Result<u64, String> {
        // Probe range capability with Range: bytes=0-0
        let probe = fetch_upstream_simple("GET", url, Some("bytes=0-0"), headers, socks_upstream)
            .await
            .map_err(|e| format!("Upstream probe failed: {e}"))?;

        if probe.status >= 400 {
            return Err(format!("Upstream returned HTTP {}", probe.status));
        }

        let total_from_range = probe
            .content_range
            .as_deref()
            .and_then(parse_content_range)
            .map(|(_, _, total)| total);

        let supports_parallel = probe.status == 206
            && total_from_range.map(|t| t >= PARALLEL_MIN_BYTES).unwrap_or(false);

        let start_time = Instant::now();

        if supports_parallel {
            let total = total_from_range.unwrap();
            if let Some(mut j) = self.jobs.get_mut(job_id) {
                j.status = DownloadStatus::Downloading;
                j.total_bytes = Some(total);
            }

            {
                let f = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(part_path)
                    .map_err(|e| format!("Failed creating .part file: {e}"))?;
                f.set_len(total)
                    .map_err(|e| format!("Failed preallocating .part file: {e}"))?;
            }

            let done_atomic = Arc::new(AtomicU64::new(0));
            let sem = Arc::new(Semaphore::new(PARALLEL_WORKERS));
            let mut tasks = Vec::new();
            let mut offset = 0u64;

            while offset < total {
                let end = (offset + PART_CHUNK_BYTES - 1).min(total - 1);
                let permit = sem
                    .clone()
                    .acquire_owned()
                    .await
                    .map_err(|e| format!("Semaphore error: {e}"))?;
                let url_c = url.to_string();
                let hdrs_c = headers.clone();
                let socks_c = socks_upstream.map(ToString::to_string);
                let part_c = part_path.to_path_buf();
                let done_c = Arc::clone(&done_atomic);
                let jobs_ref = &self.jobs;
                let job_id_s = job_id.to_string();

                let progress_done = done_c.load(Ordering::Relaxed);
                if let Some(mut j) = jobs_ref.get_mut(&job_id_s) {
                    j.bytes_done = progress_done;
                    j.pct = ((progress_done as f64 / total as f64) * 100.0).min(99.9);
                    let secs = start_time.elapsed().as_secs_f64().max(0.05);
                    j.speed_mbps = (progress_done as f64 * 8.0) / (secs * 1_000_000.0);
                }

                tasks.push(tokio::spawn(async move {
                    let _permit = permit;
                    let range_hdr = format!("bytes={offset}-{end}");
                    let resp = fetch_upstream_simple(
                        "GET",
                        &url_c,
                        Some(&range_hdr),
                        &hdrs_c,
                        socks_c.as_deref(),
                    )
                    .await
                    .map_err(|e| format!("Range chunk {range_hdr} failed: {e}"))?;

                    if resp.status != 206 && resp.status != 200 {
                        return Err(format!("Range chunk {range_hdr} HTTP {}", resp.status));
                    }
                    let expected_len = (end - offset + 1) as usize;
                    let slice = if resp.status == 200 && resp.body.len() >= (end as usize + 1) {
                        &resp.body[offset as usize..=end as usize]
                    } else if resp.body.len() == expected_len {
                        &resp.body[..]
                    } else {
                        return Err(format!(
                            "Range chunk size mismatch for {range_hdr}: got {} expected {expected_len}",
                            resp.body.len()
                        ));
                    };

                    let mut file = OpenOptions::new()
                        .write(true)
                        .open(&part_c)
                        .map_err(|e| format!("Open .part failed: {e}"))?;
                    file.seek(SeekFrom::Start(offset))
                        .map_err(|e| format!("Seek .part failed: {e}"))?;
                    file.write_all(slice)
                        .map_err(|e| format!("Write .part failed: {e}"))?;
                    done_c.fetch_add(slice.len() as u64, Ordering::Relaxed);
                    Ok::<(), String>(())
                }));

                offset = end + 1;
            }

            for t in tasks {
                t.await.map_err(|e| format!("Worker panic: {e}"))??;
            }

            fs::rename(part_path, dest_path)
                .map_err(|e| format!("Rename to final file failed: {e}"))?;
            return Ok(total);
        }

        // Single-stream fallback
        if let Some(mut j) = self.jobs.get_mut(job_id) {
            j.status = DownloadStatus::Downloading;
        }
        let resp = fetch_upstream_simple("GET", url, None, headers, socks_upstream)
            .await
            .map_err(|e| format!("Download GET failed: {e}"))?;
        if resp.status >= 400 {
            return Err(format!("Upstream returned HTTP {}", resp.status));
        }
        let len = resp.body.len() as u64;
        fs::write(part_path, &resp.body).map_err(|e| format!("Failed writing file: {e}"))?;
        fs::rename(part_path, dest_path).map_err(|e| format!("Rename failed: {e}"))?;
        Ok(len)
    }

    async fn download_hls_job(
        &self,
        job_id: &str,
        url: &str,
        dest_path: &Path,
        headers: &RequestContextHeaders,
        socks_upstream: Option<&str>,
    ) -> Result<u64, String> {
        let playlist = fetch_upstream_simple("GET", url, None, headers, socks_upstream)
            .await
            .map_err(|e| format!("HLS playlist fetch failed: {e}"))?;
        if playlist.status >= 400 {
            return Err(format!("HLS playlist returned HTTP {}", playlist.status));
        }
        let text = String::from_utf8_lossy(&playlist.body);
        if detect_drm_in_m3u8(&text) {
            return Err("DRM-protected HLS stream cannot be downloaded".to_string());
        }

        if let Some(mut j) = self.jobs.get_mut(job_id) {
            j.status = DownloadStatus::Remuxing;
        }

        let mut cmd = Command::new("ffmpeg");
        cmd.arg("-y");
        let mut hdr_lines = String::new();
        if let Some(ref ua) = headers.user_agent {
            hdr_lines.push_str(&format!("User-Agent: {ua}\r\n"));
        }
        if let Some(ref rf) = headers.referer {
            hdr_lines.push_str(&format!("Referer: {rf}\r\n"));
        }
        if let Some(ref ck) = headers.cookie {
            hdr_lines.push_str(&format!("Cookie: {ck}\r\n"));
        }
        if !hdr_lines.is_empty() {
            cmd.arg("-headers").arg(hdr_lines);
        }
        cmd.args([
            "-i",
            url,
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            &dest_path.to_string_lossy(),
        ]);

        let out = cmd
            .output()
            .await
            .map_err(|e| format!("Failed spawning ffmpeg: {e}"))?;
        if !out.status.success() {
            let err_tail = String::from_utf8_lossy(&out.stderr);
            return Err(format!(
                "ffmpeg exited with {}: {}",
                out.status,
                err_tail.chars().rev().take(240).collect::<String>().chars().rev().collect::<String>()
            ));
        }
        let meta = fs::metadata(dest_path).map_err(|e| format!("Missing remuxed file: {e}"))?;
        Ok(meta.len())
    }

    fn fail_job(&self, job_id: &str, err: String) {
        if let Some(mut j) = self.jobs.get_mut(job_id) {
            j.status = DownloadStatus::Failed;
            j.error = Some(err);
        }
    }
}

impl Default for MediaDownloader {
    fn default() -> Self {
        Self::new()
    }
}

async fn write_scarlet_sidecar(
    source_url: &str,
    video_path: &Path,
    bytes: u64,
    probe_video: bool,
) -> anyhow::Result<PathBuf> {
    let mut duration_s = None;
    let mut width = None;
    let mut height = None;
    let mut video_codec = None;
    let mut audio_codec = None;

    if probe_video {
        if let Ok(out) = Command::new("ffprobe")
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            &video_path.to_string_lossy(),
        ])
        .output()
        .await
    {
        if out.status.success() {
            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                duration_s = json
                    .get("format")
                    .and_then(|f| f.get("duration"))
                    .and_then(|d| d.as_str())
                    .and_then(|s| s.parse::<f64>().ok());
                if let Some(streams) = json.get("streams").and_then(|s| s.as_array()) {
                    for st in streams {
                        match st.get("codec_type").and_then(|t| t.as_str()) {
                            Some("video") if video_codec.is_none() => {
                                video_codec = st
                                    .get("codec_name")
                                    .and_then(|c| c.as_str())
                                    .map(ToString::to_string);
                                width = st.get("width").and_then(|v| v.as_u64()).map(|v| v as u32);
                                height =
                                    st.get("height").and_then(|v| v.as_u64()).map(|v| v as u32);
                            }
                            Some("audio") if audio_codec.is_none() => {
                                audio_codec = st
                                    .get("codec_name")
                                    .and_then(|c| c.as_str())
                                    .map(ToString::to_string);
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        }
    }

    let sidecar = ScarletSidecar {
        source_url: source_url.to_string(),
        saved_path: video_path.to_string_lossy().to_string(),
        bytes,
        duration_s,
        width,
        height,
        video_codec,
        audio_codec,
        ready_for_scarlet: true,
        created_at: Utc::now().to_rfc3339(),
    };
    let sidecar_path = PathBuf::from(format!("{}.edgier.json", video_path.to_string_lossy()));
    let json = serde_json::to_vec_pretty(&sidecar)?;
    fs::write(&sidecar_path, json)?;
    Ok(sidecar_path)
}

pub fn resolve_downloads_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("EDGIER_DOWNLOADS_DIR") {
        let t = override_dir.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE") {
        return PathBuf::from(home).join("Downloads").join("EdgierMedia");
    }
    PathBuf::from("EdgierMedia")
}

fn classify_media_kind(url: &str, ct: &str) -> Option<MediaKind> {
    let lower_ct = ct.to_ascii_lowercase();
    let path = Url::parse(url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| url.to_ascii_lowercase());

    if lower_ct.contains("mpegurl") || path.ends_with(".m3u8") {
        Some(MediaKind::Hls)
    } else if lower_ct.contains("video/webm") || path.ends_with(".webm") {
        Some(MediaKind::Webm)
    } else if lower_ct.contains("video/mp4")
        || lower_ct.contains("video/x-matroska")
        || lower_ct.starts_with("video/")
        || path.ends_with(".mp4")
        || path.ends_with(".m4v")
    {
        Some(MediaKind::Mp4)
    } else {
        None
    }
}

fn classify_image_kind(url: &str) -> Option<MediaKind> {
    let path = Url::parse(url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| url.to_ascii_lowercase());
    if [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".svg"]
        .iter()
        .any(|ext| path.ends_with(ext))
    {
        Some(MediaKind::Image)
    } else {
        None
    }
}

fn derive_image_ext(raw: &str) -> &'static str {
    let path = Url::parse(raw)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| raw.trim().to_ascii_lowercase());
    if path.ends_with(".jpg") {
        "jpg"
    } else if path.ends_with(".jpeg") {
        "jpeg"
    } else if path.ends_with(".webp") {
        "webp"
    } else if path.ends_with(".gif") {
        "gif"
    } else if path.ends_with(".avif") {
        "avif"
    } else if path.ends_with(".svg") {
        "svg"
    } else {
        "png"
    }
}

fn has_known_image_ext(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".svg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn derive_filename_hint(url: &str, kind: &MediaKind) -> String {
    let ext = match kind {
        MediaKind::Webm => "webm",
        MediaKind::Mp4 | MediaKind::Hls => "mp4",
        MediaKind::Image => derive_image_ext(url),
    };
    if let Ok(u) = Url::parse(url) {
        if let Some(seg) = u.path_segments().and_then(|mut s| s.rfind(|p| !p.is_empty())) {
            let base = seg
                .strip_suffix(".m3u8")
                .or_else(|| seg.strip_suffix(".mp4"))
                .or_else(|| seg.strip_suffix(".webm"))
                .or_else(|| {
                    [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".svg"]
                        .iter()
                        .find_map(|e| seg.strip_suffix(e))
                })
                .unwrap_or(seg);
            let clean: String = base
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            if !clean.is_empty() && clean.len() <= 64 {
                return format!("{clean}.{ext}");
            }
        }
        if let Some(host) = u.host_str() {
            let h: String = host
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                .collect();
            return format!("{h}-{}.{ext}", Utc::now().format("%Y%m%d-%H%M%S"));
        }
    }
    let prefix = if *kind == MediaKind::Image {
        "edgier-image"
    } else {
        "edgier-video"
    };
    format!("{prefix}-{}.{ext}", Utc::now().format("%Y%m%d-%H%M%S"))
}

fn sanitize_filename(raw: &str, kind: &MediaKind, source_url: &str) -> String {
    let ext = match kind {
        MediaKind::Webm => "webm",
        MediaKind::Mp4 | MediaKind::Hls => "mp4",
        MediaKind::Image => {
            if has_known_image_ext(raw) {
                derive_image_ext(raw)
            } else {
                derive_image_ext(source_url)
            }
        }
    };
    let last_seg = raw.trim().rsplit(['/', '\\']).next().unwrap_or("media");
    let stem = last_seg
        .trim_end_matches(".mp4")
        .trim_end_matches(".webm")
        .trim_end_matches(".m3u8")
        .trim_end_matches(".png")
        .trim_end_matches(".jpg")
        .trim_end_matches(".jpeg")
        .trim_end_matches(".webp")
        .trim_end_matches(".gif")
        .trim_end_matches(".avif")
        .trim_end_matches(".svg");
    let clean: String = stem
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let fallback = if *kind == MediaKind::Image {
        "edgier-image"
    } else {
        "edgier-video"
    };
    let final_stem = if clean.trim_matches('.').is_empty() {
        fallback
    } else {
        clean.trim_matches('.')
    };
    format!("{final_stem}.{ext}")
}

fn unique_dest_path(dir: &Path, filename: &str) -> PathBuf {
    let candidate = dir.join(filename);
    if !candidate.exists() {
        return candidate;
    }
    let stem = candidate
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("video");
    let ext = candidate
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("mp4");
    for idx in 1..1000 {
        let p = dir.join(format!("{stem}-{idx}.{ext}"));
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!("{stem}-{}.{ext}", Uuid::new_v4()))
}
