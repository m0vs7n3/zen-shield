//! Unified `ShieldEngine` orchestrating every module in a single request pipeline.

use serde::{Deserialize, Serialize};

use crate::etld::{etld_plus_one, extract_host, extract_origin, is_third_party};
use crate::headers::{trim_referer_if_cross_origin, HeaderMutation};
use crate::heuristic::{
    header_has_high_entropy_cookie, set_cookie_has_high_entropy_id, url_has_high_entropy_query_id,
    HeuristicLearner, HeuristicSnapshot, TrackerState, TrackingSignals,
    MAX_FIRST_PARTIES_PER_DOMAIN, MAX_TRACKER_DOMAINS, MAX_TRACKING_THRESHOLD,
    MIN_TRACKING_THRESHOLD, SNAPSHOT_VERSION,
};
use crate::lan_guard::{
    check_cname_cloaking, check_dns_rebinding, check_literal_request, is_private_or_loopback_host,
    LanBlockReason,
};
use crate::url_cleaner::clean_url_with_options;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ShieldConfig {
    pub enabled: bool,
    pub url_cleaner_enabled: bool,
    pub url_strip_params: bool,
    pub url_unwrap_redirects: bool,
    pub heuristic_enabled: bool,
    pub heuristic_learn_cookies: bool,
    pub heuristic_learn_query_ids: bool,
    pub heuristic_learn_etags: bool,
    pub heuristic_learn_cname: bool,
    pub tracking_threshold: usize,
    pub strict_block_learned: bool,
    pub cookie_protection_enabled: bool,
    pub lan_guard_enabled: bool,
    pub lan_block_private_ips: bool,
    pub lan_block_dns_rebinding: bool,
    pub lan_block_cname_cloaking: bool,
    pub gpc_enabled: bool,
    pub referer_trim_enabled: bool,
    pub allowlist_hosts: Vec<String>,
    pub burn_on_close_hosts: Vec<String>,
}

impl Default for ShieldConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            url_cleaner_enabled: true,
            url_strip_params: true,
            url_unwrap_redirects: true,
            heuristic_enabled: true,
            heuristic_learn_cookies: true,
            heuristic_learn_query_ids: true,
            heuristic_learn_etags: true,
            heuristic_learn_cname: true,
            tracking_threshold: 3,
            strict_block_learned: false,
            cookie_protection_enabled: true,
            lan_guard_enabled: true,
            lan_block_private_ips: true,
            lan_block_dns_rebinding: true,
            lan_block_cname_cloaking: true,
            gpc_enabled: true,
            referer_trim_enabled: true,
            allowlist_hosts: Vec::new(),
            burn_on_close_hosts: Vec::new(),
        }
    }
}

impl ShieldConfig {
    fn normalize(&mut self) {
        self.tracking_threshold = self
            .tracking_threshold
            .clamp(MIN_TRACKING_THRESHOLD, MAX_TRACKING_THRESHOLD);
    }

