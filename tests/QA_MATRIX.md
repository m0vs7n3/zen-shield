# QA Matrix — zen-shield v1.0

Run everything with `PATH=/usr/bin:$PATH` (local linker wrapper workaround).

## Required commands

```bash
PATH=/usr/bin:$PATH cargo fmt --all -- --check
PATH=/usr/bin:$PATH cargo clippy --workspace --all-targets -- -D warnings
PATH=/usr/bin:$PATH cargo test --workspace        # 62 core + 3 wasm tests
npm ci && npm run lint && npm run lint:ext && npm test   # 145 Node tests
bash scripts/package-shield.sh                    # WASM <= 230 KiB, XPI in dist/
bash scripts/check-sizes.sh                       # WASM <= 230 KiB, XPI size
python3 -m py_compile scripts/*.py && bash -n scripts/*.sh
for f in scripts/*.mjs; do node --check "$f"; done
node scripts/bench-latency.mjs --n 1000 --json > docs/benchmarks/latency.json
npm run charts
python3 scripts/smoke-zen.py --browser zen-browser   # or --browser firefox (ESR)
python3 scripts/e2e-zen.py --browser zen-browser     # 12 real-browser scenarios
python3 scripts/e2e-zen.py --browser firefox         # Firefox 162 / ESR
python3 scripts/e2e-zen.py --only url-cleaning --keep
```

## Automated coverage map

### Core (`crates/zen-shield-core`, 60 tests)

| Contract requirement | Coverage |
|---|---|
| Schema 3 config keys unchanged; validation/clamp/migration | `engine::config_defaults_explicit_values_and_threshold_clamp`, `old_config_json_with_removed_ua_and_canvas_keys_deserializes`, JS migration tests |
| `ClearLearned` clears learned/etag/CNAME, preserves user overrides + config/stats | `engine::clear_learned_preserves_overrides_and_clears_etag_index`, JS background clearLearned test, E2E `persistence-clear-learned`, `popup-ui-backup-diagnostics` |
| `ResetStats` zeros counters; init/update/retry never reset stats | `engine::reset_stats_zeroes_counters_and_init_update_preserve_stats`, JS background resetStats test, E2E `backup-import-reset` |
| `Init` snapshot invalid/malformed/oversized (>500) returns `invalid_snapshot` and leaves engine unchanged; valid prunes TTL; None keeps learner | `engine::init_rejects_invalid_snapshots_and_leaves_engine_unchanged`, `init_still_imports_valid_snapshot`, `init_none_keeps_learner_and_valid_snapshot_prunes_ttl`, JS background invalid_snapshot + malformed/oversized tests, E2E `corrupt-snapshot-recovery` |
| `ImportState`/`ExportState` versioned validation + TTL prune/caps | `engine::import_state_rejects_malformed_without_corrupting_state`, `import_state_rejects_oversized_and_wrong_version_and_prunes_ttl`, `export_state_trims_old_records_and_caps_domains` |
| 30-day TTL prune/effective state/GetState/export/import; expired lookup acts Allow | `engine::ttl_prunes_getstate_export_and_lookup_cleans_expired_records`, `heuristic::expires_old_records_and_caps_snapshot_domains` |
| Bounded eTag LRU (2048) and prune on domain removal | `heuristic::etag_index_is_bounded_lru_and_pruned_on_domain_removal` |
| URL cleaner main-frame GET only; POST/PUT untouched; redirector unwrap+clean target; OAuth/SSO/payment/signed bypass; amazon/spotify/netflix/dropbox/notamazon fixtures | `url_cleaner::*` (7 tests), `engine::on_before_request_method_only_cleans_main_frame_get`, `url_cleaner_config_toggles_in_clean_url_and_before_request`, JS fixtures (`core-fixtures.test.mjs`, `url_cleaner_cases.json`), E2E `url-cleaning` |
| Unsafe cleaned targets (private/loopback/metadata CIDR/IPv6 forms, WHATWG authority quirks: backslash/userinfo and percent-encoded host digits) cancel `unsafe_redirect` with no redirect_url | `engine::unsafe_redirect_targets_are_cancelled`, `url_cleaner` hardened authority tests, E2E `lan-guard-domain-block` (127.0.0.1 + 169.254.169.254 + `127.0.0.1\\@example.com` + `%31%32%37.0.0.1` gadgets) |
| Main-frame Block cancels; allowlisted main-frame skips all actions/headers | `engine::main_frame_block_allowlist_and_header_skip_cases`, `pause_on_site_allowlist_bypasses_all_modules`, JS background main_frame/allowlist tests, E2E `headers-gpc-referer-allowlist`, `lan-guard-domain-block` |
| Set-Cookie strip counts `cookieblocked` once per response; stats only real mutations | `engine::set_cookie_stripping_counts_cookieblocked_once_per_response`, `stats_count_only_real_mutations`, E2E `cookieblock-headers` |
| `learned_trackers` counts active non-Allow learned/override records | `engine::learned_trackers_excludes_allow_overrides_and_counts_active` |
| Honest CNAME static-suffix learning (does not poison victim first party) | `engine::cname_learning_uses_static_suffix_only_and_does_not_poison_victim`, `learn_cname_toggle_and_cname_block_toggle` |
| NAT64 `64:ff9b::/96` + 6to4 `2002::/16` + existing private ranges | `lan_guard::detects_nat64_and_6to4_embedded_private_ipv4`, `detects_ipv4_ipv6_mapped_and_obfuscated_private_hosts`, `blocks_public_to_private_but_allows_same_origin_and_local_dev` |
| Granular 17 booleans + threshold 2–5 + DNS timeout behavior | `engine::*toggle*` tests, `heuristic::respects_and_clamps_tracking_threshold`, `core_toggle_cases.json`, E2E `toggle-matrix` + targeted toggles |
| WASM ABI bounds, alloc/dealloc, malformed JSON | `zen-shield-wasm` 3 tests, JS `shield-wasm-bridge.test.mjs` |
| `#![forbid(unsafe_code)]`, no regex crate, WASM <= 230 KiB | `cargo clippy`, `scripts/check-sizes.sh`, repo-hygiene size budget |

