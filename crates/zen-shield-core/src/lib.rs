#![forbid(unsafe_code)]

//! Core privacy and security engines for `zen-shield`.
//!
//! Designed with zero heavy dependencies (no `regex` crate) so the compiled
//! WebAssembly module stays tiny and runs synchronously in sub-millisecond time
//! inside browser `webRequest` hot paths.

pub mod engine;
pub mod etld;
pub mod headers;
pub mod heuristic;
pub mod lan_guard;
pub mod url_cleaner;

pub use engine::{ShieldConfig, ShieldEngine, ShieldStats};
pub use etld::{are_same_first_party_set, etld_plus_one, extract_host, is_third_party};
pub use headers::HeaderMutation;
pub use heuristic::{HeuristicLearner, TrackerState, TrackingSignals};
pub use lan_guard::{
    check_cname_cloaking, check_dns_rebinding, is_private_or_loopback_host,
    is_private_or_loopback_ip, LanBlockReason,
};
pub use url_cleaner::{clean_url, clean_url_with_options, CleanResult};
