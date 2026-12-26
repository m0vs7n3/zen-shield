use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::policy::{evaluate, PolicyConfig, PolicyDecision, TabSnapshot};
use crate::proc_mem::{read_own_zen_tree, MemorySnapshot};

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum HostRequest {
    Ping,
    Stats,
    Minimized {
        #[serde(default)]
        elapsed_ms: u64,
        #[serde(default)]
        dropped_preload: bool,
        now_ms: Option<u64>,
    },
    Evaluate {
        tabs: Vec<TabSnapshot>,
        #[serde(default)]
        config: PolicyConfig,
        now_ms: Option<u64>,
    },
}

#[derive(Debug, Serialize)]
struct HostResponse {
    ok: bool,
    cmd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory: Option<MemorySnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    decision: Option<PolicyDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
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
    if len > 16 * 1024 * 1024 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "native message frame exceeds 16 MiB limit",
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    Ok(Some(buf))
}

fn write_frame(writer: &mut impl Write, payload: &HostResponse) -> io::Result<()> {
    let data =
        serde_json::to_vec(payload).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let len = (data.len() as u32).to_le_bytes();
    writer.write_all(&len)?;
    writer.write_all(&data)?;
    writer.flush()
}

fn handle_request(
    bytes: &[u8],
    log_path: Option<&Path>,
    last_minimize_ms: &mut u64,
) -> HostResponse {
    let req: HostRequest = match serde_json::from_slice(bytes) {
        Ok(r) => r,
        Err(e) => {
            log_line(log_path, &format!("decode error: {e}"));
            return HostResponse {
                ok: false,
                cmd: "error".to_string(),
                version: None,
                memory: None,
                decision: None,
                error: Some(e.to_string()),
            };
        }
    };

    match req {
        HostRequest::Ping => {
            log_line(log_path, "ping");
            HostResponse {
                ok: true,
                cmd: "ping".to_string(),
                version: Some(env!("CARGO_PKG_VERSION")),
                memory: Some(read_own_zen_tree().snapshot),
                decision: None,
                error: None,
            }
        }
        HostRequest::Stats => {
            let snap = read_own_zen_tree().snapshot;
            log_line(
                log_path,
                &format!(
                    "stats pss={:.1}MiB uss={:.1}MiB procs={}",
                    snap.zen_pss_mib, snap.zen_uss_mib, snap.zen_procs
                ),
            );
            HostResponse {
                ok: true,
                cmd: "stats".to_string(),
                version: Some(env!("CARGO_PKG_VERSION")),
                memory: Some(snap),
                decision: None,
                error: None,
            }
        }
        HostRequest::Minimized {
            elapsed_ms,
            dropped_preload,
            now_ms,
        } => {
            let ts = now_ms.unwrap_or_else(now_epoch_ms);
            *last_minimize_ms = ts;
            let snap = read_own_zen_tree().snapshot;
            log_line(
                log_path,
                &format!(
                    "minimized elapsed={}ms dropped_preload={} pss={:.1}MiB uss={:.1}MiB procs={}",
                    elapsed_ms, dropped_preload, snap.zen_pss_mib, snap.zen_uss_mib, snap.zen_procs
                ),
            );
            HostResponse {
                ok: true,
                cmd: "minimized".to_string(),
                version: Some(env!("CARGO_PKG_VERSION")),
                memory: Some(snap),
                decision: None,
                error: None,
            }
        }
        HostRequest::Evaluate {
            tabs,
            config,
            now_ms,
        } => {
            let report = read_own_zen_tree();
            let snap = report.snapshot;
            let ts = now_ms.unwrap_or_else(now_epoch_ms);
            let decision = evaluate(
                &tabs,
                &config,
                &snap,
                &report.pid_pss_kib,
                ts,
                *last_minimize_ms,
            );
            if decision.should_minimize {
                *last_minimize_ms = ts;
            }
            let top_str = decision
                .top_tabs
                .iter()
                .take(3)
                .map(|t| format!("#{}:{:.0}M", t.id, t.pss_mib))
                .collect::<Vec<_>>()
                .join(",");
            let extra = if decision.eligible_count == 0 && !tabs.is_empty() {
                let n_active = tabs.iter().filter(|t| t.active).count();
                let n_pinned = tabs.iter().filter(|t| t.pinned).count();
                let n_audible = tabs.iter().filter(|t| t.audible).count();
                let n_disc = tabs.iter().filter(|t| t.discarded).count();
                let sample = tabs.first().map(|t| t.url.as_str()).unwrap_or("");
                format!(
                    " [active={n_active} pinned={n_pinned} audible={n_audible} disc={n_disc} sample_url={sample:?}]"
                )
            } else {
                String::new()
            };
            log_line(
                log_path,
                &format!(
                    "evaluate tabs={} eligible={} discard={:?} minimize={} reason={} pss={:.1}MiB procs={} top=[{}]{extra}",
                    tabs.len(),
                    decision.eligible_count,
                    decision.discard_tab_ids,
                    decision.should_minimize,
                    decision.reason,
                    snap.zen_pss_mib,
                    snap.zen_procs,
                    top_str
                ),
            );
            HostResponse {
                ok: true,
                cmd: "evaluate".to_string(),
                version: Some(env!("CARGO_PKG_VERSION")),
                memory: Some(snap),
                decision: Some(decision),
                error: None,
            }
        }
    }
}

pub fn run_native_host(log_path: Option<&Path>) -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let mut last_minimize_ms = 0u64;
    log_line(log_path, "host started");

    while let Some(frame) = read_frame(&mut reader).map_err(|e| e.to_string())? {
        let resp = handle_request(&frame, log_path, &mut last_minimize_ms);
        write_frame(&mut writer, &resp).map_err(|e| e.to_string())?;
    }

    log_line(log_path, "host EOF");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn frame_roundtrip_and_ping() {
        let req = br#"{"cmd":"ping"}"#;
        let mut wire = Vec::new();
        wire.extend_from_slice(&(req.len() as u32).to_le_bytes());
        wire.extend_from_slice(req);

        let mut cursor = Cursor::new(wire);
        let decoded = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded, req);

        let mut last_min = 0u64;
        let resp = handle_request(&decoded, None, &mut last_min);
        assert!(resp.ok);
        assert_eq!(resp.cmd, "ping");
        assert!(read_frame(&mut cursor).unwrap().is_none());
    }
}
