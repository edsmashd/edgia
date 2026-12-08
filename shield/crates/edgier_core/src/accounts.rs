use crate::paths::atomic_write;
use crate::protocol::extension_identity;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AccountProfile {
    pub id: String,
    pub profile_dir: String,
    pub label: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowBounds {
    pub left: Option<i32>,
    pub top: Option<i32>,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenAccountRequest {
    pub url: Option<String>,
    pub account_id: Option<String>,
    pub label: Option<String>,
    pub create_new: Option<bool>,
    pub bounds: Option<WindowBounds>,
}

pub fn validate_open_url(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Invalid URL".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("Only http:// and https:// URLs can be opened in isolated account windows".to_string());
    }
    Ok(Some(parsed.to_string()))
}

pub fn sanitize_account_label(raw: Option<&str>, next_num: usize) -> String {
    let cleaned: String = raw
        .unwrap_or("")
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        return format!("Account {next_num}");
    }
    let mut out = String::new();
    for ch in cleaned.chars() {
        if out.chars().count() >= 40 {
            break;
        }
        out.push(ch);
    }
    out
}

pub fn make_profile_dir_name(label: &str, existing: &[AccountProfile]) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in label.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 24 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-');
    let base = if trimmed.is_empty() {
        format!("EdgiaAccount-{}", existing.len() + 2)
    } else {
        format!("EdgiaAccount-{trimmed}")
    };

    let mut candidate = base.clone();
    let mut suffix = 2usize;
    while existing
        .iter()
        .any(|a| a.profile_dir.eq_ignore_ascii_case(&candidate))
        || candidate.eq_ignore_ascii_case("Default")
    {
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }
    candidate
}

pub fn seed_isolated_profile_preferences(
    profile_root: &Path,
    profile_dir: &str,
    label: &str,
) -> anyhow::Result<()> {
    let target_dir = profile_root.join(profile_dir);
    fs::create_dir_all(&target_dir)?;
    let pref_path = target_dir.join("Preferences");
    if pref_path.exists() {
        return Ok(());
    }

    let ext_id = extension_identity().extension_id;
    let doc = json!({
        "profile": {
            "name": label
        },
        "edge": {
            "vertical_tabs": {
                "opened": true,
                "collapsed": true,
                "hide_titlebar": true,
                "first_opened2": true,
                "used_in_relevant_flow": true
            }
        },
        "browser": {
            "has_seen_welcome_page": true,
            "show_toolbar_downloads_button": true
        },
        "edge_tab_search": {
            "open_tabs_expanded": true
        },
        "tab_search": {
            "recently_closed_expanded": false
        },
        "session": {
            "restore_on_startup": 1
        },
        "extensions": {
            "ui": {
                "developer_mode": true
            },
            "pinned_extensions": [
                ext_id,
                "pijldokhmiahkjjkamcikbjacejpeaan",
                "hiifmojjgnjlohnojnlmjpecnejhdkgp"
            ]
        }
    });
    let bytes = serde_json::to_vec(&doc)?;
    atomic_write(&pref_path, &bytes)?;
    Ok(())
}

