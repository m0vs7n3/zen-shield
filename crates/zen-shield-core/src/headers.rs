//! `Sec-GPC: 1`, request header mutations, and cross-origin `Referer` trimming.

use serde::{Deserialize, Serialize};

use crate::etld::extract_host;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeaderMutation {
    pub name: String,
    pub value: Option<String>, // None => strip header
}

fn default_port(scheme: &str) -> u16 {
    if scheme == "https" {
        443
    } else {
        80
    }
}

/// Parse `(scheme, host, port)` with default-port normalization.
fn origin_parts(url: &str) -> Option<(String, String, u16)> {
    let trimmed = url.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, hp)| hp)
        .unwrap_or(authority);
    let host = extract_host(trimmed)?;

    let port = if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let after = &host_port[close + 1..];
        if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>().ok()?
        } else if after.is_empty() {
            default_port(&scheme)
        } else {
            return None;
        }
    } else if let Some((_, p)) = host_port.rsplit_once(':') {
        p.parse::<u16>().ok()?
    } else {
        default_port(&scheme)
    };

    Some((scheme, host, port))
}

/// Trim a cross-origin `Referer` down to its origin (`scheme://host[:port]/`).
/// Same-origin requests (including default-port equivalents) stay untouched.
pub fn trim_referer_if_cross_origin(referer: &str, target_url: &str) -> Option<String> {
    let (ref_scheme, ref_host, ref_port) = origin_parts(referer)?;
    let (target_scheme, target_host, target_port) = origin_parts(target_url)?;
    if ref_scheme == target_scheme && ref_host == target_host && ref_port == target_port {
        return None;
    }

    let host_display = if ref_host.contains(':') {
        format!("[{ref_host}]")
    } else {
        ref_host
    };
    let mut origin = format!("{ref_scheme}://{host_display}");
    if ref_port != default_port(&ref_scheme) {
        origin.push_str(&format!(":{ref_port}"));
    }
    let trimmed = format!("{origin}/");
    if trimmed == referer {
        None
    } else {
        Some(trimmed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trims_cross_origin_referer_but_keeps_same_origin() {
        assert_eq!(
            trim_referer_if_cross_origin(
                "https://docs.example.com/private/token?x=1",
                "https://tracker.other.net/pixel.gif"
            )
            .as_deref(),
            Some("https://docs.example.com/")
        );
        assert_eq!(
            trim_referer_if_cross_origin(
                "https://app.example.com/checkout",
                "https://api.example.com/submit"
            )
            .as_deref(),
            Some("https://app.example.com/")
        );
        assert_eq!(
            trim_referer_if_cross_origin(
                "https://github.com/org/repo",
                "https://raw.githubusercontent.com/org/repo/main/README.md"
            )
            .as_deref(),
            Some("https://github.com/")
        );
        assert_eq!(
            trim_referer_if_cross_origin(
                "https://app.example.com/a/b?x=1",
                "https://app.example.com/other"
            ),
            None
        );
        assert_eq!(
            trim_referer_if_cross_origin(
                "https://app.example.com:443/a",
                "https://app.example.com/b"
            ),
            None
        );
    }

    #[test]
    fn detects_scheme_and_port_origin_differences() {
        assert_eq!(
            trim_referer_if_cross_origin("http://example.com/a", "https://example.com/b")
                .as_deref(),
            Some("http://example.com/")
        );
        assert_eq!(
            trim_referer_if_cross_origin("https://example.com:8443/a", "https://example.com/b")
                .as_deref(),
            Some("https://example.com:8443/")
        );
        assert_eq!(
            trim_referer_if_cross_origin("https://[::1]:8443/a", "https://[::1]/b").as_deref(),
            Some("https://[::1]:8443/")
        );
    }
}
