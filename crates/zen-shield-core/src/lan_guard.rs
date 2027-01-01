//! LAN, port-scan, DNS-rebinding, and CNAME-cloaking guard (upgraded Port Authority).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use serde::{Deserialize, Serialize};

use crate::etld::{etld_plus_one, extract_host, is_third_party};

/// Known hidden telemetry / fingerprinting CNAME targets blocked cross-site.
///
/// This is a curated static suffix list only: novel/unknown CNAME cloaking
/// targets are neither guessed nor blocked. When `heuristic_learn_cname` is
/// enabled, detections from this list promote the tracker eTLD+1 through the
/// normal heuristic learner (documented limitation of v1.0).
const BLOCKED_CNAME_SUFFIXES: &[&str] = &[
    "online-metrix.net", // LexisNexis ThreatMetrix
    "omtrdc.net",        // Adobe Analytics
    "2o7.net",           // Adobe Omniture legacy
    "adobedc.net",       // Adobe Experience Edge
    "eulerian.net",      // Eulerian analytics CNAME cloaking
    "at-o.net",          // AT Internet / Piano cloaking
    "pardot.com",        // Salesforce Pardot
    "dnsdelegation.io",  // Criteo / adtech CNAME cloaking
    "wt-eu02.net",       // Webtrekk / Mapp cloaking
    "keywee.co",
    "affex.org",
    "bkrtx.com",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LanBlockReason {
    PrivateLiteral,
    DnsRebinding,
    CloakedTrackerCname,
}

/// Return true if an IPv4 address is special-use / non-public:
/// `0.0.0.0/8`, `10/8`, `100.64/10` (CGNAT), `127/8`, `169.254/16`,
/// `172.16/12`, `192.168/16`, `198.18/15`, `224/4`, or `240/4`.
pub fn is_private_or_loopback_v4(ip: Ipv4Addr) -> bool {
    let oct = ip.octets();
    oct[0] == 0
        || oct[0] == 10
        || oct[0] == 127
        || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64)
        || (oct[0] == 169 && oct[1] == 254)
        || (oct[0] == 172 && (oct[1] & 0xf0) == 16)
        || (oct[0] == 192 && oct[1] == 168)
        || (oct[0] == 198 && (oct[1] & 0xfe) == 18)
        || (oct[0] & 0xf0) == 224
        || (oct[0] & 0xf0) == 240
}

/// Return true if an IPv6 address is loopback (`::1`), unspecified (`::`),
/// unique local (`fc00::/7`), link-local (`fe80::/10`), site-local
/// (`fec0::/10`), multicast (`ff00::/8`), or an IPv4-mapped/compatible
/// private/loopback IPv4 address (`::ffff:127.0.0.1`, etc.).
pub fn is_private_or_loopback_v6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() {
        return true;
    }
    let seg = ip.segments();
    // Unique local fc00::/7
    if (seg[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // Link-local fe80::/10
    if (seg[0] & 0xffc0) == 0xfe80 {
        return true;
    }
    // Deprecated site-local fec0::/10
    if (seg[0] & 0xffc0) == 0xfec0 {
        return true;
    }
    // Multicast ff00::/8
    if (seg[0] & 0xff00) == 0xff00 {
        return true;
    }
    // IPv4-mapped ::ffff:a.b.c.d
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_private_or_loopback_v4(v4);
    }
    let embed = |hi: u16, lo: u16| {
        is_private_or_loopback_v4(Ipv4Addr::new(
            (hi >> 8) as u8,
            (hi & 0xff) as u8,
            (lo >> 8) as u8,
            (lo & 0xff) as u8,
        ))
    };
    // NAT64 well-known prefix 64:ff9b::/96 -> embedded IPv4 in last 32 bits.
    if seg[..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
        return embed(seg[6], seg[7]);
    }
    // 6to4 2002::/16 -> embedded IPv4 in bits 16..48 (segments 1 and 2).
    if seg[0] == 0x2002 {
        return embed(seg[1], seg[2]);
    }
    // IPv4-compatible ::a.b.c.d (non-zero, non-loopback)
    if seg[..6] == [0, 0, 0, 0, 0, 0] && (seg[6] != 0 || seg[7] != 0) {
        return embed(seg[6], seg[7]);
    }
    false
}

/// Return true if `ip` belongs to a loopback, private, or link-local range.
pub fn is_private_or_loopback_ip(ip: &str) -> bool {
    let trimmed = ip
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if let Ok(parsed) = trimmed.parse::<IpAddr>() {
        return match parsed {
            IpAddr::V4(v4) => is_private_or_loopback_v4(v4),
            IpAddr::V6(v6) => is_private_or_loopback_v6(v6),
        };
    }
    parse_obfuscated_ipv4(trimmed).is_some_and(is_private_or_loopback_v4)
}

