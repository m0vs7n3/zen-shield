//! Adaptive heuristic tracker learner (upgraded Privacy Badger).
//!
//! Zero giant static JSON lists. Scores third-party tracking in real time using:
//! - Shannon entropy (`>= 12 bits`) on `Cookie` / `Set-Cookie` values
//! - Cross-site `ETag` / `If-None-Match` re-identification across `>= 3` 1st-party sites
//! - High-entropy query tracking IDs on 3rd-party subresources
//! - Live CNAME cloaking signals
//!
//! Bounded LRU storage prevents unbounded growth over months of browsing.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::etld::{are_same_first_party_set, etld_plus_one};

pub const DEFAULT_TRACKING_THRESHOLD: usize = 3;
pub const MIN_TRACKING_THRESHOLD: usize = 2;
pub const MAX_TRACKING_THRESHOLD: usize = 5;
pub const MIN_ENTROPY_BITS: f64 = 12.0;
pub const MIN_VALUE_LEN: usize = 8;
pub const MAX_TRACKER_DOMAINS: usize = 500;
pub const MAX_ETAG_ENTRIES: usize = 2048;
pub const MAX_FIRST_PARTIES_PER_DOMAIN: usize = 100;
/// Persisted learner records older than 30 days are dropped on read/export.
pub const RECORD_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackerState {
    #[default]
    Allow,
    Cookieblock,
    Block,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrackingSignals {
    pub cookie_entropy: bool,
    pub set_cookie_entropy: bool,
    pub etag_reid: bool,
    pub query_id_entropy: bool,
    pub cname_cloaked: bool,
}

impl TrackingSignals {
    pub fn any(&self) -> bool {
        self.cookie_entropy
            || self.set_cookie_entropy
            || self.etag_reid
            || self.query_id_entropy
            || self.cname_cloaked
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DomainRecord {
    pub first_parties: Vec<String>,
    pub signals: TrackingSignals,
    pub learned_state: TrackerState,
    pub user_override: Option<TrackerState>,
    pub last_seen_ms: u64,
}

impl DomainRecord {
    pub fn effective_state(&self) -> TrackerState {
        self.user_override.unwrap_or(self.learned_state)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HeuristicSnapshot {
    pub domains: HashMap<String, DomainRecord>,
}

/// Compute total Shannon information bits of `value` (`H_per_char * len`).
///
/// Mirrors Privacy Badger's entropy intuition while properly ignoring short
/// functional tokens (`en`, `dark`, `true`, `12345`).
pub fn shannon_entropy_bits(value: &str) -> f64 {
    let len = value.len();
    if len == 0 {
        return 0.0;
    }
    let mut freq: HashMap<u8, usize> = HashMap::new();
    for &b in value.as_bytes() {
        *freq.entry(b).or_insert(0) += 1;
    }
    let len_f = len as f64;
    let mut h_per_char = 0.0f64;
    for count in freq.values() {
        let p = *count as f64 / len_f;
        h_per_char -= p * p.log2();
    }
    h_per_char * len_f
}

/// Return true if a cookie/query value looks like a unique tracking identifier.
pub fn is_high_entropy_id(value: &str) -> bool {
    let trimmed = value.trim().trim_matches('"');
    if trimmed.len() < MIN_VALUE_LEN {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "true" | "false" | "enabled" | "disabled" | "accepted" | "rejected" | "essential"
    ) {
        return false;
    }
    // Reject low-diversity values: short purely numeric tokens (dates, timestamps,
    // counters) and values drawn from at most two distinct characters.
    if trimmed.len() <= 12 && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let mut seen = [false; 256];
    let mut distinct = 0usize;
    for &b in trimmed.as_bytes() {
        if !seen[b as usize] {
            seen[b as usize] = true;
            distinct += 1;
            if distinct > 2 {
                break;
            }
        }
    }
    if distinct <= 2 {
        return false;
    }
    shannon_entropy_bits(trimmed) >= MIN_ENTROPY_BITS
}

/// Return true if a `Cookie` header contains at least one high-entropy identifier.
pub fn header_has_high_entropy_cookie(header_value: &str) -> bool {
    for part in header_value.split(';') {
        let trimmed = part.trim();
        let Some((name, val)) = trimmed.split_once('=') else {
            continue;
        };
        let nl = name.trim().to_ascii_lowercase();
        // Skip standard cookie attributes if inspecting Set-Cookie
        if matches!(
            nl.as_str(),
            "path" | "domain" | "expires" | "max-age" | "samesite" | "priority"
        ) {
            continue;
        }
        if is_high_entropy_id(val) {
            return true;
        }
    }
    false
}

/// Return true if a `Set-Cookie` header sets a high-entropy identifier.
pub fn set_cookie_has_high_entropy_id(header_value: &str) -> bool {
    let first = header_value.split(';').next().unwrap_or("");
    let Some((_, val)) = first.split_once('=') else {
        return false;
    };
    is_high_entropy_id(val)
}

/// Return true if any query parameter in `url` carries a high-entropy tracking ID.
pub fn url_has_high_entropy_query_id(url: &str) -> bool {
    let Some((_, rest)) = url.split_once('?') else {
        return false;
    };
    let query = rest.split('#').next().unwrap_or("");
    for pair in query.split('&') {
        let Some((key, val)) = pair.split_once('=') else {
            continue;
        };
        let kl = key.to_ascii_lowercase();
        // Ignore common benign cache-busters / version strings
        if matches!(
            kl.as_str(),
            "v" | "ver" | "version" | "lang" | "locale" | "q" | "query"
        ) {
            continue;
        }
        if is_high_entropy_id(val) {
            return true;
        }
    }
    false
}

/// Normalize an ETag header value (strips weak `W/` prefix and quotes).
fn normalize_etag(raw: &str) -> Option<String> {
    let s = raw.trim().strip_prefix("W/").unwrap_or(raw.trim());
    let s = s.trim_matches('"').trim();
    if s.len() < 8 {
        return None;
    }
    Some(s.to_string())
}

#[derive(Debug, Default)]
pub struct HeuristicLearner {
    domains: HashMap<String, DomainRecord>,
    /// Maps `(third_party_etld, etag)` -> distinct first-party eTLD+1s observed.
    etag_index: HashMap<String, HashSet<String>>,
    /// Counter of newly promoted trackers in this session.
    pub newly_learned_count: u64,
}

impl HeuristicLearner {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn effective_state(&self, third_party_host: &str) -> TrackerState {
        let key = etld_plus_one(third_party_host);
        self.domains
            .get(&key)
            .map(DomainRecord::effective_state)
            .unwrap_or(TrackerState::Allow)
    }

    pub fn set_user_override(&mut self, host: &str, state: Option<TrackerState>, now_ms: u64) {
        let key = etld_plus_one(host);
        if key.is_empty() {
            return;
        }
        self.prune_expired(now_ms);
        let rec = self.domains.entry(key).or_insert_with(|| DomainRecord {
            first_parties: Vec::new(),
            signals: TrackingSignals::default(),
            learned_state: TrackerState::Allow,
            user_override: None,
            last_seen_ms: now_ms,
        });
        rec.user_override = state;
        rec.last_seen_ms = now_ms;
        self.evict_if_full();
    }

    /// Drop domain records last seen more than 30 days before `now_ms`.
    pub fn prune_expired(&mut self, now_ms: u64) -> usize {
        if now_ms == 0 {
            return 0;
        }
        let cutoff = now_ms.saturating_sub(RECORD_TTL_MS);
        let before = self.domains.len();
        self.domains.retain(|_, rec| rec.last_seen_ms >= cutoff);
        before - self.domains.len()
    }

    pub fn record_tracking_signal(
        &mut self,
        first_party_host: &str,
        third_party_host: &str,
        signal: TrackingSignals,
        strict_block_learned: bool,
        tracking_threshold: usize,
        now_ms: u64,
    ) -> Option<TrackerState> {
        if !signal.any() {
            return None;
        }
        let threshold = tracking_threshold.clamp(MIN_TRACKING_THRESHOLD, MAX_TRACKING_THRESHOLD);
        let fp = etld_plus_one(first_party_host);
        let tp = etld_plus_one(third_party_host);
        if fp.is_empty() || tp.is_empty() || are_same_first_party_set(&fp, &tp) {
            return None;
        }
        self.prune_expired(now_ms);

        let rec = self.domains.entry(tp).or_insert_with(|| DomainRecord {
            first_parties: Vec::new(),
            signals: TrackingSignals::default(),
            learned_state: TrackerState::Allow,
            user_override: None,
            last_seen_ms: now_ms,
        });

        rec.signals.cookie_entropy |= signal.cookie_entropy;
        rec.signals.set_cookie_entropy |= signal.set_cookie_entropy;
        rec.signals.etag_reid |= signal.etag_reid;
        rec.signals.query_id_entropy |= signal.query_id_entropy;
        rec.signals.cname_cloaked |= signal.cname_cloaked;
        rec.last_seen_ms = now_ms;

        if !rec.first_parties.contains(&fp)
            && rec.first_parties.len() < MAX_FIRST_PARTIES_PER_DOMAIN
        {
            rec.first_parties.push(fp);
        }

        let promoted =
            if rec.learned_state == TrackerState::Allow && rec.first_parties.len() >= threshold {
                let target = if strict_block_learned {
                    TrackerState::Block
                } else {
                    TrackerState::Cookieblock
                };
                rec.learned_state = target;
                self.newly_learned_count += 1;
                Some(target)
            } else {
                None
            };

        self.evict_if_full();
        promoted
    }

    /// Track an `ETag` or `If-None-Match` header seen from a 3rd-party host.
    /// Returns `Some(promoted_state)` if the identical ETag re-identified across
    /// at least `tracking_threshold` distinct 1st parties (clamped to 2..=5).
    pub fn record_etag(
        &mut self,
        first_party_host: &str,
        third_party_host: &str,
        etag_header: &str,
        strict_block_learned: bool,
        tracking_threshold: usize,
        now_ms: u64,
    ) -> Option<TrackerState> {
        let threshold = tracking_threshold.clamp(MIN_TRACKING_THRESHOLD, MAX_TRACKING_THRESHOLD);
        let fp = etld_plus_one(first_party_host);
        let tp = etld_plus_one(third_party_host);
        if fp.is_empty() || tp.is_empty() || are_same_first_party_set(&fp, &tp) {
            return None;
        }
        self.prune_expired(now_ms);
        let norm = normalize_etag(etag_header)?;
        if self.etag_index.len() >= MAX_ETAG_ENTRIES {
            self.etag_index.clear();
        }
        let key = format!("{tp}|{norm}");
        let fps = self.etag_index.entry(key).or_default();
        fps.insert(fp.clone());
        if fps.len() >= threshold {
            let sig = TrackingSignals {
                etag_reid: true,
                ..TrackingSignals::default()
            };
            // Ensure all observed first parties are credited
            let all_fps: Vec<String> = fps.iter().cloned().collect();
            let mut promoted = None;
            for observed_fp in all_fps {
                if let Some(p) = self.record_tracking_signal(
                    &observed_fp,
                    &tp,
                    sig.clone(),
                    strict_block_learned,
                    threshold,
                    now_ms,
                ) {
                    promoted = Some(p);
                }
            }
            return promoted;
        }
        None
    }

    pub fn domain_record(&self, host: &str) -> Option<&DomainRecord> {
        self.domains.get(&etld_plus_one(host))
    }

    pub fn learned_count(&self) -> usize {
        self.domains
            .values()
            .filter(|r| r.learned_state != TrackerState::Allow)
            .count()
    }

    pub fn export_snapshot(&self) -> HeuristicSnapshot {
        self.export_snapshot_at(0)
    }

    /// Export a privacy-trimmed snapshot: drops records older than 30 days when
    /// `now_ms > 0`, caps the domain count, and limits first-party lists.
    pub fn export_snapshot_at(&self, now_ms: u64) -> HeuristicSnapshot {
        let mut domains = self.domains.clone();
        trim_domain_map(&mut domains, now_ms);
        HeuristicSnapshot { domains }
    }

    pub fn import_snapshot(&mut self, snap: HeuristicSnapshot) {
        self.domains = snap.domains;
        trim_domain_map(&mut self.domains, 0);
        self.etag_index.clear();
    }

    fn evict_if_full(&mut self) {
        trim_domain_map(&mut self.domains, 0);
    }
}

fn trim_domain_map(domains: &mut HashMap<String, DomainRecord>, now_ms: u64) {
    if now_ms > 0 {
        let cutoff = now_ms.saturating_sub(RECORD_TTL_MS);
        domains.retain(|_, rec| rec.last_seen_ms >= cutoff);
    }
    for rec in domains.values_mut() {
        if rec.first_parties.len() > MAX_FIRST_PARTIES_PER_DOMAIN {
            rec.first_parties.truncate(MAX_FIRST_PARTIES_PER_DOMAIN);
        }
    }
    if domains.len() <= MAX_TRACKER_DOMAINS {
        return;
    }
    // Evict oldest records that have neither user overrides nor learned actions first.
    let mut keys: Vec<(String, bool, u64)> = domains
        .iter()
        .map(|(k, v)| {
            let protected = v.user_override.is_some() || v.learned_state != TrackerState::Allow;
            (k.clone(), protected, v.last_seen_ms)
        })
        .collect();
    keys.sort_by_key(|(_, protected, ts)| (*protected, *ts));
    let to_remove = domains.len().saturating_sub(MAX_TRACKER_DOMAINS);
    for (k, _, _) in keys.into_iter().take(to_remove) {
        domains.remove(&k);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entropy_separates_tracking_ids_from_benign_flags() {
        assert!(!is_high_entropy_id("en"));
        assert!(!is_high_entropy_id("dark"));
        assert!(!is_high_entropy_id("accepted"));
        assert!(is_high_entropy_id("a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c"));
        assert!(header_has_high_entropy_cookie(
            "theme=dark; _ga=GA1.2.918273645.1700112233"
        ));
        assert!(set_cookie_has_high_entropy_id(
            "uid=f7a8b9c0d1e2f304; Path=/; HttpOnly"
        ));
        assert!(!set_cookie_has_high_entropy_id("lang=en-US; Path=/"));
    }

    #[test]
    fn promotes_after_three_distinct_first_parties_and_respects_fps() {
        let mut learner = HeuristicLearner::new();
        let sig = TrackingSignals {
            cookie_entropy: true,
            ..TrackingSignals::default()
        };

        // First-Party Set sibling never accrues tracking strikes
        assert_eq!(
            learner.record_tracking_signal("youtube.com", "ytimg.com", sig.clone(), false, 3, 1),
            None
        );
        assert_eq!(learner.effective_state("ytimg.com"), TrackerState::Allow);

        // 3rd-party tracker seen on 1, 2, then 3 distinct sites
        assert_eq!(
            learner.record_tracking_signal(
                "news-a.com",
                "evil-track.net",
                sig.clone(),
                false,
                3,
                10
            ),
            None
        );
        assert_eq!(
            learner.record_tracking_signal(
                "news-b.com",
                "evil-track.net",
                sig.clone(),
                false,
                3,
                20
            ),
            None
        );
        assert_eq!(
            learner.record_tracking_signal("news-c.com", "evil-track.net", sig, false, 3, 30),
            Some(TrackerState::Cookieblock)
        );
        assert_eq!(
            learner.effective_state("cdn.evil-track.net"),
            TrackerState::Cookieblock
        );

        // User override always wins
        learner.set_user_override("evil-track.net", Some(TrackerState::Block), 40);
        assert_eq!(
            learner.effective_state("evil-track.net"),
            TrackerState::Block
        );
        learner.set_user_override("evil-track.net", Some(TrackerState::Allow), 50);
        assert_eq!(
            learner.effective_state("evil-track.net"),
            TrackerState::Allow
        );
    }

    #[test]
    fn rejects_low_diversity_numeric_and_repetitive_values() {
        assert!(!is_high_entropy_id("12345678"));
        assert!(!is_high_entropy_id("20240115"));
        assert!(!is_high_entropy_id("1704067200"));
        assert!(!is_high_entropy_id("000000000000"));
        assert!(!is_high_entropy_id("abababababab"));
        assert!(!is_high_entropy_id("xyxyxyxyxyxy"));
        assert!(is_high_entropy_id("1234567890123"));
        assert!(is_high_entropy_id("a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c"));
    }

    #[test]
    fn expires_old_records_and_caps_snapshot_domains() {
        let mut learner = HeuristicLearner::new();
        let sig = TrackingSignals {
            cookie_entropy: true,
            ..TrackingSignals::default()
        };
        for fp in ["a.example", "b.example", "c.example"] {
            learner.record_tracking_signal(fp, "old-tracker.net", sig.clone(), false, 3, 1_000);
        }
        learner.set_user_override("old-tracker.net", Some(TrackerState::Block), 1_000);
        assert_eq!(learner.learned_count(), 1);

        let day = 24 * 60 * 60 * 1000u64;
        let snap_fresh = learner.export_snapshot_at(1_000 + 29 * day);
        assert_eq!(snap_fresh.domains.len(), 1);

        let snap_expired = learner.export_snapshot_at(1_000 + 31 * day);
        assert!(snap_expired.domains.is_empty());

        // Snapshot cap: at most 500 domains survive import/export.
        let mut big = HeuristicSnapshot::default();
        for i in 0..650u64 {
            big.domains.insert(
                format!("tracker{i}.net"),
                DomainRecord {
                    first_parties: vec!["site.example".to_string()],
                    signals: TrackingSignals::default(),
                    learned_state: TrackerState::Allow,
                    user_override: None,
                    last_seen_ms: i,
                },
            );
        }
        learner.import_snapshot(big);
        let capped = learner.export_snapshot();
        assert!(capped.domains.len() <= MAX_TRACKER_DOMAINS);
        assert_eq!(capped.domains.len(), MAX_TRACKER_DOMAINS);
        // Newest entries are preferred over oldest.
        assert!(capped.domains.contains_key("tracker649.net"));
        assert!(!capped.domains.contains_key("tracker0.net"));
    }

    #[test]
    fn detects_cross_site_etag_reidentification() {
        let mut learner = HeuristicLearner::new();
        let etag = r#""e7a9f1c3b5d24860""#;
        assert_eq!(
            learner.record_etag("site1.org", "pixel.adtech.io", etag, true, 3, 1),
            None
        );
        assert_eq!(
            learner.record_etag("site2.org", "pixel.adtech.io", etag, true, 3, 2),
            None
        );
        assert_eq!(
            learner.record_etag("site3.org", "pixel.adtech.io", etag, true, 3, 3),
            Some(TrackerState::Block)
        );
    }

    #[test]
    fn respects_and_clamps_tracking_threshold() {
        let sig = TrackingSignals {
            cookie_entropy: true,
            ..TrackingSignals::default()
        };
        let sites = [
            "a.example",
            "b.example",
            "c.example",
            "d.example",
            "e.example",
            "f.example",
        ];

        for (raw_threshold, expected_at) in [(1usize, 2usize), (2, 2), (3, 3), (5, 5), (9, 5)] {
            let mut learner = HeuristicLearner::new();
            let mut promotes = Vec::new();
            for (i, site) in sites.iter().enumerate() {
                if let Some(state) = learner.record_tracking_signal(
                    site,
                    "tracker-threshold.net",
                    sig.clone(),
                    false,
                    raw_threshold,
                    (i + 1) as u64,
                ) {
                    promotes.push((i + 1, state));
                }
            }
            assert_eq!(
                promotes,
                vec![(expected_at, TrackerState::Cookieblock)],
                "threshold {raw_threshold}"
            );
        }

        // ETag path uses the same clamped threshold.
        let mut learner = HeuristicLearner::new();
        let etag = r#""e7a9f1c3b5d24860""#;
        for (i, site) in sites.iter().take(5).enumerate() {
            let res = learner.record_etag(site, "pixel.etagtest.io", etag, false, 5, i as u64);
            if i < 4 {
                assert_eq!(res, None);
            } else {
                assert_eq!(res, Some(TrackerState::Cookieblock));
            }
        }
    }
}
