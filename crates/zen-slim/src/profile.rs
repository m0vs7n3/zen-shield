use std::fs;
use std::path::{Path, PathBuf};

use crate::presets::{merge_user_js, render_managed_block, strip_managed_block, Preset};

pub const EXT_ID: &str = "zen-slim@neonbrowser.org";
pub const POWER_EXT_ID: &str = "zen-slim-power@neonbrowser.org";
pub const SHIELD_EXT_ID: &str = "zen-shield@neonbrowser.org";
pub const HOST_NAME: &str = "zen_slim_host";

pub fn home_dir() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "HOME environment variable is not set".to_string())
}

pub fn default_profile_dir() -> Result<PathBuf, String> {
    let base = home_dir()?.join(".config/zen");
    let ini = base.join("profiles.ini");
    let content =
        fs::read_to_string(&ini).map_err(|e| format!("failed to read {}: {e}", ini.display()))?;

    let mut current_path: Option<String> = None;
    let mut current_is_rel = true;
    let mut current_default = false;
    let mut first_path: Option<PathBuf> = None;
    let mut default_path: Option<PathBuf> = None;

    for raw in content.lines() {
        let line = raw.trim();
        if line.starts_with('[') && line.ends_with(']') {
            if let Some(p) = current_path.take() {
                let resolved = if current_is_rel {
                    base.join(&p)
                } else {
                    PathBuf::from(&p)
                };
                if first_path.is_none() {
                    first_path = Some(resolved.clone());
                }
                if current_default && (resolved.join("prefs.js").exists() || default_path.is_none())
                {
                    default_path = Some(resolved);
                }
            }
            current_is_rel = true;
            current_default = false;
        } else if let Some(val) = line.strip_prefix("Path=") {
            current_path = Some(val.to_string());
        } else if let Some(val) = line.strip_prefix("IsRelative=") {
            current_is_rel = val != "0";
        } else if let Some(val) = line.strip_prefix("Default=") {
            if val == "1" {
                current_default = true;
            }
        }
    }

    if let Some(p) = current_path.take() {
        let resolved = if current_is_rel {
            base.join(&p)
        } else {
            PathBuf::from(&p)
        };
        if first_path.is_none() {
            first_path = Some(resolved.clone());
        }
        if current_default && default_path.is_none() {
            default_path = Some(resolved);
        }
    }

    default_path
        .or(first_path)
        .ok_or_else(|| format!("no Zen profiles found in {}", ini.display()))
}

