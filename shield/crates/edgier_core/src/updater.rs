use crate::media_accel::RequestContextHeaders;
use crate::paths::{atomic_write, EdgierPaths};
use crate::state::AppState;
use chrono::{DateTime, Datelike, Local, Timelike, Utc};
use flate2::read::DeflateDecoder;
use flate2::Crc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

pub const DEFAULT_UPDATE_BASE_URL: &str =
    "https://github.com/edsmashd/edgia/releases/latest/download";
const DEFAULT_GITHUB_API_LATEST_URL: &str =
    "https://api.github.com/repos/edsmashd/edgia/releases/latest";
const MAX_ZIP_BYTES: usize = 150 * 1024 * 1024;
const MAX_EXTRACTED_TOTAL_BYTES: u64 = 350 * 1024 * 1024;
const MAX_EXTRACTED_ENTRIES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateMode {
    Automatic,
    Scheduled,
    Manual,
}

impl Default for UpdateMode {
    fn default() -> Self {
        Self::Automatic
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleCadence {
    Daily,
    Weekly,
}

impl Default for ScheduleCadence {
    fn default() -> Self {
        Self::Daily
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdateConfig {
    pub enabled: bool,
    pub mode: UpdateMode,
    pub check_interval_hours: u32,
    pub schedule_cadence: ScheduleCadence,
    /// 0 = Sunday .. 6 = Saturday (used when schedule_cadence == Weekly)
    pub schedule_day: u8,
    /// 0..=23 local hour
    pub schedule_hour: u8,
    /// 0..=59 local minute
    pub schedule_minute: u8,
    /// Safety guard: release installs (no .git) always auto-apply; git dev checkouts opt-in.
    pub allow_update_git_checkout: bool,
}

impl Default for UpdateConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            mode: UpdateMode::Automatic,
            check_interval_hours: 6,
            schedule_cadence: ScheduleCadence::Daily,
            schedule_day: 0,
            schedule_hour: 3,
            schedule_minute: 0,
            allow_update_git_checkout: false,
        }
    }
}

impl UpdateConfig {
    pub fn sanitize(&mut self) {
        self.check_interval_hours = self.check_interval_hours.clamp(1, 168);
        self.schedule_day = self.schedule_day.min(6);
        self.schedule_hour = self.schedule_hour.min(23);
        self.schedule_minute = self.schedule_minute.min(59);
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdateConfigPatch {
    pub enabled: Option<bool>,
    pub mode: Option<UpdateMode>,
    pub check_interval_hours: Option<u32>,
    pub schedule_cadence: Option<ScheduleCadence>,
    pub schedule_day: Option<u8>,
    pub schedule_hour: Option<u8>,
    pub schedule_minute: Option<u8>,
    pub allow_update_git_checkout: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdateState {
    pub status: String,
    pub latest_version: Option<String>,
    pub latest_tag: Option<String>,
    pub latest_commit: Option<String>,
    pub published_at: Option<String>,
    pub release_notes: Option<String>,
    pub download_url: Option<String>,
    pub checksums_url: Option<String>,
    pub sha256: Option<String>,
    pub staged_version: Option<String>,
    pub staged_dir: Option<String>,
    pub staged_at: Option<String>,
    pub last_checked_at: Option<String>,
    pub last_scheduled_run_key: Option<String>,
    pub last_applied_version: Option<String>,
    pub last_applied_at: Option<String>,
    pub last_error: Option<String>,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            latest_version: None,
            latest_tag: None,
            latest_commit: None,
            published_at: None,
            release_notes: None,
            download_url: None,
            checksums_url: None,
            sha256: None,
            staged_version: None,
            staged_dir: None,
            staged_at: None,
            last_checked_at: None,
            last_scheduled_run_key: None,
            last_applied_version: None,
            last_applied_at: None,
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateStatusResponse {
    pub ok: bool,
    pub installed_version: String,
    pub update_available: bool,
    pub staged_ready: bool,
    pub is_git_checkout: bool,
    pub install_root: Option<String>,
    pub config: UpdateConfig,
    pub state: UpdateState,
}

#[derive(Debug, Clone, Deserialize)]
struct LatestManifest {
    version: String,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    commit: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    download_url: Option<String>,
    #[serde(default)]
    checksums_url: Option<String>,
    #[serde(default)]
    notes: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseApi {
    tag_name: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    target_commitish: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    browser_download_url: String,
}

pub struct UpdateManager {
    paths: EdgierPaths,
    config: RwLock<UpdateConfig>,
    state: RwLock<UpdateState>,
    op_in_flight: AtomicBool,
}

impl UpdateManager {
    pub fn load(paths: EdgierPaths) -> Self {
        let mut config = fs::read_to_string(paths.update_config_path())
            .ok()
            .and_then(|s| serde_json::from_str::<UpdateConfig>(&s).ok())
            .unwrap_or_default();
        config.sanitize();

        let mut state = fs::read_to_string(paths.update_state_path())
            .ok()
            .and_then(|s| serde_json::from_str::<UpdateState>(&s).ok())
            .unwrap_or_default();

        // Fold any recent launcher apply record into persistent state
        if let Ok(raw) = fs::read_to_string(paths.last_applied_ini_path()) {
            let mut applied_ver = None;
            let mut applied_at = None;
            for line in raw.lines() {
                if let Some((k, v)) = line.split_once('=') {
                    let k = k.trim();
                    let v = v.trim();
                    if k == "version" && !v.is_empty() {
                        applied_ver = Some(v.to_string());
                    } else if k == "applied_at" && !v.is_empty() {
                        applied_at = Some(v.to_string());
                    }
                }
            }
            if let Some(v) = applied_ver {
                state.last_applied_version = Some(v);
                state.last_applied_at = applied_at.or_else(|| Some(Utc::now().to_rfc3339()));
                state.staged_version = None;
                state.staged_dir = None;
                state.staged_at = None;
                state.status = "up_to_date".to_string();
                state.last_error = None;
            }
            let _ = fs::remove_file(paths.last_applied_ini_path());
        }

        // Reconcile staged status with pending-update.ini & currently installed version
        let installed = read_installed_version(find_install_root().as_deref());
        let pending_exists = paths.pending_update_ini_path().is_file();
        if let Some(ref staged_v) = state.staged_version.clone() {
            if !pending_exists || !is_newer_version(&installed, staged_v) {
                state.staged_version = None;
                state.staged_dir = None;
                state.staged_at = None;
                if state.status == "staged" {
                    state.status = "up_to_date".to_string();
                }
            }
        }
        if state.status == "checking" || state.status == "downloading" {
            state.status = "idle".to_string();
        }

        let mgr = Self {
            paths,
            config: RwLock::new(config),
            state: RwLock::new(state),
            op_in_flight: AtomicBool::new(false),
        };
        let _ = mgr.persist_state();
        mgr
    }

    pub fn config_snapshot(&self) -> UpdateConfig {
        self.config
            .read()
            .expect("update config lock poisoned")
            .clone()
    }

    pub fn state_snapshot(&self) -> UpdateState {
        self.state
            .read()
            .expect("update state lock poisoned")
            .clone()
    }

    pub fn status_response(&self) -> UpdateStatusResponse {
        let install_root = find_install_root();
        let installed = read_installed_version(install_root.as_deref());
        let is_git = is_git_checkout(install_root.as_deref());
        let cfg = self.config_snapshot();
        let st = self.state_snapshot();
        let update_available = st
            .latest_version
            .as_deref()
            .map(|lv| is_newer_version(&installed, lv))
            .unwrap_or(false);
        let staged_ready = self.paths.pending_update_ini_path().is_file()
            && st
                .staged_version
                .as_deref()
                .map(|sv| is_newer_version(&installed, sv))
                .unwrap_or(false);

        UpdateStatusResponse {
            ok: true,
            installed_version: installed,
            update_available,
            staged_ready,
            is_git_checkout: is_git,
            install_root: install_root.map(|p| p.to_string_lossy().into_owned()),
            config: cfg,
            state: st,
        }
    }

    pub fn update_config(&self, patch: UpdateConfigPatch) -> anyhow::Result<UpdateConfig> {
        let updated = {
            let mut guard = self.config.write().expect("update config lock poisoned");
            if let Some(v) = patch.enabled {
                guard.enabled = v;
            }
            if let Some(v) = patch.mode {
                guard.mode = v;
            }
            if let Some(v) = patch.check_interval_hours {
                guard.check_interval_hours = v;
            }
            if let Some(v) = patch.schedule_cadence {
                guard.schedule_cadence = v;
            }
            if let Some(v) = patch.schedule_day {
                guard.schedule_day = v;
            }
            if let Some(v) = patch.schedule_hour {
                guard.schedule_hour = v;
            }
            if let Some(v) = patch.schedule_minute {
                guard.schedule_minute = v;
            }
            if let Some(v) = patch.allow_update_git_checkout {
                guard.allow_update_git_checkout = v;
            }
            guard.sanitize();
            guard.clone()
        };

        let bytes = serde_json::to_vec_pretty(&updated)?;
        atomic_write(&self.paths.update_config_path(), &bytes)?;

        // Refresh pending-update.ini allow_git_overwrite flag if an update is already staged
        if self.paths.pending_update_ini_path().is_file() {
            let st = self.state_snapshot();
            if let (Some(ver), Some(dir), Some(sha)) =
                (st.staged_version, st.staged_dir, st.sha256)
            {
                let staged_at = st.staged_at.unwrap_or_else(|| Utc::now().to_rfc3339());
                let _ = write_pending_update_ini(
                    &self.paths.pending_update_ini_path(),
                    &ver,
                    &dir,
                    &sha,
                    &staged_at,
                    updated.allow_update_git_checkout,
                );
            }
        }

        Ok(updated)
    }

    pub fn cancel_staged(&self) -> anyhow::Result<()> {
        let _ = fs::remove_file(self.paths.pending_update_ini_path());
        if self.paths.staged_updates_dir().exists() {
            let _ = fs::remove_dir_all(self.paths.staged_updates_dir());
        }
        {
            let mut st = self.state.write().expect("update state lock poisoned");
            st.staged_version = None;
            st.staged_dir = None;
            st.staged_at = None;
            if st.status == "staged" {
                let installed = read_installed_version(find_install_root().as_deref());
                let avail = st
                    .latest_version
                    .as_deref()
                    .map(|lv| is_newer_version(&installed, lv))
                    .unwrap_or(false);
                st.status = if avail {
                    "update_available".to_string()
                } else {
                    "up_to_date".to_string()
                };
            }
        }
        self.persist_state()
    }

    pub async fn check_updates(
        &self,
        socks_upstream: Option<&str>,
        auto_stage: bool,
        scheduled_run_key: Option<String>,
    ) -> anyhow::Result<UpdateStatusResponse> {
        if self
            .op_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            anyhow::bail!("An update check or download is already in progress");
        }
        let _guard = InFlightReset(&self.op_in_flight);

        {
            let mut st = self.state.write().expect("update state lock poisoned");
            st.status = "checking".to_string();
            st.last_error = None;
        }

        let installed = read_installed_version(find_install_root().as_deref());
        let fetched = fetch_latest_manifest(socks_upstream).await;

        let manifest = match fetched {
            Ok(m) => m,
            Err(err) => {
                {
                    let mut st = self.state.write().expect("update state lock poisoned");
                    st.status = "error".to_string();
                    st.last_checked_at = Some(Utc::now().to_rfc3339());
                    st.last_error = Some(err.to_string());
                }
                let _ = self.persist_state();
                return Err(err);
            }
        };

        let clean_ver = normalize_version(&manifest.version);
        let newer = is_newer_version(&installed, &clean_ver);
        let already_staged = self.paths.pending_update_ini_path().is_file()
            && self
                .state_snapshot()
                .staged_version
                .as_deref()
                .map(|sv| normalize_version(sv) == clean_ver)
                .unwrap_or(false);

        {
            let mut st = self.state.write().expect("update state lock poisoned");
            st.latest_version = Some(clean_ver.clone());
            st.latest_tag = manifest
                .tag
                .clone()
                .or_else(|| Some(format!("v{clean_ver}")));
            st.latest_commit = manifest.commit.clone();
            st.published_at = manifest.published_at.clone();
            st.release_notes = manifest.notes.clone();
            st.download_url = manifest.download_url.clone();
            st.checksums_url = manifest.checksums_url.clone();
            if let Some(ref sha) = manifest.sha256 {
                st.sha256 = Some(sha.to_ascii_lowercase());
            }
            st.last_checked_at = Some(Utc::now().to_rfc3339());
            if let Some(key) = scheduled_run_key {
                st.last_scheduled_run_key = Some(key);
            }
            st.last_error = None;
            st.status = if !newer {
                "up_to_date".to_string()
            } else if already_staged {
                "staged".to_string()
            } else {
                "update_available".to_string()
            };
        }
        let _ = self.persist_state();

        if newer && auto_stage && !already_staged {
            self.stage_latest_inner(socks_upstream).await?;
        }

        Ok(self.status_response())
    }

    pub async fn stage_update(
        &self,
        socks_upstream: Option<&str>,
    ) -> anyhow::Result<UpdateStatusResponse> {
        if self
            .op_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            anyhow::bail!("An update check or download is already in progress");
        }
        let _guard = InFlightReset(&self.op_in_flight);

        // If we haven't checked yet or have no download_url, fetch metadata first
        let needs_check = {
            let st = self.state_snapshot();
            st.latest_version.is_none() || st.download_url.is_none()
        };
        if needs_check {
            let manifest = fetch_latest_manifest(socks_upstream).await?;
            let clean_ver = normalize_version(&manifest.version);
            let mut st = self.state.write().expect("update state lock poisoned");
            st.latest_version = Some(clean_ver.clone());
            st.latest_tag = manifest.tag.or_else(|| Some(format!("v{clean_ver}")));
            st.latest_commit = manifest.commit;
            st.published_at = manifest.published_at;
            st.release_notes = manifest.notes;
            st.download_url = manifest.download_url;
            st.checksums_url = manifest.checksums_url;
            st.sha256 = manifest.sha256.map(|s| s.to_ascii_lowercase());
            st.last_checked_at = Some(Utc::now().to_rfc3339());
        }

        let installed = read_installed_version(find_install_root().as_deref());
        let latest = self
            .state_snapshot()
            .latest_version
            .ok_or_else(|| anyhow::anyhow!("No release version available to stage"))?;
        if !is_newer_version(&installed, &latest) {
            {
                let mut st = self.state.write().expect("update state lock poisoned");
                st.status = "up_to_date".to_string();
                st.last_error = None;
            }
            let _ = self.persist_state();
            return Ok(self.status_response());
        }

        self.stage_latest_inner(socks_upstream).await?;
        Ok(self.status_response())
    }

    async fn stage_latest_inner(&self, socks_upstream: Option<&str>) -> anyhow::Result<()> {
        let st_snap = self.state_snapshot();
        let target_ver = st_snap
            .latest_version
            .clone()
            .ok_or_else(|| anyhow::anyhow!("Missing latest_version"))?;
        let base_url = update_base_url();
        let download_url = st_snap
            .download_url
            .clone()
            .unwrap_or_else(|| format!("{}/edgia-win64.zip", base_url.trim_end_matches('/')));
        let checksums_url = st_snap
            .checksums_url
            .clone()
            .unwrap_or_else(|| format!("{}/checksums.txt", base_url.trim_end_matches('/')));

        validate_update_url(&download_url)?;
        validate_update_url(&checksums_url)?;

        {
            let mut st = self.state.write().expect("update state lock poisoned");
            st.status = "downloading".to_string();
            st.last_error = None;
        }
        let _ = self.persist_state();

        let result: anyhow::Result<()> = async {
            let expected_sha = match st_snap.sha256.as_deref().and_then(normalize_sha256) {
                Some(h) => h,
                None => {
                    let ctx = updater_request_headers();
                    let resp = crate::proxy::fetch_upstream_simple(
                        "GET",
                        &checksums_url,
                        None,
                        &ctx,
                        socks_upstream,
                    )
                    .await?;
                    if !(200..300).contains(&resp.status) {
                        anyhow::bail!("checksums.txt returned HTTP {}", resp.status);
                    }
                    let txt = String::from_utf8_lossy(&resp.body);
                    parse_checksum_for_asset(&txt, "edgia-win64.zip").ok_or_else(|| {
                        anyhow::anyhow!("checksums.txt missing valid SHA-256 for edgia-win64.zip")
                    })?
                }
            };

            let ctx = updater_request_headers();
            let zip_resp = crate::proxy::fetch_upstream_simple(
                "GET",
                &download_url,
                None,
                &ctx,
                socks_upstream,
            )
            .await?;
            if !(200..300).contains(&zip_resp.status) {
                anyhow::bail!("Release archive returned HTTP {}", zip_resp.status);
            }
            if zip_resp.body.is_empty() || zip_resp.body.len() > MAX_ZIP_BYTES {
                anyhow::bail!(
                    "Release archive size out of bounds ({} bytes)",
                    zip_resp.body.len()
                );
            }

            let actual_sha = hex::encode(Sha256::digest(&zip_resp.body));
            if !actual_sha.eq_ignore_ascii_case(&expected_sha) {
                anyhow::bail!(
                    "SHA-256 verification failed for edgia-win64.zip (expected {expected_sha}, got {actual_sha})"
                );
            }

            let staged_root = self.paths.staged_updates_dir();
            fs::create_dir_all(&staged_root)?;
            let target_dir = staged_root.join(sanitize_version_dir(&target_ver));
            let tmp_dir = staged_root.join(format!("{}.tmp", sanitize_version_dir(&target_ver)));
            if tmp_dir.exists() {
                let _ = fs::remove_dir_all(&tmp_dir);
            }
            fs::create_dir_all(&tmp_dir)?;

            extract_zip_safely(&zip_resp.body, &tmp_dir)?;

            // Sanity-check essential payload files before promoting to staged
            if !tmp_dir.join("extension").join("manifest.json").is_file() {
                let _ = fs::remove_dir_all(&tmp_dir);
                anyhow::bail!("Release archive missing extension/manifest.json");
            }
            if !tmp_dir
                .join("shield")
                .join("target")
                .join("release")
                .join("edgier-shield.exe")
                .is_file()
            {
                let _ = fs::remove_dir_all(&tmp_dir);
                anyhow::bail!("Release archive missing shield/target/release/edgier-shield.exe");
            }

            if target_dir.exists() {
                let _ = fs::remove_dir_all(&target_dir);
            }
            fs::rename(&tmp_dir, &target_dir)?;

            let staged_at = Utc::now().to_rfc3339();
            let cfg = self.config_snapshot();
            let staged_dir_str = target_dir.to_string_lossy().into_owned();
            write_pending_update_ini(
                &self.paths.pending_update_ini_path(),
                &target_ver,
                &staged_dir_str,
                &actual_sha,
                &staged_at,
                cfg.allow_update_git_checkout,
            )?;

            {
                let mut st = self.state.write().expect("update state lock poisoned");
                st.status = "staged".to_string();
                st.sha256 = Some(actual_sha);
                st.staged_version = Some(target_ver);
                st.staged_dir = Some(staged_dir_str);
                st.staged_at = Some(staged_at);
                st.last_error = None;
            }
            self.persist_state()?;
            Ok(())
        }
        .await;

        if let Err(ref err) = result {
            {
                let mut st = self.state.write().expect("update state lock poisoned");
                st.status = "error".to_string();
                st.last_error = Some(err.to_string());
            }
            let _ = self.persist_state();
        }
        result
    }

    pub fn spawn_apply_and_restart(&self) -> anyhow::Result<String> {
        let status = self.status_response();
        if !status.staged_ready {
            anyhow::bail!("No verified update is currently staged");
        }
        let target_ver = status
            .state
            .staged_version
            .clone()
            .unwrap_or_else(|| "unknown".to_string());

        let skip_spawn = std::env::var("EDGIER_TEST_NO_SPAWN")
            .map(|v| v.trim() == "1")
            .unwrap_or(false);
        if skip_spawn {
            return Ok(target_ver);
        }

        let install_root = find_install_root()
            .ok_or_else(|| anyhow::anyhow!("Could not locate Edgia installation directory"))?;
        let launcher_exe = install_root
            .join("shield")
            .join("target")
            .join("release")
            .join("edgier-launcher.exe");
        if !launcher_exe.is_file() {
            anyhow::bail!(
                "edgier-launcher.exe not found at {}",
                launcher_exe.display()
            );
        }

        let mut cmd = std::process::Command::new(&launcher_exe);
        cmd.arg("--apply-update-and-relaunch")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const DETACHED_PROCESS: u32 = 0x0000_0008;
            cmd.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
        }
        cmd.spawn()?;
        Ok(target_ver)
    }

    fn persist_state(&self) -> anyhow::Result<()> {
        let snapshot = self.state_snapshot();
        let bytes = serde_json::to_vec_pretty(&snapshot)?;
        atomic_write(&self.paths.update_state_path(), &bytes)?;
        Ok(())
    }
}

struct InFlightReset<'a>(&'a AtomicBool);
impl Drop for InFlightReset<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub fn spawn_update_scheduler(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let disabled = std::env::var("EDGIER_DISABLE_AUTO_UPDATE")
            .map(|v| v.trim() == "1")
            .unwrap_or(false);
        let test_sandbox = std::env::var_os("EDGIER_DATA_DIR").is_some();
        if disabled || test_sandbox {
            return;
        }

        // Wait 45s after Shield starts so browser cold-start stays 100% uncontested.
        tokio::time::sleep(Duration::from_secs(45)).await;

        let mut tick = tokio::time::interval(Duration::from_secs(15 * 60));
        loop {
            tick.tick().await;
            if crate::win_qos::is_high_priority_session(&state) {
                continue;
            }
            let cfg = state.updater.config_snapshot();
            let st = state.updater.state_snapshot();
            let now_local = Local::now();
            if let Some(run_key) = evaluate_background_due(&cfg, &st, now_local) {
                let auto_stage = matches!(cfg.mode, UpdateMode::Automatic | UpdateMode::Scheduled);
                let socks = state
                    .config
                    .read()
                    .expect("config lock poisoned")
                    .socks_upstream
                    .clone();
                match state
                    .updater
                    .check_updates(socks.as_deref(), auto_stage, run_key)
                    .await
                {
                    Ok(res) => {
                        if res.staged_ready {
                            if let Some(sv) = res.state.staged_version {
                                tracing::info!(
                                    "Edgia update v{sv} staged in background (will apply on next launch)"
                                );
                                state.push_event(
                                    "update_staged",
                                    "github.com",
                                    format!("Edgia v{sv} staged for next restart"),
                                );
                            }
                        }
                    }
                    Err(err) => {
                        tracing::debug!("Background update check skipped/failed: {err}");
                    }
                }
            }
        }
    })
}

