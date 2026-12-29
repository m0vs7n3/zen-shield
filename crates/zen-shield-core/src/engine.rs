//! Unified `ShieldEngine` orchestrating every module in a single request pipeline.

use serde::{Deserialize, Serialize};

use crate::etld::{etld_plus_one, extract_host, extract_origin, is_third_party};
use crate::headers::{trim_referer_if_cross_origin, HeaderMutation};
use crate::heuristic::{
    header_has_high_entropy_cookie, set_cookie_has_high_entropy_id, url_has_high_entropy_query_id,
    HeuristicLearner, HeuristicSnapshot, TrackerState, TrackingSignals, MAX_TRACKING_THRESHOLD,
    MIN_TRACKING_THRESHOLD,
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
    },
    UpdateConfig {
        config: ShieldConfig,
    },
    ImportState {
        #[serde(default)]
        snapshot: serde_json::Value,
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
        headers: Vec<HeaderKV>,
        #[serde(default)]
        now_ms: u64,
    },
    OnHeadersReceived {
        url: String,
        #[serde(default, alias = "initiator_url")]
        origin_url: String,
        #[serde(default)]
        headers: Vec<HeaderKV>,
        #[serde(default)]
        now_ms: u64,
    },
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

fn is_valid_stored_host(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && !trimmed
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '\\') || c.is_whitespace())
}

