# zen-shield / zen-slim Gate 1 QA Matrix

This matrix maps the Gate 0 findings / seed bugs (A1 architecture/ABI, A2 listener
assumption, A4 UI spec, A5 slim/power/packaging, A7 real-world safety scenarios,
plus the seed P0/P1 bugs named in the Gate 1 locked contract) to automated tests
or explicit commands.

## Commands

| Check | Command |
| --- | --- |
| JS suite (all 132 tests) | `node --test tests/js/*.test.mjs` (or `npm test`) |
| JS lint (tests included) | `npm run lint` (T1 files: `./node_modules/.bin/eslint tests/js`) |
| Rust suite | `cargo test --workspace` |
| Python syntax | included in `tests/js/repo-hygiene.test.mjs`; also `python3 -m py_compile scripts/*.py` |
| Wasm roundtrip latency | `node scripts/bench-latency.mjs` (after building wasm) |
| Sizes sanity | `bash scripts/check-sizes.sh` (after packaging) |
| Real-browser smoke | `python3 scripts/smoke-zen.py` (after packaging; launches Zen headless) |
| Packaging | `bash scripts/package-shield.sh && bash scripts/package-ext.sh && bash scripts/package-slim-power.sh` |

Automated JS test inventory (all passing at time of writing):

- `tests/js/harness.mjs` — dependency-free vm loader, fake `browser`, DOM parser,
  fake clock, fake WASM/ABI protocol, native-host port fake.
- `tests/js/shield-background.test.mjs` — 40 tests
- `tests/js/shield-popup.test.mjs` — 18 tests
- `tests/js/shield-wasm-bridge.test.mjs` — 8 tests
- `tests/js/slim-baseline.test.mjs` — 35 tests
- `tests/js/slim-power.test.mjs` — 19 tests
- `tests/js/repo-hygiene.test.mjs` — 11 tests
- `tests/js/core-fixtures.test.mjs` — 1 fixture regression test

Rust tests referenced below run under `cargo test --workspace` (27 core, 3 wasm,
25 slim tests pass).

## A1 — Architecture, protocol, WASM bridge, shield core/background