/// Returns `Some(optional_scheduled_run_key)` when a background check should run now.
pub fn evaluate_background_due(
    cfg: &UpdateConfig,
    state: &UpdateState,
    now_local: DateTime<Local>,
) -> Option<Option<String>> {
    if !cfg.enabled {
        return None;
    }

    match cfg.mode {
        UpdateMode::Automatic | UpdateMode::Manual => {
            let interval_secs = (cfg.check_interval_hours.clamp(1, 168) as i64) * 3600;
            let due = match state
                .last_checked_at
                .as_deref()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            {
                None => true,
                Some(last) => {
                    let elapsed = now_local
                        .with_timezone(&Utc)
                        .signed_duration_since(last.with_timezone(&Utc))
                        .num_seconds();
                    elapsed >= interval_secs
                }
            };
            if due {
                Some(None)
            } else {
                None
            }
        }
        UpdateMode::Scheduled => {
            let key = match cfg.schedule_cadence {
                ScheduleCadence::Daily => now_local.format("%Y-%m-%d").to_string(),
                ScheduleCadence::Weekly => {
                    let today_dow = now_local.weekday().num_days_from_sunday() as u8;
                    if today_dow != cfg.schedule_day.min(6) {
                        return None;
                    }
                    let iso = now_local.iso_week();
                    format!("{:04}-W{:02}", iso.year(), iso.week())
                }
            };
            if state.last_scheduled_run_key.as_deref() == Some(key.as_str()) {
                return None;
            }
            let now_mins = now_local.hour() * 60 + now_local.minute();
            let sched_mins = (cfg.schedule_hour.min(23) as u32) * 60 + (cfg.schedule_minute.min(59) as u32);
            if now_mins >= sched_mins {
                Some(Some(key))
            } else {
                None
            }
        }
    }
}