/// Leniently validate/deserialize a persisted heuristic snapshot. Any malformed
/// payload returns `None` so callers never replace good state with garbage.
fn parse_snapshot_value(value: &serde_json::Value) -> Option<HeuristicSnapshot> {
    if value.is_null() {
        return None;
    }
    let snapshot: HeuristicSnapshot = serde_json::from_value(value.clone()).ok()?;
    let valid = snapshot.domains.iter().all(|(domain, record)| {
        is_valid_stored_host(domain)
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

    pub fn handle(&mut self, req: ShieldRequest) -> ShieldResponse {
        match req {
            ShieldRequest::Init { config, snapshot } => {
                let mut config = config;
                config.normalize();
                self.config = config;
                if let Some(value) = snapshot {
                    if let Some(snap) = parse_snapshot_value(&value) {
                        self.learner.import_snapshot(snap);
                    }
                }
                let mut r = ShieldResponse::ok();
                r.stats = Some(self.stats_snapshot());
                r
            }
            ShieldRequest::UpdateConfig { config } => {
                let mut config = config;
                config.normalize();
                self.config = config;
                let mut r = ShieldResponse::ok();
                r.stats = Some(self.stats_snapshot());
                r
            }
            ShieldRequest::ImportState { snapshot } => {
                let Some(snap) = parse_snapshot_value(&snapshot) else {
                    return ShieldResponse::error("invalid_snapshot");
                };
                self.learner.import_snapshot(snap);
                let mut r = ShieldResponse::ok();
                r.stats = Some(self.stats_snapshot());
                r
            }
            ShieldRequest::ExportState { now_ms } => {
                let mut r = ShieldResponse::ok();
                r.snapshot = Some(self.learner.export_snapshot_at(now_ms));
                r.stats = Some(self.stats_snapshot());
                r
            }
            ShieldRequest::GetState {
                page_url: _,
                third_party_domains,
                now_ms,
            } => {
                if now_ms > 0 {
                    self.learner.prune_expired(now_ms);
                }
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
                r.stats = Some(self.stats_snapshot());
                r.domain_statuses = Some(statuses);
                r
            }
            ShieldRequest::SetDomainOverride {
                domain,
                state,
                now_ms,
            } => {
                self.learner.set_user_override(&domain, state, now_ms);
                let mut r = ShieldResponse::ok();
                r.stats = Some(self.stats_snapshot());
                r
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
                now_ms,
            } => self.eval_before_request(&url, &origin_url, is_main_frame, now_ms),
            ShieldRequest::OnDnsResolved {
                url,
                origin_url,
                is_main_frame,
                resolved_ips,
                cname,
                now_ms,
            } => self.eval_dns_resolved(
                &url,
                &origin_url,
                is_main_frame,
                &resolved_ips,
                cname.as_deref(),
                now_ms,
            ),
            ShieldRequest::OnBeforeSendHeaders {
                url,
                origin_url,
                headers,
                now_ms,
            } => self.eval_before_send_headers(&url, &origin_url, &headers, now_ms),
            ShieldRequest::OnHeadersReceived {
                url,
                origin_url,
                headers,
                now_ms,
            } => self.eval_headers_received(&url, &origin_url, &headers, now_ms),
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

        // 2. Third-party heuristic domain check
        let mut tp_dom = None;
        let mut tr_state = None;
        let mut promoted = false;
        if let (Some(oh), Some(th)) = (extract_host(origin_url), extract_host(url)) {
            if !is_main_frame && is_third_party(&oh, &th) {
                let etld = etld_plus_one(&th);
                let mut state = self.learner.effective_state(&etld);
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

        // 3. Smart URL & redirect sanitizer (main-frame navigations)
        if self.config.url_cleaner_enabled && is_main_frame {
            let cleaned = clean_url_with_options(
                url,
                self.config.url_strip_params,
                self.config.url_unwrap_redirects,
            );
            if cleaned.changed && cleaned.cleaned_url != url {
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
                if can_learn_cname {
                    if let (Some(oh), Some(raw_cname)) = (extract_host(origin_url), cname) {
                        let cname_host =
                            raw_cname.trim().trim_end_matches('.').to_ascii_lowercase();
                        if !cname_host.is_empty() {
                            if let Some(promoted_state) = self.learner.record_tracking_signal(
                                &oh,
                                &cname_host,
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

    fn eval_before_send_headers(
        &mut self,
        url: &str,
        origin_url: &str,
        headers: &[HeaderKV],
        now_ms: u64,
    ) -> ShieldResponse {
        let mut r = ShieldResponse::ok();
        if !self.config.enabled || self.is_page_allowlisted(origin_url) {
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

        let had_cookie = headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("cookie"));
        let had_referer = headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("referer"));

        // 2. Heuristic cookie & If-None-Match (ETag) learner + cookieblock enforcement
        if let (Some(oh), Some(th)) = (extract_host(origin_url), extract_host(url)) {
            if is_third_party(&oh, &th) {
                let etld = etld_plus_one(&th);
                tp_dom = Some(etld.clone());
                let mut state = self.learner.effective_state(&etld);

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
                    if had_cookie {
                        mutations.push(HeaderMutation {
                            name: "Cookie".to_string(),
                            value: None,
                        });
                        stripped_cookies = true;
                        self.stats.cookieblocked += 1;
                    }
                    if had_referer {
                        mutations.push(HeaderMutation {
                            name: "Referer".to_string(),
                            value: None,
                        });
                    }
                }
                tr_state = Some(state);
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
        headers: &[HeaderKV],
        now_ms: u64,
    ) -> ShieldResponse {
        let mut r = ShieldResponse::ok();
        if !self.config.enabled || self.is_page_allowlisted(origin_url) {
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
                let mut state = self.learner.effective_state(&etld);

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
                    && headers
                        .iter()
                        .any(|h| h.name.eq_ignore_ascii_case("set-cookie"))
                {
                    mutations.push(HeaderMutation {
                        name: "Set-Cookie".to_string(),
                        value: None,
                    });
                    stripped_cookies = true;
                }
                tr_state = Some(state);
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
        engine
            .learner
            .import_snapshot(HeuristicSnapshot { domains: big });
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
            now_ms: 6,
        });
        assert!(clean_noop.before_request.unwrap().redirect_url.is_none());
        assert_eq!(engine.stats.urls_cleaned, 0);
        assert_eq!(engine.stats.params_stripped, 0);

        let cleaned = engine.handle(ShieldRequest::OnBeforeRequest {
            url: "https://example.com/page?utm_source=x&fbclid=y&keep=1".to_string(),
            origin_url: "".to_string(),
            is_main_frame: true,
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
    fn init_tolerates_all_malformed_snapshots_and_stays_usable() {
        let malformed = [
            r#"{"domains":[]}"#,
            r#""garbage""#,
            r#"[]"#,
            r#"123"#,
            r#"{"domains":{"tracker.net":{"first_parties":"bad","signals":{},"learned_state":"allow","user_override":null,"last_seen_ms":1}}}"#,
            r#"{"domains":{"tracker.net":{"first_parties":[1],"signals":{},"learned_state":"allow","user_override":null,"last_seen_ms":1}}}"#,
            r#"{"domains":{"https://bad.example/path":{"first_parties":[],"signals":{},"learned_state":"allow","user_override":null,"last_seen_ms":1}}}"#,
        ];
        for (i, bad) in malformed.iter().enumerate() {
            let mut engine = ShieldEngine::new();
            let payload = format!(r#"{{"cmd":"init","config":{{}},"snapshot":{bad}}}"#);
            let out = engine.handle_json(&payload);
            let v: serde_json::Value = serde_json::from_str(&out).unwrap();
            assert_eq!(v["ok"], true, "case {i}: {out}");

            // Engine remains usable after ignoring the bad snapshot.
            let clean = engine
                .handle_json(r#"{"cmd":"clean_url","url":"https://example.com/?utm_source=x"}"#);
            let cv: serde_json::Value = serde_json::from_str(&clean).unwrap();
            assert_eq!(cv["ok"], true);
            assert_eq!(cv["cleaned_url"], "https://example.com/");

            let resp = engine.handle(ShieldRequest::OnBeforeRequest {
                url: "https://example.com/post".to_string(),
                origin_url: String::new(),
                is_main_frame: true,
                now_ms: 1,
            });
            assert!(resp.ok);

            let exp = engine.handle_json(r#"{"cmd":"export_state"}"#);
            let ev: serde_json::Value = serde_json::from_str(&exp).unwrap();
            assert!(ev["snapshot"]["domains"]
                .as_object()
                .expect("domains map")
                .is_empty());
        }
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
}
