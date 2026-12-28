use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::proc_mem::MemorySnapshot;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabSnapshot {
    pub id: i64,
    #[serde(default)]
    pub window_id: i64,
    pub active: bool,
    pub pinned: bool,
    pub audible: bool,
    pub hidden: bool,
    pub discarded: bool,
    pub last_accessed_ms: u64,
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub workspace_id: String,
    #[serde(default)]
    pub os_pids: Vec<u32>,
    #[serde(default)]
    pub is_split: bool,
    #[serde(default)]
    pub is_essential: bool,
    #[serde(default)]
    pub is_glance: bool,
    #[serde(default)]
    pub is_empty_tab: bool,
    #[serde(default)]
    pub is_pip: bool,
    #[serde(default)]
    pub has_webrtc: bool,
    #[serde(default)]
    pub has_before_unload: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyConfig {
    pub active_ws_idle_secs: u64,
    pub hidden_ws_idle_secs: u64,
    pub pss_ceiling_mib: f64,
    pub min_avail_ram_mib: f64,
    pub protect_pinned: bool,
    #[serde(default = "default_true")]
    pub protect_audible: bool,
    #[serde(default)]
    pub allowlist_hosts: Vec<String>,
    #[serde(default = "default_max_per_tick")]
    pub max_pressure_discards_per_tick: usize,
    #[serde(default = "default_soft_minimize_mib")]
    pub soft_minimize_mib: f64,
    #[serde(default = "default_minimize_cooldown_secs")]
    pub minimize_cooldown_secs: u64,
}

fn default_max_per_tick() -> usize {
    4
}

fn default_true() -> bool {
    true
}

fn default_soft_minimize_mib() -> f64 {
    900.0
}

fn default_minimize_cooldown_secs() -> u64 {
    60
}

impl Default for PolicyConfig {
    fn default() -> Self {
        Self {
            active_ws_idle_secs: 300,
            hidden_ws_idle_secs: 120,
            pss_ceiling_mib: 1200.0,
            min_avail_ram_mib: 2048.0,
            protect_pinned: true,
            protect_audible: true,
            allowlist_hosts: Vec::new(),
            max_pressure_discards_per_tick: 4,
            soft_minimize_mib: default_soft_minimize_mib(),
            minimize_cooldown_secs: default_minimize_cooldown_secs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TabMemorySummary {
    pub id: i64,
    pub pss_mib: f64,
    pub hidden: bool,
    pub active: bool,
    pub eligible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyDecision {
    pub discard_tab_ids: Vec<i64>,
    pub should_minimize: bool,
    pub reason: String,
    pub under_pressure: bool,
    pub eligible_count: usize,
    pub top_tabs: Vec<TabMemorySummary>,
}

fn is_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

fn host_of(url: &str) -> Option<&str> {
    let after_scheme = url.split("://").nth(1)?;
    let authority = after_scheme.split('/').next()?;
    let host_port = authority.rsplit('@').next()?;
    host_port.split(':').next()
}

fn is_allowlisted(url: &str, allowlist: &[String]) -> bool {
    if allowlist.is_empty() {
        return false;
    }
    let Some(host) = host_of(url) else {
        return false;
    };
    let host_lower = host.to_ascii_lowercase();
    allowlist.iter().any(|entry| {
        let e = entry.trim().to_ascii_lowercase();
        !e.is_empty() && (host_lower == e || host_lower.ends_with(&format!(".{e}")))
    })
}

fn is_eligible(tab: &TabSnapshot, cfg: &PolicyConfig) -> bool {
    if tab.active || tab.discarded {
        return false;
    }
    if cfg.protect_audible && tab.audible {
        return false;
    }
    // Zero-sacrifice native Zen & Gecko guards
    if tab.is_split
        || tab.is_glance
        || tab.is_empty_tab
        || tab.is_pip
        || tab.has_webrtc
        || tab.has_before_unload
    {
        return false;
    }
    if cfg.protect_pinned && (tab.pinned || tab.is_essential) {
        return false;
    }
    if !is_http_url(&tab.url) {
        return false;
    }
    if is_allowlisted(&tab.url, &cfg.allowlist_hosts) {
        return false;
    }
    true
}

/// Attribute Linux `/proc/<pid>/smaps_rollup` PSS fairly across live tabs sharing a PID.
pub fn attribute_tab_pss(
    tabs: &[TabSnapshot],
    pid_pss_kib: &HashMap<u32, u64>,
) -> HashMap<i64, f64> {
    let mut pid_sharers: HashMap<u32, usize> = HashMap::new();
    let mut tab_unique_pids: HashMap<i64, HashSet<u32>> = HashMap::new();

    for tab in tabs {
        if tab.discarded || tab.os_pids.is_empty() {
            continue;
        }
        let uniq: HashSet<u32> = tab
            .os_pids
            .iter()
            .copied()
            .filter(|pid| pid_pss_kib.contains_key(pid))
            .collect();
        for &pid in &uniq {
            *pid_sharers.entry(pid).or_insert(0) += 1;
        }
        tab_unique_pids.insert(tab.id, uniq);
    }

    let mut out = HashMap::new();
    for tab in tabs {
        let mut kib = 0.0f64;
        if let Some(uniq) = tab_unique_pids.get(&tab.id) {
            for pid in uniq {
                if let (Some(&pk), Some(&sharers)) = (pid_pss_kib.get(pid), pid_sharers.get(pid)) {
                    if sharers > 0 {
                        kib += pk as f64 / sharers as f64;
                    }
                }
            }
        }
        out.insert(tab.id, kib / 1024.0);
    }
    out
}

pub fn evaluate(
    tabs: &[TabSnapshot],
    cfg: &PolicyConfig,
    mem: &MemorySnapshot,
    pid_pss_kib: &HashMap<u32, u64>,
    now_ms: u64,
    last_minimize_ms: u64,
) -> PolicyDecision {
    let tab_pss = attribute_tab_pss(tabs, pid_pss_kib);

    let mut top_tabs: Vec<TabMemorySummary> = tabs
        .iter()
        .filter(|t| !t.discarded)
        .map(|t| TabMemorySummary {
            id: t.id,
            pss_mib: *tab_pss.get(&t.id).unwrap_or(&0.0),
            hidden: t.hidden,
            active: t.active,
            eligible: is_eligible(t, cfg),
        })
        .filter(|s| s.pss_mib > 0.0)
        .collect();
    top_tabs.sort_by(|a, b| {
        b.pss_mib
            .partial_cmp(&a.pss_mib)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    top_tabs.truncate(5);

    let mut eligible: Vec<&TabSnapshot> = tabs.iter().filter(|t| is_eligible(t, cfg)).collect();
    let eligible_count = eligible.len();
    let mut discard_ids: Vec<i64> = Vec::new();
    let mut reasons: Vec<String> = Vec::new();

    // Idle-based discards belong to the baseline WebExtension (opt-in, default off).
    // The privileged supervisor path may only discard under real memory pressure.
    let pss_over = cfg.pss_ceiling_mib > 0.0 && mem.zen_pss_mib > cfg.pss_ceiling_mib;
    let ram_low = mem.sys_total_mib > 0.0
        && cfg.min_avail_ram_mib > 0.0
        && mem.sys_avail_mib < cfg.min_avail_ram_mib;
    let under_pressure = pss_over || ram_low;

    if under_pressure {
        let has_pss_data = eligible
            .iter()
            .any(|t| tab_pss.get(&t.id).copied().unwrap_or(0.0) > 0.0);
        // Prefer hidden workspaces first. When per-tab PSS is known, evict heaviest first
        // so 1 bloated tab is discarded instead of 4 lightweight tabs.
        eligible.sort_by(|a, b| {
            let ws_ord = (!a.hidden).cmp(&!b.hidden);
            if ws_ord != std::cmp::Ordering::Equal {
                return ws_ord;
            }
            if has_pss_data {
                let pa = tab_pss.get(&a.id).copied().unwrap_or(0.0);
                let pb = tab_pss.get(&b.id).copied().unwrap_or(0.0);
                let pss_ord = pb.partial_cmp(&pa).unwrap_or(std::cmp::Ordering::Equal);
                if pss_ord != std::cmp::Ordering::Equal {
                    return pss_ord;
                }
            }
            a.last_accessed_ms
                .cmp(&b.last_accessed_ms)
                .then_with(|| a.id.cmp(&b.id))
        });

        let target_excess = if pss_over {
            (mem.zen_pss_mib - cfg.pss_ceiling_mib).max(0.0)
        } else {
            f64::INFINITY
        };
        let mut already_freed = 0.0f64;
        let per_tick_cap = cfg.max_pressure_discards_per_tick;
        let mut pressure_added = 0usize;
        for tab in eligible {
            if pressure_added >= per_tick_cap {
                break;
            }
            if pss_over && has_pss_data && already_freed >= target_excess {
                break;
            }
            if !discard_ids.contains(&tab.id) {
                let est = tab_pss.get(&tab.id).copied().unwrap_or(0.0);
                discard_ids.push(tab.id);
                already_freed += est;
                pressure_added += 1;
            }
        }
        if pressure_added > 0 {
            let strategy = if has_pss_data { "heaviest" } else { "lru" };
            if pss_over {
                reasons.push(format!(
                    "pss-ceiling({:.0}>{:.0}MiB,+{} {strategy})",
                    mem.zen_pss_mib, cfg.pss_ceiling_mib, pressure_added
                ));
            } else {
                reasons.push(format!(
                    "low-ram({:.0}<{:.0}MiB,+{} {strategy})",
                    mem.sys_avail_mib, cfg.min_avail_ram_mib, pressure_added
                ));
            }
        }
    }

    // Stage 1: zero-loss compaction trigger (when soft threshold crossed or after discarding)
    let cooldown_ms = cfg.minimize_cooldown_secs.saturating_mul(1000);
    let cooldown_ok =
        last_minimize_ms == 0 || now_ms.saturating_sub(last_minimize_ms) >= cooldown_ms;
    let soft_over = cfg.soft_minimize_mib > 0.0 && mem.zen_pss_mib >= cfg.soft_minimize_mib;
    let should_minimize = cooldown_ok && (soft_over || !discard_ids.is_empty());

    if should_minimize {
        if discard_ids.is_empty() {
            reasons.push(format!(
                "zero-loss-minimize({:.0}>={:.0}MiB)",
                mem.zen_pss_mib, cfg.soft_minimize_mib
            ));
        } else {
            reasons.push("post-discard-minimize".to_string());
        }
    }

    let reason = if reasons.is_empty() {
        "ok".to_string()
    } else {
        reasons.join(", ")
    };

    PolicyDecision {
        discard_tab_ids: discard_ids,
        should_minimize,
        reason,
        under_pressure,
        eligible_count,
        top_tabs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_tab(id: i64, hidden: bool, idle_secs: u64, now_ms: u64) -> TabSnapshot {
        TabSnapshot {
            id,
            window_id: 1,
            active: false,
            pinned: false,
            audible: false,
            hidden,
            discarded: false,
            last_accessed_ms: now_ms.saturating_sub(idle_secs * 1000),
            url: format!("https://site{id}.example.com/"),
            title: format!("Site {id}"),
            workspace_id: String::new(),
            os_pids: Vec::new(),
            is_split: false,
            is_essential: false,
            is_glance: false,
            is_empty_tab: false,
            is_pip: false,
            has_webrtc: false,
            has_before_unload: false,
        }
    }

    fn mk_mem(zen_pss_mib: f64, sys_avail_mib: f64) -> MemorySnapshot {
        MemorySnapshot {
            zen_pss_mib,
            zen_uss_mib: zen_pss_mib * 0.85,
            zen_rss_mib: zen_pss_mib * 1.4,
            zen_procs: 10,
            sys_total_mib: 14000.0,
            sys_avail_mib,
            swap_free_mib: 4000.0,
            psi_some_avg10: None,
        }
    }

    #[test]
    fn idle_tabs_are_not_discarded_when_ram_is_healthy() {
        let now = 1_000_000;
        let cfg = PolicyConfig {
            soft_minimize_mib: 900.0,
            ..PolicyConfig::default()
        };
        let tabs = vec![mk_tab(1, true, 9999, now), mk_tab(2, false, 9999, now)];
        let d = evaluate(&tabs, &cfg, &mk_mem(600.0, 6000.0), &HashMap::new(), now, 0);
        assert!(d.discard_tab_ids.is_empty());
        assert!(!d.under_pressure);
        assert!(!d.should_minimize);
        assert_eq!(d.eligible_count, 2);
    }

    #[test]
    fn per_tick_discard_cap_is_enforced() {
        let now = 1_000_000;
        let cfg = PolicyConfig {
            max_pressure_discards_per_tick: 2,
            ..PolicyConfig::default()
        };
        let tabs: Vec<TabSnapshot> = (1..=10).map(|id| mk_tab(id, true, 100, now)).collect();
        let d = evaluate(
            &tabs,
            &cfg,
            &mk_mem(2000.0, 1000.0),
            &HashMap::new(),
            now,
            0,
        );
        assert!(d.under_pressure);
        assert_eq!(d.discard_tab_ids.len(), 2);
        assert_eq!(d.eligible_count, 10);
    }

    #[test]
    fn audible_protection_is_configurable() {
        let now = 1_000_000;
        let mut audible = mk_tab(1, true, 100, now);
        audible.audible = true;
        let mem = mk_mem(2000.0, 1000.0);

        let protected = PolicyConfig::default();
        let d = evaluate(
            &[audible.clone()],
            &protected,
            &mem,
            &HashMap::new(),
            now,
            0,
        );
        assert!(d.discard_tab_ids.is_empty());

        let cfg = PolicyConfig {
            protect_audible: false,
            ..PolicyConfig::default()
        };
        let d = evaluate(&[audible], &cfg, &mem, &HashMap::new(), now, 0);
        assert_eq!(d.discard_tab_ids, vec![1]);
    }

    #[test]
    fn allowlist_is_suffix_aware_and_not_raw_suffix() {
        let now = 1_000_000;
        let cfg = PolicyConfig {
            allowlist_hosts: vec!["example.com".to_string()],
            ..PolicyConfig::default()
        };
        let mut allowed = mk_tab(1, true, 100, now);
        allowed.url = "https://sub.example.com/page".to_string();
        let mut lookalike = mk_tab(2, true, 100, now);
        lookalike.url = "https://notexample.com/page".to_string();
        let mut non_http = mk_tab(3, true, 100, now);
        non_http.url = "file:///tmp/secret".to_string();

        let d = evaluate(
            &[allowed, lookalike, non_http],
            &cfg,
            &mk_mem(2000.0, 1000.0),
            &HashMap::new(),
            now,
            0,
        );
        assert_eq!(d.discard_tab_ids, vec![2]);
        assert_eq!(d.eligible_count, 1);
    }

    #[test]
    fn protects_active_audible_pinned_internal_and_allowlisted() {
        let now = 1_000_000;
        let cfg = PolicyConfig {
            allowlist_hosts: vec!["mail.example.org".to_string()],
            ..PolicyConfig::default()
        };
        let mut active = mk_tab(1, false, 9999, now);
        active.active = true;
        let mut audible = mk_tab(2, true, 9999, now);
        audible.audible = true;
        let mut pinned = mk_tab(3, true, 9999, now);
        pinned.pinned = true;
        let mut internal = mk_tab(4, true, 9999, now);
        internal.url = "about:config".to_string();
        let mut allowed = mk_tab(5, true, 9999, now);
        allowed.url = "https://sub.mail.example.org/inbox".to_string();
        let mut victim = mk_tab(6, true, 9999, now);
        victim.url = "https://news.ycombinator.com/".to_string();

        let d = evaluate(
            &[active, audible, pinned, internal, allowed, victim],
            &cfg,
            &mk_mem(2000.0, 1000.0),
            &HashMap::new(),
            now,
            0,
        );
        assert_eq!(d.discard_tab_ids, vec![6]);
        assert_eq!(d.eligible_count, 1);
    }

    #[test]
    fn protects_native_zen_split_glance_essential_pip_webrtc_beforeunload() {
        let now = 1_000_000;
        let cfg = PolicyConfig::default();

        let mut split = mk_tab(1, false, 9999, now);
        split.is_split = true;
        let mut glance = mk_tab(2, false, 9999, now);
        glance.is_glance = true;
        let mut essential = mk_tab(3, false, 9999, now);
        essential.is_essential = true;
        let mut empty = mk_tab(4, false, 9999, now);
        empty.is_empty_tab = true;
        let mut pip = mk_tab(5, false, 9999, now);
        pip.is_pip = true;
        let mut webrtc = mk_tab(6, false, 9999, now);
        webrtc.has_webrtc = true;
        let mut form_dirty = mk_tab(7, false, 9999, now);
        form_dirty.has_before_unload = true;
        let victim = mk_tab(8, false, 9999, now);

        let d = evaluate(
            &[
                split, glance, essential, empty, pip, webrtc, form_dirty, victim,
            ],
            &cfg,
            &mk_mem(2000.0, 1000.0),
            &HashMap::new(),
            now,
            0,
        );
        assert_eq!(d.discard_tab_ids, vec![8]);
        assert_eq!(d.eligible_count, 1);
    }

    #[test]
    fn pressure_evicts_single_heaviest_tab_instead_of_many_light_tabs() {
        let now = 1_000_000;
        let cfg = PolicyConfig {
            pss_ceiling_mib: 1200.0,
            max_pressure_discards_per_tick: 4,
            ..PolicyConfig::default()
        };
        let mut light1 = mk_tab(1, false, 200, now);
        light1.os_pids = vec![101];
        let mut light2 = mk_tab(2, false, 180, now);
        light2.os_pids = vec![102];
        let mut heavy = mk_tab(3, false, 10, now);
        heavy.os_pids = vec![103];

        let mut pid_pss = HashMap::new();
        pid_pss.insert(101, 20 * 1024);
        pid_pss.insert(102, 25 * 1024);
        pid_pss.insert(103, 350 * 1024);

        // Excess is 1450 - 1200 = 250 MiB, so tab 3 (350 MiB) alone covers it!
        let d = evaluate(
            &[light1, light2, heavy],
            &cfg,
            &mk_mem(1450.0, 6000.0),
            &pid_pss,
            now,
            0,
        );
        assert!(d.under_pressure);
        assert_eq!(d.discard_tab_ids, vec![3]);
        assert_eq!(d.top_tabs[0].id, 3);
        assert!((d.top_tabs[0].pss_mib - 350.0).abs() < 0.1);
    }

    #[test]
    fn soft_ceiling_triggers_zero_loss_minimize_without_discarding_tabs() {
        let now = 1_000_000;
        let cfg = PolicyConfig {
            soft_minimize_mib: 900.0,
            pss_ceiling_mib: 1200.0,
            minimize_cooldown_secs: 60,
            ..PolicyConfig::default()
        };
        let tabs = vec![mk_tab(1, false, 10, now), mk_tab(2, false, 15, now)];
        let d = evaluate(
            &tabs,
            &cfg,
            &mk_mem(1000.0, 6000.0),
            &HashMap::new(),
            now,
            0,
        );
        assert!(d.discard_tab_ids.is_empty());
        assert!(d.should_minimize);

        // Within cooldown window, should not spam minimizeMemoryUsage()
        let d2 = evaluate(
            &tabs,
            &cfg,
            &mk_mem(1000.0, 6000.0),
            &HashMap::new(),
            now + 20_000,
            now,
        );
        assert!(!d2.should_minimize);
    }

    #[test]
    fn shared_pid_pss_split_fairly_across_tabs() {
        let now = 1_000_000;
        let mut t1 = mk_tab(1, false, 10, now);
        t1.os_pids = vec![500];
        let mut t2 = mk_tab(2, false, 10, now);
        t2.os_pids = vec![500];
        let mut t3 = mk_tab(3, false, 10, now);
        t3.os_pids = vec![500, 600];
        let mut pid_pss = HashMap::new();
        pid_pss.insert(500, 300 * 1024); // shared 3 ways -> 100 MiB each
        pid_pss.insert(600, 50 * 1024); // exclusive -> +50 MiB

        let attr = attribute_tab_pss(&[t1, t2, t3], &pid_pss);
        assert!((attr[&1] - 100.0).abs() < 0.01);
        assert!((attr[&2] - 100.0).abs() < 0.01);
        assert!((attr[&3] - 150.0).abs() < 0.01);
    }
}