#[allow(clippy::too_many_arguments)]
pub fn apply_preset(
    profile: &Path,
    preset: Preset,
    with_extension: bool,
    with_shield: bool,
    xpi_path: Option<&Path>,
    shield_xpi_path: Option<&Path>,
    host_manifest_dir: Option<&Path>,
    dry_run: bool,
) -> Result<(), String> {
    let home = home_dir()?;
    apply_preset_with_home(
        profile,
        &home,
        preset,
        with_extension,
        with_shield,
        xpi_path,
        shield_xpi_path,
        host_manifest_dir,
        dry_run,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_preset_with_home(
    profile: &Path,
    home: &Path,
    preset: Preset,
    with_extension: bool,
    with_shield: bool,
    xpi_path: Option<&Path>,
    shield_xpi_path: Option<&Path>,
    host_manifest_dir: Option<&Path>,
    dry_run: bool,
) -> Result<(), String> {
    let block = render_managed_block(preset, with_extension, with_shield);
    let user_js_path = profile.join("user.js");
    let backup_path = profile.join("user.js.zen-slim.bak");

    let existing = fs::read_to_string(&user_js_path).unwrap_or_default();
    let merged = merge_user_js(&existing, &block);

    if dry_run {
        println!("--- DRY RUN: {} ---\n{merged}", user_js_path.display());
        if with_extension {
            println!("Would install extension ID: {EXT_ID}");
            println!("Would register native messaging host: {HOST_NAME}");
        }
        if with_shield {
            println!("Would install extension ID: {SHIELD_EXT_ID}");
        }
        return Ok(());
    }

    fs::create_dir_all(profile)
        .map_err(|e| format!("failed to create profile {}: {e}", profile.display()))?;

    if user_js_path.exists() && !backup_path.exists() {
        fs::copy(&user_js_path, &backup_path)
            .map_err(|e| format!("failed to back up user.js: {e}"))?;
        println!("Backed up existing user.js -> {}", backup_path.display());
    }

    fs::write(&user_js_path, &merged)
        .map_err(|e| format!("failed to write {}: {e}", user_js_path.display()))?;
    println!(
        "Applied '{}' preset to {}",
        preset.name(),
        user_js_path.display()
    );

    if with_extension {
        let src_xpi = resolve_xpi_path(
            xpi_path,
            "extensions/zen-slim-ext/dist",
            EXT_ID,
            "./scripts/package-ext.sh",
        )?;
        let ext_dir = profile.join("extensions");
        fs::create_dir_all(&ext_dir)
            .map_err(|e| format!("failed to create {}: {e}", ext_dir.display()))?;
        let dest_xpi = ext_dir.join(format!("{EXT_ID}.xpi"));
        fs::copy(&src_xpi, &dest_xpi).map_err(|e| {
            format!(
                "failed to copy {} -> {}: {e}",
                src_xpi.display(),
                dest_xpi.display()
            )
        })?;
        println!("Installed extension -> {}", dest_xpi.display());

        let manifest_path = install_native_host_manifest_in(home, host_manifest_dir)?;
        println!(
            "Registered native messaging host -> {}",
            manifest_path.display()
        );
    }

    if with_shield {
        let src_xpi = resolve_xpi_path(
            shield_xpi_path,
            "extensions/zen-shield-ext/dist",
            SHIELD_EXT_ID,
            "./scripts/package-shield.sh",
        )?;
        let ext_dir = profile.join("extensions");
        fs::create_dir_all(&ext_dir)
            .map_err(|e| format!("failed to create {}: {e}", ext_dir.display()))?;
        let dest_xpi = ext_dir.join(format!("{SHIELD_EXT_ID}.xpi"));
        fs::copy(&src_xpi, &dest_xpi).map_err(|e| {
            format!(
                "failed to copy {} -> {}: {e}",
                src_xpi.display(),
                dest_xpi.display()
            )
        })?;
        println!("Installed extension -> {}", dest_xpi.display());
    }

    Ok(())
}

fn resolve_xpi_path(
    explicit: Option<&Path>,
    rel_dir: &str,
    ext_id: &str,
    hint_cmd: &str,
) -> Result<PathBuf, String> {
    if let Some(p) = explicit {
        if p.exists() {
            return Ok(p.to_path_buf());
        }
        return Err(format!("extension XPI not found: {}", p.display()));
    }
    let cwd_default = PathBuf::from(rel_dir).join(format!("{ext_id}.xpi"));
    if cwd_default.exists() {
        return Ok(cwd_default);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(repo_guess) = exe
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
        {
            let p = repo_guess.join(rel_dir).join(format!("{ext_id}.xpi"));
            if p.exists() {
                return Ok(p);
            }
        }
    }
    Err(format!(
        "could not locate {ext_id} XPI; run {hint_cmd} or pass explicit --xpi/--shield-xpi"
    ))
}

pub(crate) fn install_native_host_manifest_in(
    home: &Path,
    manifest_dir_override: Option<&Path>,
) -> Result<PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("failed to determine current executable path: {e}"))?;
    let exe = fs::canonicalize(&exe).unwrap_or(exe);

    let libexec = home.join(".local/libexec");
    fs::create_dir_all(&libexec)
        .map_err(|e| format!("failed to create {}: {e}", libexec.display()))?;
    let host_link = libexec.join("zen-slim-host");
    if host_link.exists() || host_link.symlink_metadata().is_ok() {
        let _ = fs::remove_file(&host_link);
    }
    std::os::unix::fs::symlink(&exe, &host_link).map_err(|e| {
        format!(
            "failed to symlink {} -> {}: {e}",
            host_link.display(),
            exe.display()
        )
    })?;

    let manifest_dir = match manifest_dir_override {
        Some(d) => d.to_path_buf(),
        None => home.join(".mozilla/native-messaging-hosts"),
    };
    fs::create_dir_all(&manifest_dir)
        .map_err(|e| format!("failed to create {}: {e}", manifest_dir.display()))?;

    let manifest_path = manifest_dir.join(format!("{HOST_NAME}.json"));
    let manifest = serde_json::json!({
        "name": HOST_NAME,
        "description": "zen-slim Rust memory supervisor and tab discard host",
        "path": host_link.to_string_lossy(),
        "type": "stdio",
        "allowed_extensions": [EXT_ID, POWER_EXT_ID]
    });
    let text = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
    fs::write(&manifest_path, format!("{text}\n"))
        .map_err(|e| format!("failed to write {}: {e}", manifest_path.display()))?;
    Ok(manifest_path)
}