    fn tracking_threshold(&self) -> usize {
        self.tracking_threshold
            .clamp(MIN_TRACKING_THRESHOLD, MAX_TRACKING_THRESHOLD)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ShieldStats {
    pub requests_evaluated: u64,
    pub blocked_lan: u64,
    pub blocked_dns_rebind: u64,
    pub blocked_cname: u64,
    pub blocked_trackers: u64,
    pub cookieblocked: u64,
    pub urls_cleaned: u64,
    pub params_stripped: u64,
    pub redirects_unwrapped: u64,
    pub referers_trimmed: u64,
    pub learned_trackers: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeaderKV {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum ShieldRequest {
    Init {
        #[serde(default)]
        config: ShieldConfig,
        #[serde(default)]
        snapshot: Option<serde_json::Value>,
        #[serde(default)]
        now_ms: u64,
    },
    UpdateConfig {
        config: ShieldConfig,
        #[serde(default)]
        now_ms: u64,
    },
    ClearLearned {
        #[serde(default)]
        now_ms: u64,
    },
    ResetStats {
        #[serde(default)]
        now_ms: u64,
    },
    ImportState {
        #[serde(default)]
        snapshot: serde_json::Value,
        #[serde(default)]
        now_ms: u64,
    },
    ExportState {
        #[serde(default)]
        now_ms: u64,
    },
    GetState {
        page_url: Option<String>,
        #[serde(default)]
        third_party_domains: Vec<String>,
        #[serde(default)]
        now_ms: u64,
    },
    SetDomainOverride {
        domain: String,
        state: Option<TrackerState>,
        #[serde(default)]
        now_ms: u64,
    },
    CleanUrl {
        url: String,
    },
    OnBeforeRequest {
        url: String,
        #[serde(default, alias = "initiator_url")]
        origin_url: String,
        #[serde(default)]
        is_main_frame: bool,
        #[serde(default = "default_http_method")]
        method: String,
        #[serde(default)]
        now_ms: u64,
    },
    OnDnsResolved {
        url: String,
        #[serde(default, alias = "initiator_url")]
        origin_url: String,
        #[serde(default)]
        is_main_frame: bool,
        #[serde(default)]
        resolved_ips: Vec<String>,
        cname: Option<String>,
        #[serde(default)]
        now_ms: u64,
    },
    OnBeforeSendHeaders {
        url: String,
        #[serde(default, alias = "initiator_url")]
        origin_url: String,
        #[serde(default)]
        is_main_frame: bool,
        #[serde(default)]
        headers: Vec<HeaderKV>,
        #[serde(default)]
        now_ms: u64,
    },
    OnHeadersReceived {
        url: String,
        #[serde(default, alias = "initiator_url")]
        origin_url: String,
        #[serde(default)]
        is_main_frame: bool,
        #[serde(default)]
        headers: Vec<HeaderKV>,
        #[serde(default)]
        now_ms: u64,
    },
}

fn default_http_method() -> String {
    "GET".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BeforeRequestDecision {
    pub cancel: bool,
    pub redirect_url: Option<String>,
    pub reason: Option<String>,
    pub third_party_domain: Option<String>,
    pub tracker_state: Option<TrackerState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeaderDecision {
    pub mutations: Vec<HeaderMutation>,
    pub stripped_cookies: bool,
    pub promoted_state: Option<TrackerState>,
    pub third_party_domain: Option<String>,
    pub tracker_state: Option<TrackerState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DomainStatus {
    pub domain: String,
    pub effective_state: TrackerState,
    pub learned_state: TrackerState,
    pub user_override: Option<TrackerState>,
    pub seen_sites: usize,
    pub signals: TrackingSignals,
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShieldResponse {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub promoted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_request: Option<BeforeRequestDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub header_decision: Option<HeaderDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cleaned_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stats: Option<ShieldStats>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<HeuristicSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain_statuses: Option<Vec<DomainStatus>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ShieldResponse {
    fn ok() -> Self {
        Self {
            ok: true,
            promoted: false,
            before_request: None,
            header_decision: None,
            cleaned_url: None,
            stats: None,
            snapshot: None,
            domain_statuses: None,
            error: None,
        }
    }

    fn error(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            promoted: false,
            before_request: None,
            header_decision: None,
            cleaned_url: None,
            stats: None,
            snapshot: None,
            domain_statuses: None,
            error: Some(message.into()),
        }
    }
}

fn is_valid_hostname(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            let bytes = label.as_bytes();
            !bytes.is_empty()
                && bytes.len() <= 63
                && bytes[0] != b'-'
                && bytes[bytes.len() - 1] != b'-'
                && bytes
                    .iter()
                    .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
}

fn is_valid_stored_host(value: &str) -> bool {
    value.len() <= 253
        && value.trim() == value
        && (value.parse::<std::net::IpAddr>().is_ok() || is_valid_hostname(value))
}
/// Strictly validate/deserialize a persisted heuristic snapshot. Any malformed,
/// oversized, or wrong-version payload returns `None` so callers never replace
/// good state with garbage (and report `invalid_snapshot`).
fn parse_snapshot_value(value: serde_json::Value) -> Option<HeuristicSnapshot> {
    if value.is_null() {
        return None;
    }
    let snapshot: HeuristicSnapshot = serde_json::from_value(value).ok()?;
    if snapshot.version != SNAPSHOT_VERSION {
        return None;
    }
    if snapshot.domains.len() > MAX_TRACKER_DOMAINS {
        return None;
    }
    let valid = snapshot.domains.iter().all(|(domain, record)| {
        is_valid_stored_host(domain)
            && record.first_parties.len() <= MAX_FIRST_PARTIES_PER_DOMAIN
            && record
                .first_parties
                .iter()
                .all(|first_party| is_valid_stored_host(first_party))
    });
    valid.then_some(snapshot)
}

fn is_public_http_origin(url: &str) -> bool {
    if extract_origin(url).is_none() {
        return false;
    }
    extract_host(url).is_some_and(|host| !is_private_or_loopback_host(&host))
}

fn is_valid_target_hostname(host: &str) -> bool {
    is_valid_hostname(host.strip_suffix('.').unwrap_or(host))
}
/// After URL cleaning/unwrapping, the resulting target must be an unambiguous
/// WHATWG-style http(s) URL whose host is not private/loopback/reserved.
/// Conservative: reject userinfo (`@`), percent escapes, backslashes anywhere,
/// non-ASCII, whitespace/control, invalid hosts or ports.
fn is_safe_cleaned_target(url: &str) -> bool {
    let Some((scheme, rest)) = url.trim().split_once("://") else {
        return false;
    };
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || rest.bytes().any(|b| b == b'\\')
    {
        return false;
    }
    // Authority ends at the first `/`, `?`, or `#`.
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty()
        || authority
            .bytes()
            .any(|b| b <= 0x20 || b >= 0x7f || matches!(b, b'@' | b'%'))
    {
        return false;
    }
    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        let Some((v6, after)) = inner.split_once(']') else {
            return false;
        };
        if !v6.contains(':') || v6.parse::<std::net::IpAddr>().is_err() {
            return false;
        }
        let port = if after.is_empty() {
            None
        } else if let Some(p) = after.strip_prefix(':') {
            Some(p)
        } else {
            return false;
        };
        (v6, port)
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((h, p)) if !p.contains(':') => (h, Some(p)),
            Some(_) => return false,
            None => (authority, None),
        };
        if !is_valid_target_hostname(host) {
            return false;
        }
        (host, port)
    };
    if let Some(p) = port {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) || p.parse::<u16>().is_err() {
            return false;
        }
    }
    !is_private_or_loopback_host(host)
}
#[derive(Debug, Default)]
pub struct ShieldEngine {
    pub config: ShieldConfig,
    pub learner: HeuristicLearner,
    pub stats: ShieldStats,
}

impl ShieldEngine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_page_allowlisted(&self, page_url: &str) -> bool {
        if self.config.allowlist_hosts.is_empty() {
            return false;
        }
        let Some(host) = extract_host(page_url) else {
            return false;
        };
        let etld = etld_plus_one(&host);
        self.config.allowlist_hosts.iter().any(|entry| {
            let e = entry.trim().to_ascii_lowercase();
            !e.is_empty() && (host == e || etld == e || host.ends_with(&format!(".{e}")))
        })
    }

    pub fn stats_snapshot(&self) -> ShieldStats {
        let mut s = self.stats.clone();
        s.learned_trackers = self.learner.learned_count();
        s
    }

    /// TTL-aware stats snapshot: prunes expired records when `now_ms > 0`
    /// before computing live `learned_trackers`.
    pub fn stats_snapshot_at(&mut self, now_ms: u64) -> ShieldStats {
        self.learner.prune_expired(now_ms);
        self.stats_snapshot()
    }

    fn stats_ok(&mut self, now_ms: u64) -> ShieldResponse {
        let mut r = ShieldResponse::ok();
        r.stats = Some(self.stats_snapshot_at(now_ms));
        r
    }

    fn with_stats(&mut self, mut r: ShieldResponse, now_ms: u64) -> ShieldResponse {
        r.stats = Some(self.stats_snapshot_at(now_ms));
        r
    }

    pub fn handle(&mut self, req: ShieldRequest) -> ShieldResponse {
        match req {
            ShieldRequest::Init {
                config,
                snapshot,
                now_ms,
            } => {
                // Validate before mutating any engine state: an invalid
                // snapshot must leave config, learner, and stats untouched.
                let parsed = match snapshot {
                    Some(value) => match parse_snapshot_value(value) {
                        Some(snap) => Some(snap),
                        None => return ShieldResponse::error("invalid_snapshot"),
                    },
                    None => None,
                };
                let mut config = config;
                config.normalize();
                self.config = config;
                if let Some(snap) = parsed {
                    self.learner.import_snapshot(snap);
                }
                self.stats_ok(now_ms)
            }
            ShieldRequest::UpdateConfig { config, now_ms } => {
                let mut config = config;
                config.normalize();
                self.config = config;
                self.stats_ok(now_ms)
            }
            ShieldRequest::ClearLearned { now_ms } => {
                self.learner.clear_learned();
                self.stats_ok(now_ms)
            }
            ShieldRequest::ResetStats { now_ms } => {
                self.stats = ShieldStats::default();
                self.stats_ok(now_ms)
            }
            ShieldRequest::ImportState { snapshot, now_ms } => {
                let Some(snap) = parse_snapshot_value(snapshot) else {
                    return ShieldResponse::error("invalid_snapshot");
                };
                self.learner.import_snapshot(snap);
                self.stats_ok(now_ms)
            }
            ShieldRequest::ExportState { now_ms } => {
                let mut r = ShieldResponse::ok();
                r.snapshot = Some(self.learner.export_snapshot_at(now_ms));
                self.with_stats(r, now_ms)
            }
            ShieldRequest::GetState {
                page_url: _,
                third_party_domains,
                now_ms,
            } => {
                self.learner.prune_expired(now_ms);
                let mut statuses = Vec::new();
                for dom in third_party_domains {
                    let key = etld_plus_one(&dom);
                    if key.is_empty() {
                        continue;
                    }
                    let (eff, learned, ov, seen, sigs) = match self.learner.domain_record(&key) {
                        Some(rec) => (
                            rec.effective_state(),
                            rec.learned_state,
                            rec.user_override,
                            rec.first_parties.len(),
                            rec.signals.clone(),
                        ),
                        None => (
                            TrackerState::Allow,
                            TrackerState::Allow,
                            None,
                            0,
                            TrackingSignals::default(),
                        ),
                    };
                    statuses.push(DomainStatus {
                        domain: key,
                        effective_state: eff,
                        learned_state: learned,
                        user_override: ov,
                        seen_sites: seen,
                        signals: sigs,
                    });
                }
                let mut r = ShieldResponse::ok();
                r.domain_statuses = Some(statuses);
                self.with_stats(r, now_ms)
            }
            ShieldRequest::SetDomainOverride {
                domain,
                state,
                now_ms,
            } => {
                self.learner.set_user_override(&domain, state, now_ms);
                self.stats_ok(now_ms)
            }
            ShieldRequest::CleanUrl { url } => {
                let (strip_params, unwrap_redirects) =
                    if self.config.enabled && self.config.url_cleaner_enabled {
                        (
                            self.config.url_strip_params,
                            self.config.url_unwrap_redirects,
                        )
                    } else {
                        (false, false)
                    };
                let res = clean_url_with_options(&url, strip_params, unwrap_redirects);
                let mut r = ShieldResponse::ok();
                r.cleaned_url = Some(res.cleaned_url);
                r
            }
            ShieldRequest::OnBeforeRequest {
                url,
                origin_url,
                is_main_frame,
                method,
                now_ms,
            } => {
                let r = self.eval_before_request(&url, &origin_url, is_main_frame, &method, now_ms);
                self.with_stats(r, now_ms)
            }
            ShieldRequest::OnDnsResolved {
                url,
                origin_url,
                is_main_frame,
                resolved_ips,
                cname,
                now_ms,
            } => {
                let r = self.eval_dns_resolved(
                    &url,
                    &origin_url,
                    is_main_frame,
                    &resolved_ips,
                    cname.as_deref(),
                    now_ms,
                );
                self.with_stats(r, now_ms)
            }
            ShieldRequest::OnBeforeSendHeaders {
                url,
                origin_url,
                is_main_frame,
                headers,
                now_ms,
            } => {
                let mut r = self.eval_before_send_headers(
                    &url,
                    &origin_url,
                    is_main_frame,
                    &headers,
                    now_ms,
                );
                r.stats = Some(self.stats_snapshot_at(now_ms));
                r
            }
            ShieldRequest::OnHeadersReceived {
                url,
                origin_url,
                is_main_frame,
                headers,
                now_ms,
            } => {
                let r =
                    self.eval_headers_received(&url, &origin_url, is_main_frame, &headers, now_ms);
                self.with_stats(r, now_ms)
            }
        }
    }

    pub fn handle_json(&mut self, input: &str) -> String {
        let resp = match serde_json::from_str::<ShieldRequest>(input) {
            Ok(req) => self.handle(req),
            Err(e) => ShieldResponse::error(e.to_string()),
        };
        serde_json::to_string(&resp)
            .unwrap_or_else(|_| r#"{"ok":false,"error":"serialize"}"#.to_string())
    }

    fn eval_before_request(
        &mut self,
        url: &str,
        origin_url: &str,
        is_main_frame: bool,
        method: &str,
        now_ms: u64,
    ) -> ShieldResponse {
        self.stats.requests_evaluated += 1;
        let mut r = ShieldResponse::ok();

        if !self.config.enabled
            || self.is_page_allowlisted(origin_url)
            || (is_main_frame && self.is_page_allowlisted(url))
        {
            r.before_request = Some(BeforeRequestDecision {
                cancel: false,
                redirect_url: None,
                reason: None,
                third_party_domain: None,
                tracker_state: None,
            });
            return r;
        }

        // 1. LAN / Port-Scan literal guard (even before URL cleaning).
        // Direct address-bar main-frame navigations have an empty origin and are
        // allowed; main-frame navigations with a public http(s) initiator are guarded.
        let enforce_lan_for_main_frame = !is_main_frame || is_public_http_origin(origin_url);
        if self.config.lan_guard_enabled
            && self.config.lan_block_private_ips
            && enforce_lan_for_main_frame
        {
            if let Some(reason) = check_literal_request(origin_url, url) {
                self.stats.blocked_lan += 1;
                r.before_request = Some(BeforeRequestDecision {
                    cancel: true,
                    redirect_url: None,
                    reason: Some(format!("{reason:?}")),
                    third_party_domain: extract_host(url),
                    tracker_state: None,
                });
                return r;
            }
        }

        // 2. Heuristic domain check: third-party subresources and also
        // main-frame navigations targeting an effective Block domain.
        let mut tp_dom = None;
        let mut tr_state = None;
        let mut promoted = false;
        if is_main_frame {
            if let Some(th) = extract_host(url) {
                let etld = etld_plus_one(&th);
                if self.learner.effective_state_at(&etld, now_ms) == TrackerState::Block {
                    self.stats.blocked_trackers += 1;
                    r.before_request = Some(BeforeRequestDecision {
                        cancel: true,
                        redirect_url: None,
                        reason: Some("heuristic_block".to_string()),
                        third_party_domain: Some(etld),
                        tracker_state: Some(TrackerState::Block),
                    });
                    return r;
                }
            }
        } else if let (Some(oh), Some(th)) = (extract_host(origin_url), extract_host(url)) {
            if is_third_party(&oh, &th) {
                let etld = etld_plus_one(&th);
                let mut state = self.learner.effective_state_at(&etld, now_ms);
                tp_dom = Some(etld.clone());

                // Enforcement applies even when heuristic learning is disabled.
                if state == TrackerState::Block {
                    self.stats.blocked_trackers += 1;
                    r.before_request = Some(BeforeRequestDecision {
                        cancel: true,
                        redirect_url: None,
                        reason: Some("heuristic_block".to_string()),
                        third_party_domain: Some(etld),
                        tracker_state: Some(TrackerState::Block),
                    });
                    return r;
                }

                if self.config.heuristic_enabled
                    && self.config.heuristic_learn_query_ids
                    && url_has_high_entropy_query_id(url)
                {
                    let sig = TrackingSignals {
                        query_id_entropy: true,
                        ..TrackingSignals::default()
                    };
                    if let Some(promoted_state) = self.learner.record_tracking_signal(
                        &oh,
                        &th,
                        sig,
                        self.config.strict_block_learned,
                        self.config.tracking_threshold(),
                        now_ms,
                    ) {
                        state = promoted_state;
                        promoted = true;
                    }
                }
                tr_state = Some(state);
            }
        }

        // 3. Smart URL & redirect sanitizer: main-frame GET navigations only.
        // POST/PUT/DELETE and other methods are never rewritten.
        if self.config.url_cleaner_enabled && is_main_frame && method.eq_ignore_ascii_case("GET") {
            let cleaned = clean_url_with_options(
                url,
                self.config.url_strip_params,
                self.config.url_unwrap_redirects,
            );
            if cleaned.changed && cleaned.cleaned_url != url {
                // Never redirect to private/loopback/reserved targets or
                // non-http(s) schemes, even if a public redirector pointed there.
                if !is_safe_cleaned_target(&cleaned.cleaned_url) {
                    r.promoted = promoted;
                    r.before_request = Some(BeforeRequestDecision {
                        cancel: true,
                        redirect_url: None,
                        reason: Some("unsafe_redirect".to_string()),
                        third_party_domain: tp_dom,
                        tracker_state: tr_state,
                    });
                    return r;
                }
                let removed_query_params = cleaned
                    .removed_params
                    .iter()
                    .filter(|p| !p.starts_with("path:"))
                    .count() as u64;
                self.stats.urls_cleaned += 1;
                self.stats.params_stripped += removed_query_params;
                if cleaned.unwrapped_redirect {
                    self.stats.redirects_unwrapped += 1;
                }
                r.promoted = promoted;
                r.before_request = Some(BeforeRequestDecision {
                    cancel: false,
                    redirect_url: Some(cleaned.cleaned_url),
                    reason: Some(if cleaned.unwrapped_redirect {
                        "redirect_unwrapped".to_string()
                    } else {
                        "tracking_params_stripped".to_string()
                    }),
                    third_party_domain: tp_dom,
                    tracker_state: tr_state,
                });
                return r;
            }
        }

        r.promoted = promoted;
        r.before_request = Some(BeforeRequestDecision {
            cancel: false,
            redirect_url: None,
            reason: None,
            third_party_domain: tp_dom,
            tracker_state: tr_state,
        });
        r
    }

    fn eval_dns_resolved(
        &mut self,
        url: &str,
        origin_url: &str,
        is_main_frame: bool,
        resolved_ips: &[String],
        cname: Option<&str>,
        now_ms: u64,
    ) -> ShieldResponse {
        let mut r = ShieldResponse::ok();
        let lan_on = self.config.lan_guard_enabled;
        let can_learn_cname = self.config.heuristic_enabled && self.config.heuristic_learn_cname;
        if !self.config.enabled
            || (!lan_on && !can_learn_cname)
            || self.is_page_allowlisted(origin_url)
            || (is_main_frame && self.is_page_allowlisted(url))
        {
            r.before_request = Some(BeforeRequestDecision {
                cancel: false,
                redirect_url: None,
                reason: None,
                third_party_domain: None,
                tracker_state: None,
            });
            return r;
        }

        let mut reason = None;
        if lan_on && self.config.lan_block_private_ips {
            reason = check_literal_request(origin_url, url);
        }
        if reason.is_none() && lan_on && self.config.lan_block_dns_rebinding {
            reason = check_dns_rebinding(origin_url, url, resolved_ips);
        }

        let mut block_cname = false;
        if reason.is_none() && (lan_on && self.config.lan_block_cname_cloaking || can_learn_cname) {
            if let Some(cname_reason) = check_cname_cloaking(origin_url, url, cname) {
                // Honest, static-list-only CNAME learning: only curated known
                // cloak suffixes reach this branch (novel CNAMEs are never
                // guessed). Credit the tracker eTLD+1 (the collection endpoint),
                // never the victim first-party host that owns the CNAME.
                if can_learn_cname {
                    if let (Some(oh), Some(raw_cname)) = (extract_host(origin_url), cname) {
                        let tracker_etld = etld_plus_one(raw_cname.trim().trim_end_matches('.'));
                        if !tracker_etld.is_empty() {
                            if let Some(promoted_state) = self.learner.record_tracking_signal(
                                &oh,
                                &tracker_etld,
                                TrackingSignals {
                                    cname_cloaked: true,
                                    ..TrackingSignals::default()
                                },
                                self.config.strict_block_learned,
                                self.config.tracking_threshold(),
                                now_ms,
                            ) {
                                r.promoted = promoted_state != TrackerState::Allow;
                            }
                        }
                    }
                }
                if lan_on && self.config.lan_block_cname_cloaking {
                    reason = Some(cname_reason);
                    block_cname = true;
                }
            }
        }

        if let Some(reason) = reason {
            match reason {
                LanBlockReason::DnsRebinding => self.stats.blocked_dns_rebind += 1,
                LanBlockReason::CloakedTrackerCname => {
                    if block_cname {
                        self.stats.blocked_cname += 1;
                    }
                }
                LanBlockReason::PrivateLiteral => self.stats.blocked_lan += 1,
            }
            r.before_request = Some(BeforeRequestDecision {
                cancel: true,
                redirect_url: None,
                reason: Some(format!("{reason:?}")),
                third_party_domain: extract_host(url),
                tracker_state: None,
            });
            return r;
        }

        r.before_request = Some(BeforeRequestDecision {
            cancel: false,
            redirect_url: None,
            reason: None,
            third_party_domain: None,
            tracker_state: None,
        });
        r
    }

    #[inline(never)]
    fn strip_send_cookieblock(
        &mut self,
        mutations: &mut Vec<HeaderMutation>,
        headers: &[HeaderKV],
    ) -> bool {
        let mut stripped = false;
        if headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("cookie"))
        {
            mutations.push(HeaderMutation {
                name: "Cookie".to_string(),
                value: None,
            });
            stripped = true;
            self.stats.cookieblocked += 1;
        }
        if headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("referer"))
        {
            mutations.push(HeaderMutation {
                name: "Referer".to_string(),
                value: None,
            });
        }
        stripped
    }

    #[inline(never)]
    fn strip_received_cookieblock(
        &mut self,
        mutations: &mut Vec<HeaderMutation>,
        headers: &[HeaderKV],
    ) -> bool {
        if headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("set-cookie"))
        {
            mutations.push(HeaderMutation {
                name: "Set-Cookie".to_string(),
                value: None,
            });
            self.stats.cookieblocked += 1;
            true
        } else {
            false
        }
    }

    fn eval_before_send_headers(
        &mut self,
        url: &str,
        origin_url: &str,
        is_main_frame: bool,
        headers: &[HeaderKV],
        now_ms: u64,
    ) -> ShieldResponse {
        let mut r = ShieldResponse::ok();
        if !self.config.enabled
            || self.is_page_allowlisted(origin_url)
            || (is_main_frame && self.is_page_allowlisted(url))
        {
            r.header_decision = Some(HeaderDecision {
                mutations: Vec::new(),
                stripped_cookies: false,
                promoted_state: None,
                third_party_domain: None,
                tracker_state: None,
            });
            return r;
        }

        let mut mutations = Vec::new();
        let mut stripped_cookies = false;
        let mut promoted = None;
        let mut tp_dom = None;
        let mut tr_state = None;
        let mut cookieblocked = false;

        // 1. Sec-GPC: 1
        if self.config.gpc_enabled {
            mutations.push(HeaderMutation {
                name: "Sec-GPC".to_string(),
                value: Some("1".to_string()),
            });
        }

        // 2. Heuristic cookie & If-None-Match (ETag) learner + cookieblock enforcement
        if let (Some(oh), Some(th)) = (extract_host(origin_url), extract_host(url)) {
            if is_third_party(&oh, &th) {
                let etld = etld_plus_one(&th);
                tp_dom = Some(etld.clone());
                let mut state = self.learner.effective_state_at(&etld, now_ms);

                let learn_cookies =
                    self.config.heuristic_enabled && self.config.heuristic_learn_cookies;
                let learn_etags =
                    self.config.heuristic_enabled && self.config.heuristic_learn_etags;
                if learn_cookies || learn_etags {
                    for h in headers {
                        if learn_cookies
                            && h.name.eq_ignore_ascii_case("cookie")
                            && header_has_high_entropy_cookie(&h.value)
                        {
                            if let Some(p) = self.learner.record_tracking_signal(
                                &oh,
                                &th,
                                TrackingSignals {
                                    cookie_entropy: true,
                                    ..TrackingSignals::default()
                                },
                                self.config.strict_block_learned,
                                self.config.tracking_threshold(),
                                now_ms,
                            ) {
                                promoted = Some(p);
                                state = p;
                            }
                        } else if learn_etags && h.name.eq_ignore_ascii_case("if-none-match") {
                            if let Some(p) = self.learner.record_etag(
                                &oh,
                                &th,
                                &h.value,
                                self.config.strict_block_learned,
                                self.config.tracking_threshold(),
                                now_ms,
                            ) {
                                promoted = Some(p);
                                state = p;
                            }
                        }
                    }
                }

                // Cookieblock enforcement applies even with learning disabled, but
                // can be turned off separately via cookie_protection_enabled.
                if state == TrackerState::Cookieblock && self.config.cookie_protection_enabled {
                    cookieblocked = true;
                    stripped_cookies = self.strip_send_cookieblock(&mut mutations, headers);
                }
                tr_state = Some(state);
            }
        }

        // Main-frame navigations to a Cookieblock target stay allowed, but
        // cookie/referer headers are still stripped where applicable.
        if is_main_frame && !cookieblocked {
            if let Some(th) = extract_host(url) {
                let etld = etld_plus_one(&th);
                let state = self.learner.effective_state_at(&etld, now_ms);
                if state == TrackerState::Cookieblock && self.config.cookie_protection_enabled {
                    cookieblocked = true;
                    stripped_cookies = self.strip_send_cookieblock(&mut mutations, headers);
                    tp_dom = Some(etld);
                    tr_state = Some(state);
                } else if state != TrackerState::Allow && tr_state.is_none() {
                    tp_dom = Some(etld);
                    tr_state = Some(state);
                }
            }
        }

        // 3. Smart cross-origin Referer trimming (skipped if cookieblock stripped it)
        if !cookieblocked && self.config.referer_trim_enabled {
            if let Some(ref_h) = headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case("referer"))
            {
                if let Some(trimmed) = trim_referer_if_cross_origin(&ref_h.value, url) {
                    mutations.push(HeaderMutation {
                        name: "Referer".to_string(),
                        value: Some(trimmed),
                    });
                    self.stats.referers_trimmed += 1;
                }
            }
        }

        r.promoted = promoted.is_some();
        r.header_decision = Some(HeaderDecision {
            mutations,
            stripped_cookies,
            promoted_state: promoted,
            third_party_domain: tp_dom,
            tracker_state: tr_state,
        });
        r
    }

    fn eval_headers_received(
        &mut self,
        url: &str,
        origin_url: &str,
        is_main_frame: bool,
        headers: &[HeaderKV],
        now_ms: u64,
    ) -> ShieldResponse {
        let mut r = ShieldResponse::ok();
        if !self.config.enabled
            || self.is_page_allowlisted(origin_url)
            || (is_main_frame && self.is_page_allowlisted(url))
        {
            r.header_decision = Some(HeaderDecision {
                mutations: Vec::new(),
                stripped_cookies: false,
                promoted_state: None,
                third_party_domain: None,
                tracker_state: None,
            });
            return r;
        }

        let mut mutations = Vec::new();
        let mut stripped_cookies = false;
        let mut promoted = None;
        let mut tp_dom = None;
        let mut tr_state = None;

        if let (Some(oh), Some(th)) = (extract_host(origin_url), extract_host(url)) {
            if is_third_party(&oh, &th) {
                let etld = etld_plus_one(&th);
                tp_dom = Some(etld.clone());
                let mut state = self.learner.effective_state_at(&etld, now_ms);

                let learn_cookies =
                    self.config.heuristic_enabled && self.config.heuristic_learn_cookies;
                let learn_etags =
                    self.config.heuristic_enabled && self.config.heuristic_learn_etags;
                if learn_cookies || learn_etags {
                    for h in headers {
                        if learn_cookies
                            && h.name.eq_ignore_ascii_case("set-cookie")
                            && set_cookie_has_high_entropy_id(&h.value)
                        {
                            if let Some(p) = self.learner.record_tracking_signal(
                                &oh,
                                &th,
                                TrackingSignals {
                                    set_cookie_entropy: true,
                                    ..TrackingSignals::default()
                                },
                                self.config.strict_block_learned,
                                self.config.tracking_threshold(),
                                now_ms,
                            ) {
                                promoted = Some(p);
                                state = p;
                            }
                        } else if learn_etags && h.name.eq_ignore_ascii_case("etag") {
                            if let Some(p) = self.learner.record_etag(
                                &oh,
                                &th,
                                &h.value,
                                self.config.strict_block_learned,
                                self.config.tracking_threshold(),
                                now_ms,
                            ) {
                                promoted = Some(p);
                                state = p;
                            }
                        }
                    }
                }

                // Set-Cookie enforcement applies even with learning disabled, but
                // can be turned off separately via cookie_protection_enabled.
                if state == TrackerState::Cookieblock
                    && self.config.cookie_protection_enabled
                    && self.strip_received_cookieblock(&mut mutations, headers)
                {
                    stripped_cookies = true;
                }
                tr_state = Some(state);
            }
        }

        // Main-frame responses from a Cookieblock target still strip Set-Cookie.
        if is_main_frame && !stripped_cookies {
            if let Some(th) = extract_host(url) {
                let etld = etld_plus_one(&th);
                let state = self.learner.effective_state_at(&etld, now_ms);
                if state == TrackerState::Cookieblock
                    && self.config.cookie_protection_enabled
                    && self.strip_received_cookieblock(&mut mutations, headers)
                {
                    stripped_cookies = true;
                    tp_dom = Some(etld);
                    tr_state = Some(state);
                } else if state != TrackerState::Allow && tr_state.is_none() {
                    tp_dom = Some(etld);
                    tr_state = Some(state);
                }
            }
        }

        r.promoted = promoted.is_some();
        r.header_decision = Some(HeaderDecision {
            mutations,
            stripped_cookies,
            promoted_state: promoted,
            third_party_domain: tp_dom,
            tracker_state: tr_state,
        });
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_pipeline_cleans_tracking_params() {
        let mut engine = ShieldEngine::new();
        for i in 0..200u64 {
            let res = engine.handle(ShieldRequest::OnBeforeRequest {
                url: format!("https://example.com/post?id={i}&utm_source=x&fbclid=abc123"),
                origin_url: "https://example.com/".to_string(),
                is_main_frame: true,
                method: "GET".to_string(),
                now_ms: 1_000 + i,
            });
            assert!(res.ok);
            let expected = format!("https://example.com/post?id={i}");
            let decision = res.before_request.unwrap();
            assert_eq!(decision.redirect_url.as_deref(), Some(expected.as_str()));
        }
    }

    #[test]
    fn pause_on_site_allowlist_bypasses_all_modules() {
        let mut engine = ShieldEngine::new();
        engine
            .config
            .allowlist_hosts
            .push("trusted.example".to_string());
        let r = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "http://127.0.0.1:8080/local-bridge".to_string(),
            origin_url: "https://trusted.example/app".to_string(),
            is_main_frame: false,
            method: "GET".to_string(),
            now_ms: 1,
        });
        assert!(!r.before_request.unwrap().cancel);
    }

