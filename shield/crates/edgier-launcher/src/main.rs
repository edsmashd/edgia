#![cfg_attr(windows, windows_subsystem = "windows")]

mod jumplist;
mod taskbar;
mod updater;

use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const DEFAULT_BYPASS_LIST: &str = "<-loopback>;127.0.0.1;localhost;*.googlevideo.com;*.googleusercontent.com;*.c.drive.google.com;*.ytimg.com;*.ggpht.com;*.vimeocdn.com;*.mux.com;*.wistia.com;*.wistia.net;*.b-cdn.net;*.cloudflarestream.com;*.videodelivery.net;*.ttvnw.net;*.live-video.net;*.nflxvideo.net;*.nflxso.net;*.nflxext.com;*.nflximg.net;*.aiv-cdn.net;*.aiv-delivery.net;*.pv-cdn.net;*.dssott.com;*.bamgrid.com;*.hulustream.com;*.warnermediacdn.com;*.v.aaplimg.com;*.hls.itunes.apple.com;v.redd.it;*.tiktokcdn.com;*.fbcdn.net;*.cdninstagram.com;*.twimg.com;cdn.jsdelivr.net;cdnjs.cloudflare.com;unpkg.com;*.jwpcdn.com;*.boltdns.net;*.dmcdn.net;meet.google.com;*.meet.google.com;meetings.googleapis.com;meet.googleapis.com;realtime-pa.clients6.google.com;meetings-pa.clients6.google.com;chat-pa.clients6.google.com;workspace-pa.clients6.google.com;www.gstatic.com;*.stun.l.google.com;*.l.google.com;*.1e100.net;*.webrtc.org;*.awswaf.com;challenges.cloudflare.com;*.hcaptcha.com;*.recaptcha.net";
const DEFAULT_ENABLE_FEATURES: &str = "PlatformHEVCDecoderSupport,ParallelDownloading";
const DEFAULT_DISABLE_FEATURES: &str = "msEdgeRoundedContainers,msWindows11MicaTitlebar,TabHoverCardImages,BackgroundVideoTrackOptimization";
const BLANK_WINDOW_URL: &str = "chrome-extension://ednpmdiblmigkopkilpfnmmokcdpeiin/newtab/newtab.html?blank=1";

#[derive(Debug, PartialEq, Eq)]
enum LaunchMode {
    Normal,
    BlankWindow,
    IsolatedWindow,
    InPrivate,
    RefreshJumpList,
    ApplyUpdateAndRelaunch,
    OpenTargets(Vec<String>),
    PassThrough,
}

fn parse_launch_mode(args: &[String]) -> LaunchMode {
    if args.is_empty() {
        return LaunchMode::Normal;
    }
    if args.len() == 1 {
        let a = args[0].as_str();
        if a.eq_ignore_ascii_case("--blank-window") {
            return LaunchMode::BlankWindow;
        }
        if a.eq_ignore_ascii_case("--isolated-window") {
            return LaunchMode::IsolatedWindow;
        }
        if a.eq_ignore_ascii_case("--inprivate") {
            return LaunchMode::InPrivate;
        }
        if a.eq_ignore_ascii_case("--refresh-jumplist") {
            return LaunchMode::RefreshJumpList;
        }
        if a.eq_ignore_ascii_case("--apply-update-and-relaunch") {
            return LaunchMode::ApplyUpdateAndRelaunch;
        }
    }
    if let Some(targets) = extract_open_targets(args) {
        return LaunchMode::OpenTargets(targets);
    }
    LaunchMode::PassThrough
}

#[cfg(windows)]
#[link(name = "shell32")]
extern "system" {
    fn SetCurrentProcessExplicitAppUserModelID(AppID: *const u16) -> i32;
}

#[cfg(windows)]
fn set_app_id() {
    let mut wide: Vec<u16> = "Edgier.Browser".encode_utf16().collect();
    wide.push(0);
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
}

#[cfg(not(windows))]
fn set_app_id() {}

