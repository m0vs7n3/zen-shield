//! Unified `ShieldEngine` orchestrating every module in a single request pipeline.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::etld::{etld_plus_one, extract_host, is_third_party};
use crate::headers::{
    find_ua_profile, trim_referer_if_cross_origin, ua_header_mutations, HeaderMutation, UA_PROFILES,
};
use crate::heuristic::{
    header_has_high_entropy_cookie, set_cookie_has_high_entropy_id, url_has_high_entropy_query_id,
    HeuristicLearner, HeuristicSnapshot, TrackerState, TrackingSignals,
};
use crate::lan_guard::{check_dns_result, check_literal_request, LanBlockReason};
use crate::url_cleaner::clean_url;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShieldConfig {
    pub enabled: bool,
    pub heuristic_enabled: bool,
    pub lan_guard_enabled: bool,
    pub url_cleaner_enabled: bool,
    pub referer_trim_enabled: bool,
    pub gpc_enabled: bool,
    pub strict_block_learned: bool,
    #[serde(default)]
    pub ua_global: String,
    #[serde(default)]
    pub ua_per_domain: HashMap<String, String>,
    #[serde(default)]
    pub allowlist_hosts: Vec<String>,
    #[serde(default)]
    pub burn_on_close_hosts: Vec<String>,
    #[serde(default)]
    pub canvas_noise_hosts: Vec<String>,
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
            ua_global: "default".to_string(),
            ua_per_domain: HashMap::new(),
            allowlist_hosts: Vec::new(),
            burn_on_close_hosts: Vec::new(),
            canvas_noise_hosts: Vec::new(),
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
        snapshot: Option<HeuristicSnapshot>,
    },
    UpdateConfig {
        config: ShieldConfig,
    },
    ImportState {
        snapshot: HeuristicSnapshot,
    },
    ExportState,
    GetState {
        page_url: Option<String>,
        #[serde(default)]
        third_party_domains: Vec<String>,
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
        origin_url: String,
        #[serde(default)]
        is_main_frame: bool,
        #[serde(default)]
        now_ms: u64,
    },
    OnDnsResolved {
        url: String,
        origin_url: String,
        #[serde(default)]
        resolved_ips: Vec<String>,
        cname: Option<String>,
        #[serde(default)]
        now_ms: u64,
    },
    OnBeforeSendHeaders {
        url: String,
        origin_url: String,
        #[serde(default)]
        headers: Vec<HeaderKV>,
        #[serde(default)]
        now_ms: u64,
    },
    OnHeadersReceived {
        url: String,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShieldResponse {
    pub ok: bool,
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
    pub ua_profiles: Option<Vec<serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ShieldResponse {
    fn ok() -> Self {
        Self {
            ok: true,
            before_request: None,
            header_decision: None,
            cleaned_url: None,
            stats: None,
            snapshot: None,
            domain_statuses: None,
            ua_profiles: None,
            error: None,
        }
    }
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

    fn per_domain_ua_profile_id(&self, target_url: &str) -> Option<&str> {
        let host = extract_host(target_url)?;
        let etld = etld_plus_one(&host);
        self.config
            .ua_per_domain
            .get(&host)
            .or_else(|| self.config.ua_per_domain.get(&etld))
            .map(|s| s.as_str())
    }

    fn effective_ua_profile_id(&self, url: &str, origin_url: &str) -> Option<&str> {
        self.per_domain_ua_profile_id(origin_url)
            .or_else(|| self.per_domain_ua_profile_id(url))
            .or(Some(self.config.ua_global.as_str()))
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
                if let Some(snap) = snapshot {
                    self.learner.import_snapshot(snap);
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
                self.learner.import_snapshot(snapshot);
                let mut r = ShieldResponse::ok();
                r.stats = Some(self.stats_snapshot());
                r
            }
            ShieldRequest::ExportState => {
                let mut r = ShieldResponse::ok();
                r.snapshot = Some(self.learner.export_snapshot());
                r.stats = Some(self.stats_snapshot());
                r
            }
            ShieldRequest::GetState {
                page_url: _,
                third_party_domains,
            } => {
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
                let profiles = UA_PROFILES
                    .iter()
                    .map(|p| {
                        serde_json::json!({
                            "id": p.id,
                            "label": p.label,
                            "user_agent": p.user_agent,
                            "platform": p.platform,
                        })
                    })
                    .collect();
                let mut r = ShieldResponse::ok();
                r.stats = Some(self.stats_snapshot());
                r.domain_statuses = Some(statuses);
                r.ua_profiles = Some(profiles);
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
            Err(e) => ShieldResponse {
                ok: false,
                before_request: None,
                header_decision: None,
                cleaned_url: None,
                stats: None,
                snapshot: None,
                domain_statuses: None,
                ua_profiles: None,
                error: Some(e.to_string()),
            },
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

        // 1. LAN / Port-Scan literal guard (even before URL cleaning)
        if self.config.lan_guard_enabled && !is_main_frame {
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
        if let (Some(oh), Some(th)) = (extract_host(origin_url), extract_host(url)) {
            if !is_main_frame && is_third_party(&oh, &th) {
                let etld = etld_plus_one(&th);
                let state = self.learner.effective_state(&etld);
                tp_dom = Some(etld);
                tr_state = Some(state);

                if self.config.heuristic_enabled {
                    if state == TrackerState::Block {
                        self.stats.blocked_trackers += 1;
                        r.before_request = Some(BeforeRequestDecision {
                            cancel: true,
                            redirect_url: None,
                            reason: Some("heuristic_block".to_string()),
                            third_party_domain: tp_dom,
                            tracker_state: tr_state,
                        });
                        return r;
                    }
                    if url_has_high_entropy_query_id(url) {
                        let sig = TrackingSignals {
                            query_id_entropy: true,
                            ..TrackingSignals::default()
                        };
                        if let Some(promoted) = self.learner.record_tracking_signal(
                            &oh,
                            &th,
                            sig,
                            self.config.strict_block_learned,
                            now_ms,
                        ) {
                            tr_state = Some(promoted);
                        }
                    }
                }
            }
        }

        // 3. Smart URL & redirect sanitizer (main-frame navigations)
        if self.config.url_cleaner_enabled && is_main_frame {
            let cleaned = clean_url(url);
            if cleaned.changed && cleaned.cleaned_url != url {
                self.stats.urls_cleaned += 1;
                self.stats.params_stripped += cleaned.removed_params.len() as u64;
                if cleaned.unwrapped_redirect {
                    self.stats.redirects_unwrapped += 1;
                }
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

        if let Some(reason) = check_dns_result(origin_url, url, resolved_ips, cname) {
            match reason {
                LanBlockReason::DnsRebinding => self.stats.blocked_dns_rebind += 1,
                LanBlockReason::CloakedTrackerCname => {
                    self.stats.blocked_cname += 1;
                    if let (Some(oh), Some(th)) = (extract_host(origin_url), extract_host(url)) {
                        self.learner.record_tracking_signal(
                            &oh,
                            &th,
                            TrackingSignals {
                                cname_cloaked: true,
                                ..TrackingSignals::default()
                            },
                            true,
                            now_ms,
                        );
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

        // 1. Sec-GPC: 1
        if self.config.gpc_enabled {
            mutations.push(HeaderMutation {
                name: "Sec-GPC".to_string(),
                value: Some("1".to_string()),
            });
        }

        // 2. User-Agent & Client-Hints override
        if let Some(pid) = self.effective_ua_profile_id(url, origin_url) {
            if let Some(profile) = find_ua_profile(pid) {
                mutations.extend(ua_header_mutations(profile));
            }
        }

        // 3. Smart cross-origin Referer trimming
        if self.config.referer_trim_enabled {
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

        // 4. Heuristic cookie & If-None-Match (ETag) learner + cookieblock enforcement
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

                    if state == TrackerState::Cookieblock {
                        mutations.push(HeaderMutation {
                            name: "Cookie".to_string(),
                            value: None,
                        });
                        mutations.push(HeaderMutation {
                            name: "Referer".to_string(),
                            value: None,
                        });
                        stripped_cookies = true;
                        self.stats.cookieblocked += 1;
                    }
                }
                tr_state = Some(state);
            }
        }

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
        if !self.config.enabled
            || !self.config.heuristic_enabled
            || self.is_page_allowlisted(origin_url)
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
                let mut state = self.learner.effective_state(&etld);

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

                if state == TrackerState::Cookieblock {
                    mutations.push(HeaderMutation {
                        name: "Set-Cookie".to_string(),
                        value: None,
                    });
                    stripped_cookies = true;
                }
                tr_state = Some(state);
            }
        }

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
    use std::time::Instant;

    #[test]
    fn full_pipeline_and_sub_200us_microbench() {
        let mut engine = ShieldEngine::new();
        // Warm up + measure 2000 full on_before_request evaluations
        let start = Instant::now();
        for i in 0..2000 {
            let res = engine.handle(ShieldRequest::OnBeforeRequest {
                url: format!("https://example.com/post?id={i}&utm_source=x&fbclid=abc123"),
                origin_url: "https://example.com/".to_string(),
                is_main_frame: true,
                now_ms: 1_000 + i,
            });
            assert!(res.ok);
            assert!(res.before_request.unwrap().redirect_url.is_some());
        }
        let elapsed_us = start.elapsed().as_micros() as f64 / 2000.0;
        assert!(
            elapsed_us < 200.0,
            "expected < 200 us/req, got {elapsed_us:.2} us/req"
        );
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
    fn cookieblock_strips_cookies_and_referer_and_respects_ua_override() {
        let mut engine = ShieldEngine::new();
        engine.config.ua_global = "firefox-linux".to_string();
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
            .any(|m| m.name == "Sec-GPC" && m.value.as_deref() == Some("1")));
        assert!(hd.mutations.iter().any(|m| m.name == "User-Agent"));
    }
}