| Gate 0 finding / requirement | Automated coverage | Notes / manual check |
| --- | --- | --- |
| A1 ABI: `alloc(len)` exact-size boxed allocation; `dealloc(ptr,len)` exact; `shield_call` packed u64 | `cargo test -p zen-shield-wasm alloc_and_dealloc_exact_size_buffer`; `zero_length_alloc_and_dealloc_are_noops` | — |
| Bridge bounds-checks ptr+len before views; deallocates input+output in `finally`; JSON.parse try/catch; returns `{ok:false,error}` instead of throwing | `tests/js/shield-wasm-bridge.test.mjs`: roundtrip/dealloc, malformed JSON, core error normalization, out-of-bounds, zero-length, OOM, memory growth, init retry | — |
| Init handshake: ready only on `res.ok === true` | `shield-background.test.mjs` "ready only after init returns ok:true", "init without ok:true does not mark ready" | — |
| Init timeout 2000ms + fail-open pipeline + retry re-inits | `shield-background.test.mjs` "init timeout (2000ms) fails open and retry re-inits after hang", "init failure is fail-open, reports error, and retry recovers" | — |
| `promoted:true` on learning commands persists snapshot | `shield-background.test.mjs` "promoted:true on a learning command persists exported snapshot"; negative `non-promoted...` | Rust: `engine::tests::promoted_true_on_learning_across_all_three_commands` |
| Old config keys `ua_*` / `canvas_noise_*` ignored/deserialized, then stripped from JS config | `shield-background.test.mjs` config migration test; Rust `engine::tests::old_config_json_with_removed_ua_and_canvas_keys_deserializes` | — |
| Message envelopes `{ok:true,data}` / `{ok:false,error:{code,message}}` for getState/updateConfig/site/setDomainOverride/retry | `shield-background.test.mjs` all envelope/action tests; popup `call()` handles malformed/transport errors (`shield-popup.test.mjs`) | — |
| getState shape + `blocked` aggregation + domains mapping + Internal page | `shield-background.test.mjs` "getState envelope has contract shape...", "getState reports Internal page...", "unknown messages..." | Rust `full_pipeline...` |
| updateConfig whitelist/hostname validation (booleans + host lists only) | `shield-background.test.mjs` "updateConfig validates whitelist and hostnames", "invalid updateConfig values..." | — |
| Pause/resume suffix matching; resume removes host + matching ancestor rules | `shield-background.test.mjs` "pause adds exact host; resume removes host and matching ancestor rules; suffix matching works" | — |
| Main-frame guard receives public initiator (`originUrl || documentUrl`), direct navigation allowed | `shield-background.test.mjs` "main-frame request forwards public initiator...", "main-frame documentUrl fallback and subresource tabUrl fallback..."; Rust `engine::tests::initiator_url_alias_and_main_frame_guard`, `main_frame_dns_guard_requires_public_initiator` | — |
| `initiator_url` alias works in core | Rust `engine::tests::initiator_url_alias_and_main_frame_guard`; JS checks either field name | — |
| ws/wss requests evaluated (no header listeners needed) | `shield-background.test.mjs` "ws:// and wss:// requests are evaluated..." | — |
| DNS: cache hit skips resolve and still runs core; miss single-flight per host; 25ms timer cleared; >25ms allow; blocked cancels; negative cache 60s; errors fail open | `shield-background.test.mjs` DNS guard suite (6 tests) | Rust `lan_guard::tests::*`, `engine::tests::main_frame_dns_guard_requires_public_initiator` |
| A2: Promise-returning blocking webRequest listeners are the verified mechanism (rejection/timeout must allow) | `shield-background.test.mjs` DNS tests exercise Promise-returning listeners and failure/timeout paths; `harness.fireWebRequest` awaits Promise results | A2 disagreement resolved by A3/A6; implementation + tests assume Promise listeners |
| Stats count only real mutations; no cookieblock count without stripped cookie | Rust `engine::tests::stats_count_only_real_mutations`, `cookieblock_strips_cookies_and_referer_and_keeps_gpc`; JS header pipeline mutations | — |
| Heuristic toggle semantics (learning off, enforcement on); low-diversity entropy rejected; privacy caps/expiry/snapshot trim | Rust `engine::tests::heuristic_disabled_blocks_learning_but_keeps_enforcement`, `heuristic::tests::rejects_low_diversity_numeric_and_repetitive_values`, `expires_old_records_and_caps_snapshot_domains`, `detects_cross_site_etag_reidentification`, `promotes_after_three_distinct_first_parties_and_respects_fps`; `engine::tests::export_state_trims...` | — |
| URL cleaner exact/subdomain matching, Netflix/Dropbox `s`/`t` preserved, notamazon untouched, OAuth/SSO/signed URL guard, redirect unwrap | Rust `url_cleaner::tests::site_rules_match_exact_or_subdomain_only`, `bypasses_oauth_sso_and_signed_urls`, `unwraps_redirectors_and_cleans_target`, `strips_universal_and_site_tracking_params`; `cargo test -p zen-shield-core url_cleaner` | A7 scenario below |
| LAN guard: private/loopback/multicast/reserved IPv4/IPv6, obfuscated inet_aton, same-host local dev/allowlist allowed, DNS rebinding/CNAME | Rust `lan_guard::tests::detects_ipv4_ipv6_mapped_and_obfuscated_private_hosts`, `blocks_public_to_private_but_allows_same_origin_and_local_dev`, `catches_dns_rebinding_and_threatmetrix_cname` | A7 scenario below |
| Referer cross-origin trim only; same-origin untouched; scheme/port differences count | Rust `headers::tests::trims_cross_origin_referer_but_keeps_same_origin`, `detects_scheme_and_port_origin_differences`; JS header mutation test | — |
| Cut UA/canvas/content scripts/notifications; clean-URL context menu stays; F9 clear-cache stays | `shield-background.test.mjs` removed-features tests, context menu test, F9 test; `shield-popup.test.mjs` static no UA/canvas/scripts-count; `repo-hygiene.test.mjs` manifest permissions/CSP/no injected files | — |
| Site wipe uses single valid `browsingData.remove({hostnames:[host]}, {cookies,localStorage,indexedDB,serviceWorkers})`; failure rejects -> `ok:false` `wipe_failed`; burn-on-close uses same API and swallows errors | `shield-background.test.mjs` site-wipe success/failure + burn-on-close API tests | — |
| Corrupt stored snapshot shape dropped/cleared before init; core init failure with snapshot retries once without snapshot and becomes ready; valid snapshot passed/retained | `shield-background.test.mjs` snapshot-recovery suite (4 tests) | Rust `engine::tests::init_tolerates_all_malformed_snapshots_and_stays_usable`, `init_still_imports_valid_snapshot`, `import_state_rejects_malformed_without_corrupting_state` |
| clearCache clears cache + reloads active http(s) tab, not internal pages | `shield-background.test.mjs` clearCache tests + F9 command test | — |
| burn-on-close wipes only when last tab for host closes | `shield-background.test.mjs` "burn-on-close wipes only when the last tab..." | — |
| Event-driven refresh; no 200ms polling/loops in background | `shield-background.test.mjs` "event-driven refresh..." (no setInterval, tabs/storage listeners); `shield-popup.test.mjs` "no polling timers..." | — |
| Config persistence/migration in slim | `slim-baseline.test.mjs` config validation, migration, corrupt config tests; Rust profile/revert tests | — |