fn find_repo_root() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        if ancestor.join("launcher").join("edgier-launch.ps1").is_file() {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

fn find_launch_script() -> Option<PathBuf> {
    Some(find_repo_root()?.join("launcher").join("edgier-launch.ps1"))
}

fn extract_manifest_version(manifest_json: &str) -> Option<String> {
    let idx = manifest_json.find("\"version\"")?;
    let rest = &manifest_json[idx + "\"version\"".len()..];
    let colon = rest.find(':')?;
    let after_colon = rest[colon + 1..].trim_start();
    let after_quote = after_colon.strip_prefix('"')?;
    let end_quote = after_quote.find('"')?;
    let ver = after_quote[..end_quote].trim();
    if ver.is_empty() {
        None
    } else {
        Some(ver.to_string())
    }
}

/// Detects when the previous Edge session exited unexpectedly (crash, power loss, or forced close)
/// so Edgia can automatically pass `--restore-last-session` and reopen all tabs without a popup bubble.
fn needs_crash_session_restore(prefs_json: &str) -> bool {
    let compact: String = prefs_json.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("\"exit_type\":\"Crashed\"") || compact.contains("\"exited_cleanly\":false")
}

/// Prefer Chromium's discrete/high-performance GPU when on AC power or multi-monitor
/// (avoids cross-adapter 4K fullscreen PCIe copies, 512 MB iGPU VRAM exhaustion, and iGPU
/// dual-encode camera/screen-share deadlocks, while saving battery on unplugged single-screen laptops).
fn should_prefer_high_performance_gpu(on_ac_power: bool, monitor_count: i32) -> bool {
    on_ac_power || monitor_count > 1
}

#[cfg(windows)]
fn detect_prefer_high_performance_gpu() -> bool {
    #[repr(C)]
    #[derive(Default)]
    struct SystemPowerStatus {
        ac_line_status: u8,
        battery_flag: u8,
        battery_life_percent: u8,
        system_status_flag: u8,
        battery_life_time: u32,
        battery_full_life_time: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetSystemPowerStatus(lp_system_power_status: *mut SystemPowerStatus) -> i32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetSystemMetrics(n_index: i32) -> i32;
    }
    const SM_CMONITORS: i32 = 80;
    let mut sps = SystemPowerStatus::default();
    let on_ac = unsafe {
        if GetSystemPowerStatus(&mut sps) != 0 {
            sps.ac_line_status != 0
        } else {
            true
        }
    };
    let monitors = unsafe { GetSystemMetrics(SM_CMONITORS) }.max(1);
    should_prefer_high_performance_gpu(on_ac, monitors)
}

#[cfg(not(windows))]
fn detect_prefer_high_performance_gpu() -> bool {
    false
}

fn purge_stale_sw_cache_if_bumped(repo_root: &Path, profile_dir: &Path) {
    let manifest_path = repo_root.join("extension").join("manifest.json");
    let profile_default = profile_dir.join("Default");
    if !manifest_path.is_file() || !profile_default.is_dir() {
        return;
    }
    let Ok(raw_manifest) = fs::read_to_string(&manifest_path) else {
        return;
    };
    let Some(ext_ver) = extract_manifest_version(&raw_manifest) else {
        return;
    };
    let stamp_path = profile_default.join("sw-version.stamp");
    let prev_ver = fs::read_to_string(&stamp_path)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if ext_ver == prev_ver {
        return;
    }
    if taskbar::is_edgier_profile_edge_running() {
        return;
    }
    let sw_cache = profile_default.join("Service Worker");
    if sw_cache.exists() {
        let _ = fs::remove_dir_all(&sw_cache);
    }
    if !sw_cache.exists() {
        let _ = fs::write(&stamp_path, ext_ver.as_bytes());
    }
}

#[cfg(windows)]
fn resolve_pwsh() -> String {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    if let Ok(out) = Command::new("where.exe")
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

#[cfg(not(windows))]
fn resolve_pwsh() -> String {
    "pwsh".to_string()
}

fn extract_open_targets(args: &[String]) -> Option<Vec<String>> {
    if args.is_empty() {
        return None;
    }
    if args[0].eq_ignore_ascii_case("--open") {
        let targets: Vec<String> = args[1..]
            .iter()
            .filter(|s| !s.trim().is_empty())
            .cloned()
            .collect();
        return if targets.is_empty() {
            None
        } else {
            Some(targets)
        };
    }
    if args.iter().any(|s| s.starts_with('-')) {
        return None;
    }
    let targets: Vec<String> = args
        .iter()
        .filter(|s| !s.trim().is_empty())
        .cloned()
        .collect();
    if targets.is_empty() {
        None
    } else {
        Some(targets)
    }
}

fn is_health_body_default_desktop(body: &str) -> bool {
    let compact: String = body.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    compact.contains("\"ok\":true") && compact.contains("\"desktop_name\":\"Default\"")
}

fn query_shield_health_body() -> Option<String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], 18421));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(80)).ok()?;
    let timeout = Some(Duration::from_millis(180));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .ok()?;
    let mut resp = String::new();
    stream.read_to_string(&mut resp).ok()?;
    let status_line = resp.lines().next().unwrap_or("");
    if !status_line.starts_with("HTTP/1.") || !status_line.contains(" 200") {
        return None;
    }
    Some(resp)
}