pub fn normalize_version(raw: &str) -> String {
    raw.trim()
        .trim_start_matches(['v', 'V'])
        .trim()
        .to_string()
}

pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let clean = normalize_version(raw);
    let main_part = clean.split(['-', '+']).next().unwrap_or("");
    let mut parts = main_part.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(installed: &str, candidate: &str) -> bool {
    match (parse_semver(installed), parse_semver(candidate)) {
        (Some(a), Some(b)) => b > a,
        _ => false,
    }
}

pub fn find_install_root() -> Option<PathBuf> {
    if let Ok(override_root) = std::env::var("EDGIER_INSTALL_ROOT") {
        let trimmed = override_root.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                return Some(p);
            }
        }
    }
    let exe = std::env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        if ancestor.join("launcher").join("edgier-launch.ps1").is_file() {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

pub fn is_git_checkout(install_root: Option<&Path>) -> bool {
    install_root
        .map(|root| root.join(".git").exists())
        .unwrap_or(false)
}

pub fn read_installed_version(install_root: Option<&Path>) -> String {
    if let Some(root) = install_root {
        let manifest_path = root.join("extension").join("manifest.json");
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(v) = val.get("version").and_then(|v| v.as_str()) {
                    let clean = normalize_version(v);
                    if !clean.is_empty() {
                        return clean;
                    }
                }
            }
        }
    }
    env!("CARGO_PKG_VERSION").to_string()
}