pub fn resolve_edge_executable() -> Option<PathBuf> {
    for var in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
        if let Some(base) = std::env::var_os(var) {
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

fn find_repo_root_from_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        if ancestor.join("extension").join("manifest.json").is_file() {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

pub fn spawn_isolated_account_window(
    profile_root: &Path,
    account: &AccountProfile,
    url: Option<&str>,
    bounds: Option<&WindowBounds>,
) -> anyhow::Result<()> {
    const DEFAULT_BYPASS_LIST: &str = "<-loopback>;127.0.0.1;localhost;*.googlevideo.com;*.googleusercontent.com;*.c.drive.google.com;*.ytimg.com;*.ggpht.com;*.vimeocdn.com;*.mux.com;*.wistia.com;*.wistia.net;*.b-cdn.net;*.cloudflarestream.com;*.videodelivery.net;*.ttvnw.net;*.live-video.net;*.nflxvideo.net;*.nflxso.net;*.nflxext.com;*.nflximg.net;*.aiv-cdn.net;*.aiv-delivery.net;*.pv-cdn.net;*.dssott.com;*.bamgrid.com;*.hulustream.com;*.warnermediacdn.com;*.v.aaplimg.com;*.hls.itunes.apple.com;v.redd.it;*.tiktokcdn.com;*.fbcdn.net;*.cdninstagram.com;*.twimg.com;cdn.jsdelivr.net;cdnjs.cloudflare.com;unpkg.com;*.jwpcdn.com;*.boltdns.net;*.dmcdn.net;meet.google.com;*.meet.google.com;meetings.googleapis.com;meet.googleapis.com;realtime-pa.clients6.google.com;meetings-pa.clients6.google.com;chat-pa.clients6.google.com;workspace-pa.clients6.google.com;www.gstatic.com;*.stun.l.google.com;*.l.google.com;*.1e100.net;*.webrtc.org;*.awswaf.com;challenges.cloudflare.com;*.hcaptcha.com;*.recaptcha.net";
    let edge_exe = resolve_edge_executable()
        .ok_or_else(|| anyhow::anyhow!("Microsoft Edge (msedge.exe) executable not found"))?;
    let proxy_port = crate::paths::proxy_port_from_env();
    let mut cmd = Command::new(&edge_exe);
    cmd.arg(format!("--user-data-dir={}", profile_root.display()))
        .arg(format!("--profile-directory={}", account.profile_dir))
        .arg(format!("--proxy-server=http://127.0.0.1:{proxy_port}"))
        .arg(format!("--proxy-bypass-list={DEFAULT_BYPASS_LIST}"))
        .arg("--enable-features=PlatformHEVCDecoderSupport,ParallelDownloading")
        .arg("--disable-features=msEdgeRoundedContainers,msWindows11MicaTitlebar,TabHoverCardImages,BackgroundVideoTrackOptimization")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--new-window");
    if crate::win_qos::detect_prefer_high_performance_gpu() {
        cmd.arg("--force_high_performance_gpu");
    }

    if let Some(repo_root) = find_repo_root_from_exe() {
        let mut ext_dirs = Vec::new();
        for rel in ["extension", "extension-dark-toggle", "extension-close-tab"] {
            let dir = repo_root.join(rel);
            if dir.is_dir() {
                ext_dirs.push(dir.to_string_lossy().into_owned());
            }
        }
        if !ext_dirs.is_empty() {
            cmd.arg(format!("--load-extension={}", ext_dirs.join(",")));
        }
    }

    if let Some(b) = bounds {
        if let (Some(left), Some(top)) = (b.left, b.top) {
            cmd.arg(format!("--window-position={left},{top}"));
        }
        if let (Some(width), Some(height)) = (b.width, b.height) {
            if width >= 200 && height >= 200 {
                cmd.arg(format!("--window-size={width},{height}"));
            }
        }
    }

    if let Some(u) = url {
        cmd.arg("--").arg(u);
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

pub struct AccountManager {
    accounts_path: PathBuf,
    accounts: RwLock<Vec<AccountProfile>>,
    recent_spawn: Mutex<Option<(AccountProfile, Instant)>>,
}

impl AccountManager {
    pub fn load(accounts_path: PathBuf) -> Self {
        let initial = if accounts_path.exists() {
            fs::read_to_string(&accounts_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<Vec<AccountProfile>>(&raw).ok())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        Self {
            accounts_path,
            accounts: RwLock::new(initial),
            recent_spawn: Mutex::new(None),
        }
    }

    pub fn list(&self) -> Vec<AccountProfile> {
        self.accounts
            .read()
            .expect("accounts lock poisoned")
            .clone()
    }

    pub fn get_or_create(
        &self,
        account_id: Option<&str>,
        label: Option<&str>,
        create_new: bool,
    ) -> anyhow::Result<AccountProfile> {
        let mut guard = self.accounts.write().expect("accounts lock poisoned");

        if !create_new {
            if let Some(id) = account_id.map(str::trim).filter(|s| !s.is_empty()) {
                if let Some(existing) = guard.iter().find(|a| a.id == id) {
                    return Ok(existing.clone());
                }
                anyhow::bail!("Unknown isolated account id");
            }
            if let Some(raw_label) = label.map(str::trim).filter(|s| !s.is_empty()) {
                let target_label = sanitize_account_label(Some(raw_label), guard.len() + 2);
                if let Some(existing) = guard
                    .iter()
                    .find(|a| a.label.eq_ignore_ascii_case(&target_label))
                {
                    return Ok(existing.clone());
                }
            }
        }

        let next_num = guard.len() + 2;
        let final_label = sanitize_account_label(label, next_num);
        let profile_dir = make_profile_dir_name(&final_label, &guard);
        let account = AccountProfile {
            id: Uuid::new_v4().to_string(),
            profile_dir,
            label: final_label,
            created_at_ms: Utc::now().timestamp_millis(),
        };
        guard.push(account.clone());
        let bytes = serde_json::to_vec_pretty(&*guard)?;
        atomic_write(&self.accounts_path, &bytes)?;
        Ok(account)
    }

    pub fn rename(
        &self,
        profile_root: &Path,
        id: &str,
        raw_label: &str,
    ) -> anyhow::Result<Option<AccountProfile>> {
        if raw_label.trim().is_empty() {
            anyhow::bail!("Account name cannot be empty");
        }
        let final_label = sanitize_account_label(Some(raw_label), 2);
        let updated = {
            let mut guard = self.accounts.write().expect("accounts lock poisoned");
            let Some(acct) = guard.iter_mut().find(|a| a.id == id) else {
                return Ok(None);
            };
            acct.label = final_label.clone();
            let cloned = acct.clone();
            let bytes = serde_json::to_vec_pretty(&*guard)?;
            atomic_write(&self.accounts_path, &bytes)?;
            cloned
        };

        let pref_path = profile_root.join(&updated.profile_dir).join("Preferences");
        if pref_path.is_file() {
            if let Ok(raw) = fs::read_to_string(&pref_path) {
                if let Ok(mut doc) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(obj) = doc.as_object_mut() {
                        let profile_obj = obj
                            .entry("profile")
                            .or_insert_with(|| json!({}));
                        if let Some(p) = profile_obj.as_object_mut() {
                            p.insert("name".to_string(), json!(updated.label));
                            if let Ok(bytes) = serde_json::to_vec(&doc) {
                                let _ = atomic_write(&pref_path, &bytes);
                            }
                        }
                    }
                }
            }
        }

        Ok(Some(updated))
    }

    pub fn delete(&self, id: &str) -> anyhow::Result<bool> {
        let mut guard = self.accounts.write().expect("accounts lock poisoned");
        let before = guard.len();
        guard.retain(|a| a.id != id);
        let removed = guard.len() != before;
        if removed {
            let bytes = serde_json::to_vec_pretty(&*guard)?;
            atomic_write(&self.accounts_path, &bytes)?;
        }
        Ok(removed)
    }

    pub fn record_recent_spawn(&self, account: &AccountProfile) {
        let mut guard = self.recent_spawn.lock().expect("recent_spawn lock poisoned");
        *guard = Some((account.clone(), Instant::now()));
    }

    pub fn peek_recent_spawn(&self) -> Option<AccountProfile> {
        let guard = self.recent_spawn.lock().expect("recent_spawn lock poisoned");
        if let Some((acct, at)) = guard.as_ref() {
            if at.elapsed() <= Duration::from_secs(20) {
                return Some(acct.clone());
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_validation_only_allows_http_https_or_none() {
        assert_eq!(validate_open_url(None).unwrap(), None);
        assert_eq!(validate_open_url(Some("   ")).unwrap(), None);
        assert_eq!(
            validate_open_url(Some("https://mail.google.com/mail/u/0/#inbox")).unwrap(),
            Some("https://mail.google.com/mail/u/0/#inbox".to_string())
        );
        assert!(validate_open_url(Some("javascript:alert(1)")).is_err());
        assert!(validate_open_url(Some("file:///C:/Windows/System32/cmd.exe")).is_err());
        assert!(validate_open_url(Some("not-a-url")).is_err());
    }

    #[test]
    fn profile_dir_generation_is_collision_free_and_safe() {
        let existing = vec![AccountProfile {
            id: "1".into(),
            profile_dir: "EdgiaAccount-work".into(),
            label: "Work".into(),
            created_at_ms: 0,
        }];
        assert_eq!(
            make_profile_dir_name("Client Portal!", &existing),
            "EdgiaAccount-client-portal"
        );
        assert_eq!(
            make_profile_dir_name("Work", &existing),
            "EdgiaAccount-work-2"
        );
        assert_eq!(sanitize_account_label(Some("  "), 2), "Account 2");
        assert_eq!(sanitize_account_label(Some("Work\n\tBrand"), 2), "Work Brand");
    }

    #[test]
    fn seed_preferences_creates_valid_profile_json_once() {
        let dir = tempfile::tempdir().unwrap();
        seed_isolated_profile_preferences(dir.path(), "EdgiaAccount-work", "Work Account").unwrap();
        let pref_path = dir.path().join("EdgiaAccount-work").join("Preferences");
        assert!(pref_path.is_file());
        let parsed: serde_json::Value =
            serde_json::from_slice(&fs::read(&pref_path).unwrap()).unwrap();
        assert_eq!(parsed["profile"]["name"], "Work Account");
        assert_eq!(parsed["edge"]["vertical_tabs"]["collapsed"], true);
        assert_eq!(parsed["browser"]["show_toolbar_downloads_button"], true);
        assert_eq!(parsed["extensions"]["ui"]["developer_mode"], true);
    }
}
