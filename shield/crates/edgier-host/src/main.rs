use bytes::Bytes;
use edgier_core::auth::load_or_create_auth_token;
use edgier_core::paths::{api_port_from_env, proxy_port_from_env, EdgierPaths};
use edgier_core::protocol::{NativeMessageEnvelope, NativeResponseEnvelope, PROTOCOL_VERSION};
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;
use tokio::net::TcpStream;

pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

pub fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid native frame length: {len}"),
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

pub fn write_frame<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "outbound frame exceeds 1 MiB",
        ));
    }
    let len_bytes = (payload.len() as u32).to_le_bytes();
    writer.write_all(&len_bytes)?;
    writer.write_all(payload)?;
    writer.flush()?;
    Ok(())
}

async fn check_health(api_port: u16) -> bool {
    let Ok(Ok(stream)) = tokio::time::timeout(
        Duration::from_millis(400),
        TcpStream::connect(("127.0.0.1", api_port)),
    )
    .await
    else {
        return false;
    };
    let Ok((mut sender, conn)) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await
    else {
        return false;
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let req = Request::builder()
        .method(Method::GET)
        .uri("/health")
        .header("Host", format!("127.0.0.1:{api_port}"))
        .body(Full::new(Bytes::new()))
        .unwrap();
    match tokio::time::timeout(Duration::from_millis(400), sender.send_request(req)).await {
        Ok(Ok(resp)) => resp.status() == StatusCode::OK,
        _ => false,
    }
}

fn sibling_shield_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    #[cfg(windows)]
    let candidate = dir.join("edgier-shield.exe");
    #[cfg(not(windows))]
    let candidate = dir.join("edgier-shield");
    if candidate.exists() {
        Some(candidate)
    } else {
        None
    }
}

fn spawn_shield_detached(exe_path: &std::path::Path) -> io::Result<()> {
    let mut cmd = Command::new(exe_path);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x00000008;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
    }
    let _child = cmd.spawn()?;
    Ok(())
}

async fn api_request(
    api_port: u16,
    token: &str,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> anyhow::Result<(StatusCode, Value)> {
    let stream = TcpStream::connect(("127.0.0.1", api_port)).await?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let body_bytes = match body {
        Some(v) => Bytes::from(serde_json::to_vec(&v)?),
        None => Bytes::new(),
    };
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("Host", format!("127.0.0.1:{api_port}"))
        .header("Authorization", format!("Bearer {token}"));
    if !body_bytes.is_empty() {
        builder = builder.header("Content-Type", "application/json");
    }
    let req = builder.body(Full::new(body_bytes))?;
    let resp = sender.send_request(req).await?;
    let status = resp.status();
    let resp_bytes = resp.into_body().collect().await?.to_bytes();
    let json_val: Value = if resp_bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&resp_bytes).unwrap_or(Value::Null)
    };
    Ok((status, json_val))
}

#[cfg(windows)]
fn memory_snapshot() -> Option<Value> {
    // MEMORYSTATUSEX, in the field order defined by Windows.
    #[repr(C)]
    #[derive(Default)]
    struct Status {
        length: u32,
        load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended: u64,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(status: *mut Status) -> i32;
    }
    let mut status = Status {
        length: std::mem::size_of::<Status>() as u32,
        ..Default::default()
    };
    // SAFETY: writable, initialized MEMORYSTATUSEX with its size set above.
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return None;
    }
    Some(json!({
        "ramMiB": status.avail_phys >> 20,
        "commitMiB": status.avail_page_file >> 20
    }))
}

#[cfg(not(windows))]
fn memory_snapshot() -> Option<Value> {
    None
}