### Background / WASM bridge (`extensions/zen-shield-ext`)

| Requirement | Coverage (JS tests + E2E) |
|---|---|
| Generation-tagged `initShieldWasm`: late/timed-out init cannot overwrite new exports; reset drops live exports; pending calls `not_ready`; buffers freed | `shield-wasm-bridge.test.mjs` generation race / timeout / reset tests |
| State envelope: `ready,error,revision,host,isHttp,paused,burnOnClose,config,stats,domains,diagnostics`; domain `state/effectiveState/seenSites/signals` | `shield-background` getState contract test, E2E popup state |
| Serialized mutation queue, monotonic `revision`, `baseRevision` → `stale_revision`, persist before core, rollback only when revision unchanged | `shield-background` revision queue / storage-before-core / rollback tests, `shield-popup` stale_revision refresh, E2E backup/reset |
| `clearLearned` (pre-export → clear_learned → export_state → persist → revision), storage failure rolls core back via `import_state`, preserves old snapshot/revision, returns error; `resetStats`; `resetConfig` keeps learner/stats | `shield-background` clearLearned/resetStats/resetConfig tests + Wave 3 rollback regression, E2E `backup-import-reset` |
| List caps: `updateConfig` >256 entries → `invalid_config`, `importSettings` >256 entries → `invalid_backup`, both atomic (256 accepted); popup Site list cap inline error | `shield-background` Wave 3 list cap test, `shield-popup` site list cap handling, E2E `backup-import-reset` |
| `now_ms` forwarded to every time-sensitive core payload (init/init retry, update_config via update/reset/pause/burn/import/rollback, clear_learned, export_state, import_state, reset_stats, set_domain_override, get_state) | `shield-background` Wave 3 now_ms forwarding test + getState TTL test; Rust TTL tests |
| `exportSettings` config-only backup schema 1; `importSettings` strict atomic validation (`invalid_backup`, no mutation) | `shield-background` export/import tests, `shield-popup` backup UI test, E2E `backup-import-reset`, `popup-ui-backup-diagnostics` |
| `setDomainOverride` (auto/allow/cookieblock/block), snapshot rollback on failure | `shield-background` setDomainOverride/rollback tests, `shield-popup` domain rules tests, E2E `cookieblock-headers` |
| WASM init timeout 2000ms, fail-open, retry new generation, `invalid_snapshot` clear+retry, startup origin fallback; main-frame initiator uses only browser-reported origin/document (no stale tab URL fallback) | `shield-background` init lifecycle, invalid_snapshot, malformed/oversized snapshot, timeout/retry tests, E2E `corrupt-snapshot-recovery`, `wasm-failure-failopen`, `lan-guard-domain-block` typed private nav |
| DNS single-flight cleanup in `finally`, hung timeout eviction, no error negative cache, cached/negative skip when sub-toggles off, configured timeout | `shield-background` DNS guard tests (12) + hung inflight/late resolution tests, E2E `lan-guard-domain-block` |
| URL/LAN/header pipelines: method forwarded, main-frame flags, unsafe redirect cancel, allowlist, Set-Cookie stats, ws/wss | `shield-background` pipeline tests, E2E `url-cleaning`, `headers-gpc-referer-allowlist`, `cookieblock-headers`, `lan-guard-domain-block` |
| Site wipe: host + suffix-matched open tabs, `browsingData` hostnames + `executeScript` cleanup (`localStorage`, `sessionStorage`, Cache API, IndexedDB), failures reported | `shield-background` site wipe expansion/failure tests, E2E `site-wipe-cache` (open 127 tab cleared; localhost preserved) |
| Burn-on-close suffix-aware last matching tab wipe, sibling/parent preserved, failures swallowed | `shield-background` burn-on-close suffix/last-tab tests, E2E `site-wipe-cache` |
| Clear cache `{action:"clearCache"}` reloads active http(s) tab; errors `clear_failed` | `shield-background` clearCache tests, E2E `site-wipe-cache` |
| Diagnostics privacy: counts/versions/status only, no hosts/domains/URLs; raw error strings sanitized to safe tokens/null in copied JSON | `shield-background` diagnostics shape/sanitize tests, `shield-popup` diagnostics privacy + Wave 3 sanitization test, E2E `popup-ui-backup-diagnostics` |
| Manifest v1.0.0, strict CSP, `data_collection_permissions.required:["none"]`, permissions audit, no content scripts/native/notifications | `repo-hygiene` manifest test, `npm run lint:ext` |
| No polling; event-driven tabs/storage/focus listeners | `shield-background` event-driven test, `shield-popup` timers test |

