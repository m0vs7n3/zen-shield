//! Smart URL tracking-parameter sanitizer & redirect unwrapper (upgraded ClearURLs).
//!
//! Pure string parsing (zero `regex` crate) with strict OAuth / SSO / payment /
//! webhook bypass guards so logins, checkouts, and signed URLs never break.

use serde::{Deserialize, Serialize};

use crate::etld::{etld_plus_one, extract_host};

/// Path segments that indicate auth, SSO, payment, or webhook flows.
/// Matched as whole segments so e.g. `/posts/authorized-dealers` is not bypassed.
const BYPASS_PATH_SEGMENTS: &[&str] = &[
    "oauth",
    "oauth2",
    "authorize",
    "callback",
    "sso",
    "saml",
    "oidc",
    "checkout",
    "payment",
    "stripe",
    "paypal",
    "webhook",
    "login",
    "signin-oidc",
];

/// Consecutive path-segment pairs that indicate protected flows.
const BYPASS_PATH_PAIRS: &[(&str, &str)] = &[("connect", "token")];

/// Query parameter keys that indicate signed URLs, OAuth, SSO, or CSRF-bound flows.
const BYPASS_QUERY_KEYS: &[&str] = &[
    "code",
    "state",
    "id_token",
    "access_token",
    "refresh_token",
    "samlrequest",
    "samlresponse",
    "oauth_token",
    "oauth_verifier",
    "signature",
    "sig",
    "x-amz-signature",
    "x-amz-credential",
    "x-goog-signature",
    "stripe_signature",
    "payment_intent",
    "payment_intent_client_secret",
    "client_secret",
];

