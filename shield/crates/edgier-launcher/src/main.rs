#![cfg_attr(windows, windows_subsystem = "windows")]

mod taskbar;

use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const DEFAULT_BYPASS_LIST: &str = "<-loopback>;127.0.0.1;localhost;*.googlevideo.com;*.googleusercontent.com;*.c.drive.google.com;meet.google.com;*.meet.google.com;meetings.googleapis.com;meet.googleapis.com;realtime-pa.clients6.google.com;meetings-pa.clients6.google.com;chat-pa.clients6.google.com;workspace-pa.clients6.google.com;www.gstatic.com;*.stun.l.google.com;*.l.google.com;*.1e100.net;*.webrtc.org;*.awswaf.com;challenges.cloudflare.com;*.hcaptcha.com;*.recaptcha.net";
const DEFAULT_ENABLE_FEATURES: &str = "PlatformHEVCDecoderSupport";
const DEFAULT_DISABLE_FEATURES: &str = "BackgroundVideoTrackOptimization,msEdgeRoundedContainers,msWindows11MicaTitlebar,TabHoverCardImages";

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

fn try_fast_cold_launch(targets: &[String]) -> bool {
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

    let shield_exe = repo_root
        .join("shield")
        .join("target")
        .join("release")
        .join("edgier-shield.exe");
    let ext_main = repo_root.join("extension");
    if !shield_exe.is_file() || !ext_main.is_dir() {
        return false;
    }

    // 1. Purge stale SW cache natively (0.2ms) if extension version bumped and no Edgia Edge is running
    purge_stale_sw_cache_if_bumped(&repo_root, &profile_dir);

    // 2. Ensure edgier-shield.exe is running on Default desktop natively (~30-80ms vs ~5000ms PowerShell)
    if !shield_is_healthy_on_default_desktop() {
        if shield_is_healthy_any_desktop() {
            // Shield running on non-Default desktop: let edgier-launch.ps1 handle cross-desktop restart cleanly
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
        let mut ready = false;
        while Instant::now() < deadline {
            if shield_is_healthy_on_default_desktop() {
                ready = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        if !ready {
            return false;
        }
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

    let mut edge_cmd = Command::new(&edge_exe);
    edge_cmd
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--enable-gpu-rasterization")
        .arg("--proxy-server=http://127.0.0.1:18420")
        .arg(format!("--proxy-bypass-list={}", DEFAULT_BYPASS_LIST))
        .arg(format!("--load-extension={}", ext_dirs.join(",")))
        .arg(format!("--enable-features={}", DEFAULT_ENABLE_FEATURES))
        .arg(format!("--disable-features={}", DEFAULT_DISABLE_FEATURES))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    if !targets.is_empty() {
        edge_cmd.arg("--").args(targets);
    }

    edge_cmd.spawn().is_ok()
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

    let forwarded: Vec<String> = env::args().skip(1).collect();
    let skip_stamping = forwarded.iter().any(|arg| {
        arg.eq_ignore_ascii_case("-StartupBoost") || arg.eq_ignore_ascii_case("-DryRun")
    });
    let before_hwnds = if skip_stamping {
        HashSet::new()
    } else {
        taskbar::list_visible_chrome_hwnds()
    };

    if forwarded.is_empty() && try_fast_new_window_in_running_edgier() {
        taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
        return;
    }

    if let Some(ref targets) = extract_open_targets(&forwarded) {
        if try_fast_open_in_running_edgier(targets) {
            return;
        }
        if try_fast_cold_launch(targets) {
            if !skip_stamping {
                taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
            }
            return;
        }
    } else if forwarded.is_empty() && try_fast_cold_launch(&[]) {
        if !skip_stamping {
            taskbar::stamp_edgier_windows_after_launch(&before_hwnds);
        }
        return;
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
    use super::{extract_manifest_version, extract_open_targets, is_health_body_default_desktop};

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
}