### Popup (`popup.html/css/js`)

| Requirement | Coverage |
|---|---|
| 360px sticky header + sticky tabs, `max-height:600px`, scroll container | `shield-popup` v1.0 shell CSS test, E2E `popup-ui-backup-diagnostics` |
| Contrast tokens (`#7d899c` light / `#7f8ca0` dark off-switch ≥3:1), deduped SR hint, ≥32px controls, tab semantics, reduced motion | `shield-popup` CSS/token/a11y tests |
| Ready gating (`!ready` disables all settings/domain/site controls, visible "Protection is unavailable…", Retry works) | `shield-popup` `!ready` test, E2E `wasm-failure-failopen` |
| Header Refresh icon (`aria-label` Clear cache and reload tab) | `shield-popup` Clear cache test, repo-hygiene |
| Site card: Pause/Resume, subtle Clear site data with inline confirm copy/buttons, Internal page copy, burn switch | `shield-popup` site action/wipe tests, E2E `site-wipe-cache` |
| Stats 2×2 grid + "This session", Reset stats, Reset learned confirm copy/cancel/confirm/single-flight | `shield-popup` stats/reset-learned test, E2E `backup-import-reset`, `popup-ui-backup-diagnostics` |
| Settings cards: 17 booleans, threshold, DNS number, parent/child disabling, CNAME label/hint | `shield-popup` wiring/dependency tests, E2E `toggle-matrix` |
| Sites card: paused/burn lists add/remove, normalization/validation, empty states, `baseRevision` | `shield-popup` Sites card test, E2E `headers-gpc-referer-allowlist` (pause/resume) |
| Backup & diagnostics: export textarea + Copy JSON, import apply/error, copy diagnostics privacy + output | `shield-popup` backup tests, E2E `popup-ui-backup-diagnostics` |
| Domain rules: 4-state Auto/Allow/Block cookies/Block reachable, Auto vs Allow visual distinction, search, filter chips All/Manual/Blocked, "Seen on N sites", inline Why line | `shield-popup` domain list/search/filter/why test, E2E `popup-ui-backup-diagnostics` |
| Optimistic mutations send `baseRevision`, `stale_revision` refreshes + toasts, errors refresh instead of restoring stale state | `shield-popup` stale_revision + override rollback tests |
| No inline scripts/handlers/styles, no polling timers, helpers on `globalThis.__zenShieldPopup` | `shield-popup` static/timers tests, repo-hygiene |