/// Universal tracking query parameters safe to strip on non-auth URLs.
const UNIVERSAL_TRACKING_PARAMS: &[&str] = &[
    "fbclid",
    "gclid",
    "gclsrc",
    "gbraid",
    "wbraid",
    "dclid",
    "msclkid",
    "mc_cid",
    "mc_eid",
    "igshid",
    "igsh",
    "yclid",
    "ysclid",
    "_hsenc",
    "_hsmi",
    "hsctatracking",
    "mkt_tok",
    "twclid",
    "ttclid",
    "li_fat_id",
    "vero_id",
    "wickedid",
    "rb_clickid",
    "s_cid",
    "icid",
    "spm",
    "scm",
    "oly_anon_id",
    "oly_enc_id",
    "vero_conv",
    "nr_email_referer",
    "guccounter",
    "guce_referrer",
    "guce_referrer_sig",
    "_openstat",
    "ck_subscriber_id",
    "elqtrackid",
    "elqtrack",
    "sc_src",
    "sc_lid",
    "sc_uid",
    "sc_llid",
    "sc_eh",
    "epik",
    "qclid",
    "tblci",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanResult {
    pub cleaned_url: String,
    pub changed: bool,
    pub removed_params: Vec<String>,
    pub unwrapped_redirect: bool,
    pub bypassed: bool,
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn path_has_bypass_segment(path: &str) -> bool {
    let path_lower = path.to_ascii_lowercase();
    let segments: Vec<&str> = path_lower
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments
        .iter()
        .any(|segment| BYPASS_PATH_SEGMENTS.contains(segment))
    {
        return true;
    }
    segments.windows(2).any(|window| {
        BYPASS_PATH_PAIRS
            .iter()
            .any(|(first, second)| window[0] == *first && window[1] == *second)
    })
}

fn should_bypass(path: &str, query: &str) -> bool {
    if path_has_bypass_segment(path) {
        return true;
    }
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let key = pair.split('=').next().unwrap_or("").to_ascii_lowercase();
        if BYPASS_QUERY_KEYS.contains(&key.as_str()) {
            return true;
        }
    }
    false
}

fn try_unwrap_redirect(host: &str, path: &str, query: &str) -> Option<String> {
    let h = host.to_ascii_lowercase();
    let p = path.to_ascii_lowercase();

    let google_host = || {
        let etld = etld_plus_one(&h);
        etld == "google.com" || etld.starts_with("google.")
    };

    let target_keys: &[&str] = if google_host() && p == "/url" {
        &["q", "url"]
    } else if (h == "l.facebook.com" || h == "lm.facebook.com" || h == "l.instagram.com")
        && p == "/l.php"
    {
        &["u"]
    } else if h == "out.reddit.com" || host_matches_domain(&h, "safelinks.protection.outlook.com") {
        &["url"]
    } else if h == "www.youtube.com" && p == "/redirect" {
        &["q"]
    } else {
        return None;
    };

    for pair in query.split('&') {
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        let kl = k.to_ascii_lowercase();
        if target_keys.contains(&kl.as_str()) {
            let decoded = percent_decode(v);
            if has_http_scheme(&decoded) {
                return Some(decoded);
            }
        }
    }
    None
}

/// True when `host` equals `domain` or is a subdomain of it (label boundary).
fn host_matches_domain(host: &str, domain: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    let d = domain
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if h.is_empty() || d.is_empty() {
        return false;
    }
    h == d || h.ends_with(&format!(".{d}"))
}

/// Match any Amazon country/regional storefront (e.g. `amazon.com`,
/// `amazon.co.uk`, `smile.amazon.de`) without matching `notamazon.com`.
fn is_amazon_host(host: &str) -> bool {
    let etld = etld_plus_one(host);
    etld == "amazon.com" || etld.starts_with("amazon.")
}

fn is_tracking_param(host: &str, key_lower: &str) -> bool {
    if key_lower.starts_with("utm_") || UNIVERSAL_TRACKING_PARAMS.contains(&key_lower) {
        return true;
    }
    // Site-specific rules
    if is_amazon_host(host)
        && (matches!(
            key_lower,
            "ref"
                | "ref_"
                | "qid"
                | "sr"
                | "crid"
                | "sprefix"
                | "tag"
                | "linkcode"
                | "linkid"
                | "camp"
                | "creative"
                | "creativeasin"
                | "dib"
                | "dib_tag"
        ) || key_lower.starts_with("pd_rd_")
            || key_lower.starts_with("pf_rd_"))
    {
        return true;
    }
    if (host_matches_domain(host, "youtube.com") || host_matches_domain(host, "youtu.be"))
        && matches!(key_lower, "si" | "pp" | "feature")
    {
        return true;
    }
    if (host_matches_domain(host, "twitter.com") || host_matches_domain(host, "x.com"))
        && matches!(key_lower, "s" | "t" | "ref_src" | "ref_url")
    {
        return true;
    }
    if host_matches_domain(host, "reddit.com")
        && matches!(key_lower, "share_id" | "rdt" | "ref" | "ref_source")
    {
        return true;
    }
    if host_matches_domain(host, "substack.com") && matches!(key_lower, "r" | "triedredirect") {
        return true;
    }
    if host_matches_domain(host, "spotify.com") && matches!(key_lower, "si" | "nd") {
        return true;
    }
    false
}

fn strip_amazon_ref_path(host: &str, path: &str) -> (String, bool) {
    if !is_amazon_host(host) {
        return (path.to_string(), false);
    }
    if let Some(idx) = path.find("/ref=") {
        let stripped = &path[..idx];
        return (
            if stripped.is_empty() {
                "/".to_string()
            } else {
                stripped.to_string()
            },
            true,
        );
    }
    (path.to_string(), false)
}

fn has_http_scheme(url: &str) -> bool {
    url.split_once("://").is_some_and(|(scheme, _)| {
        scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
    })
}

/// Clean tracking query parameters and unwrap safe redirectors from `raw_url`.
pub fn clean_url(raw_url: &str) -> CleanResult {
    clean_url_with_options(raw_url, true, true)
}

/// Clean `raw_url` with independent controls for tracking-parameter stripping
/// and redirector unwrapping.
///
/// - When `unwrap_redirects` is false, redirector URLs are left untouched
///   (including their own query parameters).
/// - When `strip_params` is false, only redirect unwrapping runs; the target
///   URL's query parameters are preserved.
pub fn clean_url_with_options(
    raw_url: &str,
    strip_params: bool,
    unwrap_redirects: bool,
) -> CleanResult {
    clean_url_depth(raw_url, 0, strip_params, unwrap_redirects)
}

fn clean_url_depth(
    raw_url: &str,
    depth: usize,
    strip_params: bool,
    unwrap_redirects: bool,
) -> CleanResult {
    let unchanged = |bypassed: bool| CleanResult {
        cleaned_url: raw_url.to_string(),
        changed: false,
        removed_params: Vec::new(),
        unwrapped_redirect: false,
        bypassed,
    };

    if depth > 3 || !has_http_scheme(raw_url) {
        return unchanged(false);
    }

    let Some(host) = extract_host(raw_url) else {
        return unchanged(false);
    };

    let (without_hash, hash) = match raw_url.split_once('#') {
        Some((before, h)) => (before, Some(h)),
        None => (raw_url, None),
    };
    let (base, query) = match without_hash.split_once('?') {
        Some((b, q)) => (b, q),
        None => (without_hash, ""),
    };

    let scheme_end = base.find("://").map(|i| i + 3).unwrap_or(0);
    let path_start = base[scheme_end..]
        .find('/')
        .map(|i| scheme_end + i)
        .unwrap_or(base.len());
    let origin_part = &base[..path_start];
    let path_part = &base[path_start..];

    if should_bypass(path_part, query) {
        return unchanged(true);
    }

    // Redirect unwrapping first
    if !query.is_empty() {
        if let Some(target) = try_unwrap_redirect(&host, path_part, query) {
            if !unwrap_redirects {
                // Leave the redirector URL (and its parameters) untouched.
                return unchanged(false);
            }
            let mut inner = clean_url_depth(&target, depth + 1, strip_params, unwrap_redirects);
            inner.changed = true;
            inner.unwrapped_redirect = true;
            return inner;
        }
    }

    if !strip_params {
        return unchanged(false);
    }

    let (clean_path, ref_path_removed) = strip_amazon_ref_path(&host, path_part);
    let mut removed_params = Vec::new();
    let mut kept_pairs = Vec::new();

    if ref_path_removed {
        removed_params.push("path:/ref=".to_string());
    }

    if !query.is_empty() {
        for pair in query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let key = pair.split('=').next().unwrap_or("");
            let key_lower = key.to_ascii_lowercase();
            if is_tracking_param(&host, &key_lower) {
                removed_params.push(key.to_string());
            } else {
                kept_pairs.push(pair);
            }
        }
    }

    if !ref_path_removed && removed_params.is_empty() {
        return unchanged(false);
    }

    let mut out = format!("{origin_part}{clean_path}");
    if !kept_pairs.is_empty() {
        out.push('?');
        out.push_str(&kept_pairs.join("&"));
    }
    if let Some(h) = hash {
        out.push('#');
        out.push_str(h);
    }

    CleanResult {
        cleaned_url: out,
        changed: true,
        removed_params,
        unwrapped_redirect: false,
        bypassed: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_universal_and_site_tracking_params() {
        let r = clean_url("https://example.com/article?utm_source=x&fbclid=abc&keep=1#sec");
        assert!(r.changed);
        assert_eq!(r.cleaned_url, "https://example.com/article?keep=1#sec");
        assert_eq!(r.removed_params, vec!["utm_source", "fbclid"]);

        let amz = clean_url("https://www.amazon.com/dp/B001/ref=sr_1_1?qid=123&pd_rd_w=x&k=ssd");
        assert_eq!(amz.cleaned_url, "https://www.amazon.com/dp/B001?k=ssd");

        let yt = clean_url("https://youtu.be/dQw4w9WgXcQ?si=secret123&t=42");
        assert_eq!(yt.cleaned_url, "https://youtu.be/dQw4w9WgXcQ?t=42");
    }

    #[test]
    fn site_rules_match_exact_or_subdomain_only() {
        // Netflix / Dropbox use `s` and `t` parameters themselves; the Twitter /
        // X rule must not match them via a raw `ends_with("x.com")`.
        let netflix = clean_url("https://www.netflix.com/watch/123?s=track&t=42&keep=1");
        assert!(!netflix.changed);
        assert_eq!(
            netflix.cleaned_url,
            "https://www.netflix.com/watch/123?s=track&t=42&keep=1"
        );
        let dropbox = clean_url("https://www.dropbox.com/s/abc/file?t=123&s=456");
        assert!(!dropbox.changed);
        assert_eq!(
            dropbox.cleaned_url,
            "https://www.dropbox.com/s/abc/file?t=123&s=456"
        );

        let amazon = clean_url("https://www.amazon.com/dp/B001/ref=sr_1_1?tag=aff-20&qid=9&keep=1");
        assert!(amazon.changed);
        assert_eq!(amazon.cleaned_url, "https://www.amazon.com/dp/B001?keep=1");

        let notamazon =
            clean_url("https://notamazon.com/dp/B001/ref=sr_1_1?tag=aff-20&qid=9&keep=1");
        assert!(!notamazon.changed);
        assert_eq!(
            notamazon.cleaned_url,
            "https://notamazon.com/dp/B001/ref=sr_1_1?tag=aff-20&qid=9&keep=1"
        );

        // Exact / subdomain Twitter & X rules still work.
        let x = clean_url("https://x.com/user/status/1?s=20&t=abc&keep=1");
        assert_eq!(x.cleaned_url, "https://x.com/user/status/1?keep=1");
        let tw = clean_url("https://mobile.twitter.com/user/status/1?s=20&keep=1");
        assert_eq!(
            tw.cleaned_url,
            "https://mobile.twitter.com/user/status/1?keep=1"
        );
    }

    #[test]
    fn keeps_amazon_variant_params_and_filters_spotify_subdomains() {
        let amz = clean_url("https://www.amazon.com/dp/B001?th=1&psc=1");
        assert!(!amz.changed);
        assert_eq!(amz.cleaned_url, "https://www.amazon.com/dp/B001?th=1&psc=1");

        for host in ["spotify.com", "www.spotify.com", "open.spotify.com"] {
            let url = format!("https://{host}/track/abc?si=secret&nd=1&keep=2");
            let r = clean_url(&url);
            assert!(r.changed, "expected spotify rule for {host}");
            assert_eq!(r.cleaned_url, format!("https://{host}/track/abc?keep=2"));
        }
    }

    #[test]
    fn oauth_bypass_matches_whole_path_segments() {
        let dealers = "https://shop.example/posts/authorized-dealers?utm_source=x&keep=1";
        let r = clean_url(dealers);
        assert!(!r.bypassed);
        assert!(r.changed);
        assert_eq!(
            r.cleaned_url,
            "https://shop.example/posts/authorized-dealers?keep=1"
        );

        for path in [
            "/authorize",
            "/oauth/token",
            "/oauth2/authorize",
            "/login",
            "/connect/token",
            "/signin-oidc/callback",
        ] {
            let url = format!("https://auth.example{path}?utm_source=keep");
            let r = clean_url(&url);
            assert!(r.bypassed, "expected oauth bypass for {path}");
            assert!(!r.changed);
        }
    }

    #[test]
    fn bypasses_oauth_sso_and_signed_urls() {
        let oauth = "https://app.example.com/oauth/callback?code=abc&state=xyz&utm_source=keep";
        let r = clean_url(oauth);
        assert!(!r.changed);
        assert!(r.bypassed);
        assert_eq!(r.cleaned_url, oauth);

        let s3 = "https://bucket.example.com/file.zip?X-Amz-Signature=deadbeef&utm_source=keep";
        assert!(!clean_url(s3).changed);
    }

    #[test]
    fn clean_url_with_options_controls_strip_and_unwrap_independently() {
        let plain = "https://example.com/article?utm_source=x&fbclid=y&keep=1";

        let both = clean_url_with_options(plain, true, true);
        assert!(both.changed);
        assert_eq!(both.cleaned_url, "https://example.com/article?keep=1");
        assert_eq!(both.removed_params, vec!["utm_source", "fbclid"]);

        let strip_only = clean_url_with_options(plain, true, false);
        assert!(strip_only.changed);
        assert_eq!(strip_only.cleaned_url, "https://example.com/article?keep=1");
        assert_eq!(strip_only.removed_params, vec!["utm_source", "fbclid"]);

        let none = clean_url_with_options(plain, false, false);
        assert!(!none.changed);
        assert_eq!(none.cleaned_url, plain);
        assert!(none.removed_params.is_empty());

        let unwrap_only_non_redirector = clean_url_with_options(plain, false, true);
        assert!(!unwrap_only_non_redirector.changed);
        assert_eq!(unwrap_only_non_redirector.cleaned_url, plain);
        assert!(unwrap_only_non_redirector.removed_params.is_empty());
    }

    #[test]
    fn redirector_strip_and_unwrap_combinations() {
        let redirector =
            "https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.com%2Fpost%3Futm_campaign%3D1%26id%3D9&h=ATP";

        let both = clean_url_with_options(redirector, true, true);
        assert!(both.changed);
        assert!(both.unwrapped_redirect);
        assert_eq!(both.cleaned_url, "https://example.com/post?id=9");
        assert_eq!(both.removed_params, vec!["utm_campaign"]);

        // Unwrapping disabled: leave the redirector URL and its params untouched,
        // even when parameter stripping is enabled.
        let no_unwrap = clean_url_with_options(redirector, true, false);
        assert!(!no_unwrap.changed);
        assert!(!no_unwrap.unwrapped_redirect);
        assert_eq!(no_unwrap.cleaned_url, redirector);
        assert!(no_unwrap.removed_params.is_empty());

        // Stripping disabled: unwrap only, preserving target query params.
        let no_strip = clean_url_with_options(redirector, false, true);
        assert!(no_strip.changed);
        assert!(no_strip.unwrapped_redirect);
        assert_eq!(
            no_strip.cleaned_url,
            "https://example.com/post?utm_campaign=1&id=9"
        );
        assert!(no_strip.removed_params.is_empty());

        let neither = clean_url_with_options(redirector, false, false);
        assert!(!neither.changed);
        assert!(!neither.unwrapped_redirect);
        assert_eq!(neither.cleaned_url, redirector);
    }

    #[test]
    fn unwraps_redirectors_and_cleans_target() {
        let fb = "https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.com%2Fpost%3Futm_campaign%3D1%26id%3D9&h=ATP";
        let r = clean_url(fb);
        assert!(r.unwrapped_redirect);
        assert_eq!(r.cleaned_url, "https://example.com/post?id=9");

        // Refuse non-http(s) javascript: redirects
        let evil = "https://www.google.com/url?q=javascript%3Aalert(1)";
        assert!(!clean_url(evil).unwrapped_redirect);
    }
}
