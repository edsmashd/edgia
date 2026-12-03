use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
fn find_rc_exe() -> Option<PathBuf> {
    if let Ok(out) = Command::new("where.exe").arg("rc.exe").output() {
        if out.status.success() {
            if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                let p = PathBuf::from(first.trim());
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    let kits_root = Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
    if kits_root.is_dir() {
        if let Ok(entries) = fs::read_dir(kits_root) {
            let mut versions: Vec<PathBuf> = entries
                .filter_map(|e| e.ok().map(|x| x.path()))
                .filter(|p| p.is_dir())
                .collect();
            versions.sort();
            versions.reverse();
            for ver_dir in versions {
                let candidate = ver_dir.join("x64").join("rc.exe");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let ico_path = manifest_dir
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .map(|p| p.join("launcher").join("edgier.ico"));

    if let Some(ref ico) = ico_path {
        println!("cargo:rerun-if-changed={}", ico.display());
    }

    #[cfg(windows)]
    if let Some(ico) = ico_path {
        if ico.is_file() {
            if let Some(rc_exe) = find_rc_exe() {
                let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
                let rc_file = out_dir.join("edgier.rc");
                let res_file = out_dir.join("edgier.res");
                let ico_escaped = ico.to_string_lossy().replace('\\', "\\\\");
                let rc_content = format!(
                    "1 ICON \"{ico_escaped}\"\r\n\
1 VERSIONINFO\r\n\
FILEVERSION 0,1,0,0\r\n\
PRODUCTVERSION 0,1,0,0\r\n\
BEGIN\r\n\
  BLOCK \"StringFileInfo\"\r\n\
  BEGIN\r\n\
    BLOCK \"040904b0\"\r\n\
    BEGIN\r\n\
      VALUE \"FileDescription\", \"Edgia\"\r\n\
      VALUE \"ProductName\", \"Edgia\"\r\n\
      VALUE \"OriginalFilename\", \"edgier-launcher.exe\"\r\n\
    END\r\n\
  END\r\n\
  BLOCK \"VarFileInfo\"\r\n\
  BEGIN\r\n\
    VALUE \"Translation\", 0x409, 1200\r\n\
  END\r\n\
END\r\n"
                );
                if fs::write(&rc_file, rc_content).is_ok() {
                    let status = Command::new(&rc_exe)
                        .args([
                            "/nologo",
                            "/fo",
                            &res_file.to_string_lossy(),
                            &rc_file.to_string_lossy(),
                        ])
                        .status();
                    if let Ok(st) = status {
                        if st.success() && res_file.is_file() {
                            println!("cargo:rustc-link-arg-bin=edgier-launcher={}", res_file.display());
                        }
                    }
                }
            }
        }
    }
}