pub(crate) fn revert_preset_at(
    profile: &Path,
    home: &Path,
    manifest_dir_override: Option<&Path>,
) -> Result<(), String> {
    let user_js_path = profile.join("user.js");
    let backup_path = profile.join("user.js.zen-slim.bak");

    if backup_path.exists() {
        fs::rename(&backup_path, &user_js_path)
            .map_err(|e| format!("failed to restore backup: {e}"))?;
        println!("Restored original user.js from {}", backup_path.display());
    } else if user_js_path.exists() {
        let existing = fs::read_to_string(&user_js_path)
            .map_err(|e| format!("failed to read {}: {e}", user_js_path.display()))?;
        let cleaned = strip_managed_block(&existing);
        if cleaned.trim().is_empty() {
            fs::remove_file(&user_js_path)
                .map_err(|e| format!("failed to remove {}: {e}", user_js_path.display()))?;
            println!("Removed {}", user_js_path.display());
        } else {
            fs::write(&user_js_path, cleaned)
                .map_err(|e| format!("failed to update {}: {e}", user_js_path.display()))?;
            println!(
                "Removed zen-slim managed block from {}",
                user_js_path.display()
            );
        }
    } else {
        println!("No user.js found in {}", profile.display());
    }

    for id in [EXT_ID, SHIELD_EXT_ID] {
        let xpi = profile.join("extensions").join(format!("{id}.xpi"));
        if xpi.exists() {
            fs::remove_file(&xpi)
                .map_err(|e| format!("failed to remove {}: {e}", xpi.display()))?;
            println!("Removed extension {}", xpi.display());
        }
    }

    remove_native_host_artifacts(home, manifest_dir_override)?;
    Ok(())
}

fn remove_native_host_artifacts(
    home: &Path,
    manifest_dir_override: Option<&Path>,
) -> Result<(), String> {
    let manifest_dir = match manifest_dir_override {
        Some(d) => d.to_path_buf(),
        None => home.join(".mozilla/native-messaging-hosts"),
    };
    let manifest_path = manifest_dir.join(format!("{HOST_NAME}.json"));
    if manifest_path.exists() {
        fs::remove_file(&manifest_path)
            .map_err(|e| format!("failed to remove {}: {e}", manifest_path.display()))?;
        println!("Removed native host manifest {}", manifest_path.display());
    }

    let host_path = home.join(".local/libexec/zen-slim-host");
    if host_path.symlink_metadata().is_ok() {
        fs::remove_file(&host_path)
            .map_err(|e| format!("failed to remove {}: {e}", host_path.display()))?;
        println!("Removed native host {}", host_path.display());
    }
    Ok(())
}

