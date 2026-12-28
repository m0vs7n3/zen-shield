# zen-shield / zen-slim Goal 2 QA Matrix

Maps every Goal 1 regression / Goal 2 contract requirement to automated tests or
explicit commands. Power companion, native host and memory telemetry were removed
in Goal 2; slim is a pure WebExtension plus `zen-slim embed`.

## Commands

| Check | Command |
| --- | --- |
| JS suite (136 tests) | `node --test tests/js/*.test.mjs` or `npm test` |
| JS/extension lint | `npm run lint` |
| Rust suite | `PATH=/usr/bin:$PATH cargo test --workspace` |
| Python/shell syntax | included in `repo-hygiene.test.mjs`; also `python3 -m py_compile scripts/*.py && bash -n scripts/*.sh` |
| Latency JSON | `node scripts/bench-latency.mjs --n 500 --json` |
| Benchmark JSON | `python3 scripts/benchmark-zen.py --json-out /tmp/opencode/bench.json` |
| Sizes | `bash scripts/check-sizes.sh` |
| Packaging | `bash scripts/package-shield.sh && bash scripts/package-ext.sh` |
| Real browser smoke | `python3 scripts/smoke-zen.py` |
| Slim embed/revert | `cargo test -p zen-slim profile presets`; `bash scripts/embed-zen-slim.sh --profile <temp-profile>` |
| Embed Gradle-style temp check | `TMP=$(mktemp -d); mkdir -p "$TMP/profile"; HOME="$TMP/home" bash scripts/embed-zen-slim.sh --profile "$TMP/profile"` then `target/release/zen-slim revert --profile "$TMP/profile"` |

Automated JS inventory (all passing currently):

- `tests/js/harness.mjs` — dependency-free vm loader, fake `browser`, DOM parser,
  fake clock, fake WASM/ABI protocol, native port/tab mocks.
- `tests/js/shield-background.test.mjs` — 53 tests
- `tests/js/shield-popup.test.mjs` — 26 tests
- `tests/js/shield-wasm-bridge.test.mjs` — 8 tests
- `tests/js/slim-baseline.test.mjs` — 35 tests
- `tests/js/repo-hygiene.test.mjs` — 12 tests
- `tests/js/core-fixtures.test.mjs` — 2 tests

Rust tests referenced below run under `PATH=/usr/bin:$PATH cargo test --workspace`
(46 core, 3 wasm, 15 slim). Fixtures: `tests/fixtures/url_cleaner_cases.json`,
`tests/fixtures/core_toggle_cases.json`.

## A. zen-shield background + core (schema 3)

