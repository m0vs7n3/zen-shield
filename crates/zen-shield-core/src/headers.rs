//! Curated User-Agent profiles, `Sec-CH-UA*` cleanup, `Sec-GPC: 1`, and smart
//! cross-origin `Referer` trimming (upgraded User-Agent Switcher).

use serde::{Deserialize, Serialize};

use crate::etld::{extract_host, extract_origin, is_third_party};

#[derive(Debug, Clone, Copy, Serialize)]
pub struct UaProfile {
    pub id: &'static str,
    pub label: &'static str,
    pub user_agent: &'static str,
    pub platform: &'static str,
    pub is_chromium: bool,
}

pub const UA_PROFILES: &[UaProfile] = &[
    UaProfile {
        id: "default",
        label: "Default (Zen / Firefox)",
        user_agent: "",
        platform: "",
        is_chromium: false,
    },
    UaProfile {
        id: "firefox-linux",
        label: "Firefox (Linux x86_64)",
        user_agent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
        platform: "Linux x86_64",
        is_chromium: false,
    },
    UaProfile {
        id: "firefox-win",
        label: "Firefox (Windows 10)",
        user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0",
        platform: "Win32",
        is_chromium: false,
    },
    UaProfile {
        id: "firefox-mac",
        label: "Firefox (macOS)",
        user_agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0",
        platform: "MacIntel",
        is_chromium: false,
    },
    UaProfile {
        id: "chrome-linux",
        label: "Chrome (Linux)",
        user_agent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
        platform: "Linux x86_64",
        is_chromium: true,
    },
    UaProfile {
        id: "chrome-win",
        label: "Chrome (Windows)",
        user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
        platform: "Win32",
        is_chromium: true,
    },
    UaProfile {
        id: "safari-mac",
        label: "Safari (macOS)",
        user_agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15",
        platform: "MacIntel",
        is_chromium: false,
    },
];

pub fn find_ua_profile(id: &str) -> Option<&'static UaProfile> {
    if id.is_empty() || id == "default" {
        return None;
    }
    UA_PROFILES
        .iter()
        .find(|p| p.id == id && !p.user_agent.is_empty())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeaderMutation {
    pub name: String,
    pub value: Option<String>, // None => strip header
}

/// Trim a cross-origin `Referer` down to `scheme://host/` while preserving full
/// same-origin / First-Party-Set `Referer` so CSRF checks continue working.
pub fn trim_referer_if_cross_origin(referer: &str, target_url: &str) -> Option<String> {
    let ref_host = extract_host(referer)?;
    let target_host = extract_host(target_url)?;
    if !is_third_party(&ref_host, &target_host) {
        return None;
    }
    let origin = extract_origin(referer)?;
    let trimmed = format!("{origin}/");
    if trimmed == referer {
        None
    } else {
        Some(trimmed)
    }
}

/// Build `Sec-CH-UA*` mutations matching an overridden `UaProfile` to prevent
/// header/client-hint mismatch leaks.
pub fn ua_header_mutations(profile: &UaProfile) -> Vec<HeaderMutation> {
    let mut muts = vec![
        HeaderMutation {
            name: "User-Agent".to_string(),
            value: Some(profile.user_agent.to_string()),
        },
        HeaderMutation {
            name: "Sec-CH-UA-Mobile".to_string(),
            value: None,
        },
        HeaderMutation {
            name: "Sec-CH-UA-Platform".to_string(),
            value: None,
        },
        HeaderMutation {
            name: "Sec-CH-UA".to_string(),
            value: None,
        },
    ];
    if profile.is_chromium {
        muts.push(HeaderMutation {
            name: "Sec-CH-UA".to_string(),
            value: Some(
                r#""Chromium";v="138", "Google Chrome";v="138", "Not=A?Brand";v="24""#.to_string(),
            ),
        });
        let plat = if profile.id.contains("win") {
            r#""Windows""#
        } else {
            r#""Linux""#
        };
        muts.push(HeaderMutation {
            name: "Sec-CH-UA-Platform".to_string(),
            value: Some(plat.to_string()),
        });
        muts.push(HeaderMutation {
            name: "Sec-CH-UA-Mobile".to_string(),
            value: Some("?0".to_string()),
        });
    }
    muts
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
            ),
            None
        );
        assert_eq!(
            trim_referer_if_cross_origin(
                "https://github.com/org/repo",
                "https://raw.githubusercontent.com/org/repo/main/README.md"
            ),
            None
        );
    }
}