fn known_extension_label(filename: &str) -> Option<&'static str> {
    match filename {
        "uBlock0@raymondhill.net.xpi" => Some("uBlock Origin (ad/tracker blocker)"),
        "2.0@disconnect.me.xpi" => Some("Disconnect (tracker blocker)"),
        "jid1-MnnxcxisBPnSXQ@jetpack.xpi" => Some("Privacy Badger (tracker blocker)"),
        "jid1-ZAdIEUB7XOzOJw@jetpack.xpi" => {
            Some("DuckDuckGo Privacy Essentials (tracker blocker)")
        }
        "idcac-pub@guus.ninja.xpi" => Some("I still don't care about cookies"),
        "CanvasBlocker@kkapsner.de.xpi" => Some("CanvasBlocker"),
        "addon@darkreader.org.xpi" => Some("Dark Reader (high per-tab CPU/RAM overhead)"),
        "harper@writewithharper.com.xpi" => Some("Harper grammar checker (WASM memory overhead)"),
        "wappalyzer@crunchlabz.com.xpi" => Some("Wappalyzer"),
        "{446900e4-71c2-419f-a6a7-df9c091e268b}.xpi" => Some("Bitwarden"),
        "vpn@proton.ch.xpi" => Some("Proton VPN"),
        "private-relay@firefox.com.xpi" => Some("Firefox Relay"),
        "browser-extension@anonaddy.xpi" => Some("addy.io"),
        "clearcache@michel.de.almeida.xpi" => Some("Clear Cache"),
        "SaveImageAsType@d7om.dev.xpi" => Some("Save Image As Type"),
        "zen-slim@neonbrowser.org.xpi" => Some("zen-slim Tab Unloader"),
        "zen-slim-power@neonbrowser.org.xpi" => Some("zen-slim Power Companion"),
        "zen-shield@neonbrowser.org.xpi" => Some("zen-shield Rust-WASM Privacy & Security"),
        "jid1-BoFifL9Vbdl2zQ@jetpack.xpi" => Some("Decentraleyes (replaced by dFPI / zen-shield)"),
        "{0e10f3d7-07f6-4f12-97b9-9b27e07139a5}.xpi" => {
            Some("Netcraft (replaced by Safe Browsing v5)")
        }
        "{74145f27-f039-47ce-a470-a662b129930a}.xpi" => Some("ClearURLs (upgraded in zen-shield)"),
        "{6c00218c-707a-4977-84cf-36df1cef310f}.xpi" => {
            Some("Port Authority (upgraded in zen-shield)")
        }
        "{a6c4a591-f1b2-4f03-b3ff-767e5bedf4e7}.xpi" => {
            Some("User-Agent Switcher (legacy; unsupported, consider removing)")
        }
        _ => None,
    }
}

