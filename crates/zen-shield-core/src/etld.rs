//! Compact host extraction, eTLD+1 computation, and curated First-Party Sets.

use std::net::IpAddr;

/// Common two-label public suffixes and shared hosting platforms.
const MULTI_LABEL_SUFFIXES: &[&str] = &[
    "co.uk",
    "org.uk",
    "gov.uk",
    "ac.uk",
    "net.uk",
    "com.au",
    "net.au",
    "org.au",
    "edu.au",
    "gov.au",
    "co.jp",
    "ne.jp",
    "or.jp",
    "ac.jp",
    "go.jp",
    "co.nz",
    "org.nz",
    "net.nz",
    "co.in",
    "net.in",
    "org.in",
    "gov.in",
    "ac.in",
    "com.br",
    "net.br",
    "org.br",
    "gov.br",
    "com.mx",
    "com.cn",
    "net.cn",
    "org.cn",
    "com.tw",
    "org.tw",
    "com.hk",
    "com.sg",
    "co.kr",
    "co.za",
    "com.tr",
    "com.ar",
    "com.pl",
    "com.ua",
    "co.il",
    "co.id",
    "com.pk",
    "github.io",
    "gitlab.io",
    "pages.dev",
    "vercel.app",
    "netlify.app",
    "workers.dev",
    "web.app",
    "firebaseapp.com",
    "cloudfront.net",
    "amazonaws.com",
    "azurewebsites.net",
    "blogspot.com",
    "wordpress.com",
    "herokuapp.com",
];

/// Curated First-Party Sets: domains in the same slice belong to the same entity
/// and must never be treated as cross-site trackers against one another.
const FIRST_PARTY_SETS: &[&[&str]] = &[
    &[
        "google.com",
        "youtube.com",
        "youtu.be",
        "ytimg.com",
        "ggpht.com",
        "gstatic.com",
        "googleapis.com",
        "googleusercontent.com",
        "googlevideo.com",
        "withgoogle.com",
    ],
    &[
        "github.com",
        "githubusercontent.com",
        "githubassets.com",
        "github.io",
        "ghcr.io",
    ],
    &[
        "reddit.com",
        "redd.it",
        "redditstatic.com",
        "redditmedia.com",
        "redditinc.com",
    ],
    &[
        "wikimedia.org",
        "wikipedia.org",
        "wiktionary.org",
        "wikidata.org",
        "wikimediafoundation.org",
    ],
    &[
        "mozilla.org",
        "mozilla.com",
        "mozilla.net",
        "firefox.com",
        "addons.mozilla.org",
        "mdn.io",
    ],
    &[
        "amazon.com",
        "media-amazon.com",
        "ssl-images-amazon.com",
        "images-amazon.com",
        "aws.amazon.com",
        "primevideo.com",
    ],
    &[
        "microsoft.com",
        "live.com",
        "office.com",
        "office.net",
        "outlook.com",
        "microsoftonline.com",
        "msauth.net",
        "msftauth.net",
        "windows.net",
        "azure.com",
        "bing.com",
    ],
    &[
        "apple.com",
        "icloud.com",
        "mzstatic.com",
        "cdn-apple.com",
        "aaplimg.com",
    ],
    &[
        "facebook.com",
        "fbcdn.net",
        "fbsbx.com",
        "instagram.com",
        "cdninstagram.com",
        "whatsapp.com",
        "whatsapp.net",
        "threads.net",
        "meta.com",
    ],
    &[
        "discord.com",
        "discordapp.com",
        "discordapp.net",
        "discord.gg",
        "discord.media",
    ],
    &["twitch.tv", "ttvnw.net", "jtvnw.net", "twitchcdn.net"],
    &["spotify.com", "scdn.co", "spotifycdn.com", "spoti.fi"],
    &["cloudflare.com", "cloudflareinsights.com", "cf-ipfs.com"],
    &["stripe.com", "stripecdn.com", "stripe.network"],
    &["proton.me", "protonmail.com", "protonvpn.com", "pm.me"],
    &["twitter.com", "x.com", "twimg.com", "t.co"],
];