| Requirement | Automated coverage | Notes / manual check |
| --- | --- | --- |
| Schema 3 defaults: all 17 booleans, `tracking_threshold=3`, `dns_timeout_ms=25`, lists `[]` | `shield-background.test.mjs` "schema 3 defaults include every granular toggle..."; popup `DEFAULT_CONFIG` static test | — |
| Migration from v2/old preserves valid values, fills new defaults, strips legacy/unknown, repairs bad types | `shield-background.test.mjs` migration + corrupt config tests; Rust `engine::tests::old_config_json_with_removed_ua_and_canvas_keys_deserializes`, `config_defaults_explicit_values_and_threshold_clamp` | — |
| `updateConfig` accepts all new keys, clamps threshold 2..5 and DNS wait 10..250, invalid numbers fall back defaults, persists, updates core | `shield-background.test.mjs` updateConfig clamping/full-core-config tests; Rust `engine::tests::config_defaults_explicit_values_and_threshold_clamp`, `heuristic::tests::respects_and_clamps_tracking_threshold` | — |
| `resetConfig` resets all non-list config to defaults and clears both lists; persisted; core notified | `shield-background.test.mjs` "resetConfig resets all non-list config..." | popup reset flow in `shield-popup.test.mjs` |
| `getState` returns full config, enabled, host/isHttp, paused/burn, stats aggregation, domains | `shield-background.test.mjs` state shape/domain/pause/resume tests | — |
| Core receives full config flags on init/update (incl. new toggles/threshold) | `shield-background.test.mjs` "core init/update receive full config flags..." | — |
| Config update storage failure surfaces `storage_failed`/`config_failed`, old config kept | `shield-background.test.mjs` updateConfig storage failure test | — |
| DNS race uses configured `dns_timeout_ms` (small 10ms, large 100ms, stored startup 15ms), timers cleared, fail-open, single-flight, negative cache, blocked cancel; both `lan_block_dns_rebinding` and `lan_block_cname_cloaking` off -> zero `dns.resolve`, no timers/core `on_dns_resolved`, cached/negative entries ignored, literal guard stays sync; either sub-toggle on resolves and blocks | `shield-background.test.mjs` DNS suite (13 tests) | Rust `lan_guard::tests::*`, `engine::tests::main_frame_dns_guard_requires_public_initiator` |
| Init lifecycle: ready only on `ok:true`, timeout 2000ms, fail-open, retry re-init, no polling | `shield-background.test.mjs` init lifecycle, no polling tests | — |
| Corrupt stored snapshot shape dropped/cleared; valid snapshot retained; core init failure with snapshot retried once with `snapshot:null` -> ready | `shield-background.test.mjs` snapshot recovery suite; Rust `engine::tests::init_tolerates_all_malformed_snapshots_and_stays_usable`, `init_still_imports_valid_snapshot`, `import_state_rejects_malformed_without_corrupting_state` | — |
| Promoted learning (`promoted:true`) persists exported snapshot | `shield-background.test.mjs` promoted persistence tests; Rust `engine::tests::promoted_true_on_learning_across_all_three_commands`, `export_state_trims_old_records_and_caps_domains` | — |
| Granular core toggles: URL strip/unwrap independent, heuristic learn cookies/query/etags/cname gates, threshold 2/3/5, `cookie_protection_enabled`, LAN private/rebind/cname independent | `core-fixtures.test.mjs` toggle fixture cross-links; Rust `url_cleaner::tests::clean_url_with_options_controls_strip_and_unwrap_independently`, `redirector_strip_and_unwrap_combinations`, `engine::tests::url_cleaner_config_toggles_in_clean_url_and_before_request`, `learn_cookies_toggle_gates_cookie_and_set_cookie_learning`, `learn_query_ids_toggle_gates_query_learning`, `learn_etags_toggle_gates_if_none_match_and_etag_learning`, `learn_cname_toggle_and_cname_block_toggle`, `tracking_threshold_values_2_3_5_control_promotion_point`, `cookie_protection_toggle_controls_strips_and_keeps_referer_trim`, `lan_private_ip_gate_controls_literal_checks`, `lan_dns_rebinding_and_cname_gates_are_independent`, `gpc_and_referer_trim_toggles` | — |
| URL cleaner real-world rules: Netflix/Dropbox `s`/`t`, Amazon `ref` stripped + `th` kept, notamazon untouched, Spotify subdomains strip `si`, `/posts/authorized-dealers?utm_source=x` cleaned, OAuth exact segments bypass | `core-fixtures.test.mjs` URL fixture cross-check; Rust `url_cleaner::tests::site_rules_match_exact_or_subdomain_only`, `keeps_amazon_variant_params_and_filters_spotify_subdomains`, `oauth_bypass_matches_whole_path_segments`, `strips_universal_and_site_tracking_params`, `bypasses_oauth_sso_and_signed_urls`, `unwraps_redirectors_and_cleans_target` | — |
| Main-frame public initiator passed/evaluated; ws/wss evaluated; header mutations; GPC/referer/cookieblock/Set-Cookie stats accurate | `shield-background.test.mjs` request/header pipeline tests; Rust `engine::tests::initiator_url_alias_and_main_frame_guard`, `cookieblock_strips_cookies_and_referer_and_keeps_gpc`, `stats_count_only_real_mutations`, `headers::tests::*` | — |
| Wipe uses single valid `browsingData.remove({hostnames:[host]}, {cookies,localStorage,indexedDB,serviceWorkers})`; failure -> `ok:false wipe_failed`; burn-on-close same API + swallows errors; clearCache reloads active http(s) tab; F9 works | `shield-background.test.mjs` site actions/wipe/burn/cache tests | — |
| Cut UA/canvas/content-script injection/notifications; context menu copy-clean-URL stays; manifest CSP `wasm-unsafe-eval` | `shield-background.test.mjs` removed-features/context menu tests; `repo-hygiene.test.mjs` manifest + CSS token tests | — |
| WASM bridge ABI/bounds/dealloc/error normalization/init retry | `shield-wasm-bridge.test.mjs` (8 tests); Rust `zen-shield-wasm` alloc/json tests | — |
| Wipe/message envelopes and `retry` return getState data | `shield-background.test.mjs` envelope/retry tests | — |

