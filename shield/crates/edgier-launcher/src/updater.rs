use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const COPY_DIRS: &[&str] = &[
    "debloat",
    "extension",
    "extension-dark-toggle",
    "extension-close-tab",
    "launcher",
    "shared",
    "docs",
];

const ROOT_FILES: &[&str] = &[
    "edgier-setup.ps1",
    "Install-Edgia.cmd",
    "install.ps1",
    "LICENSE",
    "README.md",
    "AGENTS.md",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingUpdate {
    pub version: String,
    pub staged_dir: PathBuf,
    pub sha256: String,
    pub staged_at: String,
    pub allow_git_overwrite: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyOutcome {
    NoPending,
    DeferredBrowserRunning,
    SkippedGitCheckout,
    InvalidStagedPayload,
    Applied(String),
    Failed(String),
}

pub fn cleanup_old_launcher_binary() {
    let Ok(exe) = env::current_exe() else {
        return;
    };
    let old = PathBuf::from(format!("{}.old", exe.display()));
    if old.is_file() {
        let _ = fs::remove_file(&old);
    }
}

pub fn parse_pending_ini(content: &str) -> Option<PendingUpdate> {
    let mut version = String::new();
    let mut staged_dir = String::new();
    let mut sha256 = String::new();
    let mut staged_at = String::new();
    let mut allow_git_overwrite = false;

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        match key {
            "version" => version = val.to_string(),
            "staged_dir" => staged_dir = val.to_string(),
            "sha256" => sha256 = val.to_string(),
            "staged_at" => staged_at = val.to_string(),
            "allow_git_overwrite" => {
                allow_git_overwrite = val == "1" || val.eq_ignore_ascii_case("true");
            }
            _ => {}
        }
    }

    if version.is_empty() || staged_dir.is_empty() {
        return None;
    }

    Some(PendingUpdate {
        version,
        staged_dir: PathBuf::from(staged_dir),
        sha256,
        staged_at,
        allow_git_overwrite,
    })
}

pub fn apply_pending_update(
    repo_root: &Path,
    data_dir: &Path,
    force_stop_running: bool,
    is_edgia_running: bool,
) -> ApplyOutcome {
    let updates_dir = data_dir.join("updates");
    let pending_ini = updates_dir.join("pending-update.ini");
    if !pending_ini.is_file() {
        return ApplyOutcome::NoPending;
    }

    let Ok(raw) = fs::read_to_string(&pending_ini) else {
        return ApplyOutcome::InvalidStagedPayload;
    };
    let Some(pending) = parse_pending_ini(&raw) else {
        let _ = fs::remove_file(&pending_ini);
        return ApplyOutcome::InvalidStagedPayload;
    };

    if !force_stop_running && is_edgia_running {
        return ApplyOutcome::DeferredBrowserRunning;
    }

    if repo_root.join(".git").exists() && !pending.allow_git_overwrite {
        return ApplyOutcome::SkippedGitCheckout;
    }

    if !pending.staged_dir.is_dir()
        || !pending
            .staged_dir
            .join("extension")
            .join("manifest.json")
            .is_file()
        || !pending
            .staged_dir
            .join("shield")
            .join("target")
            .join("release")
            .join("edgier-shield.exe")
            .is_file()
    {
        let _ = fs::remove_file(&pending_ini);
        return ApplyOutcome::InvalidStagedPayload;
    }

    if force_stop_running {
        stop_running_edgia_processes(data_dir);
    }

    if let Err(err) = copy_staged_payload(&pending.staged_dir, repo_root) {
        return ApplyOutcome::Failed(err.to_string());
    }

    let _ = fs::remove_file(&pending_ini);
    let _ = fs::remove_dir_all(&pending.staged_dir);

    let last_applied = updates_dir.join("last-applied.ini");
    let _ = fs::write(
        &last_applied,
        format!("version={}\n", pending.version).as_bytes(),
    );

    ApplyOutcome::Applied(pending.version)
}

#[cfg(windows)]
fn stop_running_edgia_processes(data_dir: &Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // 1. Stop Edgia-profile msedge.exe windows only (leaves any unrelated stock Edge untouched)
    let profile_marker = data_dir.join("profile").to_string_lossy().into_owned();
    let escaped = profile_marker.replace('\'', "''");
    let ps_cmd = format!(
        "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object {{ $_.CommandLine -and $_.CommandLine.IndexOf('{escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}"
    );
    let _ = Command::new("powershell.exe")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();

    // 2. Stop Shield & Native Messaging host
    for image in ["edgier-shield.exe", "edgier-host.exe"] {
        let _ = Command::new("taskkill.exe")
            .args(["/F", "/IM", image])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    // Brief wait for OS file locks on binaries to release
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(120));
        if !crate::taskbar::is_edgier_profile_edge_running()
            && !crate::shield_is_healthy_any_desktop()
        {
            break;
        }
    }
}

#[cfg(not(windows))]
fn stop_running_edgia_processes(_data_dir: &Path) {}