fn update_base_url() -> String {
    if let Ok(custom) = std::env::var("EDGIER_UPDATE_BASE_URL") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return trimmed.trim_end_matches('/').to_string();
        }
    }
    DEFAULT_UPDATE_BASE_URL.to_string()
}

fn validate_update_url(url: &str) -> anyhow::Result<()> {
    let parsed = url::Url::parse(url)?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" => {
            let test_override = std::env::var("EDGIER_UPDATE_BASE_URL")
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
            let is_loopback = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"));
            if test_override && is_loopback {
                Ok(())
            } else {
                anyhow::bail!("Refusing non-HTTPS update URL: {url}")
            }
        }
        other => anyhow::bail!("Unsupported update URL scheme: {other}"),
    }
}

fn updater_request_headers() -> RequestContextHeaders {
    RequestContextHeaders {
        user_agent: Some("Edgia-Updater/1.0".to_string()),
        ..Default::default()
    }
}

async fn fetch_latest_manifest(socks_upstream: Option<&str>) -> anyhow::Result<LatestManifest> {
    let base = update_base_url();
    let latest_url = format!("{}/latest.json", base.trim_end_matches('/'));
    validate_update_url(&latest_url)?;
    let ctx = updater_request_headers();

    if let Ok(resp) =
        crate::proxy::fetch_upstream_simple("GET", &latest_url, None, &ctx, socks_upstream).await
    {
        if (200..300).contains(&resp.status) {
            let mut m: LatestManifest = serde_json::from_slice(&resp.body)?;
            if m.download_url.is_none() {
                m.download_url = Some(format!("{}/edgia-win64.zip", base.trim_end_matches('/')));
            }
            if m.checksums_url.is_none() {
                m.checksums_url = Some(format!("{}/checksums.txt", base.trim_end_matches('/')));
            }
            return Ok(m);
        }
    }

    // Fallback to GitHub Releases API only when using default GitHub base
    if base != DEFAULT_UPDATE_BASE_URL {
        anyhow::bail!("Failed to fetch release manifest from {latest_url}");
    }

    let api_resp = crate::proxy::fetch_upstream_simple(
        "GET",
        DEFAULT_GITHUB_API_LATEST_URL,
        None,
        &ctx,
        socks_upstream,
    )
    .await?;
    if !(200..300).contains(&api_resp.status) {
        anyhow::bail!(
            "GitHub Releases API returned HTTP {}",
            api_resp.status
        );
    }
    let rel: GitHubReleaseApi = serde_json::from_slice(&api_resp.body)?;
    let zip_url = rel
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case("edgia-win64.zip"))
        .map(|a| a.browser_download_url.clone())
        .ok_or_else(|| anyhow::anyhow!("Latest GitHub release is missing edgia-win64.zip"))?;
    let checksums_url = rel
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case("checksums.txt"))
        .map(|a| a.browser_download_url.clone());

    Ok(LatestManifest {
        version: normalize_version(&rel.tag_name),
        tag: Some(rel.tag_name),
        commit: rel.target_commitish,
        published_at: rel.published_at,
        sha256: None,
        download_url: Some(zip_url),
        checksums_url,
        notes: rel.body,
    })
}