## B. zen-shield popup (Overview / Settings)

| Requirement | Automated coverage | Manual check |
| --- | --- | --- |
| Two-tab segmented navigation (`tab-overview`, `tab-settings`, tab panels), proper tab/panel aria, remembers active tab on refresh | `shield-popup.test.mjs` "tab switching toggles panels..." | `python3 scripts/smoke-zen.py` + visual check |
| Overview: status/loading/error/Retry, site card host/Internal page, pause/resume, burn toggle, stats, domain rules Auto/Allow/Block cookies/Block with `setDomainOverride`, inline wipe confirm/failure/success, clear cache header action | `shield-popup.test.mjs` state/action/domain/wipe/clear-cache tests | — |
| Settings covers every granular key: all 17 booleans, `tracking_threshold` select 2–5, `dns_timeout_ms` number 10–250; each sends single-key `updateConfig` patch; lists mapped via site pause/burn actions | `shield-popup.test.mjs` control wiring tests + static "every button/control is wired..." | — |
| Sub-options disabled when parent module/master off with visible reason note/title/aria-disabled while values preserved; re-enable restores | `shield-popup.test.mjs` master-off + sub-options dependency tests, `renderGroupNotes` checks | — |
| Reset all settings inline confirm: cancel safe, confirm sends `{type:"resetConfig"}`, updates UI/controls to defaults, success toast | `shield-popup.test.mjs` reset confirm test | — |
| Invalid numeric input rejected with friendly toast, no config message | `shield-popup.test.mjs` threshold/dns validation test | — |
| No polling timers except one-shot toast; focus not stolen; deferred render on focusout | `shield-popup.test.mjs` timers/focus tests | — |
| No inline scripts/handlers; all ids/aria refs resolve; all controls wired (no dead controls); single aria-live polite footer; status role; no removed UA/canvas/scripts-count refs; CSS tokens + dark scheme/focus-visible | `shield-popup.test.mjs` static checks; `repo-hygiene.test.mjs` CSS token test | Manual 360px light/dark visual QA |

## C. zen-slim baseline (schema 3, pure WebExtension, embedded CLI)