### Scripts, packaging, CI and docs

| Requirement | Coverage |
|---|---|
| `scripts/bench-latency.mjs` clean-URL case uses `is_main_frame:true` + `method:"GET"`, verifies `redirect_url`, JSON shape stable, `docs/benchmarks/latency.json` n=1000 | `repo-hygiene` bench tests + commit data file; `node scripts/bench-latency.mjs --n 1000 --json` |
| `scripts/smoke-zen.py` fails on `timed_out_early` and missing expected addon | `repo-hygiene` smoke test; `python3 scripts/smoke-zen.py --browser zen-browser` |
| `scripts/e2e-zen.py` executable, Python stdlib only, Marionette raw TCP protocol 3, temp HOME/profile, XPI sideload + temp-addon fallback, local HTTP server (127.0.0.1 + localhost + localDomains public.test/rebind.test/www.google.com), `--browser`, `--only`, `--keep`, cleanup, JSON summary, nonzero on failure | 12 E2E scenarios (below); `repo-hygiene` syntax/help/list checks; run on Zen 1.28b and Firefox 162 |
| CI single-product workflow: Rust fmt/clippy/test, WASM build, package, size, lint, lint:ext, JS tests, script syntax, bench, charts, artifacts, smoke + E2E on Firefox ESR | `repo-hygiene` CI test; `.github/workflows/ci.yml` |
| Repo hygiene: no removed-product refs anywhere (scan includes `crates/`, `extensions/` and this test file itself; forbidden regex assembled from fragments so no removed-product literal exists in the test source), assets present, package.json v1.0.0 | `repo-hygiene` tests (all files scanned, self-included) |
| Packaging only zen-shield XPI, required files, no `--offline`, WASM ≤ 230 KiB | `scripts/package-shield.sh`, `scripts/check-sizes.sh`, repo-hygiene |

## Real-browser E2E scenarios (`scripts/e2e-zen.py`)

