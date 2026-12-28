use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::proc_mem::read_own_zen_tree;

const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostCommand {
    Ping,
    Memory,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn log_line(log_path: Option<&Path>, line: &str) {
    let Some(path) = log_path else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{}] {line}", now_epoch_ms());
    }
}

fn read_frame(reader: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "native message frame is empty",
        ));
    }
    if len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "native message frame exceeds 16 MiB limit",
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    Ok(Some(buf))
}

fn write_frame(writer: &mut impl Write, payload: &Value) -> io::Result<()> {
    let data =
        serde_json::to_vec(payload).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let len = (data.len() as u32).to_le_bytes();
    writer.write_all(&len)?;
    writer.write_all(&data)?;
    writer.flush()
}

/// Strictly parse a host request: a JSON object with exactly `{"cmd":"ping"}`
/// or `{"cmd":"memory"}`. No tab data, URLs, titles, or free-form fields are
/// accepted or logged.
fn parse_request(bytes: &[u8]) -> Result<HostCommand, &'static str> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| "invalid JSON request")?;
    let obj = value.as_object().ok_or("request must be a JSON object")?;
    if obj.len() != 1 {
        return Err("unexpected request fields");
    }
    match obj.get("cmd").and_then(Value::as_str) {
        Some("ping") => Ok(HostCommand::Ping),
        Some("memory") => Ok(HostCommand::Memory),
        Some(_) => Err("unknown command"),
        None => Err("missing or invalid cmd"),
    }
}

fn error_response(message: &str) -> Value {
    json!({ "ok": false, "error": message })
}

fn handle_request(bytes: &[u8], log_path: Option<&Path>) -> Value {
    let cmd = match parse_request(bytes) {
        Ok(c) => c,
        Err(reason) => {
            log_line(log_path, &format!("rejected request: {reason}"));
            return error_response(reason);
        }
    };

    match cmd {
        HostCommand::Ping => {
            log_line(log_path, "ping -> pong");
            json!({ "ok": true, "pong": true })
        }
        HostCommand::Memory => {
            if !cfg!(target_os = "linux") {
                log_line(log_path, "memory unavailable: unsupported platform");
                return error_response("zen-slim native host requires Linux (/proc)");
            }
            let snap = read_own_zen_tree().snapshot;
            log_line(
                log_path,
                &format!(
                    "memory pss={:.1}MiB avail={:.0}MiB total={:.0}MiB procs={}",
                    snap.zen_pss_mib, snap.sys_avail_mib, snap.sys_total_mib, snap.zen_procs
                ),
            );
            json!({
                "ok": true,
                "browser_pss_mib": snap.zen_pss_mib,
                "avail_mib": snap.sys_avail_mib,
                "total_mib": snap.sys_total_mib,
                "pressure_some_avg10": snap.psi_some_avg10,
                "processes": snap.zen_procs,
            })
        }
    }
}

pub fn run_native_host(log_path: Option<&Path>) -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    log_line(log_path, "host started");

    while let Some(frame) = read_frame(&mut reader).map_err(|e| e.to_string())? {
        let resp = handle_request(&frame, log_path);
        write_frame(&mut writer, &resp).map_err(|e| e.to_string())?;
    }

    log_line(log_path, "host EOF");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn frame(payload: &[u8]) -> Vec<u8> {
        let mut wire = Vec::new();
        wire.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        wire.extend_from_slice(payload);
        wire
    }

    #[test]
    fn frame_roundtrip_and_ping_matches_contract() {
        let req = br#"{"cmd":"ping"}"#;
        let wire = frame(req);
        let mut cursor = Cursor::new(wire);
        let decoded = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded, req);

        let resp = handle_request(&decoded, None);
        assert_eq!(resp, json!({ "ok": true, "pong": true }));
        assert!(read_frame(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn memory_response_has_contract_fields_only() {
        let resp = handle_request(br#"{"cmd":"memory"}"#, None);
        assert_eq!(resp.get("ok").and_then(Value::as_bool), Some(true));
        let obj = resp.as_object().unwrap();
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "avail_mib",
                "browser_pss_mib",
                "ok",
                "pressure_some_avg10",
                "processes",
                "total_mib"
            ]
        );
        assert!(obj.get("url").is_none());
        assert!(obj.get("title").is_none());
    }

    #[test]
    fn rejects_malformed_and_unknown_requests() {
        for bad in [
            &b"not json"[..],
            br#"[]"#,
            br#"{}"#,
            br#"{"cmd":"stats"}"#,
            br#"{"cmd":"evaluate","tabs":[]}"#,
            br#"{"cmd":"ping","url":"https://example.com/secret"}"#,
            br#"{"cmd":"ping","title":"secret title"}"#,
        ] {
            let resp = handle_request(bad, None);
            assert_eq!(
                resp.get("ok").and_then(Value::as_bool),
                Some(false),
                "{bad:?}"
            );
            assert!(resp.get("pong").is_none());
        }
    }

    #[test]
    fn rejects_empty_and_oversized_frames() {
        assert!(read_frame(&mut Cursor::new(Vec::new())).unwrap().is_none());

        let mut empty_wire = Vec::new();
        empty_wire.extend_from_slice(&0u32.to_le_bytes());
        let err = read_frame(&mut Cursor::new(empty_wire)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);

        let mut huge = Vec::new();
        huge.extend_from_slice(&((MAX_FRAME_BYTES as u32) + 1).to_le_bytes());
        let err = read_frame(&mut Cursor::new(huge)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn host_log_never_records_urls_or_titles() {
        let dir = std::env::temp_dir().join(format!(
            "zen-slim-host-test-{}-{}",
            std::process::id(),
            now_epoch_ms()
        ));
        let log_path = dir.join("host.log");
        let _ = handle_request(br#"{"cmd":"ping"}"#, Some(&log_path));
        let _ = handle_request(br#"{"cmd":"memory"}"#, Some(&log_path));
        let _ = handle_request(
            br#"{"cmd":"evaluate","url":"https://private.example/secret","title":"Private Title"}"#,
            Some(&log_path),
        );
        let log = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(log.contains("ping -> pong"));
        assert!(!log.contains("http"));
        assert!(!log.contains("secret"));
        assert!(!log.contains("title"));
        assert!(!log.contains("Private"));
        let _ = fs::remove_dir_all(&dir);
    }
}