| Requirement | Automated coverage | Manual / script check |
| --- | --- | --- |
| Power companion removed: manifest permissions exactly `tabs, alarms, storage`; no experiment_apis/nativeMessaging/host; no power constants/messages/UI/memory/gauge/compact refs; power extension & scripts deleted | `slim-baseline.test.mjs` manifest/purity tests; `repo-hygiene.test.mjs` removed dirs/scripts tests | — |
| Config schema 3 defaults `{enabled:true, autoDiscardHidden:true, idleHiddenMinutes:60, protectPinned:true, protectAudible:true, allowlistHosts:[]}` | `slim-baseline.test.mjs` defaults/getState tests | — |
| Migration schema<=2 preserves stored values, missing autoDiscardHidden defaults true, legacy keys dropped; clamp 15–720; strict booleans; sanitize list; corrupt config safe; `storage_failed` on save failure | `slim-baseline.test.mjs` config tests | — |
| Idle alarm default on; discards only old eligible non-active http tabs; protections/allowlist suffix honored; disabled/auto-off clears alarm/suppresses; startup disabled schedules none | `slim-baseline.test.mjs` idle policy suite (6 tests) | — |
| Manual freezeHidden (alias freezeOther) discards eligible non-active background tabs (`tab.hidden` ignored), respects pinned/audible/allowlist, active/discarded never touched, counts/lastAction, no power mode | `slim-baseline.test.mjs` manual freeze suite (4 tests) | — |
| Message envelopes getState/updateConfig/action/retry; no power fields; no external listener or outgoing extension messages; unknown/compact actions error cleanly | `slim-baseline.test.mjs` messages/action tests | — |
| Popup: "Zen Slim" header, status pill "Sleeping tabs"/"Paused", real Total/Sleeping/Eligible tiles, primary "Freeze background tabs", no power/gauge/compact/memory UI; settings enabled/auto-discard/idle minutes 15–720/protect pinned/audible/allowlist/save; dirty edits preserved across refresh; save sends full patch without overwriting unrelated fields; invalid host toast; storage error toast; failed getState banner + Retry; no polling; no inline script/ids resolve | `slim-baseline.test.mjs` popup suite (11 tests) | Manual light/dark visual check |
| Rust CLI embed/revert: `embed` copies XPI, writes managed block with unsigned prefs (no experiments pref), idempotent, dry-run, preserves unrelated prefs; refuses nonexistent profile and unterminated managed block (leaves user.js untouched); `revert` removes block/XPI/legacy host artifacts and safely no-ops on malformed blocks; quoted `profiles.ini` Path/Default resolve; profile discovery via explicit/env/profiles.ini candidates/flatpak/snap/install sections; presets balanced/aggressive | `repo-hygiene.test.mjs` "CLI rejects nonexistent profile..." (spawns actual `zen-slim` binary with temp HOME/profile when built); `PATH=/usr/bin:$PATH cargo test -p zen-slim profile presets` — tests `embed_creates_managed_block_copies_xpi_and_is_idempotent`, `dry_run_does_not_touch_profile`, `revert_preserves_unrelated_edits_and_removes_xpis_and_legacy_artifacts`, `revert_removes_empty_user_js_and_power_xpi`, `resolve_profile_prefers_explicit_then_env`, `discovers_default_profile_from_profiles_ini_candidates`, `discovers_first_profile_with_prefs_when_no_default_flag`, `discovers_flatpak_snap_and_install_sections`, `missing_profiles_ini_is_a_clear_error`, `embedded_slim_block_has_unsigned_prefs_without_experiments`, `shield_block_adds_native_privacy_prefs`, `merge_and_strip_preserve_user_lines`, `malformed_unterminated_block_is_left_intact`, `end_marker_without_start_is_untouched` | `bash scripts/embed-zen-slim.sh --profile <temp-profile>` then `target/release/zen-slim revert --profile <temp>` |
| Embed script exists/executable, runs `package-slim.sh`/`zen-slim embed`, bash -n clean | `repo-hygiene.test.mjs` packaging/bash -n tests | `bash scripts/embed-zen-slim.sh --help`? (script passes args to CLI) |

## D. Packaging, benchmark, latency, CI

| Requirement | Automated coverage | Manual / script check |
| --- | --- | --- |
| Package scripts `package-shield.sh`/`package-ext.sh`/`package-slim.sh` exist, executable embed, no `--offline`; baseline zip omits experiment-apis; power scripts/dirs deleted | `repo-hygiene.test.mjs` packaging/removal tests | `bash scripts/package-shield.sh && bash scripts/package-ext.sh` |
| Package.json test/lint wired, no power scripts or offline; all shell scripts `bash -n`; all Python scripts py_compile | `repo-hygiene.test.mjs` | `python3 -m py_compile scripts/*.py && bash -n scripts/*.sh` |
| benchmark-zen.py: no Path.home/host-manifest-dir/power refs; uses `zen-slim embed`, temp profile/HOME isolation, `--scenarios`, `--json-out`; no misleading privacy request-check FAIL table; proxy-lab memory-load note present; `--help` touches no HOME | `repo-hygiene.test.mjs` benchmark tests (source assertions + temp HOME --help) | `python3 scripts/benchmark-zen.py --help`; full run with `--json-out` |
| README memory/benchmark sections; `docs/benchmarks/latency.json` + `memory.json` valid JSON with expected shapes; README image refs and visual assets exist/nonempty | `repo-hygiene.test.mjs` "README memory/benchmark sections, benchmark JSON files and assets are consistent" | Manual docs/chart regeneration with `npm run charts` |
| bench-latency.mjs `--json` shape `{meta:{n,wasm_bytes,node},cases:[{name,avg_us,p50_us,p95_us}]}` with >=6 cases covering on_before_request (x2), on_before_send_headers, on_headers_received, clean_url, on_dns_resolved | `repo-hygiene.test.mjs` "bench-latency.mjs --json emits..." spawns real script with `--n 5 --json` | `node scripts/bench-latency.mjs --n 500 --json` |
| smoke-zen.py no `--power`/power refs, expects shield+slim addon ids, temp HOME/profile | `repo-hygiene.test.mjs` smoke/CI test | `python3 scripts/smoke-zen.py` |
| CI references valid scripts/files, runs cargo test/npm test/smoke, no power refs; CONTRIBUTING/scripts contain no removed power tooling refs | `repo-hygiene.test.mjs` smoke/CI/refs test | — |
| check-sizes.sh keeps wasm<=230KiB and slim binary<=3MiB, no power XPI | `repo-hygiene.test.mjs` check-sizes test | `bash scripts/check-sizes.sh` after packaging |
| Shield manifest perms/CSP/no notifications; shared light/dark CSS tokens across shield+slim popups | `repo-hygiene.test.mjs` manifest/CSS tests | Manual dark/light visual QA |