pub fn normalize_sha256(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(trimmed)
    } else {
        None
    }
}

pub fn parse_checksum_for_asset(checksums_text: &str, asset_name: &str) -> Option<String> {
    for line in checksums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?.trim_start_matches('*');
        if name.eq_ignore_ascii_case(asset_name) {
            if let Some(valid) = normalize_sha256(hash) {
                return Some(valid);
            }
        }
    }
    None
}

fn sanitize_version_dir(ver: &str) -> String {
    ver.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn write_pending_update_ini(
    path: &Path,
    version: &str,
    staged_dir: &str,
    sha256: &str,
    staged_at: &str,
    allow_git_overwrite: bool,
) -> anyhow::Result<()> {
    let flag = if allow_git_overwrite { "1" } else { "0" };
    let body = format!(
        "version={version}\nstaged_dir={staged_dir}\nsha256={sha256}\nstaged_at={staged_at}\nallow_git_overwrite={flag}\n"
    );
    atomic_write(path, body.as_bytes())?;
    Ok(())
}

fn read_u16_le(data: &[u8], off: usize) -> anyhow::Result<u16> {
    let slice = data
        .get(off..off + 2)
        .ok_or_else(|| anyhow::anyhow!("Truncated ZIP u16 at {off}"))?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(data: &[u8], off: usize) -> anyhow::Result<u32> {
    let slice = data
        .get(off..off + 4)
        .ok_or_else(|| anyhow::anyhow!("Truncated ZIP u32 at {off}"))?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn validate_relative_zip_path(raw_name: &str) -> anyhow::Result<PathBuf> {
    if raw_name.is_empty() || raw_name.contains('\0') {
        anyhow::bail!("Invalid empty/NUL ZIP entry name");
    }
    let normalized = raw_name.replace('\\', "/");
    if normalized.starts_with('/') || normalized.contains(':') {
        anyhow::bail!("Unsafe absolute/drive path in ZIP entry: {raw_name}");
    }
    let mut clean = PathBuf::new();
    for comp in Path::new(&normalized).components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                anyhow::bail!("Zip-slip path traversal rejected: {raw_name}");
            }
        }
    }
    Ok(clean)
}