pub fn audit_profile(profile: &Path) -> Result<(), String> {
    println!("Profile: {}", profile.display());
    if !profile.exists() {
        return Err(format!(
            "profile directory does not exist: {}",
            profile.display()
        ));
    }

    // 1. Check key prefs across user.js and prefs.js
    let prefs_txt = fs::read_to_string(profile.join("prefs.js")).unwrap_or_default();
    let user_txt = fs::read_to_string(profile.join("user.js")).unwrap_or_default();
    let combined = format!("{prefs_txt}\n{user_txt}");

    println!("\nKey memory/process preferences (effective user.js overrides prefs.js):");
    let keys = [
        "browser.tabs.unloadOnLowMemory",
        "browser.tabs.min_inactive_duration_before_unload",
        "dom.ipc.processPrelaunch.enabled",
        "dom.ipc.processCount",
        "dom.ipc.processCount.webIsolated",
        "browser.ml.enable",
        "browser.sessionhistory.max_total_viewers",
        "javascript.options.mem.nursery.max_kb",
        "privacy.query_stripping.enabled",
        "dom.security.https_only_mode",
        "privacy.fingerprintingProtection",
        "network.cookie.cookieBehavior",
    ];
    for key in keys {
        let needle = format!(r#"user_pref("{key}","#);
        let found = user_txt
            .lines()
            .rev()
            .find(|l| l.trim_start().starts_with(&needle))
            .map(|l| (l.trim(), "user.js"))
            .or_else(|| {
                prefs_txt
                    .lines()
                    .rev()
                    .find(|l| l.trim_start().starts_with(&needle))
                    .map(|l| (l.trim(), "prefs.js"))
            });
        match found {
            Some((line, src)) => println!("  [{src}] {line}"),
            None => println!("  [default] {key}"),
        }
    }
    let _ = combined;

    // 2. Audit installed extensions
    let ext_dir = profile.join("extensions");
    println!("\nInstalled extensions:");
    if !ext_dir.exists() {
        println!("  (none)");
        return Ok(());
    }

    let mut exts: Vec<(String, u64)> = Vec::new();
    for entry in fs::read_dir(&ext_dir).map_err(|e| e.to_string())?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".xpi") {
            continue;
        }
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        exts.push((name, size));
    }
    exts.sort_by_key(|a| std::cmp::Reverse(a.1));

    let total_bytes: u64 = exts.iter().map(|(_, s)| *s).sum();
    let mut blocker_count = 0usize;
    let mut overlap_names = Vec::new();

    for (name, size) in &exts {
        let label = known_extension_label(name).unwrap_or("");
        if matches!(
            name.as_str(),
            "uBlock0@raymondhill.net.xpi"
                | "2.0@disconnect.me.xpi"
                | "jid1-MnnxcxisBPnSXQ@jetpack.xpi"
                | "jid1-ZAdIEUB7XOzOJw@jetpack.xpi"
        ) {
            blocker_count += 1;
            overlap_names.push(label);
        }
        if label.is_empty() {
            println!("  {:>6.2} MiB  {name}", *size as f64 / (1024.0 * 1024.0));
        } else {
            println!(
                "  {:>6.2} MiB  {name}  — {label}",
                *size as f64 / (1024.0 * 1024.0)
            );
        }
    }

    println!(
        "\nTotal: {} extensions ({:.1} MiB on disk)",
        exts.len(),
        total_bytes as f64 / (1024.0 * 1024.0)
    );
    if blocker_count > 1 {
        println!(
            "WARNING: {blocker_count} overlapping content/tracker blockers detected ({}).\n         Running multiple blockers duplicates filter lists and DOM observers in every WebExtensions/content process; keeping uBlock Origin alone saves significant RAM.",
            overlap_names.join(", ")
        );
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(name: &str) -> PathBuf {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "zen-slim-profile-{name}-{}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_xpi(dir: &Path, name: &str) -> PathBuf {
        let p = dir.join(name);
        fs::write(&p, b"fake-xpi").unwrap();
        p
    }

    #[test]
    fn revert_cleans_host_manifest_symlink_and_added_prefs() {
        let root = temp_dir("revert");
        let home = root.join("home");
        let profile = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&profile).unwrap();
        let xpi = make_xpi(&root, "slim.xpi");

        let original = "user_pref(\"custom.keep\", true);\n";
        let user_js = profile.join("user.js");
        fs::write(&user_js, original).unwrap();

        apply_preset_with_home(
            &profile,
            &home,
            Preset::Balanced,
            true,
            false,
            Some(&xpi),
            None,
            None,
            false,
        )
        .unwrap();

        let manifest = home
            .join(".mozilla/native-messaging-hosts")
            .join(format!("{HOST_NAME}.json"));
        let host_link = home.join(".local/libexec/zen-slim-host");
        assert!(manifest.exists());
        assert!(host_link.symlink_metadata().is_ok());
        let applied = fs::read_to_string(&user_js).unwrap();
        assert!(applied.contains("custom.keep"));
        assert!(applied.contains("xpinstall.signatures.required"));

        revert_preset_at(&profile, &home, None).unwrap();

        assert!(!manifest.exists());
        assert!(host_link.symlink_metadata().is_err());
        assert_eq!(fs::read_to_string(&user_js).unwrap(), original);
        assert!(!profile
            .join("extensions")
            .join(format!("{EXT_ID}.xpi"))
            .exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn revert_removes_created_user_js_and_custom_manifest_dir() {
        let root = temp_dir("revert-new");
        let home = root.join("home");
        let profile = root.join("profile");
        let manifest_dir = root.join("custom-hosts");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&profile).unwrap();
        let xpi = make_xpi(&root, "slim.xpi");

        apply_preset_with_home(
            &profile,
            &home,
            Preset::Aggressive,
            true,
            false,
            Some(&xpi),
            None,
            Some(&manifest_dir),
            false,
        )
        .unwrap();

        let user_js = profile.join("user.js");
        let manifest = manifest_dir.join(format!("{HOST_NAME}.json"));
        assert!(user_js.exists());
        assert!(manifest.exists());

        revert_preset_at(&profile, &home, Some(&manifest_dir)).unwrap();

        assert!(!user_js.exists());
        assert!(!manifest.exists());
        assert!(home
            .join(".local/libexec/zen-slim-host")
            .symlink_metadata()
            .is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn revert_leaves_malformed_block_and_removes_host_artifacts() {
        let root = temp_dir("revert-malformed");
        let home = root.join("home");
        let profile = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&profile).unwrap();
        install_native_host_manifest_in(&home, None).unwrap();
        let malformed = "user_pref(\"custom.pref\", 1);\n// >>> zen-slim managed block (start)\nuser_pref(\"custom.after\", 2);\n";
        fs::write(profile.join("user.js"), malformed).unwrap();

        revert_preset_at(&profile, &home, None).unwrap();

        assert_eq!(
            fs::read_to_string(profile.join("user.js")).unwrap(),
            malformed
        );
        assert!(!home
            .join(".mozilla/native-messaging-hosts")
            .join(format!("{HOST_NAME}.json"))
            .exists());
        assert!(home
            .join(".local/libexec/zen-slim-host")
            .symlink_metadata()
            .is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
