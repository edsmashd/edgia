#![cfg_attr(windows, windows_subsystem = "windows")]

mod taskbar;

use std::collections::HashSet;
use std::env;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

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

fn find_launch_script() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        let candidate = ancestor.join("launcher").join("edgier-launch.ps1");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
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

fn shield_is_healthy_on_default_desktop() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], 18421));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(150)) else {
        return false;
    };
    let timeout = Some(Duration::from_millis(250));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    if stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut resp = String::new();
    if stream.read_to_string(&mut resp).is_err() {
        return false;
    }
    let status_line = resp.lines().next().unwrap_or("");
    if !status_line.starts_with("HTTP/1.") || !status_line.contains(" 200") {
        return false;
    }
    is_health_body_default_desktop(&resp)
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
    use super::{extract_open_targets, is_health_body_default_desktop};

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