fn shield_is_healthy_on_default_desktop() -> bool {
    query_shield_health_body()
        .map(|body| is_health_body_default_desktop(&body))
        .unwrap_or(false)
}

fn shield_is_healthy_any_desktop() -> bool {
    query_shield_health_body()
        .map(|body| {
            let compact: String = body.chars().filter(|c| !c.is_ascii_whitespace()).collect();
            compact.contains("\"ok\":true")
        })
        .unwrap_or(false)
}

fn ensure_shield_running_on_default_desktop(repo_root: &Path) -> bool {
    if shield_is_healthy_on_default_desktop() {
        return true;
    }
    if shield_is_healthy_any_desktop() {
        // Shield running on non-Default desktop: let edgier-launch.ps1 handle cross-desktop restart cleanly
        return false;
    }
    let shield_exe = repo_root
        .join("shield")
        .join("target")
        .join("release")
        .join("edgier-shield.exe");
    if !shield_exe.is_file() {
        return false;
    }
    let mut shield_cmd = Command::new(&shield_exe);
    if let Some(parent) = shield_exe.parent() {
        shield_cmd.current_dir(parent);
    }
    shield_cmd
        .env("EDGIER_PROXY_PORT", "18420")
        .env("EDGIER_API_PORT", "18421")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        shield_cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if shield_cmd.spawn().is_err() {
        return false;
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        if shield_is_healthy_on_default_desktop() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    false
}

fn try_fast_cold_launch(targets: &[String], extra_edge_flags: &[&str]) -> bool {
    if env::var_os("EDGIER_DATA_DIR").is_some() {
        return false;
    }
    let Some(repo_root) = find_repo_root() else {
        return false;
    };
    let Some(edge_exe) = resolve_edge_executable() else {
        return false;
    };
    let Some(local_app_data) = env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let data_dir = PathBuf::from(local_app_data).join("Edgier");
    let profile_dir = data_dir.join("profile");
    let prefs_file = profile_dir.join("Default").join("Preferences");
    // Brand-new profile: fall back once to edgier-launch.ps1 so initial vertical-tabs & pinned-icons preferences are seeded
    if !prefs_file.is_file() {
        return false;
    }

    let ext_main = repo_root.join("extension");
    if !ext_main.is_dir() {
        return false;
    }

    // 1. Purge stale SW cache natively (0.2ms) if extension version bumped and no Edgia Edge is running
    purge_stale_sw_cache_if_bumped(&repo_root, &profile_dir);

    // 2. Ensure edgier-shield.exe is running on Default desktop natively
    if !ensure_shield_running_on_default_desktop(&repo_root) {
        return false;
    }

    // 3. Spawn msedge.exe immediately with exact Edgia flags and extensions
    let mut ext_dirs = vec![ext_main.to_string_lossy().into_owned()];
    let dark_ext = repo_root.join("extension-dark-toggle");
    if dark_ext.is_dir() {
        ext_dirs.push(dark_ext.to_string_lossy().into_owned());
    }
    let close_ext = repo_root.join("extension-close-tab");
    if close_ext.is_dir() {
        ext_dirs.push(close_ext.to_string_lossy().into_owned());
    }

    let is_inprivate = extra_edge_flags.iter().any(|f| f.eq_ignore_ascii_case("--inprivate"));
    let is_headless_boost = extra_edge_flags.iter().any(|f| f.eq_ignore_ascii_case("--no-startup-window"));
    let restore_after_crash = !is_inprivate
        && !is_headless_boost
        && !taskbar::is_edgier_profile_edge_running()
        && fs::read_to_string(&prefs_file)
            .map(|raw| needs_crash_session_restore(&raw))
            .unwrap_or(false);

    let mut edge_cmd = Command::new(&edge_exe);
    edge_cmd
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--proxy-server=http://127.0.0.1:18420")
        .arg(format!("--proxy-bypass-list={}", DEFAULT_BYPASS_LIST))
        .arg(format!("--load-extension={}", ext_dirs.join(",")))
        .arg(format!("--enable-features={}", DEFAULT_ENABLE_FEATURES))
        .arg(format!("--disable-features={}", DEFAULT_DISABLE_FEATURES));

    if restore_after_crash {
        edge_cmd.arg("--restore-last-session");
    }
    if !is_headless_boost && detect_prefer_high_performance_gpu() {
        edge_cmd.arg("--force_high_performance_gpu");
    }

    for flag in extra_edge_flags {
        edge_cmd.arg(flag);
    }

    edge_cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // ABOVE_NORMAL_PRIORITY_CLASS: protects Edge browser, GPU video decoder, and audio
        // service from starvation when background CPU jobs (Blender/FFmpeg/builds) hit 100%.
        const ABOVE_NORMAL_PRIORITY_CLASS: u32 = 0x0000_8000;
        edge_cmd.creation_flags(ABOVE_NORMAL_PRIORITY_CLASS);
    }

    if !targets.is_empty() {
        edge_cmd.arg("--").args(targets);
    }

    edge_cmd.spawn().is_ok()
}