## A4 — Popup UI spec (shield + slim)

| Gate 0 finding / requirement | Automated coverage | Manual / visual check |
| --- | --- | --- |
| Shield popup loading / ready / error states; friendly copy + Retry; error detail in `<details>` | `shield-popup.test.mjs` renders Starting, Protected, Protection unavailable + Retry recovery/failure | — |
| Pause/resume copy + site message; internal page disables site controls; status pill `role=status` | `shield-popup.test.mjs` pause/resume, Internal page, aria/status static test | — |
| Wipe confirm copy ("Clear cookies and storage for … You'll be signed out."), confirm/cancel flow, failure shown not success | `shield-popup.test.mjs` wipe confirm/failure, cancel/success | — |
| Domain controls use text labels Allow / Block cookies / Block / Auto (no A/C/B) + aria-pressed, sends setDomainOverride | `shield-popup.test.mjs` domain override test (4 states) | visual check in smoke/manual |
| Toggles send updateConfig; 7 contract booleans; no UA/canvas/scripts count | `shield-popup.test.mjs` toggle + static tests | — |
| No inline scripts/handlers; all HTML control ids present and JS id refs resolve; single aria-live polite footer | `shield-popup.test.mjs` static cross-checks; `slim-baseline.test.mjs` ids/no inline; `repo-hygiene.test.mjs` CSS token test | — |
| Focus not stolen / no rebuild while control focused; deferred render on focusout | `shield-popup.test.mjs` "background refresh does not steal focus..." | — |
| No polling timers except toast; toast reverts | `shield-popup.test.mjs` "no polling timers..." | — |
| Slim popup basic mode ("Basic mode", no gauge/memory numbers, compact hidden; engine_unavailable banner) | `slim-baseline.test.mjs` popup basic-mode + engine_unavailable tests | `python3 scripts/smoke-zen.py` + manual open popup |
| Slim primary `#freeze-hidden` labeled "Freeze background tabs" (no `#freeze-other`); settings save without overwriting dirty/unrelated fields; allowlist/pinned/audible controls | `slim-baseline.test.mjs` popup actions + settings save test | — |
| Unified tokens (`#f6f7f9/#0e1015`, accent etc.), `prefers-color-scheme: dark`, `color-scheme: light dark`, focus-visible, no dead threshold UI | `repo-hygiene.test.mjs` CSS tokens test; `slim-baseline.test.mjs` control tests | Manual 360px light/dark visual review in Zen (targets ≥32px, focus rings, contrast) |

