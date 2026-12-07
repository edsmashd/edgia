use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct EdgierPaths {
    pub root: PathBuf,
    pub ca_dir: PathBuf,
    pub rules_dir: PathBuf,
    pub native_host_dir: PathBuf,
    pub backups_dir: PathBuf,
    pub profile_dir: PathBuf,
}

impl EdgierPaths {
    pub fn resolve() -> Self {
        let root = match std::env::var("EDGIER_DATA_DIR") {
            Ok(val) if !val.trim().is_empty() => PathBuf::from(val.trim()),
            _ => {
                if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
                    PathBuf::from(local_app_data).join("Edgier")
                } else if let Ok(home) = std::env::var("USERPROFILE") {
                    PathBuf::from(home)
                        .join("AppData")
                        .join("Local")
                        .join("Edgier")
                } else {
                    PathBuf::from(".edgier")
                }
            }
        };
        Self::from_root(root)
    }

    pub fn from_root(root: PathBuf) -> Self {
        Self {
            ca_dir: root.join("ca"),
            rules_dir: root.join("rules"),
            native_host_dir: root.join("native-host"),
            backups_dir: root.join("backups"),
            profile_dir: root.join("profile"),
            root,
        }
    }

    pub fn ensure_dirs(&self) -> std::io::Result<()> {
        for dir in [
            &self.root,
            &self.ca_dir,
            &self.rules_dir,
            &self.lists_dir(),
            &self.native_host_dir,
            &self.backups_dir,
            &self.profile_dir,
        ] {
            fs::create_dir_all(dir)?;
        }
        Ok(())
    }

    pub fn lists_dir(&self) -> PathBuf {
        self.rules_dir.join("lists")
    }

    pub fn auth_token_path(&self) -> PathBuf {
        self.root.join("auth.token")
    }

    pub fn config_path(&self) -> PathBuf {
        self.root.join("config.json")
    }

    pub fn ca_pem_path(&self) -> PathBuf {
        self.ca_dir.join("edgier-ca.pem")
    }

    pub fn ca_key_path(&self) -> PathBuf {
        self.ca_dir.join("edgier-ca.key")
    }

    pub fn ca_cer_path(&self) -> PathBuf {
        self.ca_dir.join("edgier-ca.cer")
    }

    pub fn ca_spki_path(&self) -> PathBuf {
        self.ca_dir.join("edgier-ca.spki")
    }

    pub fn vault_path(&self) -> PathBuf {
        self.root.join("vault.enc")
    }

    pub fn inprivate_sessions_path(&self) -> PathBuf {
        self.root.join("inprivate-sessions.enc")
    }

    pub fn inprivate_sessions_key_path(&self) -> PathBuf {
        self.root.join("inprivate-sessions.key")
    }

    pub fn zap_rules_path(&self) -> PathBuf {
        self.rules_dir.join("zap-rules.json")
    }

    pub fn blocklist_overrides_path(&self) -> PathBuf {
        self.rules_dir.join("blocklist-overrides.json")
    }

    pub fn rdap_cache_path(&self) -> PathBuf {
        self.rules_dir.join("rdap-cache.json")
    }

    pub fn native_host_manifest_path(&self) -> PathBuf {
        self.native_host_dir.join("com.edgier.shield.json")
    }

    pub fn accounts_path(&self) -> PathBuf {
        self.root.join("accounts.json")
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.root.join("updates")
    }

    pub fn staged_updates_dir(&self) -> PathBuf {
        self.updates_dir().join("staged")
    }

    pub fn update_config_path(&self) -> PathBuf {
        self.root.join("update-config.json")
    }

    pub fn update_state_path(&self) -> PathBuf {
        self.root.join("update-state.json")
    }

    pub fn pending_update_ini_path(&self) -> PathBuf {
        self.updates_dir().join("pending-update.ini")
    }

    pub fn last_applied_ini_path(&self) -> PathBuf {
        self.updates_dir().join("last-applied.ini")
    }
}

pub fn atomic_write(path: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("edgier");
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp.{}", Uuid::new_v4()));
    {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(data)?;
        file.sync_all()?;
    }
    fs::rename(&tmp_path, path)?;
    Ok(())
}

pub fn proxy_port_from_env() -> u16 {
    std::env::var("EDGIER_PROXY_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(18420)
}

pub fn api_port_from_env() -> u16 {
    std::env::var("EDGIER_API_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(18421)
}