pub async fn dispatch_message(req: NativeMessageEnvelope) -> NativeResponseEnvelope {
    let id = req.id.clone();
    let api_port = api_port_from_env();
    let proxy_port = proxy_port_from_env();
    let paths = EdgierPaths::resolve();

    match req.op.as_str() {
        "memory.status" => match memory_snapshot() {
            Some(data) => NativeResponseEnvelope::ok(id, data),
            None => NativeResponseEnvelope::err(id, "unavailable", "memory status unavailable".to_string()),
        },
        "ping" => NativeResponseEnvelope::ok(
            id,
            json!({
                "pong": true,
                "version": PROTOCOL_VERSION,
                "api_port": api_port,
                "proxy_port": proxy_port
            }),
        ),
        "auth.bootstrap" => {
            if !check_health(api_port).await {
                if let Some(shield_exe) = sibling_shield_path() {
                    if let Err(err) = spawn_shield_detached(&shield_exe) {
                        return NativeResponseEnvelope::err(
                            id,
                            "spawn_failed",
                            format!("failed to start edgier-shield: {err}"),
                        );
                    }
                    for _ in 0..12 {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        if check_health(api_port).await {
                            break;
                        }
                    }
                }
            }
            if let Err(err) = paths.ensure_dirs() {
                return NativeResponseEnvelope::err(id, "paths_error", err.to_string());
            }
            match load_or_create_auth_token(&paths.auth_token_path()) {
                Ok(token) => NativeResponseEnvelope::ok(
                    id,
                    json!({
                        "token": token,
                        "api_base": format!("http://127.0.0.1:{api_port}"),
                        "proxy_port": proxy_port
                    }),
                ),
                Err(err) => NativeResponseEnvelope::err(id, "token_error", err.to_string()),
            }
        }
        "stats.get" | "vault.status" | "vault.unlock" | "vault.lock" | "vault.query"
        | "vault.upsert" => {
            let token = match load_or_create_auth_token(&paths.auth_token_path()) {
                Ok(t) => t,
                Err(err) => {
                    return NativeResponseEnvelope::err(id, "token_error", err.to_string());
                }
            };

            let (method, path, body) = match req.op.as_str() {
                "stats.get" => (Method::GET, "/v1/stats", None),
                "vault.status" => (Method::GET, "/v1/vault/status", None),
                "vault.unlock" => (Method::POST, "/v1/vault/unlock", Some(req.payload)),
                "vault.lock" => (Method::POST, "/v1/vault/lock", Some(json!({}))),
                "vault.query" => (Method::POST, "/v1/vault/query", Some(req.payload)),
                "vault.upsert" => (Method::POST, "/v1/vault/entry", Some(req.payload)),
                _ => unreachable!(),
            };

            match api_request(api_port, &token, method, path, body).await {
                Ok((status, val)) if status.is_success() => NativeResponseEnvelope::ok(id, val),
                Ok((status, val)) => {
                    let msg = val
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("control API error")
                        .to_string();
                    NativeResponseEnvelope::err(id, format!("http_{}", status.as_u16()), msg)
                }
                Err(err) => NativeResponseEnvelope::err(id, "api_unreachable", err.to_string()),
            }
        }
        other => {
            NativeResponseEnvelope::err(id, "unsupported_op", format!("unknown op: {other}"))
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();

    while let Some(frame) = read_frame(&mut stdin)? {
        let resp = match serde_json::from_slice::<NativeMessageEnvelope>(&frame) {
            Ok(env) => dispatch_message(env).await,
            Err(err) => NativeResponseEnvelope::err(
                "unknown",
                "invalid_json",
                format!("failed to parse native message: {err}"),
            ),
        };
        let encoded = serde_json::to_vec(&resp)?;
        write_frame(&mut stdout, &encoded)?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn native_host_4byte_le_framing_round_trip() {
        let msg = NativeMessageEnvelope {
            id: "req-1".to_string(),
            op: "ping".to_string(),
            payload: json!({}),
        };
        let payload = serde_json::to_vec(&msg).unwrap();
        let mut wire = Vec::new();
        write_frame(&mut wire, &payload).unwrap();

        assert_eq!(&wire[0..4], &(payload.len() as u32).to_le_bytes());

        let mut cursor = Cursor::new(wire);
        let read_back = read_frame(&mut cursor).unwrap().unwrap();
        let decoded: NativeMessageEnvelope = serde_json::from_slice(&read_back).unwrap();
        assert_eq!(decoded.id, "req-1");
        assert_eq!(decoded.op, "ping");
        assert!(read_frame(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn native_host_rejects_oversized_frame() {
        let mut bad = Vec::new();
        bad.extend_from_slice(&((MAX_FRAME_BYTES as u32) + 1).to_le_bytes());
        let mut cursor = Cursor::new(bad);
        let err = read_frame(&mut cursor).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[tokio::test]
    async fn native_host_ping_and_auth_bootstrap() {
        let temp = tempfile::tempdir().unwrap();
        std::env::set_var("EDGIER_DATA_DIR", temp.path());

        let ping_resp = dispatch_message(NativeMessageEnvelope {
            id: "1".to_string(),
            op: "ping".to_string(),
            payload: json!({}),
        })
        .await;
        assert!(ping_resp.ok);
        assert_eq!(ping_resp.data.unwrap()["pong"], true);

        let boot_resp = dispatch_message(NativeMessageEnvelope {
            id: "2".to_string(),
            op: "auth.bootstrap".to_string(),
            payload: json!({}),
        })
        .await;
        assert!(boot_resp.ok);
        let data = boot_resp.data.unwrap();
        let token = data["token"].as_str().unwrap();
        assert_eq!(token.len(), 64);
        assert!(data["api_base"].as_str().unwrap().starts_with("http://127.0.0.1:"));
    }
}