## A5 — zen-slim baseline / power companion / packaging / installer

| Gate 0 finding / requirement | Automated coverage | Manual / script check |
| --- | --- | --- |
| Baseline manifest permissions exactly `tabs`, `alarms`, `storage`; no `experiment_apis`, no `nativeMessaging`, no experiment-apis files, no engine/native code paths | `slim-baseline.test.mjs` manifest/purity tests; `repo-hygiene.test.mjs` dir checks | — |
| Baseline config schema 2 defaults (`autoDiscardHidden=false`, `idleHiddenMinutes=60`, protections true); validation + clamp; legacy/corrupt config safety | `slim-baseline.test.mjs` config tests (default, validation/clamp, migration, corrupt, envelope) | — |
| Idle tick only when `enabled && autoDiscardHidden`; discards only eligible (not active/discarded/pinned/audible/allowlisted suffix, old enough, http) | `slim-baseline.test.mjs` idle policy suite (5 tests); Rust `policy::tests::protects_active_audible_pinned_internal_and_allowlisted`, `allowlist_is_suffix_aware_and_not_raw_suffix`, `audible_protection_is_configurable` | — |
| Manual `freezeHidden`/`freezeOther` discard eligible non-active background tabs (`tab.hidden` ignored), protections/allowlist honored, counts/lastAction; idle alarm scheduled only on opt-in | `slim-baseline.test.mjs` manual freeze + alarm tests | — |
| Power absent/missing experiment API -> basic mode (`power.memory=null`, error `engine_unavailable` where applicable), `compact` error envelopes; retry/getState envelopes; storage failure -> `storage_failed`; updateConfig pushes `powerPolicy` | `slim-baseline.test.mjs` config/messages/power-mode tests; `slim-power.test.mjs` missing-engine tests | — |
| Power manifest: ID `zen-slim-power@neonbrowser.org`, `experiment_apis`, `nativeMessaging`, tabs/storage/alarms, experiment-apis files present | `slim-power.test.mjs` manifest/artifacts tests | — |
| Power external messages `powerState`, `powerCompact`, `powerPressureDiscard`, `powerPolicy`; sender.id required (`zen-slim@neonbrowser.org` / `zen-slim-power@neonbrowser.org`); power tick pulls baseline policy via `powerPolicyRequest`, honors `enabled:false`, uses pushed policy fallback; compaction 15s timeout | `slim-power.test.mjs` external-message + tick/policy suite; `slim-baseline.test.mjs` 15s compact timeout + external sender tests | — |
| Power config strict finite positive numbers/booleans (`powerConfig`); split-view detection via `linkedBrowser.closest(".browserSidebarContainer")` `zen-split` | `slim-power.test.mjs` powerConfig validation test, experiment-API split-view test | — |
| Native host missing/disconnect clears memory, `connected=false`, no stale values; no host contact until needed; host timeout handling | `slim-power.test.mjs` disconnect + missing-host tests; baseline absent-mode test | `python3 scripts/zen-slim-power.py status --home <tmp>` reports MISSING |
| Healthy RAM -> freed 0; pressure only when PSS > ceiling or avail < min; eligible-only discards respecting pinned/audible/allowlist/active/discarded/non-http; cap | `slim-power.test.mjs` five pressure-discard tests; Rust `policy::tests::idle_tabs_are_not_discarded_when_ram_is_healthy`, `pressure_evicts_single_heaviest_tab...`, `protects_native_zen_split_glance_essential_pip_webrtc_beforeunload` | — |
| No URLs/titles/page content sent to native host or logged; host receives ping/memory only-ish; framing matches Rust host | `slim-power.test.mjs` "no URLs/titles/page content..." (intercepts connectNative + sendNativeMessage, checks keys + logs) | Rust `host::tests::frame_roundtrip_and_ping_matches_contract`, `memory_response_has_contract_fields_only`, `host_log_never_records_urls_or_titles`, `rejects_empty_and_oversized_frames` |
| Installer `zen-slim-power.py {status,install,uninstall}` explicit `--yes`, per-profile, marked prefs block includes `extensions.autoDisableScopes=0`, temp HOME/profile safe, marker substring elsewhere harmless, idempotent, rollback on failure restores files, uninstall removes all three prefs and restores user.js exactly | `repo-hygiene.test.mjs` installer suite (3 tests: install/uninstall, marker-substring/idempotency, rollback) | Explicit shell check: `python3 scripts/zen-slim-power.py status --profile-dir "$TMP/prof" --home "$TMP/home"` |
| Packaging scripts no `--offline`; package-slim baseline omits experiment-apis; package-ext alias; power includes them; package.json test/lint wired | `repo-hygiene.test.mjs` packaging suite | `bash scripts/package-shield.sh && bash scripts/package-ext.sh && bash scripts/package-slim-power.sh` |
| Benchmark script never writes real `$HOME`; uses temp HOME + temp host-manifest-dir; `--help` touches nothing | `repo-hygiene.test.mjs` benchmark test (static + temp HOME --help) | `python3 scripts/benchmark-zen.py --help` |
| All Python scripts compile; sizes sanity script/helper files present | `repo-hygiene.test.mjs` py_compile + helper tests | `bash scripts/check-sizes.sh`; `node scripts/bench-latency.mjs` |