/// Pure-Rust ZIP extractor (Stored + Deflate) with CRC-32 verification and strict Zip-Slip protection.
pub fn extract_zip_safely(zip_bytes: &[u8], dest_dir: &Path) -> anyhow::Result<usize> {
    if zip_bytes.len() < 22 {
        anyhow::bail!("ZIP archive too small");
    }

    // Locate End of Central Directory (EOCD) signature 0x06054b50
    let search_start = zip_bytes.len().saturating_sub(65_557);
    let mut eocd_off = None;
    for pos in (search_start..=zip_bytes.len() - 22).rev() {
        if zip_bytes[pos..pos + 4] == [0x50, 0x4b, 0x05, 0x06] {
            let comment_len = read_u16_le(zip_bytes, pos + 20)? as usize;
            if pos + 22 + comment_len == zip_bytes.len() {
                eocd_off = Some(pos);
                break;
            }
        }
    }
    let eocd = eocd_off.ok_or_else(|| anyhow::anyhow!("Invalid ZIP: missing EOCD"))?;
    let total_entries = read_u16_le(zip_bytes, eocd + 10)? as usize;
    let cd_size = read_u32_le(zip_bytes, eocd + 12)? as usize;
    let cd_offset = read_u32_le(zip_bytes, eocd + 16)? as usize;

    if total_entries > MAX_EXTRACTED_ENTRIES {
        anyhow::bail!("ZIP exceeds max entry limit ({total_entries})");
    }
    let cd_end = cd_offset
        .checked_add(cd_size)
        .ok_or_else(|| anyhow::anyhow!("ZIP central directory overflow"))?;
    if cd_end > zip_bytes.len() {
        anyhow::bail!("ZIP central directory out of bounds");
    }

    let mut pos = cd_offset;
    let mut extracted_files = 0usize;
    let mut total_uncompressed: u64 = 0;

    for _ in 0..total_entries {
        if pos + 46 > cd_end || zip_bytes[pos..pos + 4] != [0x50, 0x4b, 0x01, 0x02] {
            anyhow::bail!("Corrupt ZIP central directory header at {pos}");
        }
        let method = read_u16_le(zip_bytes, pos + 10)?;
        let expected_crc = read_u32_le(zip_bytes, pos + 16)?;
        let comp_size = read_u32_le(zip_bytes, pos + 20)? as usize;
        let uncomp_size = read_u32_le(zip_bytes, pos + 24)? as u64;
        let name_len = read_u16_le(zip_bytes, pos + 28)? as usize;
        let extra_len = read_u16_le(zip_bytes, pos + 30)? as usize;
        let comment_len = read_u16_le(zip_bytes, pos + 32)? as usize;
        let lfh_offset = read_u32_le(zip_bytes, pos + 42)? as usize;

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        if name_end > cd_end {
            anyhow::bail!("Truncated ZIP entry filename");
        }
        let raw_name = std::str::from_utf8(&zip_bytes[name_start..name_end])
            .map_err(|_| anyhow::anyhow!("Non-UTF8 ZIP entry name"))?;
        let is_dir = raw_name.ends_with('/') || raw_name.ends_with('\\');
        let rel_path = validate_relative_zip_path(raw_name)?;

        pos = name_end + extra_len + comment_len;

        if rel_path.as_os_str().is_empty() {
            continue;
        }
        let out_path = dest_dir.join(&rel_path);
        if is_dir {
            fs::create_dir_all(&out_path)?;
            continue;
        }

        total_uncompressed = total_uncompressed
            .checked_add(uncomp_size)
            .ok_or_else(|| anyhow::anyhow!("ZIP uncompressed size overflow"))?;
        if total_uncompressed > MAX_EXTRACTED_TOTAL_BYTES {
            anyhow::bail!("ZIP exceeds maximum total extracted size");
        }

        if lfh_offset + 30 > zip_bytes.len()
            || zip_bytes[lfh_offset..lfh_offset + 4] != [0x50, 0x4b, 0x03, 0x04]
        {
            anyhow::bail!("Corrupt ZIP local file header at {lfh_offset}");
        }
        let lfh_name_len = read_u16_le(zip_bytes, lfh_offset + 26)? as usize;
        let lfh_extra_len = read_u16_le(zip_bytes, lfh_offset + 28)? as usize;
        let data_start = lfh_offset + 30 + lfh_name_len + lfh_extra_len;
        let data_end = data_start
            .checked_add(comp_size)
            .ok_or_else(|| anyhow::anyhow!("ZIP data range overflow"))?;
        if data_end > zip_bytes.len() {
            anyhow::bail!("Truncated ZIP compressed data for {raw_name}");
        }
        let comp_slice = &zip_bytes[data_start..data_end];

        let decoded: Vec<u8> = match method {
            0 => comp_slice.to_vec(),
            8 => {
                let mut decoder = DeflateDecoder::new(comp_slice);
                let mut out = Vec::with_capacity(uncomp_size.min(16 * 1024 * 1024) as usize);
                decoder
                    .by_ref()
                    .take(MAX_ZIP_BYTES as u64 + 1)
                    .read_to_end(&mut out)?;
                if out.len() > MAX_ZIP_BYTES {
                    anyhow::bail!("ZIP entry exceeds single-file size limit: {raw_name}");
                }
                out
            }
            other => anyhow::bail!("Unsupported ZIP compression method {other} for {raw_name}"),
        };

        if decoded.len() as u64 != uncomp_size {
            anyhow::bail!(
                "ZIP uncompressed size mismatch for {raw_name} (expected {uncomp_size}, got {})",
                decoded.len()
            );
        }

        let mut crc = Crc::new();
        crc.update(&decoded);
        if crc.sum() != expected_crc {
            anyhow::bail!(
                "ZIP CRC-32 mismatch for {raw_name} (expected {expected_crc:#010x}, got {:#010x})",
                crc.sum()
            );
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&out_path, &decoded)?;
        extracted_files += 1;
    }

    Ok(extracted_files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use flate2::write::DeflateEncoder;
    use flate2::Compression;
    use std::io::Write;
    use tempfile::TempDir;

    fn build_test_zip(entries: &[(&str, &[u8], u16)]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut cd = Vec::new();

        for (name, data, method) in entries {
            let lfh_offset = out.len() as u32;
            let mut crc = Crc::new();
            crc.update(data);
            let crc_val = crc.sum();

            let comp = match *method {
                0 => data.to_vec(),
                8 => {
                    let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
                    enc.write_all(data).unwrap();
                    enc.finish().unwrap()
                }
                _ => panic!("unsupported test method"),
            };

            // Local file header
            out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
            out.extend_from_slice(&20u16.to_le_bytes()); // version
            out.extend_from_slice(&0u16.to_le_bytes()); // flags
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes()); // time
            out.extend_from_slice(&0u16.to_le_bytes()); // date
            out.extend_from_slice(&crc_val.to_le_bytes());
            out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes()); // extra len
            out.extend_from_slice(name.as_bytes());
            out.extend_from_slice(&comp);

            // Central directory header
            cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
            cd.extend_from_slice(&20u16.to_le_bytes()); // version made by
            cd.extend_from_slice(&20u16.to_le_bytes()); // version needed
            cd.extend_from_slice(&0u16.to_le_bytes()); // flags
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes()); // time
            cd.extend_from_slice(&0u16.to_le_bytes()); // date
            cd.extend_from_slice(&crc_val.to_le_bytes());
            cd.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes()); // extra
            cd.extend_from_slice(&0u16.to_le_bytes()); // comment
            cd.extend_from_slice(&0u16.to_le_bytes()); // disk
            cd.extend_from_slice(&0u16.to_le_bytes()); // internal attr
            cd.extend_from_slice(&0u32.to_le_bytes()); // external attr
            cd.extend_from_slice(&lfh_offset.to_le_bytes());
            cd.extend_from_slice(name.as_bytes());
        }

        let cd_offset = out.len() as u32;
        let cd_size = cd.len() as u32;
        out.extend_from_slice(&cd);

        // EOCD
        out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn semver_comparison_handles_v_prefix_and_numeric_order() {
        assert!(is_newer_version("0.1.27", "0.1.28"));
        assert!(is_newer_version("0.1.9", "v0.1.10"));
        assert!(is_newer_version("0.1.27", "0.2.0"));
        assert!(!is_newer_version("0.1.28", "0.1.28"));
        assert!(!is_newer_version("0.1.28", "0.1.27"));
    }

    #[test]
    fn checksum_parser_finds_matching_asset() {
        let hash = "a".repeat(64);
        let text = format!("# comment\n{hash}  edgia-win64.zip\n");
        assert_eq!(parse_checksum_for_asset(&text, "edgia-win64.zip"), Some(hash));
        assert_eq!(parse_checksum_for_asset(&text, "other.zip"), None);
    }

    #[test]
    fn schedule_evaluation_respects_mode_and_dedup() {
        let mut cfg = UpdateConfig::default();
        let mut st = UpdateState::default();
        let now = Local.with_ymd_and_hms(2026, 12, 7, 3, 15, 0).unwrap();

        // Disabled -> never due
        cfg.enabled = false;
        assert_eq!(evaluate_background_due(&cfg, &st, now), None);

        // Automatic, never checked -> due
        cfg.enabled = true;
        cfg.mode = UpdateMode::Automatic;
        cfg.check_interval_hours = 6;
        assert_eq!(evaluate_background_due(&cfg, &st, now), Some(None));

        // Checked 1 hour ago -> not due
        st.last_checked_at = Some((now - chrono::Duration::hours(1)).to_rfc3339());
        assert_eq!(evaluate_background_due(&cfg, &st, now), None);

        // Checked 7 hours ago -> due
        st.last_checked_at = Some((now - chrono::Duration::hours(7)).to_rfc3339());
        assert_eq!(evaluate_background_due(&cfg, &st, now), Some(None));

        // Scheduled daily at 03:00, current time 02:30 -> not due
        cfg.mode = UpdateMode::Scheduled;
        cfg.schedule_cadence = ScheduleCadence::Daily;
        cfg.schedule_hour = 3;
        cfg.schedule_minute = 0;
        let early = Local.with_ymd_and_hms(2026, 12, 7, 2, 30, 0).unwrap();
        assert_eq!(evaluate_background_due(&cfg, &st, early), None);

        // At 03:15 -> due with daily key
        assert_eq!(
            evaluate_background_due(&cfg, &st, now),
            Some(Some("2026-12-07".to_string()))
        );

        // Already ran today -> not due again
        st.last_scheduled_run_key = Some("2026-12-07".to_string());
        assert_eq!(evaluate_background_due(&cfg, &st, now), None);

        // Weekly: 2026-12-07 is Monday (dow = 1)
        cfg.schedule_cadence = ScheduleCadence::Weekly;
        st.last_scheduled_run_key = None;
        cfg.schedule_day = 0; // Sunday -> not due on Monday
        assert_eq!(evaluate_background_due(&cfg, &st, now), None);
        cfg.schedule_day = 1; // Monday -> due
        assert!(evaluate_background_due(&cfg, &st, now).is_some());
    }

    #[test]
    fn pure_rust_zip_extractor_supports_stored_deflate_and_blocks_zip_slip() {
        let tmp = TempDir::new().unwrap();
        let zip = build_test_zip(&[
            ("extension/manifest.json", br#"{"version":"0.1.28"}"#, 0),
            (
                "shield/target/release/edgier-shield.exe",
                b"MZ-fake-binary-payload-repeated-repeated-repeated",
                8,
            ),
        ]);
        let count = extract_zip_safely(&zip, tmp.path()).unwrap();
        assert_eq!(count, 2);
        assert_eq!(
            fs::read_to_string(tmp.path().join("extension/manifest.json")).unwrap(),
            r#"{"version":"0.1.28"}"#
        );
        assert_eq!(
            fs::read(tmp.path().join("shield/target/release/edgier-shield.exe")).unwrap(),
            b"MZ-fake-binary-payload-repeated-repeated-repeated"
        );

        // Zip-slip rejection
        let evil_zip = build_test_zip(&[("../escape.txt", b"pwn", 0)]);
        let tmp2 = TempDir::new().unwrap();
        assert!(extract_zip_safely(&evil_zip, tmp2.path()).is_err());
    }

    #[tokio::test]
    async fn end_to_end_check_verify_and_stage_against_mock_release_server() {
        use axum::routing::get;
        use axum::Router;
        use std::sync::Mutex;
        use tokio::net::TcpListener;

        static ENV_GUARD: Mutex<()> = Mutex::new(());
        let _lock = ENV_GUARD.lock().unwrap_or_else(|e| e.into_inner());

        let tmp_install = TempDir::new().unwrap();
        fs::create_dir_all(tmp_install.path().join("extension")).unwrap();
        fs::write(
            tmp_install.path().join("extension").join("manifest.json"),
            r#"{"version":"0.1.27"}"#,
        )
        .unwrap();

        let zip_bytes = build_test_zip(&[
            ("extension/manifest.json", br#"{"version":"0.1.28"}"#, 8),
            ("shield/target/release/edgier-shield.exe", b"new-shield-bin", 8),
            ("shield/target/release/edgier-launcher.exe", b"new-launcher-bin", 0),
        ]);
        let good_sha = hex::encode(Sha256::digest(&zip_bytes));
        let zip_arc = Arc::new(zip_bytes);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");

        let manifest_good = serde_json::json!({
            "version": "0.1.28",
            "tag": "v0.1.28",
            "sha256": good_sha,
            "download_url": format!("{base_url}/edgia-win64.zip"),
            "checksums_url": format!("{base_url}/checksums.txt")
        })
        .to_string();

        let manifest_bad = serde_json::json!({
            "version": "0.1.29",
            "tag": "v0.1.29",
            "sha256": "0".repeat(64),
            "download_url": format!("{base_url}/edgia-win64.zip"),
            "checksums_url": format!("{base_url}/checksums.txt")
        })
        .to_string();

        let z1 = Arc::clone(&zip_arc);
        let app = Router::new()
            .route(
                "/good/latest.json",
                get(move || {
                    let body = manifest_good.clone();
                    async move { body }
                }),
            )
            .route(
                "/bad/latest.json",
                get(move || {
                    let body = manifest_bad.clone();
                    async move { body }
                }),
            )
            .route(
                "/edgia-win64.zip",
                get(move || {
                    let data = Arc::clone(&z1);
                    async move { data.as_ref().clone() }
                }),
            );

        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp_data = TempDir::new().unwrap();
        let paths = EdgierPaths::from_root(tmp_data.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        std::env::set_var("EDGIER_INSTALL_ROOT", tmp_install.path());
        std::env::set_var("EDGIER_UPDATE_BASE_URL", format!("{base_url}/good"));

        let mgr = UpdateManager::load(paths.clone());
        let res = mgr.check_updates(None, true, None).await.unwrap();
        assert_eq!(res.installed_version, "0.1.27");
        assert!(res.update_available);
        assert!(res.staged_ready);
        assert_eq!(res.state.staged_version.as_deref(), Some("0.1.28"));
        assert!(paths.pending_update_ini_path().is_file());

        // Now verify fail-closed SHA-256 mismatch rejection
        mgr.cancel_staged().unwrap();
        std::env::set_var("EDGIER_UPDATE_BASE_URL", format!("{base_url}/bad"));
        let err = mgr.check_updates(None, true, None).await;
        assert!(err.is_err());
        assert!(!paths.pending_update_ini_path().is_file());

        std::env::remove_var("EDGIER_INSTALL_ROOT");
        std::env::remove_var("EDGIER_UPDATE_BASE_URL");
        server.abort();
    }
}
