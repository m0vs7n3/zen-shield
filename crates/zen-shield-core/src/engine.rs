//! Unified `ShieldEngine` orchestrating every module in a single request pipeline.

use serde::{Deserialize, Serialize};

use crate::etld::{etld_plus_one, extract_host, extract_origin, is_third_party};
use crate::headers::{trim_referer_if_cross_origin, HeaderMutation};
use crate::heuristic::{
    header_has_high_entropy_cookie, set_cookie_has_high_entropy_id, url_has_high_entropy_query_id,
    HeuristicLearner, HeuristicSnapshot, TrackerState, TrackingSignals,
};
use crate::lan_guard::{
    check_dns_result, check_literal_request, is_private_or_loopback_host, LanBlockReason,
};
use crate::url_cleaner::clean_url;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ShieldConfig {
    pub enabled: bool,
    pub heuristic_enabled: bool,
    pub lan_guard_enabled: bool,
    pub url_cleaner_enabled: bool,
    pub referer_trim_enabled: bool,
    pub gpc_enabled: bool,
    pub strict_block_learned: bool,
    pub allowlist_hosts: Vec<String>,
    pub burn_on_close_hosts: Vec<String>,
}

impl Default for ShieldConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            heuristic_enabled: true,
            lan_guard_enabled: true,
            url_cleaner_enabled: true,
            referer_trim_enabled: true,
            gpc_enabled: true,
            strict_block_learned: false,
            allowlist_hosts: Vec::new(),
            burn_on_close_hosts: Vec::new(),
        }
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
                let res = clean_url(&url);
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
                resolved_ips,
                cname,
                now_ms,
            } => self.eval_dns_resolved(&url, &origin_url, &resolved_ips, cname.as_deref(), now_ms),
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
        if self.config.lan_guard_enabled && enforce_lan_for_main_frame {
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

                if self.config.heuristic_enabled && url_has_high_entropy_query_id(url) {
                    let sig = TrackingSignals {
                        query_id_entropy: true,
                        ..TrackingSignals::default()
                    };
                    if let Some(promoted_state) = self.learner.record_tracking_signal(
                        &oh,
                        &th,
                        sig,
                        self.config.strict_block_learned,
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
            let cleaned = clean_url(url);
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
        resolved_ips: &[String],
        cname: Option<&str>,
        now_ms: u64,
    ) -> ShieldResponse {
        let mut r = ShieldResponse::ok();
        if !self.config.enabled
            || !self.config.lan_guard_enabled
            || self.is_page_allowlisted(origin_url)
            || self.is_page_allowlisted(url)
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

        let reason = check_literal_request(origin_url, url)
            .or_else(|| check_dns_result(origin_url, url, resolved_ips, cname));
        if let Some(reason) = reason {
            match reason {
                LanBlockReason::DnsRebinding => self.stats.blocked_dns_rebind += 1,
                LanBlockReason::CloakedTrackerCname => {
                    self.stats.blocked_cname += 1;
                    if self.config.heuristic_enabled {
                        if let (Some(oh), Some(th)) = (extract_host(origin_url), extract_host(url))
                        {
                            if let Some(promoted_state) = self.learner.record_tracking_signal(
                                &oh,
                                &th,
                                TrackingSignals {
                                    cname_cloaked: true,
                                    ..TrackingSignals::default()
                                },
                                true,
                                now_ms,
                            ) {
                                r.promoted = promoted_state != TrackerState::Allow;
                            }
                        }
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

                if self.config.heuristic_enabled {
                    for h in headers {
                        if h.name.eq_ignore_ascii_case("cookie")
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
                                now_ms,
                            ) {
                                promoted = Some(p);
                                state = p;
                            }
                        } else if h.name.eq_ignore_ascii_case("if-none-match") {
                            if let Some(p) = self.learner.record_etag(
                                &oh,
                                &th,
                                &h.value,
                                self.config.strict_block_learned,
                                now_ms,
                            ) {
                                promoted = Some(p);
                                state = p;
                            }
                        }
                    }
                }

                // Cookieblock enforcement applies even with learning disabled.
                if state == TrackerState::Cookieblock {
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

                if self.config.heuristic_enabled {
                    for h in headers {
                        if h.name.eq_ignore_ascii_case("set-cookie")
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
                                now_ms,
                            ) {
                                promoted = Some(p);
                                state = p;
                            }
                        } else if h.name.eq_ignore_ascii_case("etag") {
                            if let Some(p) = self.learner.record_etag(
                                &oh,
                                &th,
                                &h.value,
                                self.config.strict_block_learned,
                                now_ms,
                            ) {
                                promoted = Some(p);
                                state = p;
                            }
                        }
                    }
                }

                // Set-Cookie enforcement applies even with learning disabled.
                if state == TrackerState::Cookieblock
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
}