| E2E test | Contract scenarios exercised | Verified on Zen 1.28b | Verified on Firefox 162 |
|---|---|---|---|
| `url-cleaning` | utm/fbclid strip, url_strip_params off, OAuth/SSO/payment/signed bypass, google.com/url unwrap+clean, url_unwrap_redirects off, POST main-frame untouched (tracking params + non-GET), url_cleaner_enabled/enabled off | PASS | PASS |
| `headers-gpc-referer-allowlist` | Sec-GPC on/off, Referer trim on/off (unsafe-url), main-frame allowlist pause skips GPC + URL clean, subresource allowlisted origin, pause/resume subdomain ancestor removal, domain override state/effective reflected | PASS | PASS |
| `cookieblock-headers` | Domain cookieblock strips Cookie header + Set-Cookie, `cookieblocked` stat increments, `cookie_protection_enabled` off preserves cookies | PASS | PASS |
| `tracker-learning-toggles` | Cookie/query/ETag learning toggles, threshold 3 vs 2 promotion, seenSites/signals, heuristic_enabled off, strict_block_learned → Block + request cancel | PASS | PASS |
| `persistence-clear-learned` | Config/lists/overrides/learned survive browser restart (same profile), clearLearned clears learned snapshot, preserves manual override/config/stats | PASS | PASS |
| `corrupt-snapshot-recovery` | Seed corrupt snapshot via popup storage + restart → ready/fallback; oversized (>500) snapshot → bounded/fallback | PASS | PASS |
| `site-wipe-cache` | `127.0.0.1` wipe clears cookie + localStorage + IndexedDB (open-tab executeScript + browsingData) and leaves `localhost` data + sibling tab intact; burn-on-close waits for last matching tab, wipes cookie, sibling preserved; clearCache ok | PASS | PASS |
| `lan-guard-domain-block` | Direct address-bar loopback allowed; google.com/url gadget to 127.0.0.1 + 169.254.169.254 cancelled before network; URL-cleaner bypass probes (`q=http://127.0.0.1:PORT\@example.com/`, `q=http://%31%32%37.0.0.1:PORT/pcthit`) blocked with no local-server request; typed address-bar private nav after public.test page in same tab without about:blank reset succeeds; public page → literal private subresource blocked; `lan_block_private_ips` off, `lan_guard_enabled` off allow; DNS rebinding via localDomains resolve block + `lan_block_dns_rebinding` off; main-frame Block override cancels | PASS | PASS |
| `wasm-failure-failopen` | Corrupt `zen_shield.wasm` in copied XPI fresh profile → ready false/error, pages load fail-open, popup shows Protection unavailable + enabled Retry, settings disabled, Retry stays fail-open | PASS | PASS |
| `backup-import-reset` | Export schema 1 config-only JSON; import valid json + backup object; invalid imports (malformed/schema/bad types) atomic `invalid_backup`; resetConfig resets config+lists, keeps learned+stats; resetStats zeroes counters | PASS | PASS |
| `toggle-matrix` | All 17 booleans toggle via updateConfig; threshold/dns numbers clamp (4→4, 9→5, 1→2; 45→45, 999→250, 1→10); popup DOM exposes all 19 controls; behavioral checks above | PASS | PASS |
| `popup-ui-backup-diagnostics` | Popup sticky/max-height/ids, export button fills JSON, diagnostics JSON has no host/domain/URL leaks, clear-learned confirm copy + Cancel keeps + Confirm clears while manual override kept | PASS | PASS |

Notes / platform caveats observed during E2E:

- Firefox's `browsingData.remove({hostnames})` clears cookies for IP/loopback hosts but does not clear `localStorage`/IndexedDB for those hosts; zen-shield complements wipe with open-tab `executeScript` cleanup (verified by E2E on an open `127.0.0.1` tab). Burn-on-close after the last matching tab is closed therefore verifies cookie wipe + sibling preservation (no open matching tab remains for script cleanup).
- E2E uses Firefox `network.dns.localDomains` (`public.test`, `www.google.com`, `rebind.test`) mapped to the local fixture server to exercise public-host URL cleaning, redirect unwrap and DNS-rebinding guard offline; navigation resets through `about:blank` between public-host tests so localDomains addresses do not trip the DNS-rebinding guard on consecutive address-bar navigations.
- Release Firefox builds reject unsigned sideloads; `e2e-zen.py` falls back to `AddonManager.installTemporaryAddon` in chrome context (same profile UUID/storage across restarts). `smoke-zen.py` runs on Zen locally and Firefox ESR in CI (unsigned sideload supported there).
- `heuristic_learn_cname` / `lan_block_cname_cloaking` live CNAME synthesis requires DNS fixtures not available offline; covered by Rust CNAME tests and E2E config/control roundtrip in `toggle-matrix`.
- `lan_guard_enabled`/`lan_block_private_ips`/`lan_block_dns_rebinding` are verified behaviorally in E2E; `dns_timeout_ms` via config clamp + unit DNS timeout tests (fake clock).

## Manual / visual checks

- `npm run charts` / `npm run visuals` regenerate docs assets from final `latency.json` and popup.
- Inspect popup light/dark at 360px width (scroll container, sticky header/tabs, no horizontal clipping, Auto vs Allow distinction).
- `npm run lint:ext` passes with zero errors/warnings (manifest data consent included).
- Run `rg` scan for removed product references across repo (excluding node_modules/target/dist) — repo-hygiene enforces this in tests; the test file itself is scanned and contains no contiguous removed-product literal.