## A7 — Real-world safety scenarios

| Scenario | Automated check | Manual / script check |
| --- | --- | --- |
| Netflix/Dropbox `s`/`t` params preserved; Amazon `ref`/tracking stripped and `th` kept; `notamazon.com` untouched; Spotify subdomains strip `si`; `/posts/authorized-dealers?utm_source=x` cleaned; OAuth exact-segment bypass | `core-fixtures.test.mjs` (fixture `tests/fixtures/url_cleaner_cases.json` cross-linked to Rust tests); `cargo test -p zen-shield-core url_cleaner` (`site_rules_match_exact_or_subdomain_only`, `keeps_amazon_variant_params_and_filters_spotify_subdomains`, `oauth_bypass_matches_whole_path_segments`, `strips_universal_and_site_tracking_params`) | Optional browser smoke with local pages |
| Tab safety: never discard active; respect pinned/audible/discarded/allowlist suffix; power/native protected tabs; no re-discard | `slim-baseline.test.mjs` idle/manual freeze suites; `slim-power.test.mjs` pressure suite; Rust `policy::tests::protects_*`, `allowlist_is_suffix_aware...`, `audible_protection_is_configurable` | `python3 scripts/smoke-zen.py` |
| Corrupt config: malformed legacy/corrupt storage values and corrupt snapshots do not crash; defaults/migration applied safely; snapshot cleared/retried | `shield-background.test.mjs` corrupt config + migration + snapshot recovery; `slim-baseline.test.mjs` corrupt config + migration; Rust `presets::tests::malformed_unterminated_block_is_left_intact`, `end_marker_without_start_is_untouched`; `profile::tests::revert_leaves_malformed_block_and_removes_host_artifacts` | Manual edit storage values in about:debugging + reopen popup |
| Missing host: baseline without power companion stays basic/no gauge; power host absent/disconnect reports offline/no stale memory; installer status reports missing artifacts | `slim-baseline.test.mjs` power absent/basic tests; `slim-power.test.mjs` missing host + disconnect tests; `repo-hygiene.test.mjs` installer status tests | `python3 scripts/zen-slim-power.py status --profile-dir <p> --home <tmp>` |
| Clean uninstall: manifest/host binary/profile XPI/marked prefs removed, user prefs retained, idempotent | `repo-hygiene.test.mjs` installer integration test (real temp HOME/profile, asserts exact user.js restoration + repeated uninstall) | `python3 scripts/zen-slim-power.py uninstall --profile-dir <p> --home <tmp>`; Rust `profile::tests::revert_cleans_host_manifest_symlink_and_added_prefs`, `revert_removes_created_user_js_and_custom_manifest_dir` |
| Wipe failure safety: never report success if browsingData fails/partially fails; cache reload only http(s) active tab | `shield-background.test.mjs` wipe success/failure/partial + clearCache tests; `shield-popup.test.mjs` wipe failure toast | — |
| LAN/DNS rebinding/obfuscated IP safety including main-frame and ws/wss | Rust `lan_guard::tests::*`; `shield-background.test.mjs` main-frame initiator + DNS + ws tests | `python3 scripts/smoke-zen.py` (loopback fetch to `0x7f000001` blocked) |