/// Extract the lowercase host (without port or IPv6 brackets) from a URL.
pub fn extract_host(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let after_scheme = trimmed.split_once("://").map(|(_, rest)| rest)?;
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if authority.is_empty() {
        return None;
    }
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, hp)| hp)
        .unwrap_or(authority);

    if let Some(rest) = host_port.strip_prefix('[') {
        let ipv6 = rest.split(']').next()?;
        if ipv6.is_empty() {
            return None;
        }
        return Some(ipv6.to_ascii_lowercase());
    }

    let host = host_port.split(':').next()?;
    let host = host.trim_end_matches('.');
    if host.is_empty() {
        return None;
    }
    Some(host.to_ascii_lowercase())
}

/// Extract `scheme://authority` origin prefix (no trailing slash).
pub fn extract_origin(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() {
        return None;
    }
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, hp)| hp)
        .unwrap_or(authority);
    Some(format!("{scheme_lower}://{host_port}"))
}

/// Compute a compact eTLD+1 for `host` (normalizes trailing dots and case).
pub fn etld_plus_one(host: &str) -> String {
    let clean = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if clean.is_empty() {
        return String::new();
    }
    if clean == "localhost" || clean.ends_with(".localhost") {
        return "localhost".to_string();
    }
    if clean.parse::<IpAddr>().is_ok() {
        return clean;
    }

    let labels: Vec<&str> = clean.split('.').filter(|l| !l.is_empty()).collect();
    if labels.len() <= 2 {
        return labels.join(".");
    }

    let last_two = format!("{}.{}", labels[labels.len() - 2], labels[labels.len() - 1]);
    if MULTI_LABEL_SUFFIXES.contains(&last_two.as_str()) {
        labels[labels.len() - 3..].join(".")
    } else {
        last_two
    }
}

/// Return true if two eTLD+1 domains belong to the same curated First-Party Set.
pub fn are_same_first_party_set(etld_a: &str, etld_b: &str) -> bool {
    let a = etld_a.trim().to_ascii_lowercase();
    let b = etld_b.trim().to_ascii_lowercase();
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return true;
    }
    FIRST_PARTY_SETS
        .iter()
        .any(|set| set.contains(&a.as_str()) && set.contains(&b.as_str()))
}

/// Return true if `target_host` is third-party relative to `first_party_host`.
pub fn is_third_party(first_party_host: &str, target_host: &str) -> bool {
    let fp = etld_plus_one(first_party_host);
    let tp = etld_plus_one(target_host);
    if fp.is_empty() || tp.is_empty() {
        return false;
    }
    !are_same_first_party_set(&fp, &tp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_hosts_including_ipv6_and_userinfo() {
        assert_eq!(
            extract_host("https://user:pass@Sub.Example.COM:8443/path?q=1").as_deref(),
            Some("sub.example.com")
        );
        assert_eq!(
            extract_host("http://[::1]:8080/test").as_deref(),
            Some("::1")
        );
        assert_eq!(
            extract_host("https://example.com./foo").as_deref(),
            Some("example.com")
        );
        assert_eq!(extract_host("about:blank"), None);
    }

    #[test]
    fn computes_etld_plus_one() {
        assert_eq!(etld_plus_one("a.b.example.com"), "example.com");
        assert_eq!(etld_plus_one("www.bbc.co.uk"), "bbc.co.uk");
        assert_eq!(etld_plus_one("my-app.github.io"), "my-app.github.io");
        assert_eq!(etld_plus_one("127.0.0.1"), "127.0.0.1");
        assert_eq!(etld_plus_one("::1"), "::1");
        assert_eq!(etld_plus_one("dev.localhost"), "localhost");
    }

    #[test]
    fn recognizes_first_party_sets() {
        assert!(!is_third_party("www.youtube.com", "s.ytimg.com"));
        assert!(!is_third_party("github.com", "raw.githubusercontent.com"));
        assert!(!is_third_party("www.reddit.com", "styles.redditmedia.com"));
        assert!(is_third_party("news.example.com", "tracker.evil.com"));
    }
}
