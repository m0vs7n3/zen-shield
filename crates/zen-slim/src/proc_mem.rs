use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MemorySnapshot {
    pub zen_pss_mib: f64,
    pub zen_uss_mib: f64,
    pub zen_rss_mib: f64,
    pub zen_procs: usize,
    pub sys_total_mib: f64,
    pub sys_avail_mib: f64,
    pub swap_free_mib: f64,
    pub psi_some_avg10: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct ZenTreeReport {
    pub snapshot: MemorySnapshot,
    pub by_role: Vec<(String, usize, u64, u64, u64)>,
    #[allow(dead_code)]
    pub pid_pss_kib: HashMap<u32, u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SmapsKb {
    pss_kib: u64,
    uss_kib: u64,
    rss_kib: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MemInfoKb {
    total_kib: u64,
    avail_kib: u64,
    swap_free_kib: u64,
}

fn parse_kb_field(line: &str, prefix: &str) -> Option<u64> {
    line.strip_prefix(prefix)?
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

fn parse_smaps_rollup(content: &str) -> SmapsKb {
    let mut pss_kib = 0u64;
    let mut rss_kib = 0u64;
    let mut priv_clean = 0u64;
    let mut priv_dirty = 0u64;
    for line in content.lines() {
        if let Some(v) = parse_kb_field(line, "Pss:") {
            pss_kib = v;
        } else if let Some(v) = parse_kb_field(line, "Rss:") {
            rss_kib = v;
        } else if let Some(v) = parse_kb_field(line, "Private_Clean:") {
            priv_clean = v;
        } else if let Some(v) = parse_kb_field(line, "Private_Dirty:") {
            priv_dirty = v;
        }
    }
    SmapsKb {
        pss_kib,
        uss_kib: priv_clean + priv_dirty,
        rss_kib,
    }
}

fn parse_meminfo(content: &str) -> MemInfoKb {
    let mut total_kib = 0u64;
    let mut avail_kib = 0u64;
    let mut swap_free_kib = 0u64;
    for line in content.lines() {
        if let Some(v) = parse_kb_field(line, "MemTotal:") {
            total_kib = v;
        } else if let Some(v) = parse_kb_field(line, "MemAvailable:") {
            avail_kib = v;
        } else if let Some(v) = parse_kb_field(line, "SwapFree:") {
            swap_free_kib = v;
        }
    }
    MemInfoKb {
        total_kib,
        avail_kib,
        swap_free_kib,
    }
}

fn parse_psi_some_avg10(content: &str) -> Option<f64> {
    let line = content.lines().find(|l| l.starts_with("some "))?;
    for tok in line.split_whitespace() {
        if let Some(val) = tok.strip_prefix("avg10=") {
            return val.parse().ok();
        }
    }
    None
}

const BROWSER_EXECUTABLES: &[&str] = &[
    "zen-bin",
    "zen",
    "zen-browser",
    "zen-browser-bin",
    "firefox",
    "firefox-bin",
    "firefox-esr",
];

/// True when `comm`/`cmdline` describe a Zen/Firefox browser parent process
/// (never a `-contentproc` child and never the zen-slim host itself).
fn is_browser_root(comm: &str, cmdline: &str) -> bool {
    if cmdline.contains("-contentproc") {
        return false;
    }
    let comm = comm.trim();
    if BROWSER_EXECUTABLES.contains(&comm) {
        return true;
    }
    let exe = cmdline.split_whitespace().next().unwrap_or("");
    if exe.is_empty() {
        return false;
    }
    let base = exe.rsplit('/').next().unwrap_or(exe);
    if BROWSER_EXECUTABLES.contains(&base) {
        return true;
    }
    // Flatpak/snap/nix style paths such as /app/lib/firefox/firefox or
    // /opt/zen-browser/zen where comm may be truncated.
    (exe.contains("/zen-browser") || exe.contains("/firefox"))
        && (base.contains("zen") || base.contains("firefox"))
}

fn is_linux() -> bool {
    cfg!(target_os = "linux")
}

fn classify_role(comm: &str, cmdline: &str) -> String {
    if is_browser_root(comm, cmdline) {
        return "parent".to_string();
    }
    if comm.contains("zen-slim") || cmdline.contains("zen-slim-host") {
        return "zen-slim-host".to_string();
    }
    if comm.contains("WebExtensions") {
        return "WebExtensions".to_string();
    }
    if comm.contains("Privileged Cont") {
        return "Privileged Content".to_string();
    }
    if comm.contains("Isolated Web") || comm.contains("Web Content") {
        return "Web Content".to_string();
    }
    if cmdline.contains(" forkserver") {
        return "forkserver".to_string();
    }
    if cmdline.contains(" rdd") || comm.contains("RDD") {
        return "RDD".to_string();
    }
    if cmdline.contains(" utility") || comm.contains("Utility") {
        return "Utility".to_string();
    }
    if cmdline.contains(" socket") || comm.contains("Socket") {
        return "Socket".to_string();
    }
    if cmdline.contains(" tab") && cmdline.contains("-contentproc") {
        return "Web Content".to_string();
    }
    if comm.contains("forkserver") {
        return "forkserver".to_string();
    }
    if comm.contains("bwrap") {
        return "sandbox (bwrap)".to_string();
    }
    if comm.contains("glycin") {
        return "glycin-image".to_string();
    }
    comm.to_string()
}

pub fn read_system_memory() -> MemorySnapshot {
    if !is_linux() {
        return MemorySnapshot {
            zen_pss_mib: 0.0,
            zen_uss_mib: 0.0,
            zen_rss_mib: 0.0,
            zen_procs: 0,
            sys_total_mib: 0.0,
            sys_avail_mib: 0.0,
            swap_free_mib: 0.0,
            psi_some_avg10: None,
        };
    }
    let meminfo = fs::read_to_string("/proc/meminfo")
        .map(|s| parse_meminfo(&s))
        .unwrap_or(MemInfoKb {
            total_kib: 0,
            avail_kib: 0,
            swap_free_kib: 0,
        });
    let psi_some_avg10 = fs::read_to_string("/proc/pressure/memory")
        .ok()
        .and_then(|s| parse_psi_some_avg10(&s));

    MemorySnapshot {
        zen_pss_mib: 0.0,
        zen_uss_mib: 0.0,
        zen_rss_mib: 0.0,
        zen_procs: 0,
        sys_total_mib: meminfo.total_kib as f64 / 1024.0,
        sys_avail_mib: meminfo.avail_kib as f64 / 1024.0,
        swap_free_mib: meminfo.swap_free_kib as f64 / 1024.0,
        psi_some_avg10,
    }
}

pub fn read_zen_tree(root_override: Option<u32>) -> ZenTreeReport {
    read_zen_tree_impl(root_override, false)
}

pub fn read_own_zen_tree() -> ZenTreeReport {
    read_zen_tree_impl(None, true)
}

fn read_zen_tree_impl(root_override: Option<u32>, prefer_ancestor: bool) -> ZenTreeReport {
    if !is_linux() {
        return ZenTreeReport {
            snapshot: read_system_memory(),
            by_role: Vec::new(),
            pid_pss_kib: HashMap::new(),
        };
    }
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut ppid_map: HashMap<u32, u32> = HashMap::new();
    let mut comm_map: HashMap<u32, String> = HashMap::new();
    let mut cmdline_map: HashMap<u32, String> = HashMap::new();

    if let Ok(entries) = fs::read_dir("/proc") {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(pid) = name.to_str().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            let proc_dir = Path::new("/proc").join(name);
            if let Ok(status) = fs::read_to_string(proc_dir.join("status")) {
                for line in status.lines() {
                    if let Some(rest) = line.strip_prefix("PPid:") {
                        if let Ok(ppid) = rest.trim().parse::<u32>() {
                            children.entry(ppid).or_default().push(pid);
                            ppid_map.insert(pid, ppid);
                        }
                        break;
                    }
                }
            }
            if let Ok(comm) = fs::read_to_string(proc_dir.join("comm")) {
                comm_map.insert(pid, comm.trim().to_string());
            }
            if let Ok(raw) = fs::read(proc_dir.join("cmdline")) {
                let s = String::from_utf8_lossy(&raw).replace('\0', " ");
                cmdline_map.insert(pid, s);
            }
        }
    }

    let roots: Vec<u32> = if let Some(pid) = root_override {
        vec![pid]
    } else if let Some(anc) = prefer_ancestor
        .then(|| find_ancestor_zen_parent(std::process::id(), &ppid_map, &comm_map, &cmdline_map))
        .flatten()
    {
        vec![anc]
    } else {
        comm_map
            .iter()
            .filter(|(pid, comm)| {
                let cmd = cmdline_map.get(*pid).map(String::as_str).unwrap_or("");
                if !is_browser_root(comm, cmd) {
                    return false;
                }
                // Avoid double-rooting if the parent is also a browser parent process.
                !ppid_map
                    .get(*pid)
                    .map(|p| {
                        let pcomm = comm_map.get(p).map(String::as_str).unwrap_or("");
                        let pcmd = cmdline_map.get(p).map(String::as_str).unwrap_or("");
                        is_browser_root(pcomm, pcmd)
                    })
                    .unwrap_or(false)
            })
            .map(|(pid, _)| *pid)
            .collect()
    };

    let mut seen = HashSet::new();
    let mut stack = roots;
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(ch) = children.get(&pid) {
            for &c in ch {
                stack.push(c);
            }
        }
        let task_dir = format!("/proc/{pid}/task");
        if let Ok(tids) = fs::read_dir(task_dir) {
            for tid in tids.flatten() {
                if let Ok(ch_txt) = fs::read_to_string(tid.path().join("children")) {
                    for tok in ch_txt.split_whitespace() {
                        if let Ok(c) = tok.parse::<u32>() {
                            stack.push(c);
                        }
                    }
                }
            }
        }
    }

    let mut pids: Vec<u32> = seen.into_iter().collect();
    pids.sort_unstable();

    let mut proc_count = 0usize;
    let mut total_pss = 0u64;
    let mut total_uss = 0u64;
    let mut total_rss = 0u64;
    let mut role_agg: HashMap<String, (usize, u64, u64, u64)> = HashMap::new();
    let mut pid_pss_kib: HashMap<u32, u64> = HashMap::new();

    for pid in pids {
        let Ok(smaps_txt) = fs::read_to_string(format!("/proc/{pid}/smaps_rollup")) else {
            continue;
        };
        let smaps = parse_smaps_rollup(&smaps_txt);
        pid_pss_kib.insert(pid, smaps.pss_kib);
        let comm = comm_map
            .get(&pid)
            .cloned()
            .unwrap_or_else(|| "?".to_string());
        let cmd = cmdline_map.get(&pid).map(String::as_str).unwrap_or("");
        let role = classify_role(&comm, cmd);

        total_pss += smaps.pss_kib;
        total_uss += smaps.uss_kib;
        total_rss += smaps.rss_kib;
        proc_count += 1;

        let entry = role_agg.entry(role).or_insert((0, 0, 0, 0));
        entry.0 += 1;
        entry.1 += smaps.pss_kib;
        entry.2 += smaps.uss_kib;
        entry.3 += smaps.rss_kib;
    }

    let mut by_role: Vec<(String, usize, u64, u64, u64)> = role_agg
        .into_iter()
        .map(|(role, (cnt, pss, uss, rss))| (role, cnt, pss, uss, rss))
        .collect();
    by_role.sort_by_key(|a| std::cmp::Reverse(a.2));

    let mut snapshot = read_system_memory();
    snapshot.zen_pss_mib = total_pss as f64 / 1024.0;
    snapshot.zen_uss_mib = total_uss as f64 / 1024.0;
    snapshot.zen_rss_mib = total_rss as f64 / 1024.0;
    snapshot.zen_procs = proc_count;

    ZenTreeReport {
        snapshot,
        by_role,
        pid_pss_kib,
    }
}

fn find_ancestor_zen_parent(
    start_pid: u32,
    ppid_map: &HashMap<u32, u32>,
    comm_map: &HashMap<u32, String>,
    cmdline_map: &HashMap<u32, String>,
) -> Option<u32> {
    let mut cur = start_pid;
    for _ in 0..16 {
        let ppid = *ppid_map.get(&cur)?;
        if ppid <= 1 || ppid == cur {
            break;
        }
        let comm = comm_map.get(&ppid).map(String::as_str).unwrap_or("");
        let cmd = cmdline_map.get(&ppid).map(String::as_str).unwrap_or("");
        if is_browser_root(comm, cmd) {
            return Some(ppid);
        }
        cur = ppid;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_smaps_rollup() {
        let sample = "\
00400000-7ff00000 ---p 00000000 00:00 0 [rollup]
Rss:              102400 kB
Pss:               51200 kB
Private_Clean:     10240 kB
Private_Dirty:     20480 kB
Shared_Clean:      71680 kB
";
        let kb = parse_smaps_rollup(sample);
        assert_eq!(kb.rss_kib, 102400);
        assert_eq!(kb.pss_kib, 51200);
        assert_eq!(kb.uss_kib, 30720);
    }

    #[test]
    fn parses_meminfo() {
        let sample = "\
MemTotal:       15000000 kB
MemFree:         2000000 kB
MemAvailable:    6500000 kB
SwapTotal:       7000000 kB
SwapFree:        4800000 kB
";
        let m = parse_meminfo(sample);
        assert_eq!(m.total_kib, 15000000);
        assert_eq!(m.avail_kib, 6500000);
        assert_eq!(m.swap_free_kib, 4800000);
    }

    #[test]
    fn parses_psi_some() {
        let sample = "some avg10=1.25 avg60=0.50 avg300=0.10 total=12345\nfull avg10=0.00\n";
        assert_eq!(parse_psi_some_avg10(sample), Some(1.25));
    }

    #[test]
    fn detects_zen_and_firefox_parent_processes() {
        // Zen and Firefox executable names / paths are recognized.
        assert!(is_browser_root("zen-bin", "/opt/zen-browser-bin/zen-bin"));
        assert!(is_browser_root("zen-browser", "/usr/bin/zen-browser"));
        assert!(is_browser_root(
            "firefox",
            "/usr/lib/firefox/firefox --new-window"
        ));
        assert!(is_browser_root(
            "firefox-bin",
            "/opt/firefox-bin/firefox-bin"
        ));
        assert!(is_browser_root("zen", "/app/lib/zen-browser/zen"));

        // Never treat content processes or zen-slim itself as the browser root.
        assert!(!is_browser_root(
            "zen-bin",
            "/opt/zen-browser-bin/zen-bin -contentproc -childID 3"
        ));
        assert!(!is_browser_root(
            "zen-slim",
            "/home/u/.local/libexec/zen-slim-host"
        ));
        assert!(!is_browser_root("zen-slim", "/usr/bin/zen-slim host"));
        assert!(!is_browser_root(
            "Web Content",
            "/usr/lib/firefox/firefox -contentproc"
        ));
        assert!(!is_browser_root("bash", "/bin/bash"));
    }

    #[test]
    fn classifies_broadened_parent_and_children() {
        assert_eq!(
            classify_role("firefox", "/usr/lib/firefox/firefox"),
            "parent"
        );
        assert_eq!(
            classify_role("zen-browser", "/usr/bin/zen-browser"),
            "parent"
        );
        assert_eq!(
            classify_role("zen-bin", "/opt/zen-browser-bin/zen-bin -contentproc tab"),
            "Web Content"
        );
        assert_eq!(
            classify_role("zen-slim", "/home/u/.local/libexec/zen-slim-host"),
            "zen-slim-host"
        );
    }
}