## Rust coverage gaps / notes (T1 observation; crate source not edited)

- `zen-slim` `host.rs` has framing/unit tests but no stdio integration test spawning
  the host binary with length-prefixed frames; JS power tests cover the extension side
  with fake native messaging. Recommend an integration test around `main`/stdin-stdout.
- `zen-slim` `main.rs` CLI commands have no direct integration tests; `profile` and
  `policy` logic are covered indirectly. Installer/apply CLI behavior is covered by JS
  installer test and smoke script rather than Rust tests.
- `zen-shield-wasm` has ABI allocation/roundtrip tests, but no Rust-side test for
  `shield_call` receiving an out-of-bounds pointer/length (JS bridge bounds tests cover
  the JS side; host/WASM side relies on core JSON handling).
- `zen-shield-core` lacks a direct test for malformed JSON `init`/snapshot payloads
  beyond the wasm roundtrip malformed-input test and engine config serde test.
- Browser-level behavior (real webRequest timing, popup rendering/theme/focus in Zen)
  is only covered by `scripts/smoke-zen.py`/manual QA; no Playwright dependency by design.


## Wave 3 regression additions (R1/R2 blockers)

- Power tick policy: `slim-power.test.mjs` — pulls baseline via `powerPolicyRequest`,
  no discards when policy unavailable or `enabled:false`, tick honors
  allowlist/pinned/audible, `powerPolicy` push normalized and used as fallback,
  unauthorized sender -> `forbidden`.
- Split-view: `slim-power.test.mjs` executes the real
  `experiment-apis/zenSlimEngine.js` with a fake browser window and asserts
  `linkedBrowser.closest(".browserSidebarContainer")` `zen-split` detection.
- Missing experiment API: `slim-power.test.mjs` asserts
  `{connected:false,error:"engine_unavailable",memory:null}`, compact error, no
  discards, no native host contact; `slim-baseline.test.mjs` popup shows Basic mode
  + "Power engine unavailable" banner, never "Memory manager active".
- Shield snapshot recovery: `shield-background.test.mjs` malformed shape cleared,
  valid snapshot retained, init snapshot failure retried once with `snapshot:null`.
- Slim sender/config/UI updates: external sender.id checks, strict
  `powerConfig` validation, `freezeHidden`/`freezeOther` background-tab
  eligibility, `#freeze-hidden` copy, 15s compact timeout, `storage_failed`.
- Installer: `extensions.autoDisableScopes=0` in block, line-exact markers with
  marker substring elsewhere in user.js, rollback restoring pre-existing
  binary/manifest and leaving user.js untouched, uninstall strips all three prefs.
- Shield wipe/burn: single `hostnames` API call, `wipe_failed` error on reject,
  burn-on-close uses same API and suppresses failure.