/// Parse one inet_aton part: decimal, `0x`/`0X` hex, or leading-zero octal.
fn parse_ipv4_part(part: &str) -> Option<u32> {
    if part.is_empty() {
        return None;
    }
    if let Some(hex) = part.strip_prefix("0x").or_else(|| part.strip_prefix("0X")) {
        if hex.is_empty() || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        u32::from_str_radix(hex, 16).ok()
    } else if part.len() > 1 && part.starts_with('0') {
        if !part.chars().all(|c| ('0'..='7').contains(&c)) {
            return None;
        }
        u32::from_str_radix(part, 8).ok()
    } else if part.chars().all(|c| c.is_ascii_digit()) {
        part.parse::<u32>().ok()
    } else {
        None
    }
}

/// Detect obfuscated inet_aton IPv4 forms with 1-4 dot-separated decimal,
/// octal, or hex parts (e.g. `2130706433`, `0x7f000001`, `127.1`,
/// `0177.0.0.1`, `017700000001`).
fn parse_obfuscated_ipv4(host: &str) -> Option<Ipv4Addr> {
    let host = host.trim_end_matches('.');
    if host.is_empty() {
        return None;
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() > 4 || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let mut vals = Vec::with_capacity(parts.len());
    for part in parts {
        vals.push(parse_ipv4_part(part)?);
    }
    let addr = match vals.len() {
        1 => vals[0],
        2 => {
            if vals[0] > 0xff || vals[1] > 0x00ff_ffff {
                return None;
            }
            (vals[0] << 24) | vals[1]
        }
        3 => {
            if vals[0] > 0xff || vals[1] > 0xff || vals[2] > 0xffff {
                return None;
            }
            (vals[0] << 24) | (vals[1] << 16) | vals[2]
        }
        4 => {
            if vals.iter().any(|&v| v > 0xff) {
                return None;
            }
            (vals[0] << 24) | (vals[1] << 16) | (vals[2] << 8) | vals[3]
        }
        _ => return None,
    };
    Some(Ipv4Addr::from(addr))
}

/// Return true if `host` is a literal private/loopback IP, obfuscated IP, or `localhost`.
pub fn is_private_or_loopback_host(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if clean.is_empty() {
        return false;
    }
    if clean == "localhost" || clean.ends_with(".localhost") || clean == "localhost.localdomain" {
        return true;
    }
    is_private_or_loopback_ip(&clean)
}

/// Return true if `cname` resolves to a known hidden telemetry/fingerprinting tracker.
pub fn is_blocked_cname_target(first_party_host: &str, cname: &str) -> bool {
    let clean = cname.trim().trim_end_matches('.').to_ascii_lowercase();
    if clean.is_empty() {
        return false;
    }
    let matched = BLOCKED_CNAME_SUFFIXES
        .iter()
        .any(|suf| clean == *suf || clean.ends_with(&format!(".{suf}")));
    if !matched {
        return false;
    }
    // Never self-block if the user is actually visiting the vendor's own site
    etld_plus_one(first_party_host) != etld_plus_one(&clean)
}

/// Synchronous check for literal private/loopback targets from a third-party/public origin.
///
/// Same-origin requests and requests originating from a private/localhost page are allowed
/// so local web development continues working seamlessly.
pub fn check_literal_request(origin_url: &str, target_url: &str) -> Option<LanBlockReason> {
    let target_host = extract_host(target_url)?;
    if !is_private_or_loopback_host(&target_host) {
        return None;
    }
    let origin_host = extract_host(origin_url)?;
    if origin_host == target_host || is_private_or_loopback_host(&origin_host) {
        return None;
    }
    Some(LanBlockReason::PrivateLiteral)
}

/// DNS-rebinding check only: a public page resolving a public domain to a
/// private/loopback IP.
pub fn check_dns_rebinding(
    origin_url: &str,
    target_url: &str,
    resolved_ips: &[String],
) -> Option<LanBlockReason> {
    let origin_host = extract_host(origin_url)?;
    let target_host = extract_host(target_url)?;
    if !is_private_or_loopback_host(&origin_host)
        && !is_private_or_loopback_host(&target_host)
        && resolved_ips.iter().any(|ip| is_private_or_loopback_ip(ip))
    {
        return Some(LanBlockReason::DnsRebinding);
    }
    None
}

/// Known cloaked tracker CNAME check only (third-party or cloaked subdomains).
pub fn check_cname_cloaking(
    origin_url: &str,
    target_url: &str,
    cname: Option<&str>,
) -> Option<LanBlockReason> {
    let c = cname?;
    let origin_host = extract_host(origin_url)?;
    let target_host = extract_host(target_url)?;
    if is_blocked_cname_target(&origin_host, c)
        && (is_third_party(&origin_host, &target_host) || is_third_party(&target_host, c))
    {
        return Some(LanBlockReason::CloakedTrackerCname);
    }
    None
}

/// Check resolved DNS IPs and canonical name for DNS rebinding or CNAME-cloaked trackers.
pub fn check_dns_result(
    origin_url: &str,
    target_url: &str,
    resolved_ips: &[String],
    cname: Option<&str>,
) -> Option<LanBlockReason> {
    check_dns_rebinding(origin_url, target_url, resolved_ips)
        .or_else(|| check_cname_cloaking(origin_url, target_url, cname))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_ipv4_ipv6_mapped_and_obfuscated_private_hosts() {
        for h in [
            "127.0.0.1",
            "127.42.9.8",
            "0.0.0.0",
            "0.1.2.3",
            "0.255.255.255",
            "10.0.0.5",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "198.18.0.1",
            "198.19.255.255",
            "224.0.0.1",
            "239.255.255.255",
            "240.0.0.1",
            "255.255.255.255",
            "localhost",
            "api.localhost",
            "::1",
            "::",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:192.168.1.10",
            "::ffff:10.0.0.2",
            "0x7f000001",
            "2130706433",
            "127.1",
            "127.0.1",
            "0177.0.0.1",
            "0177.1",
            "0x7f.0.0.1",
            "0x7f.1",
            "017700000001",
        ] {
            assert!(is_private_or_loopback_host(h), "expected private: {h}");
        }

        for pub_h in [
            "example.com",
            "8.8.8.8",
            "11.0.0.1",
            "172.32.0.1",
            "198.20.0.1",
            "2606:4700:4700::1111",
        ] {
            assert!(
                !is_private_or_loopback_host(pub_h),
                "expected public: {pub_h}"
            );
        }
    }

    #[test]
    fn blocks_public_to_private_but_allows_same_origin_and_local_dev() {
        assert_eq!(
            check_literal_request("https://evil.example.com/", "http://127.0.0.1:8080/secret"),
            Some(LanBlockReason::PrivateLiteral)
        );
        assert_eq!(
            check_literal_request("https://evil.example.com/", "http://[::1]:3000/api"),
            Some(LanBlockReason::PrivateLiteral)
        );
        assert_eq!(
            check_literal_request("https://evil.example.com/", "http://192.168.1.1/admin"),
            Some(LanBlockReason::PrivateLiteral)
        );
        assert_eq!(
            check_literal_request("http://127.0.0.1:8080/", "http://127.0.0.1:8080/api"),
            None
        );
        assert_eq!(
            check_literal_request("http://localhost:3000/", "http://127.0.0.1:3001/v1"),
            None
        );
        assert_eq!(
            check_literal_request("https://evil.example.com/", "ws://127.0.0.1:9222/devtools"),
            Some(LanBlockReason::PrivateLiteral)
        );
        assert_eq!(
            check_literal_request("https://evil.example.com/", "wss://[::1]:3000/sock"),
            Some(LanBlockReason::PrivateLiteral)
        );
    }

    #[test]
    fn detects_nat64_and_6to4_embedded_private_ipv4() {
        for h in [
            "64:ff9b::7f00:1",
            "64:ff9b::a9fe:a9fe",
            "64:ff9b::c0a8:0101",
            "64:ff9b::0a00:0001",
            "64:ff9b::127.0.0.1",
            "64:ff9b::169.254.169.254",
            "2002:7f00:0001::",
            "2002:0a00:0001::1",
            "2002:a9fe:a9fe::",
            "2002:c0a8:0101::",
            "2002:ac10:0001::",
        ] {
            assert!(
                is_private_or_loopback_host(h),
                "expected private embedded IPv4: {h}"
            );
        }
        for pub_h in [
            "64:ff9b::808:808",
            "64:ff9b::1.1.1.1",
            "2002:0808:0808::",
            "2002:0101:0101::",
        ] {
            assert!(
                !is_private_or_loopback_host(pub_h),
                "expected public embedded IPv4: {pub_h}"
            );
        }
        assert_eq!(
            check_literal_request("https://evil.example/", "http://[64:ff9b::7f00:1]/"),
            Some(LanBlockReason::PrivateLiteral)
        );
        assert_eq!(
            check_literal_request("https://evil.example/", "http://[2002:7f00:0001::]/"),
            Some(LanBlockReason::PrivateLiteral)
        );
    }

    #[test]
    fn catches_dns_rebinding_and_threatmetrix_cname() {
        assert_eq!(
            check_dns_result(
                "https://rebind.attacker.example/",
                "https://rebind.attacker.example/steal",
                &["127.0.0.1".to_string()],
                None
            ),
            Some(LanBlockReason::DnsRebinding)
        );
        assert_eq!(
            check_dns_result(
                "https://bank.example.com/",
                "https://fp.bank.example.com/script.js",
                &["203.0.113.5".to_string()],
                Some("sub.online-metrix.net.")
            ),
            Some(LanBlockReason::CloakedTrackerCname)
        );
        assert_eq!(
            check_dns_result(
                "https://normal.example.com/",
                "https://cdn.example.net/app.js",
                &["93.184.216.34".to_string()],
                Some("edge.cdn.example.net")
            ),
            None
        );
    }
}
