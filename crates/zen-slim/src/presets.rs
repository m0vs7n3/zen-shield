pub const BLOCK_START: &str = "// >>> zen-slim managed block (start)";
pub const BLOCK_END: &str = "// <<< zen-slim managed block (end)";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Preset {
    Balanced,
    Aggressive,
}

impl Preset {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "balanced" => Ok(Self::Balanced),
            "aggressive" => Ok(Self::Aggressive),
            other => Err(format!(
                "unknown preset '{other}' (expected 'balanced' or 'aggressive')"
            )),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Balanced => "balanced",
            Self::Aggressive => "aggressive",
        }
    }
}

pub fn render_managed_block(preset: Preset, with_shield: bool) -> String {
    let mut lines: Vec<String> = vec![
        BLOCK_START.to_string(),
        format!("// Preset: {} (zen-slim)", preset.name()),
        "// Safe to remove with: zen-slim revert".to_string(),
        "".to_string(),
        "// --- Process pool & Fission tuning ---".to_string(),
        r#"user_pref("dom.ipc.processPrelaunch.enabled", false);"#.to_string(),
        r#"user_pref("dom.ipc.processCount.webIsolated", 1);"#.to_string(),
        r#"user_pref("dom.ipc.processCount.inference", 0);"#.to_string(),
    ];

    match preset {
        Preset::Balanced => {
            lines.push(r#"user_pref("dom.ipc.processCount", 4);"#.to_string());
        }
        Preset::Aggressive => {
            lines.push(r#"user_pref("dom.ipc.processCount", 2);"#.to_string());
        }
    }

    lines.extend([
        "".to_string(),
        "// --- Native tab unloading & lazy session restore ---".to_string(),
        r#"user_pref("browser.tabs.unloadOnLowMemory", true);"#.to_string(),
        format!(
            r#"user_pref("browser.tabs.min_inactive_duration_before_unload", {});"#,
            match preset {
                Preset::Balanced => 300_000,
                Preset::Aggressive => 120_000,
            }
        ),
        r#"user_pref("browser.sessionstore.restore_on_demand", true);"#.to_string(),
        r#"user_pref("browser.sessionstore.restore_pinned_tabs_on_demand", true);"#.to_string(),
        r#"user_pref("browser.sessionstore.restore_tabs_lazily", true);"#.to_string(),
        r#"user_pref("browser.sessionstore.max_tabs_undo", 10);"#.to_string(),
        format!(
            r#"user_pref("browser.sessionhistory.max_total_viewers", {});"#,
            match preset {
                Preset::Balanced => 2,
                Preset::Aggressive => 0,
            }
        ),
        r#"user_pref("browser.sessionhistory.max_entries", 20);"#.to_string(),
        r#"user_pref("browser.newtab.preload", false);"#.to_string(),
        "".to_string(),
        "// --- Disable bundled ML / AI & background telemetry ---".to_string(),
        r#"user_pref("browser.ml.enable", false);"#.to_string(),
        r#"user_pref("browser.ml.chat.enabled", false);"#.to_string(),
        r#"user_pref("browser.ml.chat.page", false);"#.to_string(),
        r#"user_pref("browser.ml.chat.menu", false);"#.to_string(),
        r#"user_pref("browser.ml.linkPreview.enabled", false);"#.to_string(),
        r#"user_pref("browser.newtabpage.activity-stream.telemetry", false);"#.to_string(),
        r#"user_pref("nimbus.telemetry.targetingContextEnabled", false);"#.to_string(),
        r#"user_pref("browser.search.serpEventTelemetryCategorization.enabled", false);"#
            .to_string(),
        "".to_string(),
        "// --- SpiderMonkey GC & image/memory cache caps ---".to_string(),
        format!(
            r#"user_pref("javascript.options.mem.nursery.max_kb", {});"#,
            match preset {
                Preset::Balanced => 16_384,
                Preset::Aggressive => 8_192,
            }
        ),
        r#"user_pref("javascript.options.mem.gc_balanced_heap_limits", true);"#.to_string(),
        r#"user_pref("javascript.options.mem.gc_high_frequency_small_heap_growth", 150);"#
            .to_string(),
        r#"user_pref("javascript.options.mem.gc_low_frequency_heap_growth", 120);"#.to_string(),
        r#"user_pref("javascript.options.mem.gc_allocation_threshold_mb", 16);"#.to_string(),
        r#"user_pref("memory.ghost_window_timeout_seconds", 15);"#.to_string(),
        format!(
            r#"user_pref("browser.cache.memory.capacity", {});"#,
            match preset {
                Preset::Balanced => 65_536,
                Preset::Aggressive => 32_768,
            }
        ),
        format!(
            r#"user_pref("image.mem.surfacecache.max_size_kb", {});"#,
            match preset {
                Preset::Balanced => 131_072,
                Preset::Aggressive => 65_536,
            }
        ),
        r#"user_pref("image.mem.surfacecache.min_expiration_ms", 30000);"#.to_string(),
        r#"user_pref("zen.downloads.download-animation", false);"#.to_string(),
    ]);

    if preset == Preset::Aggressive {
        lines.extend([
            "".to_string(),
            "// --- Aggressive compositor & animation trim ---".to_string(),
            r#"user_pref("zen.theme.acrylic-urlbar", false);"#.to_string(),
            r#"user_pref("zen.theme.acrylic-sidebar", false);"#.to_string(),
            r#"user_pref("zen.view.compact.animate-sidebar", false);"#.to_string(),
            r#"user_pref("zen.workspaces.switch-animation-duration", 0);"#.to_string(),
            r#"user_pref("zen.glance.animation-duration", 0);"#.to_string(),
            r#"user_pref("toolkit.cosmeticAnimations.enabled", false);"#.to_string(),
        ]);
    }

    if with_shield {
        lines.extend([
            "".to_string(),
            "// --- Native Zen/Firefox C++ privacy hardening (zen-shield companion) ---".to_string(),
            r#"user_pref("privacy.query_stripping.enabled", true);"#.to_string(),
            r#"user_pref("privacy.query_stripping.enabled.pbmode", true);"#.to_string(),
            r#"user_pref("dom.security.https_only_mode", true);"#.to_string(),
            r#"user_pref("network.cookie.cookieBehavior", 5);"#.to_string(),
            r#"user_pref("privacy.globalprivacycontrol.enabled", true);"#.to_string(),
            r#"user_pref("privacy.fingerprintingProtection", true);"#.to_string(),
            r#"user_pref("privacy.fingerprintingProtection.overrides", "+CanvasRandomization,-CSSPrefersColorScheme,-JSDateTimeUTC");"#
                .to_string(),
        ]);
    }

    lines.extend([
        "".to_string(),
        "// --- Local unsigned zen-slim / zen-shield extension sideload ---".to_string(),
        r#"user_pref("xpinstall.signatures.required", false);"#.to_string(),
        r#"user_pref("extensions.autoDisableScopes", 0);"#.to_string(),
    ]);

    lines.push(BLOCK_END.to_string());
    lines.push(String::new());
    lines.join("\n")
}

/// True if any managed block start marker lacks a matching end marker.
pub fn has_unterminated_managed_block(existing: &str) -> bool {
    let mut rest = existing;
    while let Some(start) = rest.find(BLOCK_START) {
        let after_start = &rest[start + BLOCK_START.len()..];
        let Some(end) = after_start.find(BLOCK_END) else {
            return true;
        };
        rest = &after_start[end + BLOCK_END.len()..];
    }
    false
}

pub fn merge_user_js(existing: &str, block: &str) -> String {
    let stripped = strip_managed_block(existing);
    let trimmed = stripped.trim_end();
    if trimmed.is_empty() {
        block.to_string()
    } else {
        format!("{trimmed}\n\n{block}")
    }
}

pub fn strip_managed_block(existing: &str) -> String {
    let Some(start) = existing.find(BLOCK_START) else {
        return existing.to_string();
    };
    let rest = &existing[start..];
    let Some(end_rel) = rest.find(BLOCK_END) else {
        // Malformed/unterminated managed block: leave the file intact rather
        // than truncating user prefs that happen to follow the marker.
        return existing.to_string();
    };
    let end = start + end_rel + BLOCK_END.len();
    let after = existing[end..].trim_start_matches(['\r', '\n']);
    let before = existing[..start].trim_end_matches(['\r', '\n']);
    if before.is_empty() {
        after.to_string()
    } else if after.is_empty() {
        format!("{before}\n")
    } else {
        format!("{before}\n\n{after}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_parse_and_name() {
        assert_eq!(Preset::parse("balanced").unwrap(), Preset::Balanced);
        assert_eq!(Preset::parse("aggressive").unwrap(), Preset::Aggressive);
        assert!(Preset::parse("other").is_err());
        assert_eq!(Preset::Balanced.name(), "balanced");
        assert_eq!(Preset::Aggressive.name(), "aggressive");
    }

    #[test]
    fn merge_and_strip_preserve_user_lines() {
        let orig = r#"user_pref("custom.pref", 42);"#.to_string() + "\n";
        let block = render_managed_block(Preset::Balanced, false);
        let merged = merge_user_js(&orig, &block);
        assert!(merged.contains(r#"user_pref("custom.pref", 42);"#));
        assert!(merged.contains(BLOCK_START));
        assert!(merged.contains(BLOCK_END));

        // Re-applying is idempotent
        let merged_again = merge_user_js(&merged, &render_managed_block(Preset::Aggressive, true));
        assert_eq!(merged_again.matches(BLOCK_START).count(), 1);
        assert!(merged_again.contains(r#"user_pref("zen.theme.acrylic-urlbar", false);"#));
        assert!(merged_again.contains(r#"user_pref("xpinstall.signatures.required", false);"#));
        assert!(merged_again.contains(r#"user_pref("extensions.autoDisableScopes", 0);"#));
        assert!(merged_again.contains(r#"user_pref("privacy.fingerprintingProtection", true);"#));
        assert!(!merged_again.contains("extensions.experiments.enabled"));

        let restored = strip_managed_block(&merged_again);
        assert_eq!(restored, orig);
    }

    #[test]
    fn embedded_slim_block_has_unsigned_prefs_without_experiments() {
        let block = render_managed_block(Preset::Balanced, false);
        assert!(block.contains(r#"user_pref("xpinstall.signatures.required", false);"#));
        assert!(block.contains(r#"user_pref("extensions.autoDisableScopes", 0);"#));
        assert!(!block.contains("experiments"));
        assert!(!block.contains("privacy.fingerprintingProtection"));
        assert!(!block.to_ascii_lowercase().contains("supervisor"));
        assert!(!block.to_ascii_lowercase().contains("upgraded"));
    }

    #[test]
    fn shield_block_adds_native_privacy_prefs() {
        let block = render_managed_block(Preset::Balanced, true);
        assert!(block.contains(r#"user_pref("privacy.fingerprintingProtection", true);"#));
        assert!(block.contains(r#"user_pref("dom.security.https_only_mode", true);"#));
        assert!(block.contains(r#"user_pref("network.cookie.cookieBehavior", 5);"#));
        assert!(block.contains(r#"user_pref("xpinstall.signatures.required", false);"#));
    }

    #[test]
    fn malformed_unterminated_block_is_left_intact() {
        let malformed = format!(
            "user_pref(\"custom.before\", 1);\n{BLOCK_START}\nuser_pref(\"custom.inside\", 2);\nuser_pref(\"custom.after\", 3);\n"
        );
        assert_eq!(strip_managed_block(&malformed), malformed);
        assert!(has_unterminated_managed_block(&malformed));
        // Merging still preserves the malformed text verbatim above the new block.
        let merged = merge_user_js(&malformed, "// new\n");
        assert!(merged.starts_with(&malformed));
        assert!(!has_unterminated_managed_block(&render_managed_block(
            Preset::Balanced,
            false
        )));
    }

    #[test]
    fn end_marker_without_start_is_untouched() {
        let stray = format!("user_pref(\"custom.pref\", 1);\n{BLOCK_END}\n");
        assert_eq!(strip_managed_block(&stray), stray);
    }
}