fn try_fast_edge_flags_in_running_edgier(extra_flags: &[&str], targets: &[String]) -> bool {
    if env::var_os("EDGIER_DATA_DIR").is_some() {
        return false;
    }
    if !shield_is_healthy_on_default_desktop() || !taskbar::has_visible_edgier_window() {
        return false;
    }
    let Some(edge_exe) = resolve_edge_executable() else {
        return false;
    };
    let Some(local_app_data) = env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let profile_dir = PathBuf::from(local_app_data).join("Edgier").join("profile");

    let mut cmd = Command::new(&edge_exe);
    cmd.arg(format!("--user-data-dir={}", profile_dir.display()));
    for flag in extra_flags {
        cmd.arg(flag);
    }
    if !targets.is_empty() {
        cmd.arg("--").args(targets);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    cmd.spawn().is_ok()
}

fn try_open_isolated_window() -> bool {
    if env::var_os("EDGIER_DATA_DIR").is_some() {
        return false;
    }
    let Some(repo_root) = find_repo_root() else {
        return false;
    };
    let Some(local_app_data) = env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let data_dir = PathBuf::from(local_app_data).join("Edgier");
    let profile_dir = data_dir.join("profile");
    purge_stale_sw_cache_if_bumped(&repo_root, &profile_dir);

    if !ensure_shield_running_on_default_desktop(&repo_root) {
        return false;
    }

    let token_path = data_dir.join("auth.token");
    let Ok(token_raw) = fs::read_to_string(&token_path) else {
        return false;
    };
    let token = token_raw.trim();
    if token.is_empty() {
        return false;
    }

    let body = r#"{"create_new":true}"#;
    let req = format!(
        "POST /v1/accounts/open HTTP/1.1\r\nHost: 127.0.0.1:18421\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let addr = SocketAddr::from(([127, 0, 0, 1], 18421));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    let timeout = Some(Duration::from_secs(3));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = String::new();
    if stream.read_to_string(&mut resp).is_err() {
        return false;
    }
    let status_line = resp.lines().next().unwrap_or("");
    status_line.starts_with("HTTP/1.") && status_line.contains(" 200")
}

fn resolve_edge_executable() -> Option<PathBuf> {
    for var in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
        if let Some(base) = env::var_os(var) {
            let candidate = PathBuf::from(base)
                .join("Microsoft")
                .join("Edge")
                .join("Application")
                .join("msedge.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn try_fast_open_in_running_edgier(targets: &[String]) -> bool {
    if targets.is_empty() || env::var_os("EDGIER_DATA_DIR").is_some() {
        return false;
    }
    if !shield_is_healthy_on_default_desktop() || !taskbar::has_visible_edgier_window() {
        return false;
    }
    let Some(edge_exe) = resolve_edge_executable() else {
        return false;
    };
    let Some(local_app_data) = env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let profile_dir = PathBuf::from(local_app_data).join("Edgier").join("profile");

    let mut cmd = Command::new(&edge_exe);
    cmd.arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--")
        .args(targets)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    cmd.spawn().is_ok()
}

fn try_fast_new_window_in_running_edgier() -> bool {
    if env::var_os("EDGIER_DATA_DIR").is_some() {
        return false;
    }
    if !shield_is_healthy_on_default_desktop() || !taskbar::has_visible_edgier_window() {
        return false;
    }
    let Some(edge_exe) = resolve_edge_executable() else {
        return false;
    };
    let Some(local_app_data) = env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let profile_dir = PathBuf::from(local_app_data).join("Edgier").join("profile");

    let mut cmd = Command::new(&edge_exe);
    cmd.arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--new-window")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    cmd.spawn().is_ok()
}

fn main() {
    set_app_id();
    updater::cleanup_old_launcher_binary();

    let forwarded: Vec<String> = env::args().skip(1).collect();
    let mode = parse_launch_mode(&forwarded);

    if mode == LaunchMode::RefreshJumpList {
        let ok = jumplist::register_edgier_jumplist();
        std::process::exit(if ok { 0 } else { 1 });
    }

    if mode == LaunchMode::ApplyUpdateAndRelaunch {
        if let (Some(repo_root), Some(local_app_data)) =
            (find_repo_root(), env::var_os("LOCALAPPDATA"))
        {
            let data_dir = PathBuf::from(local_app_data).join("Edgier");
            let _ = updater::apply_pending_update(&repo_root, &data_dir, true, true);
        }
        let _ = jumplist::register_edgier_jumplist();
        let before_hwnds = taskbar::list_visible_chrome_hwnds();
        if try_fast_cold_launch(&[], &[]) {
            taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
            return;
        }
        if let Some(script) = find_launch_script() {
            let shell = resolve_pwsh();
            let mut cmd = Command::new(&shell);
            cmd.args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&script)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let _ = cmd.spawn();
            taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
        }
        return;
    }

    // Apply any staged background update cleanly on cold launch (zero-cost <0.05ms no-op when none pending)
    if env::var_os("EDGIER_DATA_DIR").is_none() {
        if let (Some(repo_root), Some(local_app_data)) =
            (find_repo_root(), env::var_os("LOCALAPPDATA"))
        {
            let data_dir = PathBuf::from(local_app_data).join("Edgier");
            if data_dir.join("updates").join("pending-update.ini").is_file() {
                let running =
                    taskbar::is_edgier_profile_edge_running() || shield_is_healthy_any_desktop();
                let _ = updater::apply_pending_update(&repo_root, &data_dir, false, running);
            }
        }
    }

    let skip_stamping = forwarded.iter().any(|arg| {
        arg.eq_ignore_ascii_case("-StartupBoost") || arg.eq_ignore_ascii_case("-DryRun")
    });
    if !skip_stamping {
        let _ = jumplist::register_edgier_jumplist();
    }
    let before_hwnds = if skip_stamping {
        HashSet::new()
    } else {
        taskbar::list_visible_chrome_hwnds()
    };

    match mode {
        LaunchMode::Normal => {
            if try_fast_new_window_in_running_edgier() {
                taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
                return;
            }
            if try_fast_cold_launch(&[], &[]) {
                if !skip_stamping {
                    taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
                }
                return;
            }
        }
        LaunchMode::BlankWindow => {
            let blank_target = vec![BLANK_WINDOW_URL.to_string()];
            if try_fast_edge_flags_in_running_edgier(&["--new-window"], &blank_target)
                || try_fast_cold_launch(&blank_target, &["--new-window"])
            {
                if !skip_stamping {
                    taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
                }
                return;
            }
        }
        LaunchMode::IsolatedWindow => {
            if try_open_isolated_window() {
                if !skip_stamping {
                    taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
                }
                return;
            }
        }
        LaunchMode::InPrivate => {
            if try_fast_edge_flags_in_running_edgier(&["--inprivate"], &[])
                || try_fast_cold_launch(&[], &["--inprivate"])
            {
                if !skip_stamping {
                    taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
                }
                return;
            }
        }
        LaunchMode::OpenTargets(ref targets) => {
            if try_fast_open_in_running_edgier(targets) {
                return;
            }
            if try_fast_cold_launch(targets, &[]) {
                if !skip_stamping {
                    taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
                }
                return;
            }
        }
        LaunchMode::RefreshJumpList | LaunchMode::ApplyUpdateAndRelaunch | LaunchMode::PassThrough => {}
    }

    let Some(script) = find_launch_script() else {
        std::process::exit(1);
    };
    let shell = resolve_pwsh();

    let mut cmd = Command::new(&shell);
    cmd.args([
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-File",
    ])
    .arg(&script);

    if forwarded
        .first()
        .map(|a| a.eq_ignore_ascii_case("--open"))
        .unwrap_or(false)
    {
        let targets: Vec<&String> = forwarded[1..]
            .iter()
            .filter(|s| !s.trim().is_empty())
            .collect();
        if let Some((first, rest)) = targets.split_first() {
            cmd.arg("-OpenTarget").arg(first);
            for t in rest {
                cmd.arg(t);
            }
        }
    } else {
        cmd.args(&forwarded);
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let _ = cmd.spawn();

    if !skip_stamping {
        taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        extract_manifest_version, extract_open_targets, is_health_body_default_desktop,
        parse_launch_mode, LaunchMode,
    };

    #[test]
    fn parse_launch_mode_routes_jumplist_flags() {
        assert_eq!(parse_launch_mode(&[]), LaunchMode::Normal);
        assert_eq!(
            parse_launch_mode(&["--blank-window".to_string()]),
            LaunchMode::BlankWindow
        );
        assert_eq!(
            parse_launch_mode(&["--isolated-window".to_string()]),
            LaunchMode::IsolatedWindow
        );
        assert_eq!(
            parse_launch_mode(&["--inprivate".to_string()]),
            LaunchMode::InPrivate
        );
        assert_eq!(
            parse_launch_mode(&["--refresh-jumplist".to_string()]),
            LaunchMode::RefreshJumpList
        );
        assert_eq!(
            parse_launch_mode(&["--apply-update-and-relaunch".to_string()]),
            LaunchMode::ApplyUpdateAndRelaunch
        );
        assert_eq!(
            parse_launch_mode(&["-DryRun".to_string()]),
            LaunchMode::PassThrough
        );
    }

    #[test]
    fn extract_manifest_version_parses_standard_json() {
        assert_eq!(
            extract_manifest_version("{\n  \"manifest_version\": 3,\n  \"version\": \"0.1.25\"\n}"),
            Some("0.1.25".to_string())
        );
        assert_eq!(extract_manifest_version("{}"), None);
    }

    #[test]
    fn extract_open_targets_handles_variants() {
        assert_eq!(extract_open_targets(&[]), None);
        assert_eq!(
            extract_open_targets(&[
                "--open".to_string(),
                "https://example.com/watch?v=1&t=2".to_string()
            ]),
            Some(vec!["https://example.com/watch?v=1&t=2".to_string()])
        );
        assert_eq!(
            extract_open_targets(&["--open".to_string(), "-dash-file.html".to_string()]),
            Some(vec!["-dash-file.html".to_string()])
        );
        assert_eq!(extract_open_targets(&["--open".to_string()]), None);
        assert_eq!(
            extract_open_targets(&["https://example.com".to_string()]),
            Some(vec!["https://example.com".to_string()])
        );
        assert_eq!(extract_open_targets(&["-DryRun".to_string()]), None);
        assert_eq!(extract_open_targets(&["-AgentMode".to_string()]), None);
    }

    #[test]
    fn crash_session_restore_detects_unexpected_exit_cleanly() {
        assert!(super::needs_crash_session_restore(
            r#"{"profile":{"exit_type":"Crashed","exited_cleanly":false}}"#
        ));
        assert!(super::needs_crash_session_restore(
            "{\n  \"profile\": { \"exit_type\": \"Crashed\" }\n}"
        ));
        assert!(super::needs_crash_session_restore(
            r#"{"profile":{"exit_type":"Normal","exited_cleanly":false}}"#
        ));
        assert!(!super::needs_crash_session_restore(
            r#"{"profile":{"exit_type":"Normal","exited_cleanly":true}}"#
        ));
    }

    #[test]
    fn health_body_default_desktop_check() {
        assert!(is_health_body_default_desktop(
            r#"{"ok":true,"version":"0.1.0","desktop_name":"Default"}"#
        ));
        assert!(is_health_body_default_desktop(
            r#"{ "ok": true, "desktop_name": "Default" }"#
        ));
        assert!(!is_health_body_default_desktop(
            r#"{"ok":true,"desktop_name":"exebox-123"}"#
        ));
        assert!(!is_health_body_default_desktop(
            r#"{"ok":false,"desktop_name":"Default"}"#
        ));
    }

    #[test]
    fn high_performance_gpu_preference_respects_power_and_monitors() {
        assert!(super::should_prefer_high_performance_gpu(true, 1));
        assert!(super::should_prefer_high_performance_gpu(true, 3));
        assert!(super::should_prefer_high_performance_gpu(false, 2));
        assert!(!super::should_prefer_high_performance_gpu(false, 1));
    }
}