## E. Real-world safety scenarios (A7 carry-over)

| Scenario | Automated check | Manual / script check |
| --- | --- | --- |
| Netflix/Dropbox `s`/`t` preserved; Amazon `th` kept, `ref`/tracking stripped; `notamazon.com` untouched; Spotify subdomains strip `si`; `/posts/authorized-dealers?utm_source=x` cleaned; OAuth exact path bypass | `core-fixtures.test.mjs` + Rust `url_cleaner` tests | Optional browser smoke with local pages |
| Tab safety: active/discarded/pinned/audible/allowlist suffix never discarded; hidden flag ignored; manual freeze and idle share protections; no-op repeat 0 | `slim-baseline.test.mjs` idle/manual suites | `python3 scripts/smoke-zen.py` |
| Corrupt config & snapshot: bad storage types/shapes don't crash; defaults/migration applied; bad snapshot cleared and init retried; corrupt user.js marker blocks untouched | `shield-background.test.mjs` corrupt config + snapshot recovery; `slim-baseline.test.mjs` corrupt config; Rust `engine::tests::init_tolerates_all_malformed_snapshots_and_stays_usable`, `presets::tests::malformed_unterminated_block_is_left_intact`, `end_marker_without_start_is_untouched` | Edit storage values in about:debugging + reopen popup |
| Missing/removed privileged host: no power bridge/native host/experiment API in repo or manifests; slim works with tabs/alarms/storage only; `compact` action rejected; no external listener | `slim-baseline.test.mjs` purity/messages tests; `repo-hygiene.test.mjs` deleted files/dirs; Rust `profile::tests::revert_removes_empty_user_js_and_power_xpi` cleanup | `grep -R` for deleted power scripts; `web-ext lint` |
| Clean embed/revert: temp profile user.js managed block with `xpinstall.signatures.required=false` + `extensions.autoDisableScopes=0` and no experiments pref; XPI copied; revert preserves unrelated edits and removes XPI/legacy host artifacts | Rust `profile`/`presets` tests; `repo-hygiene.test.mjs` embed script checks | Temp HOME/profile command in Commands table |
| Wipe failure safety: single hostnames call, failure rejects -> `wipe_failed`; burn-on-close best-effort; clearCache only reloads active http(s) | `shield-background.test.mjs` site/wipe/burn/cache tests | — |
| DNS/LAN/rebinding/obfuscated IP/main-frame/ws safety | Rust `lan_guard`/`engine` tests; `shield-background.test.mjs` main-frame/DNS/ws tests | `python3 scripts/smoke-zen.py` |

## Rust / test coverage notes

- Slim Rust tests now cover embed/revert/profile discovery/presets; deleted `host`/`proc_mem`/`policy` tests are gone with their modules.
- JS core fixtures are static cross-links because Node cannot execute the Rust core
  without a built wasm artifact; runtime behavior is asserted by `cargo test`.
- JS CLI regression tests spawn the built `target/{release,debug}/zen-slim` binary when
  available (skipped otherwise; Rust profile tests always run in `cargo test`).
- Browser-level timing/rendering is covered by `scripts/smoke-zen.py` and manual QA,
  not a browser automation dependency.