fn copy_staged_payload(staged_dir: &Path, repo_root: &Path) -> std::io::Result<()> {
    for rf in ROOT_FILES {
        let src = staged_dir.join(rf);
        if src.is_file() {
            copy_with_retry(&src, &repo_root.join(rf))?;
        }
    }

    for dir in COPY_DIRS {
        let src_dir = staged_dir.join(dir);
        if src_dir.is_dir() {
            copy_dir_recursive(&src_dir, &repo_root.join(dir))?;
        }
    }

    let src_bin_dir = staged_dir.join("shield").join("target").join("release");
    let dst_bin_dir = repo_root.join("shield").join("target").join("release");
    fs::create_dir_all(&dst_bin_dir)?;

    for bin in ["edgier-shield.exe", "edgier-host.exe"] {
        let src = src_bin_dir.join(bin);
        if src.is_file() {
            copy_with_retry(&src, &dst_bin_dir.join(bin))?;
        }
    }

    // Self-update edgier-launcher.exe via Windows .old rename trick
    let src_launcher = src_bin_dir.join("edgier-launcher.exe");
    if src_launcher.is_file() {
        let dst_launcher = dst_bin_dir.join("edgier-launcher.exe");
        let old_launcher = dst_bin_dir.join("edgier-launcher.exe.old");
        if old_launcher.is_file() {
            let _ = fs::remove_file(&old_launcher);
        }
        if dst_launcher.is_file() {
            let _ = fs::rename(&dst_launcher, &old_launcher);
        }
        copy_with_retry(&src_launcher, &dst_launcher)?;
    }

    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if file_type.is_file() {
            copy_with_retry(&from, &to)?;
        }
    }
    Ok(())
}

fn copy_with_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut last_err = None;
    for attempt in 0..15 {
        match fs::copy(src, dst) {
            Ok(_) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                if attempt < 14 {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("copy_with_retry failed")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("edgia-launcher-upd-{tag}-{nonce}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed_staged_release(staged: &Path, version: &str) {
        fs::create_dir_all(staged.join("extension")).unwrap();
        fs::write(
            staged.join("extension").join("manifest.json"),
            format!(r#"{{"version":"{version}"}}"#),
        )
        .unwrap();
        let bin_dir = staged.join("shield").join("target").join("release");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::write(bin_dir.join("edgier-shield.exe"), b"new-shield").unwrap();
        fs::write(bin_dir.join("edgier-host.exe"), b"new-host").unwrap();
        fs::write(bin_dir.join("edgier-launcher.exe"), b"new-launcher").unwrap();
    }

    #[test]
    fn parse_pending_ini_extracts_fields() {
        let parsed = parse_pending_ini(
            "version=0.1.28\nstaged_dir=C:\\Edgia\\staged\\0.1.28\nsha256=abc\nallow_git_overwrite=1\n",
        )
        .unwrap();
        assert_eq!(parsed.version, "0.1.28");
        assert_eq!(parsed.staged_dir, PathBuf::from(r"C:\Edgia\staged\0.1.28"));
        assert!(parsed.allow_git_overwrite);
    }

    #[test]
    fn apply_pending_update_swaps_files_and_renames_launcher() {
        let root = make_temp_dir("apply");
        let repo = root.join("install");
        let data = root.join("data");
        let staged = data.join("updates").join("staged").join("0.1.28");

        fs::create_dir_all(repo.join("extension")).unwrap();
        fs::write(repo.join("extension").join("manifest.json"), r#"{"version":"0.1.27"}"#).unwrap();
        let bin_dir = repo.join("shield").join("target").join("release");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::write(bin_dir.join("edgier-shield.exe"), b"old-shield").unwrap();
        fs::write(bin_dir.join("edgier-launcher.exe"), b"old-launcher").unwrap();

        seed_staged_release(&staged, "0.1.28");
        fs::write(
            data.join("updates").join("pending-update.ini"),
            format!("version=0.1.28\nstaged_dir={}\nsha256=deadbeef\nallow_git_overwrite=0\n", staged.display()),
        )
        .unwrap();

        // Deferred while running
        assert_eq!(
            apply_pending_update(&repo, &data, false, true),
            ApplyOutcome::DeferredBrowserRunning
        );

        // Applied cleanly on cold start
        assert_eq!(
            apply_pending_update(&repo, &data, false, false),
            ApplyOutcome::Applied("0.1.28".to_string())
        );
        assert_eq!(
            fs::read_to_string(repo.join("extension").join("manifest.json")).unwrap(),
            r#"{"version":"0.1.28"}"#
        );
        assert_eq!(fs::read(bin_dir.join("edgier-shield.exe")).unwrap(), b"new-shield");
        assert_eq!(fs::read(bin_dir.join("edgier-launcher.exe")).unwrap(), b"new-launcher");
        assert_eq!(fs::read(bin_dir.join("edgier-launcher.exe.old")).unwrap(), b"old-launcher");
        assert!(!data.join("updates").join("pending-update.ini").exists());
        assert!(data.join("updates").join("last-applied.ini").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn apply_pending_update_protects_git_checkout_by_default() {
        let root = make_temp_dir("gitguard");
        let repo = root.join("install");
        let data = root.join("data");
        let staged = data.join("updates").join("staged").join("0.1.28");

        fs::create_dir_all(repo.join(".git")).unwrap();
        seed_staged_release(&staged, "0.1.28");
        fs::write(
            data.join("updates").join("pending-update.ini"),
            format!("version=0.1.28\nstaged_dir={}\nsha256=deadbeef\nallow_git_overwrite=0\n", staged.display()),
        )
        .unwrap();

        assert_eq!(
            apply_pending_update(&repo, &data, false, false),
            ApplyOutcome::SkippedGitCheckout
        );

        let _ = fs::remove_dir_all(&root);
    }
}