    #[test]
    fn cookieblock_strips_cookies_and_referer_and_keeps_gpc() {
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("tracker.net", Some(TrackerState::Cookieblock), 10);

        let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://px.tracker.net/p.gif".to_string(),
            origin_url: "https://blog.example/post/secret".to_string(),
            headers: vec![
                HeaderKV {
                    name: "Cookie".to_string(),
                    value: "id=abcdef0123456789".to_string(),
                },
                HeaderKV {
                    name: "Referer".to_string(),
                    value: "https://blog.example/post/secret".to_string(),
                },
            ],
            is_main_frame: false,
            now_ms: 20,
        });
        let hd = resp.header_decision.unwrap();
        assert!(hd.stripped_cookies);
        assert!(hd
            .mutations
            .iter()
            .any(|m| m.name == "Cookie" && m.value.is_none()));
        assert!(hd
            .mutations
            .iter()
            .any(|m| m.name == "Referer" && m.value.is_none()));
        assert!(hd
            .mutations
            .iter()
            .any(|m| m.name == "Sec-GPC" && m.value.as_deref() == Some("1")));
        assert!(!hd.mutations.iter().any(|m| m.name == "User-Agent"));
    }

    #[test]
    fn old_config_json_with_removed_ua_and_canvas_keys_deserializes() {
        let old = r#"{
            "enabled": true,
            "heuristic_enabled": true,
            "lan_guard_enabled": true,
            "url_cleaner_enabled": true,
            "referer_trim_enabled": true,
            "gpc_enabled": true,
            "strict_block_learned": false,
            "ua_global": "firefox-linux",
            "ua_per_domain": {"example.com": "chrome-win"},
            "allowlist_hosts": ["trusted.example"],
            "burn_on_close_hosts": [],
            "canvas_noise_hosts": ["example.com"]
        }"#;
        let cfg: ShieldConfig = serde_json::from_str(old).expect("old config should parse");
        assert_eq!(cfg.allowlist_hosts, vec!["trusted.example".to_string()]);
        // New granular keys are absent from old JSON and default to enabled/3.
        assert!(cfg.url_strip_params);
        assert!(cfg.url_unwrap_redirects);
        assert!(cfg.heuristic_learn_cookies);
        assert!(cfg.heuristic_learn_query_ids);
        assert!(cfg.heuristic_learn_etags);
        assert!(cfg.heuristic_learn_cname);
        assert_eq!(cfg.tracking_threshold, 3);
        assert!(cfg.cookie_protection_enabled);
        assert!(cfg.lan_block_private_ips);
        assert!(cfg.lan_block_dns_rebinding);
        assert!(cfg.lan_block_cname_cloaking);
        let encoded = serde_json::to_string(&cfg).unwrap();
        assert!(!encoded.contains("ua_global"));
        assert!(!encoded.contains("ua_per_domain"));
        assert!(!encoded.contains("canvas_noise_hosts"));

        let mut engine = ShieldEngine::new();
        let init = serde_json::json!({"cmd": "init", "config": serde_json::from_str::<serde_json::Value>(old).unwrap()});
        let resp = engine.handle_json(&init.to_string());
        assert!(resp.contains("\"ok\":true"));
    }

    #[test]
    fn config_defaults_explicit_values_and_threshold_clamp() {
        let defaults: ShieldConfig = serde_json::from_str("{}").unwrap();
        assert!(defaults.enabled);
        assert!(defaults.url_cleaner_enabled);
        assert!(defaults.url_strip_params);
        assert!(defaults.url_unwrap_redirects);
        assert!(defaults.heuristic_enabled);
        assert!(defaults.heuristic_learn_cookies);
        assert!(defaults.heuristic_learn_query_ids);
        assert!(defaults.heuristic_learn_etags);
        assert!(defaults.heuristic_learn_cname);
        assert_eq!(defaults.tracking_threshold, 3);
        assert!(!defaults.strict_block_learned);
        assert!(defaults.cookie_protection_enabled);
        assert!(defaults.lan_guard_enabled);
        assert!(defaults.lan_block_private_ips);
        assert!(defaults.lan_block_dns_rebinding);
        assert!(defaults.lan_block_cname_cloaking);
        assert!(defaults.gpc_enabled);
        assert!(defaults.referer_trim_enabled);
        assert!(defaults.allowlist_hosts.is_empty());
        assert!(defaults.burn_on_close_hosts.is_empty());

        let custom: ShieldConfig = serde_json::from_str(
            r#"{
                "enabled": false,
                "url_strip_params": false,
                "url_unwrap_redirects": false,
                "heuristic_learn_cookies": false,
                "heuristic_learn_query_ids": false,
                "heuristic_learn_etags": false,
                "heuristic_learn_cname": false,
                "tracking_threshold": 5,
                "cookie_protection_enabled": false,
                "lan_block_private_ips": false,
                "lan_block_dns_rebinding": false,
                "lan_block_cname_cloaking": false
            }"#,
        )
        .unwrap();
        assert!(!custom.enabled);
        assert!(!custom.url_strip_params);
        assert!(!custom.url_unwrap_redirects);
        assert!(!custom.heuristic_learn_cookies);
        assert!(!custom.heuristic_learn_query_ids);
        assert!(!custom.heuristic_learn_etags);
        assert!(!custom.heuristic_learn_cname);
        assert_eq!(custom.tracking_threshold, 5);
        assert!(!custom.cookie_protection_enabled);
        assert!(!custom.lan_block_private_ips);
        assert!(!custom.lan_block_dns_rebinding);
        assert!(!custom.lan_block_cname_cloaking);

        for (input, expected) in [(0, 2), (1, 2), (2, 2), (3, 3), (4, 4), (5, 5), (9, 5)] {
            let mut engine = ShieldEngine::new();
            let payload = serde_json::json!({
                "cmd": "init",
                "config": {"tracking_threshold": input}
            });
            let out = engine.handle_json(&payload.to_string());
            assert!(out.contains("\"ok\":true"));
            assert_eq!(engine.config.tracking_threshold, expected);
        }
    }

    #[test]
    fn promoted_true_on_learning_across_all_three_commands() {
        let mut engine = ShieldEngine::new();
        let sig_cookie = "id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c";
        // OnBeforeSendHeaders: cookie entropy promotion on third site.
        for (i, site) in ["site1.example", "site2.example", "site3.example"]
            .iter()
            .enumerate()
        {
            let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                url: "https://px.tracker-a.net/p.gif".to_string(),
                origin_url: format!("https://{site}/"),
                headers: vec![HeaderKV {
                    name: "Cookie".to_string(),
                    value: sig_cookie.to_string(),
                }],
                is_main_frame: false,
                now_ms: 100 + i as u64,
            });
            assert_eq!(resp.promoted, i == 2, "send headers site {i}");
        }

        // OnHeadersReceived: Set-Cookie promotion on third site.
        for (i, site) in ["site1.example", "site2.example", "site3.example"]
            .iter()
            .enumerate()
        {
            let resp = engine.handle(ShieldRequest::OnHeadersReceived {
                url: "https://px.tracker-b.net/p.gif".to_string(),
                origin_url: format!("https://{site}/"),
                headers: vec![HeaderKV {
                    name: "Set-Cookie".to_string(),
                    value: "uid=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c; Path=/".to_string(),
                }],
                is_main_frame: false,
                now_ms: 200 + i as u64,
            });
            assert_eq!(resp.promoted, i == 2, "headers received site {i}");
        }

        // OnBeforeRequest: query-ID promotion on third site.
        for (i, site) in ["site1.example", "site2.example", "site3.example"]
            .iter()
            .enumerate()
        {
            let resp = engine.handle(ShieldRequest::OnBeforeRequest {
                url: "https://px.tracker-c.net/p.gif?id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c"
                    .to_string(),
                origin_url: format!("https://{site}/"),
                is_main_frame: false,
                method: "GET".to_string(),
                now_ms: 300 + i as u64,
            });
            assert_eq!(resp.promoted, i == 2, "before request site {i}");
        }
    }

    #[test]
    fn export_state_trims_old_records_and_caps_domains() {
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("old.example", Some(TrackerState::Block), 1_000);
        engine.learner.set_user_override(
            "fresh.example",
            Some(TrackerState::Block),
            1_000 + 20 * 86_400_000,
        );

        let day = 86_400_000u64;
        let resp = engine.handle(ShieldRequest::ExportState {
            now_ms: 1_000 + 31 * day,
        });
        let snap = resp.snapshot.unwrap();
        assert!(!snap.domains.contains_key("old.example"));
        assert!(snap.domains.contains_key("fresh.example"));

        // JSON command without now_ms still works.
        let json_resp = engine.handle_json(r#"{"cmd":"export_state"}"#);
        assert!(json_resp.contains("\"ok\":true"));

        let mut big = std::collections::HashMap::new();
        for i in 0..600u64 {
            big.insert(
                format!("t{i}.example"),
                crate::heuristic::DomainRecord {
                    first_parties: vec!["a.example".to_string()],
                    signals: TrackingSignals::default(),
                    learned_state: TrackerState::Allow,
                    user_override: None,
                    last_seen_ms: i + 1,
                },
            );
        }
        engine.learner.import_snapshot(HeuristicSnapshot {
            version: 1,
            domains: big,
        });
        let snap = engine
            .handle(ShieldRequest::ExportState { now_ms: 0 })
            .snapshot
            .unwrap();
        assert!(snap.domains.len() <= 500);
    }

    #[test]
    fn initiator_url_alias_and_main_frame_guard() {
        let mut engine = ShieldEngine::new();

        // Direct address-bar navigation (empty initiator) to localhost is allowed.
        let direct = engine.handle_json(
            r#"{"cmd":"on_before_request","url":"http://127.0.0.1:8080/","origin_url":"","is_main_frame":true,"now_ms":1}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&direct).unwrap();
        assert_eq!(v["before_request"]["cancel"], false);

        // Public initiator via new initiator_url field blocks private main-frame target.
        let blocked = engine.handle_json(
            r#"{"cmd":"on_before_request","url":"http://127.0.0.1:8080/","initiator_url":"https://public.example/page","is_main_frame":true,"now_ms":2}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&blocked).unwrap();
        assert_eq!(v["before_request"]["cancel"], true);
        assert_eq!(v["before_request"]["reason"], "PrivateLiteral");

        // Legacy origin_url alias still works.
        let legacy = engine.handle_json(
            r#"{"cmd":"on_before_request","url":"http://169.254.169.254/latest","origin_url":"https://public.example/","is_main_frame":true,"now_ms":3}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&legacy).unwrap();
        assert_eq!(v["before_request"]["cancel"], true);
    }

    #[test]
    fn main_frame_dns_guard_requires_public_initiator() {
        let mut engine = ShieldEngine::new();
        let direct = engine.handle_json(
            r#"{"cmd":"on_dns_resolved","url":"https://rebind.example/","initiator_url":"","resolved_ips":["127.0.0.1"],"cname":null,"now_ms":1}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&direct).unwrap();
        assert_eq!(v["before_request"]["cancel"], false);

        let blocked = engine.handle_json(
            r#"{"cmd":"on_dns_resolved","url":"https://rebind.example/","initiator_url":"https://public.example/","resolved_ips":["127.0.0.1"],"cname":null,"now_ms":2}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&blocked).unwrap();
        assert_eq!(v["before_request"]["cancel"], true);
        assert_eq!(v["before_request"]["reason"], "DnsRebinding");

        let literal = engine.handle_json(
            r#"{"cmd":"on_dns_resolved","url":"http://127.0.0.1:8080/","initiator_url":"https://public.example/","resolved_ips":[],"cname":null,"now_ms":3}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&literal).unwrap();
        assert_eq!(v["before_request"]["cancel"], true);
        assert_eq!(v["before_request"]["reason"], "PrivateLiteral");
    }

    #[test]
    fn heuristic_disabled_blocks_learning_but_keeps_enforcement() {
        let mut engine = ShieldEngine::new();
        engine.config.heuristic_enabled = false;
        engine
            .learner
            .set_user_override("block.net", Some(TrackerState::Block), 1);
        engine
            .learner
            .set_user_override("cookie.net", Some(TrackerState::Cookieblock), 1);

        // Learned block still cancels.
        let blocked = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://px.block.net/a.js".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            method: "GET".to_string(),
            now_ms: 2,
        });
        assert!(blocked.before_request.unwrap().cancel);

        // Cookie stripping and Set-Cookie stripping still apply.
        let req_cookie = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://px.cookie.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            headers: vec![HeaderKV {
                name: "Cookie".to_string(),
                value: "uid=abc123".to_string(),
            }],
            is_main_frame: false,
            now_ms: 3,
        });
        let hd = req_cookie.header_decision.unwrap();
        assert!(hd.stripped_cookies);
        assert!(hd
            .mutations
            .iter()
            .any(|m| m.name == "Cookie" && m.value.is_none()));

        let resp_cookie = engine.handle(ShieldRequest::OnHeadersReceived {
            url: "https://px.cookie.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            headers: vec![HeaderKV {
                name: "Set-Cookie".to_string(),
                value: "uid=abc".to_string(),
            }],
            is_main_frame: false,
            now_ms: 4,
        });
        let hd = resp_cookie.header_decision.unwrap();
        assert!(hd.stripped_cookies);
        assert!(hd
            .mutations
            .iter()
            .any(|m| m.name == "Set-Cookie" && m.value.is_none()));

        // No learning occurs while disabled.
        for (i, site) in ["a.example", "b.example", "c.example"].iter().enumerate() {
            let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                url: "https://px.newtracker.net/a".to_string(),
                origin_url: format!("https://{site}/"),
                headers: vec![HeaderKV {
                    name: "Cookie".to_string(),
                    value: "id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c".to_string(),
                }],
                is_main_frame: false,
                now_ms: 10 + i as u64,
            });
            assert!(!resp.promoted);
        }
        assert!(engine.learner.domain_record("newtracker.net").is_none());
    }

    #[test]
    fn stats_count_only_real_mutations() {
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("cookie.net", Some(TrackerState::Cookieblock), 1);

        // Cookieblocked state without a Cookie header: no cookieblocked increment.
        let no_cookie = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://px.cookie.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            headers: vec![],
            is_main_frame: false,
            now_ms: 2,
        });
        assert!(!no_cookie.header_decision.unwrap().stripped_cookies);
        assert_eq!(engine.stats.cookieblocked, 0);

        let with_cookie = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://px.cookie.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            headers: vec![HeaderKV {
                name: "Cookie".to_string(),
                value: "uid=1".to_string(),
            }],
            is_main_frame: false,
            now_ms: 3,
        });
        assert!(with_cookie.header_decision.unwrap().stripped_cookies);
        assert_eq!(engine.stats.cookieblocked, 1);

        // Same-origin referer is untouched and not counted.
        let same = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://site.example/page".to_string(),
            origin_url: "https://site.example/".to_string(),
            headers: vec![HeaderKV {
                name: "Referer".to_string(),
                value: "https://site.example/from".to_string(),
            }],
            is_main_frame: false,
            now_ms: 4,
        });
        assert_eq!(engine.stats.referers_trimmed, 0);
        assert!(!same
            .header_decision
            .unwrap()
            .mutations
            .iter()
            .any(|m| m.name == "Referer"));

        let cross = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://other.example/page".to_string(),
            origin_url: "https://site.example/".to_string(),
            headers: vec![HeaderKV {
                name: "Referer".to_string(),
                value: "https://site.example/from?token=x".to_string(),
            }],
            is_main_frame: false,
            now_ms: 5,
        });
        assert_eq!(engine.stats.referers_trimmed, 1);
        assert!(cross
            .header_decision
            .unwrap()
            .mutations
            .iter()
            .any(|m| m.name == "Referer" && m.value.as_deref() == Some("https://site.example/")));

        // URL cleaner stats only increment on actual changes.
        let clean_noop = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://example.com/page".to_string(),
            origin_url: "".to_string(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 6,
        });
        assert!(clean_noop.before_request.unwrap().redirect_url.is_none());
        assert_eq!(engine.stats.urls_cleaned, 0);
        assert_eq!(engine.stats.params_stripped, 0);

        let cleaned = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://example.com/page?utm_source=x&fbclid=y&keep=1".to_string(),
            origin_url: "".to_string(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 7,
        });
        assert_eq!(
            cleaned.before_request.unwrap().redirect_url.as_deref(),
            Some("https://example.com/page?keep=1")
        );
        assert_eq!(engine.stats.urls_cleaned, 1);
        assert_eq!(engine.stats.params_stripped, 2);
    }

    #[test]
    fn init_rejects_invalid_snapshots_and_leaves_engine_unchanged() {
        let malformed = [
            r#"{"version":1,"domains":[]}"#,
            r#""garbage""#,
            r#"[]"#,
            r#"123"#,
            r#"{"version":1,"domains":{"tracker.net":{"first_parties":"bad","signals":{},"learned_state":"allow","user_override":null,"last_seen_ms":1}}}"#,
            r#"{"version":1,"domains":{"tracker.net":{"first_parties":[1],"signals":{},"learned_state":"allow","user_override":null,"last_seen_ms":1}}}"#,
            r#"{"version":1,"domains":{"https://bad.example/path":{"first_parties":[],"signals":{},"learned_state":"allow","user_override":null,"last_seen_ms":1}}}"#,
            r#"{"version":1,"domains":{"bad host":{"first_parties":[],"signals":{},"learned_state":"allow","user_override":null,"last_seen_ms":1}}}"#,
            r#"{"version":1,"domains":{"tracker.net":{"first_parties":["bad/fp"],"signals":{},"learned_state":"allow","user_override":null,"last_seen_ms":1}}}"#,
            r#"{"version":1,"domains":{"tracker.net":{"first_parties":[],"signals":{},"learned_state":"weird","user_override":null,"last_seen_ms":1}}}"#,
            r#"{"version":2,"domains":{}}"#,
        ];
        for (i, bad) in malformed.iter().enumerate() {
            let mut engine = ShieldEngine::new();
            engine.config.gpc_enabled = false;
            engine
                .learner
                .set_user_override("keep.net", Some(TrackerState::Block), 100);
            engine.handle(ShieldRequest::OnBeforeRequest {
                url: "http://127.0.0.1:8080/admin".to_string(),
                origin_url: "https://public.example/".to_string(),
                is_main_frame: false,
                method: "GET".to_string(),
                now_ms: 101,
            });
            let stats_before = engine.stats_snapshot();
            let payload =
                format!(r#"{{"cmd":"init","config":{{"gpc_enabled":true}},"snapshot":{bad}}}"#);
            let out = engine.handle_json(&payload);
            let v: serde_json::Value = serde_json::from_str(&out).unwrap();
            assert_eq!(v["ok"], false, "case {i}: {out}");
            assert_eq!(v["error"], "invalid_snapshot", "case {i}: {out}");
            // Config, learner, and stats are left completely unchanged.
            assert!(!engine.config.gpc_enabled, "case {i}");
            assert_eq!(
                engine.stats_snapshot().requests_evaluated,
                stats_before.requests_evaluated
            );
            assert_eq!(engine.stats.blocked_lan, stats_before.blocked_lan);
            assert_eq!(
                engine.learner.effective_state("keep.net"),
                TrackerState::Block,
                "case {i}"
            );
            assert!(engine.learner.domain_record("tracker.net").is_none());
        }

        // Oversized snapshot (>500 domains) is rejected as invalid.
        let mut domains = serde_json::Map::new();
        for i in 0..501u64 {
            domains.insert(
                format!("t{i}.example"),
                serde_json::json!({
                    "first_parties": [],
                    "signals": {},
                    "learned_state": "allow",
                    "user_override": null,
                    "last_seen_ms": 1
                }),
            );
        }
        let mut engine = ShieldEngine::new();
        let payload = serde_json::json!({
            "cmd": "init",
            "config": {},
            "snapshot": { "version": 1, "domains": domains }
        });
        let out = engine.handle_json(&payload.to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"], "invalid_snapshot");
        assert!(engine.learner.domain_record("t0.example").is_none());
    }

    #[test]
    fn init_still_imports_valid_snapshot() {
        let mut source = ShieldEngine::new();
        source
            .learner
            .set_user_override("tracker.net", Some(TrackerState::Block), 1);
        let snapshot = serde_json::to_value(source.learner.export_snapshot()).unwrap();
        let payload = serde_json::json!({
            "cmd": "init",
            "config": {},
            "snapshot": snapshot,
        });
        let mut target = ShieldEngine::new();
        let out = target.handle_json(&payload.to_string());
        assert!(out.contains("\"ok\":true"));
        let resp = target.handle(ShieldRequest::GetState {
            page_url: None,
            third_party_domains: vec!["tracker.net".to_string()],
            now_ms: 0,
        });
        assert_eq!(
            resp.domain_statuses.unwrap()[0].effective_state,
            TrackerState::Block
        );
    }

    #[test]
    fn import_state_rejects_malformed_without_corrupting_state() {
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("keep.net", Some(TrackerState::Block), 100);

        let malformed = [
            r#"{"cmd":"import_state","snapshot":{"domains":[]}}"#,
            r#"{"cmd":"import_state","snapshot":"garbage"}"#,
            r#"{"cmd":"import_state","snapshot":[]}"#,
            r#"{"cmd":"import_state","snapshot":{"domains":{"tracker.net":{"first_parties":"bad"}}}}"#,
            r#"{"cmd":"import_state","snapshot":{"domains":{"tracker.net":{"first_parties":[],"signals":"bad","learned_state":"allow","user_override":null,"last_seen_ms":1}}}}"#,
            r#"{"cmd":"import_state"}"#,
            r#"{"cmd":"import_state","snapshot":null}"#,
        ];
        for (i, payload) in malformed.iter().enumerate() {
            let out = engine.handle_json(payload);
            let v: serde_json::Value = serde_json::from_str(&out).unwrap();
            assert_eq!(v["ok"], false, "case {i}: {out}");
            assert_eq!(v["error"], "invalid_snapshot", "case {i}: {out}");
        }

        let state = engine.handle(ShieldRequest::GetState {
            page_url: None,
            third_party_domains: vec!["keep.net".to_string()],
            now_ms: 0,
        });
        assert_eq!(
            state.domain_statuses.unwrap()[0].effective_state,
            TrackerState::Block
        );

        let valid = engine.handle_json(r#"{"cmd":"import_state","snapshot":{"domains":{}}}"#);
        let v: serde_json::Value = serde_json::from_str(&valid).unwrap();
        assert_eq!(v["ok"], true);
    }

    #[test]
    fn url_cleaner_config_toggles_in_clean_url_and_before_request() {
        let plain = "https://example.com/a?utm_source=x&keep=1";
        let redirector = "https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.com%2Fpost%3Futm_campaign%3D1%26id%3D9&h=ATP";

        // strip_params=false, unwrap_redirects=true
        let mut engine = ShieldEngine::new();
        engine.config.url_strip_params = false;
        let out =
            engine.handle_json(&serde_json::json!({"cmd": "clean_url", "url": plain}).to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["cleaned_url"], plain);

        let out = engine
            .handle_json(&serde_json::json!({"cmd": "clean_url", "url": redirector}).to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(
            v["cleaned_url"],
            "https://example.com/post?utm_campaign=1&id=9"
        );

        let resp = engine.handle(ShieldRequest::OnBeforeRequest {
            url: redirector.to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 1,
        });
        assert_eq!(
            resp.before_request.unwrap().redirect_url.as_deref(),
            Some("https://example.com/post?utm_campaign=1&id=9")
        );
        assert_eq!(engine.stats.urls_cleaned, 1);
        assert_eq!(engine.stats.redirects_unwrapped, 1);
        assert_eq!(engine.stats.params_stripped, 0);

        // strip_params=true, unwrap_redirects=false
        let mut engine = ShieldEngine::new();
        engine.config.url_unwrap_redirects = false;
        let out =
            engine.handle_json(&serde_json::json!({"cmd": "clean_url", "url": plain}).to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["cleaned_url"], "https://example.com/a?keep=1");

        let out = engine
            .handle_json(&serde_json::json!({"cmd": "clean_url", "url": redirector}).to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["cleaned_url"], redirector);

        let resp = engine.handle(ShieldRequest::OnBeforeRequest {
            url: redirector.to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 2,
        });
        assert!(resp.before_request.unwrap().redirect_url.is_none());
        assert_eq!(engine.stats.urls_cleaned, 0);
        assert_eq!(engine.stats.redirects_unwrapped, 0);
        assert_eq!(engine.stats.params_stripped, 0);

        let resp = engine.handle(ShieldRequest::OnBeforeRequest {
            url: plain.to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 3,
        });
        assert_eq!(
            resp.before_request.unwrap().redirect_url.as_deref(),
            Some("https://example.com/a?keep=1")
        );
        assert_eq!(engine.stats.urls_cleaned, 1);
        assert_eq!(engine.stats.params_stripped, 1);

        // Both sub-toggles off, and master off.
        for master in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.url_strip_params = false;
            engine.config.url_unwrap_redirects = false;
            engine.config.url_cleaner_enabled = master;
            let out = engine
                .handle_json(&serde_json::json!({"cmd": "clean_url", "url": plain}).to_string());
            let v: serde_json::Value = serde_json::from_str(&out).unwrap();
            assert_eq!(v["cleaned_url"], plain);
            let resp = engine.handle(ShieldRequest::OnBeforeRequest {
                url: plain.to_string(),
                origin_url: String::new(),
                is_main_frame: true,
                method: "GET".to_string(),
                now_ms: 4,
            });
            assert!(resp.before_request.unwrap().redirect_url.is_none());
        }

        let mut disabled = ShieldEngine::new();
        disabled.config.url_cleaner_enabled = false;
        let out = disabled
            .handle_json(&serde_json::json!({"cmd": "clean_url", "url": plain}).to_string());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["cleaned_url"], plain);
    }

    #[test]
    fn learn_cookies_toggle_gates_cookie_and_set_cookie_learning() {
        for enabled in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.heuristic_learn_cookies = enabled;
            for (i, site) in ["site1.test", "site2.test", "site3.test"]
                .iter()
                .enumerate()
            {
                let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                    url: "https://px.cookies-tracker.net/a".to_string(),
                    origin_url: format!("https://{site}/"),
                    headers: vec![HeaderKV {
                        name: "Cookie".to_string(),
                        value: "id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c".to_string(),
                    }],
                    is_main_frame: false,
                    now_ms: 10 + i as u64,
                });
                assert_eq!(resp.promoted, enabled && i == 2, "cookie gate {enabled}");
            }
            assert_eq!(
                engine
                    .learner
                    .domain_record("cookies-tracker.net")
                    .is_some(),
                enabled
            );

            let mut engine = ShieldEngine::new();
            engine.config.heuristic_learn_cookies = enabled;
            for (i, site) in ["site1.test", "site2.test", "site3.test"]
                .iter()
                .enumerate()
            {
                let resp = engine.handle(ShieldRequest::OnHeadersReceived {
                    url: "https://px.setcookie-tracker.net/a".to_string(),
                    origin_url: format!("https://{site}/"),
                    headers: vec![HeaderKV {
                        name: "Set-Cookie".to_string(),
                        value: "uid=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c; Path=/".to_string(),
                    }],
                    is_main_frame: false,
                    now_ms: 20 + i as u64,
                });
                assert_eq!(
                    resp.promoted,
                    enabled && i == 2,
                    "set-cookie gate {enabled}"
                );
            }
            assert_eq!(
                engine
                    .learner
                    .domain_record("setcookie-tracker.net")
                    .is_some(),
                enabled
            );
        }
    }

    #[test]
    fn learn_query_ids_toggle_gates_query_learning() {
        for enabled in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.heuristic_learn_query_ids = enabled;
            for (i, site) in ["site1.test", "site2.test", "site3.test"]
                .iter()
                .enumerate()
            {
                let resp = engine.handle(ShieldRequest::OnBeforeRequest {
                    url: "https://px.query-tracker.net/a?id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c"
                        .to_string(),
                    origin_url: format!("https://{site}/"),
                    is_main_frame: false,
                    method: "GET".to_string(),
                    now_ms: 10 + i as u64,
                });
                assert_eq!(resp.promoted, enabled && i == 2, "query gate {enabled}");
            }
            assert_eq!(
                engine.learner.domain_record("query-tracker.net").is_some(),
                enabled
            );
        }
    }

    #[test]
    fn learn_etags_toggle_gates_if_none_match_and_etag_learning() {
        let etag = r#""e7a9f1c3b5d24860""#;
        for enabled in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.heuristic_learn_etags = enabled;
            for (i, site) in ["site1.test", "site2.test", "site3.test"]
                .iter()
                .enumerate()
            {
                let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                    url: "https://px.inm-tracker.net/a".to_string(),
                    origin_url: format!("https://{site}/"),
                    headers: vec![HeaderKV {
                        name: "If-None-Match".to_string(),
                        value: etag.to_string(),
                    }],
                    is_main_frame: false,
                    now_ms: 10 + i as u64,
                });
                assert_eq!(resp.promoted, enabled && i == 2, "inm gate {enabled}");
            }
            assert_eq!(
                engine.learner.domain_record("inm-tracker.net").is_some(),
                enabled
            );

            let mut engine = ShieldEngine::new();
            engine.config.heuristic_learn_etags = enabled;
            for (i, site) in ["site1.test", "site2.test", "site3.test"]
                .iter()
                .enumerate()
            {
                let resp = engine.handle(ShieldRequest::OnHeadersReceived {
                    url: "https://px.etag-tracker.net/a".to_string(),
                    origin_url: format!("https://{site}/"),
                    headers: vec![HeaderKV {
                        name: "ETag".to_string(),
                        value: etag.to_string(),
                    }],
                    is_main_frame: false,
                    now_ms: 20 + i as u64,
                });
                assert_eq!(resp.promoted, enabled && i == 2, "etag gate {enabled}");
            }
            assert_eq!(
                engine.learner.domain_record("etag-tracker.net").is_some(),
                enabled
            );
        }

        // Cookie gate stays independent from the ETag gate.
        let mut engine = ShieldEngine::new();
        engine.config.heuristic_learn_etags = false;
        engine.config.heuristic_learn_cookies = true;
        for (i, site) in ["site1.test", "site2.test", "site3.test"]
            .iter()
            .enumerate()
        {
            let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                url: "https://px.independent-cookie.net/a".to_string(),
                origin_url: format!("https://{site}/"),
                headers: vec![HeaderKV {
                    name: "Cookie".to_string(),
                    value: "id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c".to_string(),
                }],
                is_main_frame: false,
                now_ms: 30 + i as u64,
            });
            assert_eq!(resp.promoted, i == 2);
        }
    }

    #[test]
    fn learn_cname_toggle_and_cname_block_toggle() {
        for learn in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.heuristic_learn_cname = learn;
            for (i, origin) in ["origin1.test", "origin2.test", "origin3.test"]
                .iter()
                .enumerate()
            {
                let resp = engine.handle(ShieldRequest::OnDnsResolved {
                    url: format!("https://fp.{origin}/script.js"),
                    origin_url: format!("https://{origin}/"),
                    is_main_frame: false,
                    resolved_ips: vec!["93.184.216.34".to_string()],
                    cname: Some("sub.online-metrix.net.".to_string()),
                    now_ms: 10 + i as u64,
                });
                let decision = resp.before_request.unwrap();
                assert!(decision.cancel, "cname blocking stays active");
                assert_eq!(decision.reason.as_deref(), Some("CloakedTrackerCname"));
                assert_eq!(resp.promoted, learn && i == 2, "cname learn gate {learn}");
            }
            assert_eq!(engine.stats.blocked_cname, 3);
            // Learner must record the resolved CNAME target, not the first-party request host.
            let rec = engine.learner.domain_record("online-metrix.net");
            assert_eq!(rec.is_some(), learn);
            assert!(engine.learner.domain_record("origin1.test").is_none());
            if let Some(rec) = rec {
                assert_eq!(rec.learned_state, TrackerState::Cookieblock);
                assert!(rec.signals.cname_cloaked);
            }
        }

        // With CNAME blocking off but heuristic_learn_cname on, observe & learn without blocking.
        let mut engine = ShieldEngine::new();
        engine.config.lan_block_cname_cloaking = false;
        for (i, origin) in ["origin1.test", "origin2.test", "origin3.test"]
            .iter()
            .enumerate()
        {
            let resp = engine.handle(ShieldRequest::OnDnsResolved {
                url: format!("https://fp.{origin}/script.js"),
                origin_url: format!("https://{origin}/"),
                is_main_frame: false,
                resolved_ips: vec!["93.184.216.34".to_string()],
                cname: Some("sub.online-metrix.net.".to_string()),
                now_ms: 20 + i as u64,
            });
            assert!(!resp.before_request.unwrap().cancel);
            assert_eq!(resp.promoted, i == 2);
        }
        assert_eq!(engine.stats.blocked_cname, 0);
        let rec = engine.learner.domain_record("online-metrix.net").unwrap();
        assert_eq!(rec.learned_state, TrackerState::Cookieblock);

        // With both lan_guard_enabled off and heuristic_learn_cname off, neither blocks nor learns.
        let mut engine = ShieldEngine::new();
        engine.config.lan_guard_enabled = false;
        engine.config.heuristic_learn_cname = false;
        for (i, origin) in ["origin1.test", "origin2.test", "origin3.test"]
            .iter()
            .enumerate()
        {
            let resp = engine.handle(ShieldRequest::OnDnsResolved {
                url: format!("https://fp.{origin}/script.js"),
                origin_url: format!("https://{origin}/"),
                is_main_frame: false,
                resolved_ips: vec!["93.184.216.34".to_string()],
                cname: Some("sub.online-metrix.net.".to_string()),
                now_ms: 30 + i as u64,
            });
            assert!(!resp.before_request.unwrap().cancel);
            assert!(!resp.promoted);
        }
        assert_eq!(engine.stats.blocked_cname, 0);
        assert!(engine.learner.domain_record("online-metrix.net").is_none());
    }

    #[test]
    fn tracking_threshold_values_2_3_5_control_promotion_point() {
        for (threshold, promote_at) in [(2usize, 1usize), (3, 2), (5, 4)] {
            let mut engine = ShieldEngine::new();
            engine.config.tracking_threshold = threshold;
            let mut promoted_at = None;
            for i in 0..5usize {
                let site = format!("threshold-site{i}.test");
                let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                    url: "https://px.threshold-tracker.net/a".to_string(),
                    origin_url: format!("https://{site}/"),
                    headers: vec![HeaderKV {
                        name: "Cookie".to_string(),
                        value: "id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c".to_string(),
                    }],
                    is_main_frame: false,
                    now_ms: 10 + i as u64,
                });
                if resp.promoted && promoted_at.is_none() {
                    promoted_at = Some(i);
                }
            }
            assert_eq!(promoted_at, Some(promote_at), "threshold {threshold}");
        }
    }

    #[test]
    fn cookie_protection_toggle_controls_strips_and_keeps_referer_trim() {
        for enabled in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.cookie_protection_enabled = enabled;
            engine
                .learner
                .set_user_override("tracker.net", Some(TrackerState::Cookieblock), 1);

            let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                url: "https://px.tracker.net/p.gif".to_string(),
                origin_url: "https://blog.example/post/secret".to_string(),
                headers: vec![
                    HeaderKV {
                        name: "Cookie".to_string(),
                        value: "id=abcdef0123456789".to_string(),
                    },
                    HeaderKV {
                        name: "Referer".to_string(),
                        value: "https://blog.example/post/secret".to_string(),
                    },
                ],
                is_main_frame: false,
                now_ms: 2,
            });
            let hd = resp.header_decision.unwrap();
            assert_eq!(hd.tracker_state, Some(TrackerState::Cookieblock));
            if enabled {
                assert!(hd.stripped_cookies);
                assert!(hd
                    .mutations
                    .iter()
                    .any(|m| m.name == "Cookie" && m.value.is_none()));
                assert!(hd
                    .mutations
                    .iter()
                    .any(|m| m.name == "Referer" && m.value.is_none()));
                assert_eq!(engine.stats.cookieblocked, 1);
                assert_eq!(engine.stats.referers_trimmed, 0);
            } else {
                assert!(!hd.stripped_cookies);
                assert!(!hd.mutations.iter().any(|m| m.name == "Cookie"));
                // Normal cross-origin referer trimming still applies.
                assert!(hd
                    .mutations
                    .iter()
                    .any(|m| m.name == "Referer"
                        && m.value.as_deref() == Some("https://blog.example/")));
                assert_eq!(engine.stats.cookieblocked, 0);
                assert_eq!(engine.stats.referers_trimmed, 1);
            }

            let resp = engine.handle(ShieldRequest::OnHeadersReceived {
                url: "https://px.tracker.net/p.gif".to_string(),
                origin_url: "https://blog.example/post/secret".to_string(),
                headers: vec![HeaderKV {
                    name: "Set-Cookie".to_string(),
                    value: "uid=abcdef0123456789; Path=/".to_string(),
                }],
                is_main_frame: false,
                now_ms: 3,
            });
            let hd = resp.header_decision.unwrap();
            assert_eq!(hd.tracker_state, Some(TrackerState::Cookieblock));
            assert_eq!(hd.stripped_cookies, enabled);
            assert_eq!(
                hd.mutations
                    .iter()
                    .any(|m| m.name == "Set-Cookie" && m.value.is_none()),
                enabled
            );
        }

        // Block-state cancellation is unaffected by cookie protection being off.
        let mut engine = ShieldEngine::new();
        engine.config.cookie_protection_enabled = false;
        engine
            .learner
            .set_user_override("block.net", Some(TrackerState::Block), 1);
        let resp = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://px.block.net/a.js".to_string(),
            origin_url: "https://site.test/".to_string(),
            is_main_frame: false,
            method: "GET".to_string(),
            now_ms: 4,
        });
        assert!(resp.before_request.unwrap().cancel);
    }

    #[test]
    fn lan_private_ip_gate_controls_literal_checks() {
        for gate in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.lan_block_private_ips = gate;
            let resp = engine.handle(ShieldRequest::OnBeforeRequest {
                url: "http://127.0.0.1:8080/admin".to_string(),
                origin_url: "https://public.example/".to_string(),
                is_main_frame: false,
                method: "GET".to_string(),
                now_ms: 1,
            });
            let decision = resp.before_request.unwrap();
            assert_eq!(decision.cancel, gate);
            if gate {
                assert_eq!(decision.reason.as_deref(), Some("PrivateLiteral"));
            }
            assert_eq!(engine.stats.blocked_lan, if gate { 1 } else { 0 });

            let mut engine = ShieldEngine::new();
            engine.config.lan_block_private_ips = gate;
            let resp = engine.handle(ShieldRequest::OnDnsResolved {
                url: "http://127.0.0.1:8080/admin".to_string(),
                origin_url: "https://public.example/".to_string(),
                is_main_frame: false,
                resolved_ips: vec![],
                cname: None,
                now_ms: 2,
            });
            let decision = resp.before_request.unwrap();
            assert_eq!(decision.cancel, gate);
            if gate {
                assert_eq!(decision.reason.as_deref(), Some("PrivateLiteral"));
            }
            assert_eq!(engine.stats.blocked_lan, if gate { 1 } else { 0 });
        }

        // Master LAN guard off disables literal checks regardless of sub-gate.
        let mut engine = ShieldEngine::new();
        engine.config.lan_guard_enabled = false;
        let obr = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "http://127.0.0.1:8080/admin".to_string(),
            origin_url: "https://public.example/".to_string(),
            is_main_frame: false,
            method: "GET".to_string(),
            now_ms: 3,
        });
        assert!(!obr.before_request.unwrap().cancel);
        let dns = engine.handle(ShieldRequest::OnDnsResolved {
            url: "http://127.0.0.1:8080/admin".to_string(),
            origin_url: "https://public.example/".to_string(),
            is_main_frame: false,
            resolved_ips: vec![],
            cname: None,
            now_ms: 4,
        });
        assert!(!dns.before_request.unwrap().cancel);
        assert_eq!(engine.stats.blocked_lan, 0);
    }

    #[test]
    fn lan_dns_rebinding_and_cname_gates_are_independent() {
        for gate in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.lan_block_dns_rebinding = gate;
            let resp = engine.handle(ShieldRequest::OnDnsResolved {
                url: "https://rebind.example/steal".to_string(),
                origin_url: "https://public.example/".to_string(),
                is_main_frame: false,
                resolved_ips: vec!["127.0.0.1".to_string()],
                cname: None,
                now_ms: 1,
            });
            let decision = resp.before_request.unwrap();
            assert_eq!(decision.cancel, gate);
            if gate {
                assert_eq!(decision.reason.as_deref(), Some("DnsRebinding"));
            }
            assert_eq!(engine.stats.blocked_dns_rebind, if gate { 1 } else { 0 });
        }

        for gate in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.lan_block_cname_cloaking = gate;
            let resp = engine.handle(ShieldRequest::OnDnsResolved {
                url: "https://fp.bank.example.com/script.js".to_string(),
                origin_url: "https://bank.example.com/".to_string(),
                is_main_frame: false,
                resolved_ips: vec!["93.184.216.34".to_string()],
                cname: Some("sub.online-metrix.net.".to_string()),
                now_ms: 2,
            });
            let decision = resp.before_request.unwrap();
            assert_eq!(decision.cancel, gate);
            if gate {
                assert_eq!(decision.reason.as_deref(), Some("CloakedTrackerCname"));
            }
            assert_eq!(engine.stats.blocked_cname, if gate { 1 } else { 0 });
        }

        // Both conditions present: each gate resolves independently.
        let mut engine = ShieldEngine::new();
        engine.config.lan_block_dns_rebinding = false;
        engine.config.lan_block_cname_cloaking = true;
        let resp = engine.handle(ShieldRequest::OnDnsResolved {
            url: "https://fp.bank.example.com/script.js".to_string(),
            origin_url: "https://bank.example.com/".to_string(),
            is_main_frame: false,
            resolved_ips: vec!["127.0.0.1".to_string()],
            cname: Some("sub.online-metrix.net.".to_string()),
            now_ms: 3,
        });
        assert_eq!(
            resp.before_request.unwrap().reason.as_deref(),
            Some("CloakedTrackerCname")
        );
        assert_eq!(engine.stats.blocked_cname, 1);
        assert_eq!(engine.stats.blocked_dns_rebind, 0);

        let mut engine = ShieldEngine::new();
        engine.config.lan_block_dns_rebinding = true;
        engine.config.lan_block_cname_cloaking = false;
        let resp = engine.handle(ShieldRequest::OnDnsResolved {
            url: "https://fp.bank.example.com/script.js".to_string(),
            origin_url: "https://bank.example.com/".to_string(),
            is_main_frame: false,
            resolved_ips: vec!["127.0.0.1".to_string()],
            cname: Some("sub.online-metrix.net.".to_string()),
            now_ms: 4,
        });
        assert_eq!(
            resp.before_request.unwrap().reason.as_deref(),
            Some("DnsRebinding")
        );
        assert_eq!(engine.stats.blocked_dns_rebind, 1);
        assert_eq!(engine.stats.blocked_cname, 0);

        // Private literal skipped when its gate is off, even with DNS/CNAME on.
        let mut engine = ShieldEngine::new();
        engine.config.lan_block_private_ips = false;
        let resp = engine.handle(ShieldRequest::OnDnsResolved {
            url: "http://127.0.0.1:8080/".to_string(),
            origin_url: "https://public.example/".to_string(),
            is_main_frame: false,
            resolved_ips: vec![],
            cname: None,
            now_ms: 5,
        });
        assert!(!resp.before_request.unwrap().cancel);
        assert_eq!(engine.stats.blocked_lan, 0);
    }

    #[test]
    fn dns_resolved_allowlist_only_applies_to_url_on_main_frame() {
        let mut engine = ShieldEngine::new();
        engine.config.allowlist_hosts = vec!["allowed.example".to_string()];

        // Subresource to an allowlisted host from a non-allowlisted origin must still be guarded.
        let sub = engine.handle(ShieldRequest::OnDnsResolved {
            url: "https://allowed.example/rebind".to_string(),
            origin_url: "https://attacker.example/".to_string(),
            is_main_frame: false,
            resolved_ips: vec!["127.0.0.1".to_string()],
            cname: None,
            now_ms: 1,
        });
        let dec = sub.before_request.unwrap();
        assert!(
            dec.cancel,
            "subresource DNS rebinding must not bypass via target allowlist"
        );
        assert_eq!(dec.reason.as_deref(), Some("DnsRebinding"));

        // Main-frame navigation to an allowlisted host respects the allowlist.
        let main = engine.handle(ShieldRequest::OnDnsResolved {
            url: "https://allowed.example/page".to_string(),
            origin_url: "https://attacker.example/".to_string(),
            is_main_frame: true,
            resolved_ips: vec!["127.0.0.1".to_string()],
            cname: None,
            now_ms: 2,
        });
        assert!(!main.before_request.unwrap().cancel);
    }

    #[test]
    fn gpc_and_referer_trim_toggles() {
        for gpc in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.gpc_enabled = gpc;
            let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                url: "https://site.example/page".to_string(),
                origin_url: "https://site.example/".to_string(),
                headers: vec![],
                is_main_frame: false,
                now_ms: 1,
            });
            let hd = resp.header_decision.unwrap();
            assert_eq!(
                hd.mutations
                    .iter()
                    .any(|m| m.name == "Sec-GPC" && m.value.as_deref() == Some("1")),
                gpc
            );
        }

        for trim in [true, false] {
            let mut engine = ShieldEngine::new();
            engine.config.referer_trim_enabled = trim;
            let resp = engine.handle(ShieldRequest::OnBeforeSendHeaders {
                url: "https://other.example/page".to_string(),
                origin_url: "https://site.example/".to_string(),
                headers: vec![HeaderKV {
                    name: "Referer".to_string(),
                    value: "https://site.example/secret?x=1".to_string(),
                }],
                is_main_frame: false,
                now_ms: 2,
            });
            let hd = resp.header_decision.unwrap();
            if trim {
                assert!(hd
                    .mutations
                    .iter()
                    .any(|m| m.name == "Referer"
                        && m.value.as_deref() == Some("https://site.example/")));
                assert_eq!(engine.stats.referers_trimmed, 1);
            } else {
                assert!(!hd.mutations.iter().any(|m| m.name == "Referer"));
                assert_eq!(engine.stats.referers_trimmed, 0);
            }
        }
    }

    #[test]
    fn clear_learned_preserves_overrides_and_clears_etag_index() {
        let mut engine = ShieldEngine::new();
        let cookie = "id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c";
        for (i, site) in ["s1.test", "s2.test", "s3.test"].iter().enumerate() {
            engine.handle(ShieldRequest::OnBeforeSendHeaders {
                url: "https://px.learned.net/a".to_string(),
                origin_url: format!("https://{site}/"),
                is_main_frame: false,
                headers: vec![HeaderKV {
                    name: "Cookie".to_string(),
                    value: cookie.to_string(),
                }],
                now_ms: 10 + i as u64,
            });
        }
        assert_eq!(
            engine.learner.effective_state("learned.net"),
            TrackerState::Cookieblock
        );

        // Override record with learned signals + first parties to be reset.
        engine
            .learner
            .set_user_override("override.net", Some(TrackerState::Block), 50);
        engine.learner.record_tracking_signal(
            "a.test",
            "override.net",
            TrackingSignals {
                cookie_entropy: true,
                ..TrackingSignals::default()
            },
            false,
            5,
            50,
        );
        engine
            .learner
            .set_user_override("allowover.net", Some(TrackerState::Allow), 50);

        // Pending ETag observation (2 of 3 sites) must be wiped by ClearLearned.
        let etag = r#""e7a9f1c3b5d24860""#;
        for (i, site) in ["e1.test", "e2.test"].iter().enumerate() {
            engine.handle(ShieldRequest::OnBeforeSendHeaders {
                url: "https://px.etag-tracker.net/a".to_string(),
                origin_url: format!("https://{site}/"),
                is_main_frame: false,
                headers: vec![HeaderKV {
                    name: "If-None-Match".to_string(),
                    value: etag.to_string(),
                }],
                now_ms: 60 + i as u64,
            });
        }

        engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://example.com/?utm_source=x".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 70,
        });
        assert_eq!(engine.stats.urls_cleaned, 1);

        let out = engine.handle_json(r#"{"cmd":"clear_learned"}"#);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], true);
        // Extra optional fields (e.g. now_ms) are tolerated by the core.
        let again = engine.handle_json(r#"{"cmd":"clear_learned","now_ms":123}"#);
        let av: serde_json::Value = serde_json::from_str(&again).unwrap();
        assert_eq!(av["ok"], true, "{again}");
        assert_eq!(v["stats"]["urls_cleaned"], 1);
        assert_eq!(v["stats"]["requests_evaluated"], 1);
        assert!(v.get("snapshot").is_none());
        assert!(v.get("domain_statuses").is_none());
        // Post-clear active learned count is only the preserved Block override.
        assert_eq!(v["stats"]["learned_trackers"], 1);

        assert!(engine.learner.domain_record("learned.net").is_none());
        assert!(engine.learner.domain_record("etag-tracker.net").is_none());
        let kept = engine.learner.domain_record("override.net").unwrap();
        assert_eq!(kept.user_override, Some(TrackerState::Block));
        assert_eq!(kept.learned_state, TrackerState::Allow);
        assert!(kept.first_parties.is_empty());
        assert!(!kept.signals.any());
        let allow = engine.learner.domain_record("allowover.net").unwrap();
        assert_eq!(allow.user_override, Some(TrackerState::Allow));
        assert_eq!(allow.effective_state(), TrackerState::Allow);

        // ETag index cleared: a third site alone cannot promote.
        let third = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://px.etag-tracker.net/a".to_string(),
            origin_url: "https://e3.test/".to_string(),
            is_main_frame: false,
            headers: vec![HeaderKV {
                name: "If-None-Match".to_string(),
                value: etag.to_string(),
            }],
            now_ms: 80,
        });
        assert!(!third.promoted);
        assert!(engine.learner.domain_record("etag-tracker.net").is_none());

        let snap = engine
            .handle(ShieldRequest::ExportState { now_ms: 0 })
            .snapshot
            .unwrap();
        assert_eq!(snap.version, 1);
        assert!(!snap.domains.contains_key("learned.net"));
        assert!(snap.domains.contains_key("override.net"));
        assert!(snap.domains.contains_key("allowover.net"));
    }

    #[test]
    fn reset_stats_zeroes_counters_and_init_update_preserve_stats() {
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("cookie.net", Some(TrackerState::Cookieblock), 1);
        engine.handle(ShieldRequest::OnBeforeRequest {
            url: "http://127.0.0.1:8080/admin".to_string(),
            origin_url: "https://public.example/".to_string(),
            is_main_frame: false,
            method: "GET".to_string(),
            now_ms: 2,
        });
        engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://example.com/?utm_source=x&fbclid=y".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 3,
        });
        engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://px.cookie.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![HeaderKV {
                name: "Cookie".to_string(),
                value: "uid=1".to_string(),
            }],
            now_ms: 4,
        });
        engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://other.example/page".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![HeaderKV {
                name: "Referer".to_string(),
                value: "https://site.example/secret?x=1".to_string(),
            }],
            now_ms: 5,
        });
        assert_eq!(engine.stats.blocked_lan, 1);
        assert_eq!(engine.stats.urls_cleaned, 1);
        assert_eq!(engine.stats.params_stripped, 2);
        assert_eq!(engine.stats.cookieblocked, 1);
        assert_eq!(engine.stats.referers_trimmed, 1);

        let out = engine.handle_json(r#"{"cmd":"reset_stats"}"#);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], true);
        for key in [
            "requests_evaluated",
            "blocked_lan",
            "blocked_dns_rebind",
            "blocked_cname",
            "blocked_trackers",
            "cookieblocked",
            "urls_cleaned",
            "params_stripped",
            "redirects_unwrapped",
            "referers_trimmed",
        ] {
            assert_eq!(v["stats"][key], 0, "counter {key}");
        }
        // learned_trackers is computed live from active learner records.
        assert_eq!(v["stats"]["learned_trackers"], 1);

        // New activity, then Init/UpdateConfig must never reset stats.
        engine.handle(ShieldRequest::OnBeforeRequest {
            url: "http://127.0.0.1:8080/admin".to_string(),
            origin_url: "https://public.example/".to_string(),
            is_main_frame: false,
            method: "GET".to_string(),
            now_ms: 6,
        });
        assert_eq!(engine.stats.requests_evaluated, 1);
        assert_eq!(engine.stats.blocked_lan, 1);

        let init = engine.handle(ShieldRequest::Init {
            config: ShieldConfig {
                gpc_enabled: false,
                ..ShieldConfig::default()
            },
            snapshot: None,
            now_ms: 0,
        });
        assert!(init.ok);
        let st = init.stats.unwrap();
        assert_eq!(st.requests_evaluated, 1);
        assert_eq!(st.blocked_lan, 1);
        assert_eq!(st.learned_trackers, 1);
        assert_eq!(
            engine.learner.effective_state("cookie.net"),
            TrackerState::Cookieblock
        );

        let upd = engine.handle(ShieldRequest::UpdateConfig {
            config: ShieldConfig::default(),
            now_ms: 0,
        });
        let upd_stats = upd.stats.unwrap();
        assert_eq!(upd_stats.requests_evaluated, 1);
        assert_eq!(upd_stats.learned_trackers, 1);

        // Valid snapshot Init also keeps stats.
        let snap = serde_json::json!({"version": 1, "domains": {}});
        let reinit = engine.handle(ShieldRequest::Init {
            config: ShieldConfig::default(),
            snapshot: Some(snap),
            now_ms: 0,
        });
        assert!(reinit.ok);
        let reinit_stats = reinit.stats.unwrap();
        assert_eq!(reinit_stats.requests_evaluated, 1);
        assert_eq!(reinit_stats.blocked_lan, 1);
    }

    #[test]
    fn init_none_keeps_learner_and_valid_snapshot_prunes_ttl() {
        let day = 86_400_000u64;
        let mut source = ShieldEngine::new();
        source
            .learner
            .set_user_override("old.net", Some(TrackerState::Block), 1_000);
        source.learner.set_user_override(
            "fresh.net",
            Some(TrackerState::Cookieblock),
            1_000 + 20 * day,
        );
        let snapshot = serde_json::to_value(source.learner.export_snapshot()).unwrap();

        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("keep.net", Some(TrackerState::Block), 1_000);
        let keep = engine.handle(ShieldRequest::Init {
            config: ShieldConfig {
                gpc_enabled: false,
                ..ShieldConfig::default()
            },
            snapshot: None,
            now_ms: 0,
        });
        assert!(keep.ok);
        assert!(!engine.config.gpc_enabled);
        assert_eq!(
            engine.learner.effective_state("keep.net"),
            TrackerState::Block
        );

        let init = engine.handle(ShieldRequest::Init {
            config: ShieldConfig::default(),
            snapshot: Some(snapshot),
            now_ms: 1_000 + 31 * day,
        });
        assert!(init.ok);
        let snap = engine
            .handle(ShieldRequest::ExportState { now_ms: 0 })
            .snapshot
            .unwrap();
        assert_eq!(snap.version, 1);
        assert!(!snap.domains.contains_key("old.net"));
        assert!(snap.domains.contains_key("fresh.net"));
        assert!(!snap.domains.contains_key("keep.net"));
    }

    #[test]
    fn import_state_rejects_oversized_and_wrong_version_and_prunes_ttl() {
        let day = 86_400_000u64;
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("keep.net", Some(TrackerState::Block), 100);

        let mut big_domains = serde_json::Map::new();
        for i in 0..501u64 {
            big_domains.insert(
                format!("t{i}.example"),
                serde_json::json!({
                    "first_parties": [],
                    "signals": {
                        "cookie_entropy": false,
                        "set_cookie_entropy": false,
                        "etag_reid": false,
                        "query_id_entropy": false,
                        "cname_cloaked": false
                    },
                    "learned_state": "allow",
                    "user_override": null,
                    "last_seen_ms": 1
                }),
            );
        }
        for bad in [
            serde_json::json!({"version": 1, "domains": big_domains}),
            serde_json::json!({"version": 2, "domains": {}}),
            serde_json::json!({"version": 1, "domains": {"bad host": {
                "first_parties": [], "signals": {
                    "cookie_entropy": false, "set_cookie_entropy": false,
                    "etag_reid": false, "query_id_entropy": false, "cname_cloaked": false
                }, "learned_state": "allow", "user_override": null, "last_seen_ms": 1
            }}}),
        ] {
            let out = engine.handle_json(
                &serde_json::json!({"cmd": "import_state", "snapshot": bad, "now_ms": 1_000})
                    .to_string(),
            );
            let v: serde_json::Value = serde_json::from_str(&out).unwrap();
            assert_eq!(v["ok"], false, "{out}");
            assert_eq!(v["error"], "invalid_snapshot", "{out}");
        }
        assert_eq!(
            engine.learner.effective_state("keep.net"),
            TrackerState::Block
        );

        // Valid snapshot: TTL pruning applies when now_ms > 0.
        let mut source = ShieldEngine::new();
        source
            .learner
            .set_user_override("old.net", Some(TrackerState::Block), 1_000);
        source.learner.set_user_override(
            "fresh.net",
            Some(TrackerState::Cookieblock),
            1_000 + 20 * day,
        );
        let snapshot = serde_json::to_value(source.learner.export_snapshot()).unwrap();
        let resp = engine.handle(ShieldRequest::ImportState {
            snapshot: snapshot.clone(),
            now_ms: 1_000 + 31 * day,
        });
        assert!(resp.ok);
        let snap = engine
            .handle(ShieldRequest::ExportState { now_ms: 0 })
            .snapshot
            .unwrap();
        assert!(!snap.domains.contains_key("old.net"));
        assert!(snap.domains.contains_key("fresh.net"));
        // Import preserves config/stats and replaces learner records.
        assert_eq!(
            engine.learner.effective_state("keep.net"),
            TrackerState::Allow
        );

        // now_ms = 0 means no TTL pruning.
        let mut fresh = ShieldEngine::new();
        let resp = fresh.handle(ShieldRequest::ImportState {
            snapshot,
            now_ms: 0,
        });
        assert!(resp.ok);
        let snap = fresh
            .handle(ShieldRequest::ExportState { now_ms: 0 })
            .snapshot
            .unwrap();
        assert!(snap.domains.contains_key("old.net"));
        assert!(snap.domains.contains_key("fresh.net"));
    }

    #[test]
    fn ttl_prunes_getstate_export_and_lookup_cleans_expired_records() {
        let day = 86_400_000u64;
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("old.net", Some(TrackerState::Block), 1_000);
        engine.learner.set_user_override(
            "fresh.net",
            Some(TrackerState::Cookieblock),
            1_000 + 20 * day,
        );
        engine
            .learner
            .set_user_override("allow.net", Some(TrackerState::Allow), 1_000 + 20 * day);

        // now_ms = 0: no pruning.
        let no_prune = engine.handle(ShieldRequest::GetState {
            page_url: None,
            third_party_domains: vec!["old.net".to_string()],
            now_ms: 0,
        });
        assert_eq!(
            no_prune.domain_statuses.unwrap()[0].effective_state,
            TrackerState::Block
        );

        let at_31d = engine.handle(ShieldRequest::GetState {
            page_url: None,
            third_party_domains: vec![
                "old.net".to_string(),
                "fresh.net".to_string(),
                "allow.net".to_string(),
            ],
            now_ms: 1_000 + 31 * day,
        });
        let statuses = at_31d.domain_statuses.unwrap();
        assert_eq!(statuses[0].effective_state, TrackerState::Allow);
        assert_eq!(statuses[0].learned_state, TrackerState::Allow);
        assert_eq!(statuses[0].user_override, None);
        assert_eq!(statuses[0].seen_sites, 0);
        assert_eq!(statuses[1].effective_state, TrackerState::Cookieblock);
        assert_eq!(statuses[2].effective_state, TrackerState::Allow);
        assert_eq!(statuses[2].user_override, Some(TrackerState::Allow));
        assert_eq!(statuses[2].learned_state, TrackerState::Allow);
        // Allow override excluded; expired record excluded; fresh counted.
        assert_eq!(at_31d.stats.unwrap().learned_trackers, 1);

        let exported = engine.handle(ShieldRequest::ExportState {
            now_ms: 1_000 + 31 * day,
        });
        let snap = exported.snapshot.unwrap();
        assert_eq!(snap.version, 1);
        assert!(!snap.domains.contains_key("old.net"));
        assert!(snap.domains.contains_key("fresh.net"));
        assert!(snap.domains.contains_key("allow.net"));

        // Lookup of an expired record acts like Allow and removes it.
        let mut lookup = ShieldEngine::new();
        lookup
            .learner
            .set_user_override("expired.net", Some(TrackerState::Block), 1_000);
        lookup.learner.set_user_override(
            "expired-cookie.net",
            Some(TrackerState::Cookieblock),
            1_000,
        );
        let main = lookup.handle(ShieldRequest::OnBeforeRequest {
            url: "https://expired.net/page".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 1_000 + 31 * day,
        });
        assert!(!main.before_request.unwrap().cancel);
        let headers = lookup.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://expired-cookie.net/p.gif".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![HeaderKV {
                name: "Cookie".to_string(),
                value: "uid=1".to_string(),
            }],
            now_ms: 1_000 + 31 * day,
        });
        assert!(!headers.header_decision.unwrap().stripped_cookies);
        let snap = lookup
            .handle(ShieldRequest::ExportState { now_ms: 0 })
            .snapshot
            .unwrap();
        assert!(snap.domains.is_empty());
    }

    #[test]
    fn on_before_request_method_only_cleans_main_frame_get() {
        let mut engine = ShieldEngine::new();
        let dirty = "https://example.com/post?utm_source=x&fbclid=y&keep=1";
        for method in ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] {
            let resp = engine.handle(ShieldRequest::OnBeforeRequest {
                url: dirty.to_string(),
                origin_url: String::new(),
                is_main_frame: true,
                method: method.to_string(),
                now_ms: 1,
            });
            let dec = resp.before_request.unwrap();
            assert!(!dec.cancel, "{method}");
            assert!(dec.redirect_url.is_none(), "{method}");
        }
        // Non-main-frame GET is not cleaned either.
        let sub = engine.handle(ShieldRequest::OnBeforeRequest {
            url: dirty.to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            method: "GET".to_string(),
            now_ms: 2,
        });
        assert!(sub.before_request.unwrap().redirect_url.is_none());
        assert_eq!(engine.stats.urls_cleaned, 0);
        assert_eq!(engine.stats.params_stripped, 0);

        let get = engine.handle(ShieldRequest::OnBeforeRequest {
            url: dirty.to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 3,
        });
        let dec = get.before_request.unwrap();
        assert!(!dec.cancel);
        assert_eq!(
            dec.redirect_url.as_deref(),
            Some("https://example.com/post?keep=1")
        );
        assert_eq!(engine.stats.urls_cleaned, 1);
        assert_eq!(engine.stats.params_stripped, 2);

        // Default method is GET; lowercase works; alias http_method works.
        let default_get = engine.handle_json(
            r#"{"cmd":"on_before_request","url":"https://example.com/a?utm_source=x","is_main_frame":true}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&default_get).unwrap();
        assert_eq!(v["before_request"]["redirect_url"], "https://example.com/a");

        let lower = engine.handle_json(
            r#"{"cmd":"on_before_request","url":"https://example.com/b?utm_source=x","is_main_frame":true,"method":"get"}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&lower).unwrap();
        assert_eq!(v["before_request"]["redirect_url"], "https://example.com/b");

        let post = engine.handle_json(
            r#"{"cmd":"on_before_request","url":"https://example.com/d?utm_source=x","is_main_frame":true,"method":"POST"}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&post).unwrap();
        assert!(v["before_request"]["redirect_url"].is_null());
        assert_eq!(v["before_request"]["cancel"], false);
    }

    #[test]
    fn unsafe_redirect_targets_are_cancelled() {
        let bad = [
            "https://www.google.com/url?q=http://127.0.0.1:8080/secret",
            "https://www.google.com/url?q=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data",
            "https://www.google.com/url?q=http://192.168.1.1/admin",
            "https://www.google.com/url?q=http://10.0.0.5/",
            "https://www.google.com/url?q=http%3A%2F%2F%5B%3A%3A1%5D%3A8080%2F",
            "https://www.google.com/url?q=http://0x7f000001/",
            "https://www.google.com/url?q=http%3A%2F%2F%5B64%3Aff9b%3A%3A7f00%3A1%5D%2F",
            "https://www.google.com/url?q=http%3A%2F%2F%5B2002%3A7f00%3A0001%3A%3A%5D%2F",
            "https://www.google.com/url?q=https%3A%2F%2F",
        ];
        for (i, url) in bad.iter().enumerate() {
            let mut engine = ShieldEngine::new();
            let resp = engine.handle(ShieldRequest::OnBeforeRequest {
                url: url.to_string(),
                origin_url: String::new(),
                is_main_frame: true,
                method: "GET".to_string(),
                now_ms: 1,
            });
            let dec = resp.before_request.unwrap();
            assert!(dec.cancel, "case {i}: {url}");
            assert_eq!(dec.reason.as_deref(), Some("unsafe_redirect"), "case {i}");
            assert!(dec.redirect_url.is_none(), "case {i}");
            assert_eq!(engine.stats.urls_cleaned, 0, "case {i}");
            assert_eq!(engine.stats.params_stripped, 0, "case {i}");
            assert_eq!(engine.stats.redirects_unwrapped, 0, "case {i}");
        }

        // Safe public unwrap redirects and strips the target's tracking param.
        let mut engine = ShieldEngine::new();
        let safe = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://www.google.com/url?q=https%3A%2F%2Fexample.com%2F%3Futm_source%3Dx"
                .to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 1,
        });
        let dec = safe.before_request.unwrap();
        assert!(!dec.cancel);
        assert_eq!(dec.redirect_url.as_deref(), Some("https://example.com/"));
        assert_eq!(dec.reason.as_deref(), Some("redirect_unwrapped"));
        assert_eq!(engine.stats.urls_cleaned, 1);
        assert_eq!(engine.stats.redirects_unwrapped, 1);
        assert_eq!(engine.stats.params_stripped, 1);

        // OAuth/SSO signed navigation is bypassed untouched.
        let oauth = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://auth.example/oauth/authorize?utm_source=keep&code=abc".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 2,
        });
        let dec = oauth.before_request.unwrap();
        assert!(!dec.cancel);
        assert!(dec.redirect_url.is_none());
        assert_eq!(engine.stats.urls_cleaned, 1);

        // Non-http redirect target is never unwrapped.
        let js = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://www.google.com/url?q=javascript%3Aalert(1)".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 3,
        });
        let dec = js.before_request.unwrap();
        assert!(!dec.cancel);
        assert!(dec.redirect_url.is_none());

        // POST main-frame redirector is never inspected/cleaned.
        let post = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://www.google.com/url?q=http://127.0.0.1:8080/".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "POST".to_string(),
            now_ms: 4,
        });
        let dec = post.before_request.unwrap();
        assert!(!dec.cancel);
        assert!(dec.redirect_url.is_none());
    }

    #[test]
    fn main_frame_block_allowlist_and_header_skip_cases() {
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("blocked.net", Some(TrackerState::Block), 10);

        // Direct main-frame navigation to an effective Block target cancels.
        let direct = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://blocked.net/page".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 20,
        });
        let dec = direct.before_request.unwrap();
        assert!(dec.cancel);
        assert_eq!(dec.reason.as_deref(), Some("heuristic_block"));
        assert_eq!(dec.tracker_state, Some(TrackerState::Block));
        assert_eq!(engine.stats.blocked_trackers, 1);

        // Subdomain target also cancels on main frame.
        let sub = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://cdn.blocked.net/x".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 21,
        });
        assert!(sub.before_request.unwrap().cancel);
        assert_eq!(engine.stats.blocked_trackers, 2);

        // Allowlisted target bypasses the Block override and URL cleaning.
        engine.config.allowlist_hosts = vec!["paused.example".to_string()];
        engine
            .learner
            .set_user_override("paused.example", Some(TrackerState::Block), 10);
        let allowed_nav = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://paused.example/?utm_source=x".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 22,
        });
        let dec = allowed_nav.before_request.unwrap();
        assert!(!dec.cancel);
        assert!(dec.redirect_url.is_none());
        assert_eq!(engine.stats.urls_cleaned, 0);

        // Allowlisted direct main-frame headers skip ALL actions incl. GPC.
        let headers = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://paused.example/app".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            headers: vec![
                HeaderKV {
                    name: "Cookie".to_string(),
                    value: "uid=abcdef0123456789".to_string(),
                },
                HeaderKV {
                    name: "Referer".to_string(),
                    value: "https://paused.example/secret?x=1".to_string(),
                },
            ],
            now_ms: 23,
        });
        let hd = headers.header_decision.unwrap();
        assert!(hd.mutations.is_empty());
        assert!(!hd.stripped_cookies);
        let resp_headers = engine.handle(ShieldRequest::OnHeadersReceived {
            url: "https://sub.paused.example/app".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            headers: vec![HeaderKV {
                name: "Set-Cookie".to_string(),
                value: "sid=abcdef0123456789; Path=/".to_string(),
            }],
            now_ms: 24,
        });
        let hd = resp_headers.header_decision.unwrap();
        assert!(hd.mutations.is_empty());
        assert!(!hd.stripped_cookies);
        assert_eq!(engine.stats.cookieblocked, 0);
        assert_eq!(engine.stats.referers_trimmed, 0);

        // Non-main-frame request to allowlisted target from other origin still
        // gets GPC (only main-frame target allowlist skips all actions).
        let subreq = engine.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://paused.example/app".to_string(),
            origin_url: "https://other.example/".to_string(),
            is_main_frame: false,
            headers: vec![],
            now_ms: 25,
        });
        let hd = subreq.header_decision.unwrap();
        assert!(hd
            .mutations
            .iter()
            .any(|m| m.name == "Sec-GPC" && m.value.as_deref() == Some("1")));

        // Strict learned Block cancels main-frame navigations too.
        let mut strict = ShieldEngine::new();
        strict.config.strict_block_learned = true;
        for (i, site) in ["s1.test", "s2.test", "s3.test"].iter().enumerate() {
            strict.handle(ShieldRequest::OnBeforeRequest {
                url: "https://px.learned-block.net/a?id=a9f3e7b1-4c2d-4f8a-9b1e-3d5c7f9a0b2c"
                    .to_string(),
                origin_url: format!("https://{site}/"),
                is_main_frame: false,
                method: "GET".to_string(),
                now_ms: 10 + i as u64,
            });
        }
        assert_eq!(
            strict.learner.effective_state("learned-block.net"),
            TrackerState::Block
        );
        let blocked = strict.handle(ShieldRequest::OnBeforeRequest {
            url: "https://learned-block.net/page".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 30,
        });
        let dec = blocked.before_request.unwrap();
        assert!(dec.cancel);
        assert_eq!(dec.reason.as_deref(), Some("heuristic_block"));
        assert_eq!(strict.stats.blocked_trackers, 1);

        // Main-frame Cookieblock: request allowed, headers/cookies stripped.
        let mut cb = ShieldEngine::new();
        cb.learner
            .set_user_override("cb.net", Some(TrackerState::Cookieblock), 10);
        let allowed = cb.handle(ShieldRequest::OnBeforeRequest {
            url: "https://cb.net/page".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 20,
        });
        assert!(!allowed.before_request.unwrap().cancel);
        let send = cb.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://cb.net/page".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            headers: vec![
                HeaderKV {
                    name: "Cookie".to_string(),
                    value: "uid=abcdef0123456789".to_string(),
                },
                HeaderKV {
                    name: "Referer".to_string(),
                    value: "https://cb.net/page".to_string(),
                },
            ],
            now_ms: 21,
        });
        let hd = send.header_decision.unwrap();
        assert!(hd.stripped_cookies);
        assert!(hd
            .mutations
            .iter()
            .any(|m| m.name == "Cookie" && m.value.is_none()));
        assert!(hd
            .mutations
            .iter()
            .any(|m| m.name == "Referer" && m.value.is_none()));
        assert_eq!(cb.stats.cookieblocked, 1);
        let recv = cb.handle(ShieldRequest::OnHeadersReceived {
            url: "https://cb.net/page".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            headers: vec![
                HeaderKV {
                    name: "Set-Cookie".to_string(),
                    value: "a=1; Path=/".to_string(),
                },
                HeaderKV {
                    name: "Set-Cookie".to_string(),
                    value: "b=2; Path=/".to_string(),
                },
            ],
            now_ms: 22,
        });
        let hd = recv.header_decision.unwrap();
        assert!(hd.stripped_cookies);
        assert_eq!(
            hd.mutations
                .iter()
                .filter(|m| m.name == "Set-Cookie" && m.value.is_none())
                .count(),
            1
        );
        assert_eq!(cb.stats.cookieblocked, 2);
    }

    #[test]
    fn set_cookie_stripping_counts_cookieblocked_once_per_response() {
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("cookie.net", Some(TrackerState::Cookieblock), 1);

        let first = engine.handle(ShieldRequest::OnHeadersReceived {
            url: "https://px.cookie.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![
                HeaderKV {
                    name: "Set-Cookie".to_string(),
                    value: "a=1; Path=/".to_string(),
                },
                HeaderKV {
                    name: "Set-Cookie".to_string(),
                    value: "b=2; Path=/".to_string(),
                },
            ],
            now_ms: 2,
        });
        let hd = first.header_decision.unwrap();
        assert!(hd.stripped_cookies);
        assert_eq!(engine.stats.cookieblocked, 1);

        let second = engine.handle(ShieldRequest::OnHeadersReceived {
            url: "https://px.cookie.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![HeaderKV {
                name: "Set-Cookie".to_string(),
                value: "c=3; Path=/".to_string(),
            }],
            now_ms: 3,
        });
        assert!(second.header_decision.unwrap().stripped_cookies);
        assert_eq!(engine.stats.cookieblocked, 2);

        // Response with no Set-Cookie does not increment.
        let none = engine.handle(ShieldRequest::OnHeadersReceived {
            url: "https://px.cookie.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![HeaderKV {
                name: "ETag".to_string(),
                value: r#""abc""#.to_string(),
            }],
            now_ms: 4,
        });
        assert!(!none.header_decision.unwrap().stripped_cookies);
        assert_eq!(engine.stats.cookieblocked, 2);

        // Normal third-party response with Set-Cookie does not increment.
        let normal = engine.handle(ShieldRequest::OnHeadersReceived {
            url: "https://cdn.normal.net/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![HeaderKV {
                name: "Set-Cookie".to_string(),
                value: "lang=en; Path=/".to_string(),
            }],
            now_ms: 5,
        });
        assert!(!normal.header_decision.unwrap().stripped_cookies);
        assert_eq!(engine.stats.cookieblocked, 2);
    }

    #[test]
    fn learned_trackers_excludes_allow_overrides_and_counts_active() {
        let mut engine = ShieldEngine::new();
        engine
            .learner
            .set_user_override("t.net", Some(TrackerState::Block), 100);
        let state = engine.handle(ShieldRequest::GetState {
            page_url: None,
            third_party_domains: vec!["t.net".to_string()],
            now_ms: 100,
        });
        assert_eq!(state.stats.unwrap().learned_trackers, 1);
        assert_eq!(
            state.domain_statuses.unwrap()[0].effective_state,
            TrackerState::Block
        );

        // Override to Allow excludes it from learned_trackers.
        engine
            .learner
            .set_user_override("t.net", Some(TrackerState::Allow), 100);
        let state = engine.handle(ShieldRequest::GetState {
            page_url: None,
            third_party_domains: vec!["t.net".to_string()],
            now_ms: 100,
        });
        let st = state.stats.unwrap();
        assert_eq!(st.learned_trackers, 0);
        let ds = &state.domain_statuses.unwrap()[0];
        assert_eq!(ds.learned_state, TrackerState::Allow);
        assert_eq!(ds.user_override, Some(TrackerState::Allow));
    }

    #[test]
    fn cname_learning_uses_static_suffix_only_and_does_not_poison_victim() {
        let mut engine = ShieldEngine::new();
        engine.config.tracking_threshold = 2;
        for (i, victim) in ["victim1.test", "victim2.test"].iter().enumerate() {
            let resp = engine.handle(ShieldRequest::OnDnsResolved {
                url: format!("https://metrics.{victim}/collect.js"),
                origin_url: format!("https://{victim}/"),
                is_main_frame: false,
                resolved_ips: vec!["93.184.216.34".to_string()],
                cname: Some("sub.online-metrix.net.".to_string()),
                now_ms: 100 + i as u64,
            });
            let decision = resp.before_request.unwrap();
            assert!(decision.cancel);
            assert_eq!(decision.reason.as_deref(), Some("CloakedTrackerCname"));
            assert_eq!(resp.promoted, i == 1);
        }
        let rec = engine.learner.domain_record("online-metrix.net").unwrap();
        assert_eq!(rec.learned_state, TrackerState::Cookieblock);
        assert!(rec.signals.cname_cloaked);
        assert!(rec.first_parties.contains(&"victim1.test".to_string()));
        assert!(rec.first_parties.contains(&"victim2.test".to_string()));
        assert!(engine.learner.domain_record("victim1.test").is_none());
        assert!(engine.learner.domain_record("victim2.test").is_none());
        assert_eq!(
            engine.learner.effective_state("victim1.test"),
            TrackerState::Allow
        );
        assert_eq!(engine.stats.blocked_cname, 2);
        assert_eq!(engine.stats_snapshot().learned_trackers, 1);

        // Unknown CNAME targets are not guessed, blocked, or learned.
        let unknown = engine.handle(ShieldRequest::OnDnsResolved {
            url: "https://metrics.victim3.test/collect.js".to_string(),
            origin_url: "https://victim3.test/".to_string(),
            is_main_frame: false,
            resolved_ips: vec!["93.184.216.34".to_string()],
            cname: Some("telemetry.unknown-vendor.example.".to_string()),
            now_ms: 110,
        });
        assert!(!unknown.before_request.unwrap().cancel);
        assert!(!unknown.promoted);
        assert!(engine
            .learner
            .domain_record("unknown-vendor.example")
            .is_none());
        assert!(engine.learner.domain_record("victim3.test").is_none());

        // heuristic_learn_cname off: still block known cloak, never learn.
        let mut off = ShieldEngine::new();
        off.config.heuristic_learn_cname = false;
        for (i, victim) in ["v1.test", "v2.test", "v3.test"].iter().enumerate() {
            let resp = off.handle(ShieldRequest::OnDnsResolved {
                url: format!("https://metrics.{victim}/collect.js"),
                origin_url: format!("https://{victim}/"),
                is_main_frame: false,
                resolved_ips: vec!["93.184.216.34".to_string()],
                cname: Some("sub.online-metrix.net.".to_string()),
                now_ms: 200 + i as u64,
            });
            let decision = resp.before_request.unwrap();
            assert!(decision.cancel);
            assert_eq!(decision.reason.as_deref(), Some("CloakedTrackerCname"));
            assert!(!resp.promoted);
        }
        assert_eq!(off.stats.blocked_cname, 3);
        assert!(off.learner.domain_record("online-metrix.net").is_none());
        assert!(off.learner.domain_record("v1.test").is_none());
    }

    #[test]
    fn cleaned_target_whatwg_guard_and_port_validation() {
        for good in [
            "https://example.com/",
            "HTTPS://Example.com:8443/a?x=1",
            "http://[2606:4700:4700::1111]/",
            "http://[::ffff:127.0.0.1]/"
                .replace("[::ffff:127.0.0.1]", "[2606:4700:4700::1111]")
                .as_str(),
            "http://8.8.8.8/",
            "https://example.com./path",
            "http://0x08080808/",
        ] {
            assert!(is_safe_cleaned_target(good), "expected safe: {good}");
        }
        for bad in [
            "http://127.0.0.1:8080\\@example.com/",
            "http://%31%32%37.0.0.1:8080/path",
            "http://example.com@127.0.0.1/",
            "http://127.0.0.1\\@example.com/",
            "http://exa\\mple.com/",
            "http://example.com\\@127.0.0.1/",
            "ftp://example.com/",
            "http:///path",
            "https://",
            "http://example.com:99999/",
            "http://example.com:65536/",
            "http://example.com:abc/",
            "http://example.com:/",
            "http://127.0.0.1:80:90/",
            "http://[::1]:8080/",
            "http://[not-an-ipv6]/",
            "http://127.0.0.1./",
            "http://169.254.169.254/latest",
            "http://[64:ff9b::7f00:1]/",
            "http://[2002:7f00:0001::]/",
            "http://-bad.example/",
            "http://%20bad.example/",
        ] {
            assert!(!is_safe_cleaned_target(bad), "expected unsafe: {bad}");
        }

        // Integration through google.com/url unwrapping.
        let bad_urls = [
            "https://www.google.com/url?q=http%3A%2F%2F127.0.0.1%3A8080%5C%40example.com%2F",
            "https://www.google.com/url?q=http%3A%2F%2F%2531%2532%2537.0.0.1%3A8080%2Fpct",
            "https://www.google.com/url?q=http%3A%2F%2Fexample.com%40127.0.0.1%2F",
            "https://www.google.com/url?q=http%3A%2F%2F127.0.0.1%5C%40example.com%2F",
            "https://www.google.com/url?q=http%3A%2F%2Fexa%5Cmple.com%2F",
            "https://www.google.com/url?q=HTTPS%3A%2F%2F127.0.0.1%2F",
            "https://www.google.com/url?q=http%3A%2F%2Fexample.com%3A99999%2F",
            "https://www.google.com/url?q=http%3A%2F%2Fexample.com%3Aabc%2F",
        ];
        for url in bad_urls {
            let mut engine = ShieldEngine::new();
            let resp = engine.handle(ShieldRequest::OnBeforeRequest {
                url: url.to_string(),
                origin_url: String::new(),
                is_main_frame: true,
                method: "GET".to_string(),
                now_ms: 1,
            });
            let dec = resp.before_request.unwrap();
            assert!(dec.cancel, "expected cancel: {url}");
            assert_eq!(dec.reason.as_deref(), Some("unsafe_redirect"), "{url}");
            assert!(dec.redirect_url.is_none(), "{url}");
            assert_eq!(engine.stats.urls_cleaned, 0, "{url}");
        }

        // Safe unwrap still redirects cleaned, including uppercase scheme and valid port.
        let mut engine = ShieldEngine::new();
        let safe = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://www.google.com/url?q=https%3A%2F%2Fexample.com%2F%3Futm_source%3Dx"
                .to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 1,
        });
        let dec = safe.before_request.unwrap();
        assert!(!dec.cancel);
        assert_eq!(dec.redirect_url.as_deref(), Some("https://example.com/"));

        let upper = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://www.google.com/url?q=HTTPS%3A%2F%2Fexample.com%2F%3Futm_source%3Dx"
                .to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 2,
        });
        let dec = upper.before_request.unwrap();
        assert!(!dec.cancel);
        assert_eq!(dec.redirect_url.as_deref(), Some("HTTPS://example.com/"));

        let port = engine.handle(ShieldRequest::OnBeforeRequest {
            url:
                "https://www.google.com/url?q=https%3A%2F%2Fexample.com%3A8443%2F%3Futm_source%3Dx"
                    .to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 3,
        });
        let dec = port.before_request.unwrap();
        assert!(!dec.cancel);
        assert_eq!(
            dec.redirect_url.as_deref(),
            Some("https://example.com:8443/")
        );

        // Direct main-frame uppercase scheme cleans now.
        let direct = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "HTTPS://example.com/page?utm_source=x&keep=1".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: 4,
        });
        assert_eq!(
            direct.before_request.unwrap().redirect_url.as_deref(),
            Some("HTTPS://example.com/page?keep=1")
        );
    }

    #[test]
    fn stats_snapshot_at_prunes_expired_across_handlers_and_requests() {
        let day = 86_400_000u64;
        let expired_at = 1_000 + 31 * day;
        let engine = || {
            let mut e = ShieldEngine::new();
            e.learner
                .set_user_override("old.net", Some(TrackerState::Block), 1_000);
            e
        };

        // Direct TTL-aware snapshot prunes the map.
        let mut e = engine();
        let stats = e.stats_snapshot_at(expired_at);
        assert_eq!(stats.learned_trackers, 0);
        assert!(e.learner.domain_record("old.net").is_none());

        // UpdateConfig / ClearLearned / ResetStats / ExportState accept now_ms.
        let mut e = engine();
        let out = e.handle_json(&format!(
            r#"{{"cmd":"update_config","config":{{}},"now_ms":{expired_at}}}"#
        ));
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["stats"]["learned_trackers"], 0);

        let mut e = engine();
        let out = e.handle_json(&format!(
            r#"{{"cmd":"clear_learned","now_ms":{expired_at}}}"#
        ));
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["stats"]["learned_trackers"], 0);
        assert!(e.learner.domain_record("old.net").is_none());

        let mut e = engine();
        let out = e.handle_json(&format!(r#"{{"cmd":"reset_stats","now_ms":{expired_at}}}"#));
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["stats"]["learned_trackers"], 0);
        assert_eq!(v["stats"]["requests_evaluated"], 0);

        let mut e = engine();
        let exp = e.handle(ShieldRequest::ExportState { now_ms: expired_at });
        assert!(exp.snapshot.unwrap().domains.is_empty());
        assert_eq!(exp.stats.unwrap().learned_trackers, 0);

        // Request handlers also return TTL-pruned stats.
        let mut e = engine();
        let req = e.handle(ShieldRequest::OnBeforeRequest {
            url: "https://example.com/page".to_string(),
            origin_url: String::new(),
            is_main_frame: true,
            method: "GET".to_string(),
            now_ms: expired_at,
        });
        let req_stats = req.stats.unwrap();
        assert_eq!(req_stats.learned_trackers, 0);
        assert_eq!(req_stats.requests_evaluated, 1);
        assert!(e.learner.domain_record("old.net").is_none());

        let mut e = engine();
        let hdr = e.handle(ShieldRequest::OnBeforeSendHeaders {
            url: "https://site.example/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![],
            now_ms: expired_at,
        });
        assert_eq!(hdr.stats.unwrap().learned_trackers, 0);

        let mut e = engine();
        let recv = e.handle(ShieldRequest::OnHeadersReceived {
            url: "https://site.example/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            headers: vec![],
            now_ms: expired_at,
        });
        assert_eq!(recv.stats.unwrap().learned_trackers, 0);

        let mut e = engine();
        let dns = e.handle(ShieldRequest::OnDnsResolved {
            url: "https://site.example/a".to_string(),
            origin_url: "https://site.example/".to_string(),
            is_main_frame: false,
            resolved_ips: vec![],
            cname: None,
            now_ms: expired_at,
        });
        assert_eq!(dns.stats.unwrap().learned_trackers, 0);

        // now_ms = 0 / omitted keeps records (no TTL pruning).
        let mut e = engine();
        let out = e.handle_json(r#"{"cmd":"update_config","config":{}}"#);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["stats"]["learned_trackers"], 1);
        assert!(e.learner.domain_record("old.net").is_some());

        let mut e = engine();
        let out = e.handle_json(r#"{"cmd":"reset_stats"}"#);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["stats"]["learned_trackers"], 1);

        let mut e = engine();
        let out = e.handle_json(r#"{"cmd":"clear_learned"}"#);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        // Preserved Block override remains active and is counted live.
        assert_eq!(v["stats"]["learned_trackers"], 1);
    }
}
