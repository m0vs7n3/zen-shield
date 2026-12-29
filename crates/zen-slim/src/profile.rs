use std::fs;
use std::path::{Path, PathBuf};

use crate::presets::{
    has_unterminated_managed_block, merge_user_js, render_managed_block, strip_managed_block,
    Preset, BLOCK_END, BLOCK_START,
};

pub const EXT_ID: &str = "zen-slim@neonbrowser.org";
pub const SHIELD_EXT_ID: &str = "zen-shield@neonbrowser.org";
pub const LEGACY_POWER_EXT_ID: &str = "zen-slim-power@neonbrowser.org";
pub const LEGACY_HOST_NAME: &str = "zen_slim_host";

const PROFILE_INI_CANDIDATES: &[&str] = &[
    ".config/zen/profiles.ini",
    ".var/app/app.zen_browser.zen/.config/zen/profiles.ini",
    "snap/zen-browser/current/.config/zen/profiles.ini",
];

pub fn home_dir() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "HOME environment variable is not set".to_string())
}

pub fn resolve_profile_dir(explicit: Option<&Path>) -> Result<PathBuf, String> {
    let env_override = std::env::var_os("ZEN_PROFILE_DIR").map(PathBuf::from);
    let home = home_dir()?;
    resolve_profile_with(explicit, env_override.as_deref(), &home)
}

pub(crate) fn resolve_profile_with(
    explicit: Option<&Path>,
    env_override: Option<&Path>,
    home: &Path,
) -> Result<PathBuf, String> {
    if let Some(p) = explicit {
        return Ok(p.to_path_buf());
    }
    if let Some(p) = env_override {
        if !p.as_os_str().is_empty() {
            return Ok(p.to_path_buf());
        }
    }
    discover_profile_in(home)
}

pub(crate) fn discover_profile_in(home: &Path) -> Result<PathBuf, String> {
    let mut checked = Vec::new();
    for rel in PROFILE_INI_CANDIDATES {
        let ini = home.join(rel);
        checked.push(ini.display().to_string());
        if ini.is_file() {
            return parse_profiles_ini(&ini);
        }
    }
    Err(format!(
        "no Zen profiles.ini found (checked: {})",
        checked.join(", ")
    ))
}

fn unquote_ini_value(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 {
        let bytes = s.as_bytes();
        let first = bytes[0];
        let last = bytes[s.len() - 1];
        if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
            return s[1..s.len() - 1].to_string();
        }
    }
    s.to_string()
}

fn resolve_ini_path(base: &Path, is_relative: bool, value: &str) -> PathBuf {
    let value = unquote_ini_value(value);
    if is_relative {
        base.join(value)
    } else {
        PathBuf::from(value)
    }
}

fn parse_profiles_ini(ini: &Path) -> Result<PathBuf, String> {
    let content =
        fs::read_to_string(ini).map_err(|e| format!("failed to read {}: {e}", ini.display()))?;
    let base = ini.parent().unwrap_or_else(|| Path::new("."));

    let mut sections: Vec<(String, Vec<(String, String)>)> = Vec::new();
    let mut current_name = String::new();
    let mut current_kv: Vec<(String, String)> = Vec::new();

    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            if !current_name.is_empty() || !current_kv.is_empty() {
                sections.push((current_name.clone(), std::mem::take(&mut current_kv)));
            }
            current_name = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            current_kv.push((key.trim().to_string(), value.trim().to_string()));
        }
    }
    if !current_name.is_empty() || !current_kv.is_empty() {
        sections.push((current_name, current_kv));
    }

    let mut entries: Vec<(PathBuf, bool)> = Vec::new();
    let mut add_entry = |path: PathBuf, is_default: bool| {
        if let Some(existing) = entries.iter_mut().find(|(p, _)| *p == path) {
            existing.1 = existing.1 || is_default;
        } else {
            entries.push((path, is_default));
        }
    };

    for (name, kv) in &sections {
        let get = |key: &str| -> Option<&str> {
            kv.iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))
                .map(|(_, v)| v.as_str())
        };
        if name.starts_with("Install") {
            if let Some(def_raw) = get("Default") {
                let def = unquote_ini_value(def_raw);
                if !def.is_empty() && def != "1" {
                    add_entry(resolve_ini_path(base, true, &def), true);
                }
            }
        }
        if let Some(path_raw) = get("Path") {
            let path = unquote_ini_value(path_raw);
            if path.is_empty() {
                continue;
            }
            let is_relative = get("IsRelative")
                .map(|v| unquote_ini_value(v) != "0")
                .unwrap_or(true);
            let is_default = get("Default")
                .map(|v| unquote_ini_value(v) == "1")
                .unwrap_or(false);
            add_entry(resolve_ini_path(base, is_relative, &path), is_default);
        }
    }

    let has_prefs = |p: &Path| p.join("prefs.js").is_file();
    if let Some((p, _)) = entries
        .iter()
        .find(|(p, is_default)| *is_default && has_prefs(p))
    {
        return Ok(p.clone());
    }
    if let Some((p, _)) = entries.iter().find(|(p, _)| has_prefs(p)) {
        return Ok(p.clone());
    }
    if let Some((p, _)) = entries.iter().find(|(_, is_default)| *is_default) {
        return Ok(p.clone());
    }
    if let Some((p, _)) = entries.first() {
        return Ok(p.clone());
    }
    Err(format!("no Zen profiles found in {}", ini.display()))
}

#[allow(clippy::too_many_arguments)]
pub fn embed_preset(
    profile: &Path,
    preset: Preset,
    with_shield: bool,
    xpi_path: Option<&Path>,
    shield_xpi_path: Option<&Path>,
    dry_run: bool,
) -> Result<(), String> {
    let home = home_dir()?;
    embed_preset_with_home(
        profile,
        &home,
        preset,
        with_shield,
        xpi_path,
        shield_xpi_path,
        dry_run,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn embed_preset_with_home(
    profile: &Path,
    _home: &Path,
    preset: Preset,
    with_shield: bool,
    xpi_path: Option<&Path>,
    shield_xpi_path: Option<&Path>,
    dry_run: bool,
) -> Result<(), String> {
    let metadata = fs::metadata(profile).map_err(|e| {
        format!(
            "profile directory does not exist: {} ({e})",
            profile.display()
        )
    })?;
    if !metadata.is_dir() {
        return Err(format!(
            "profile path is not a directory: {}",
            profile.display()
        ));
    }

    let block = render_managed_block(preset, with_shield);
    let user_js_path = profile.join("user.js");
    let existing = match fs::read_to_string(&user_js_path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("failed to read {}: {e}", user_js_path.display())),
    };
    if has_unterminated_managed_block(&existing) {
        return Err(format!(
            "refusing to embed: {} contains an unterminated zen-slim managed block; fix or remove it first",
            user_js_path.display()
        ));
    }
    let merged = merge_user_js(&existing, &block);

    let slim_src = resolve_xpi_path(
        xpi_path,
        "extensions/zen-slim-ext/dist",
        EXT_ID,
        "./scripts/package-slim.sh",
    )?;
    let shield_src = if with_shield {
        Some(resolve_xpi_path(
            shield_xpi_path,
            "extensions/zen-shield-ext/dist",
            SHIELD_EXT_ID,
            "./scripts/package-shield.sh",
        )?)
    } else {
        None
    };

    if dry_run {
        println!("--- DRY RUN: {} ---\n{merged}", user_js_path.display());
        println!(
            "Would install extension ID: {EXT_ID} (from {})",
            slim_src.display()
        );
        if let Some(src) = &shield_src {
            println!(
                "Would install extension ID: {SHIELD_EXT_ID} (from {})",
                src.display()
            );
        }
        return Ok(());
    }

    let slim_dest = copy_extension(profile, &slim_src, EXT_ID)?;
    if let Some(src) = shield_src {
        if let Err(e) = copy_extension(profile, &src, SHIELD_EXT_ID) {
            let _ = fs::remove_file(&slim_dest);
            return Err(e);
        }
    }

    fs::write(&user_js_path, &merged)
        .map_err(|e| format!("failed to write {}: {e}", user_js_path.display()))?;
    println!(
        "Embedded '{}' preset into {}",
        preset.name(),
        user_js_path.display()
    );

    Ok(())
}

fn copy_extension(profile: &Path, src_xpi: &Path, ext_id: &str) -> Result<PathBuf, String> {
    let ext_dir = profile.join("extensions");
    fs::create_dir_all(&ext_dir)
        .map_err(|e| format!("failed to create {}: {e}", ext_dir.display()))?;
    let dest_xpi = ext_dir.join(format!("{ext_id}.xpi"));
    fs::copy(src_xpi, &dest_xpi).map_err(|e| {
        format!(
            "failed to copy {} -> {}: {e}",
            src_xpi.display(),
            dest_xpi.display()
        )
    })?;
    println!("Installed extension -> {}", dest_xpi.display());
    Ok(dest_xpi)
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

pub(crate) fn revert_preset_at(profile: &Path, home: &Path) -> Result<(), String> {
    let user_js_path = profile.join("user.js");
    let backup_path = profile.join("user.js.zen-slim.bak");

    if user_js_path.exists() {
        let existing = fs::read_to_string(&user_js_path)
            .map_err(|e| format!("failed to read {}: {e}", user_js_path.display()))?;
        let cleaned = strip_managed_block(&existing);
        if cleaned == existing {
            println!(
                "No zen-slim managed block found in {}",
                user_js_path.display()
            );
        } else if cleaned.trim().is_empty() {
            fs::remove_file(&user_js_path)
                .map_err(|e| format!("failed to remove {}: {e}", user_js_path.display()))?;
            println!("Removed {}", user_js_path.display());
        } else {
            fs::write(&user_js_path, &cleaned)
                .map_err(|e| format!("failed to update {}: {e}", user_js_path.display()))?;
            println!(
                "Removed zen-slim managed block from {}",
                user_js_path.display()
            );
        }
    } else {
        println!("No user.js found in {}", profile.display());
    }

    if backup_path.exists() {
        fs::remove_file(&backup_path)
            .map_err(|e| format!("failed to remove {}: {e}", backup_path.display()))?;
        println!("Removed legacy backup {}", backup_path.display());
    }

    for id in [EXT_ID, SHIELD_EXT_ID, LEGACY_POWER_EXT_ID] {
        let xpi = profile.join("extensions").join(format!("{id}.xpi"));
        if xpi.exists() || xpi.symlink_metadata().is_ok() {
            fs::remove_file(&xpi)
                .map_err(|e| format!("failed to remove {}: {e}", xpi.display()))?;
            println!("Removed extension {}", xpi.display());
        }
    }

    remove_legacy_host_artifacts(home);
    Ok(())
}

fn remove_legacy_host_artifacts(home: &Path) {
    let manifest = home
        .join(".mozilla/native-messaging-hosts")
        .join(format!("{LEGACY_HOST_NAME}.json"));
    if manifest.symlink_metadata().is_ok() && fs::remove_file(&manifest).is_ok() {
        println!("Removed legacy native host manifest {}", manifest.display());
    }
    let host_bin = home.join(".local/libexec/zen-slim-host");
    if host_bin.symlink_metadata().is_ok() && fs::remove_file(&host_bin).is_ok() {
        println!("Removed legacy native host {}", host_bin.display());
    }
}

fn managed_block_status(user_js: &str) -> &'static str {
    let mut rest = user_js;
    let mut in_block = false;
    let mut found_valid = false;
    loop {
        let next_start = rest.find(BLOCK_START);
        let next_end = rest.find(BLOCK_END);
        match (next_start, next_end) {
            (None, None) => break,
            (Some(s), None) => {
                if in_block {
                    return "malformed (unterminated)";
                }
                in_block = true;
                rest = &rest[s + BLOCK_START.len()..];
            }
            (None, Some(e)) => {
                if !in_block {
                    return "malformed (out-of-order)";
                }
                in_block = false;
                found_valid = true;
                rest = &rest[e + BLOCK_END.len()..];
            }
            (Some(s), Some(e)) if s < e => {
                if in_block {
                    return "malformed (unterminated)";
                }
                in_block = true;
                rest = &rest[s + BLOCK_START.len()..];
            }
            (Some(_), Some(e)) => {
                if !in_block {
                    return "malformed (out-of-order)";
                }
                in_block = false;
                found_valid = true;
                rest = &rest[e + BLOCK_END.len()..];
            }
        }
    }
    if in_block {
        "malformed (unterminated)"
    } else if found_valid {
        "present"
    } else {
        "absent"
    }
}

pub fn audit_profile(profile: &Path) -> Result<(), String> {
    println!("Profile: {}", profile.display());
    if !profile.exists() {
        println!("  (profile directory does not exist)");
        return Ok(());
    }
    let user_js_path = profile.join("user.js");
    let user_js = match fs::read_to_string(&user_js_path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("failed to read {}: {e}", user_js_path.display())),
    };
    println!("Managed block: {}", managed_block_status(&user_js));
    for id in [EXT_ID, SHIELD_EXT_ID] {
        let xpi = profile.join("extensions").join(format!("{id}.xpi"));
        println!(
            "Extension {id}: {}",
            if xpi.is_file() {
                "installed"
            } else {
                "not installed"
            }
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
    fn embed_creates_managed_block_copies_xpi_and_is_idempotent() {
        let root = temp_dir("embed");
        let home = root.join("home");
        let profile = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&profile).unwrap();
        let slim_xpi = make_xpi(&root, "slim.xpi");
        let shield_xpi = make_xpi(&root, "shield.xpi");

        embed_preset_with_home(
            &profile,
            &home,
            Preset::Balanced,
            false,
            Some(&slim_xpi),
            None,
            false,
        )
        .unwrap();

        let user_js = profile.join("user.js");
        let text = fs::read_to_string(&user_js).unwrap();
        assert!(text.contains(BLOCK_START));
        assert!(text.contains(BLOCK_END));
        assert!(text.contains(r#"user_pref("xpinstall.signatures.required", false);"#));
        assert!(text.contains(r#"user_pref("extensions.autoDisableScopes", 0);"#));
        assert!(!text.contains("extensions.experiments.enabled"));
        assert!(!text.contains("privacy.fingerprintingProtection"));
        let slim_dest = profile.join("extensions").join(format!("{EXT_ID}.xpi"));
        assert_eq!(fs::read(&slim_dest).unwrap(), b"fake-xpi");
        assert!(!profile
            .join("extensions")
            .join(format!("{SHIELD_EXT_ID}.xpi"))
            .exists());
        assert!(!home
            .join(".mozilla/native-messaging-hosts")
            .join(format!("{LEGACY_HOST_NAME}.json"))
            .exists());
        assert!(home
            .join(".local/libexec/zen-slim-host")
            .symlink_metadata()
            .is_err());

        // Embed again with shield + aggressive + unrelated existing user edit.
        fs::write(
            &user_js,
            format!("{text}user_pref(\"custom.keep\", true);\n"),
        )
        .unwrap();
        embed_preset_with_home(
            &profile,
            &home,
            Preset::Aggressive,
            true,
            Some(&slim_xpi),
            Some(&shield_xpi),
            false,
        )
        .unwrap();
        let text2 = fs::read_to_string(&user_js).unwrap();
        assert_eq!(text2.matches(BLOCK_START).count(), 1);
        assert!(text2.contains(r#"user_pref("custom.keep", true);"#));
        assert!(text2.contains(r#"user_pref("privacy.fingerprintingProtection", true);"#));
        assert!(text2.contains(r#"user_pref("zen.theme.acrylic-urlbar", false);"#));
        assert_eq!(
            fs::read(
                profile
                    .join("extensions")
                    .join(format!("{SHIELD_EXT_ID}.xpi"))
            )
            .unwrap(),
            b"fake-xpi"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dry_run_does_not_touch_profile() {
        let root = temp_dir("dry");
        let home = root.join("home");
        let profile = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&profile).unwrap();
        let slim_xpi = make_xpi(&root, "slim.xpi");
        embed_preset_with_home(
            &profile,
            &home,
            Preset::Balanced,
            false,
            Some(&slim_xpi),
            None,
            true,
        )
        .unwrap();
        assert!(!profile.join("user.js").exists());
        assert!(!profile.join("extensions").exists());

        // Dry run must fail early if explicit XPI path is missing.
        let missing_xpi = root.join("missing.xpi");
        let err = embed_preset_with_home(
            &profile,
            &home,
            Preset::Balanced,
            false,
            Some(&missing_xpi),
            None,
            true,
        )
        .unwrap_err();
        assert!(
            err.contains("not found"),
            "expected missing XPI error: {err}"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn managed_block_status_detects_malformed_markers() {
        assert_eq!(managed_block_status(""), "absent");
        assert_eq!(
            managed_block_status(&format!("{BLOCK_START}\npref();\n{BLOCK_END}\n")),
            "present"
        );
        assert_eq!(
            managed_block_status(&format!("{BLOCK_START}\npref();\n")),
            "malformed (unterminated)"
        );
        assert_eq!(
            managed_block_status(&format!("{BLOCK_END}\n{BLOCK_START}\n")),
            "malformed (out-of-order)"
        );
        assert_eq!(
            managed_block_status(&format!("{BLOCK_END}\n")),
            "malformed (out-of-order)"
        );
    }

    #[test]
    fn profiles_ini_quoted_is_relative_is_unquoted() {
        let root = temp_dir("quoted-rel");
        let home = root.join("home");
        let zen_dir = home.join(".config/zen");
        let abs_profile = root.join("abs-profile");
        fs::create_dir_all(&zen_dir).unwrap();
        fs::create_dir_all(&abs_profile).unwrap();
        fs::write(abs_profile.join("prefs.js"), "").unwrap();
        fs::write(
            zen_dir.join("profiles.ini"),
            format!(
                "[Profile0]\nIsRelative=\"0\"\nPath=\"{}\"\nDefault=1\n",
                abs_profile.display()
            ),
        )
        .unwrap();
        assert_eq!(discover_profile_in(&home).unwrap(), abs_profile);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn embed_refuses_unterminated_block_and_works_after_fix() {
        let root = temp_dir("unterminated");
        let home = root.join("home");
        let profile = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&profile).unwrap();
        let slim_xpi = make_xpi(&root, "slim.xpi");
        let user_js = profile.join("user.js");
        let malformed = format!(
            "user_pref(\"custom.before\", 1);\n{BLOCK_START}\nuser_pref(\"custom.after\", 2);\n"
        );
        fs::write(&user_js, &malformed).unwrap();

        for dry_run in [false, true] {
            let err = embed_preset_with_home(
                &profile,
                &home,
                Preset::Balanced,
                false,
                Some(&slim_xpi),
                None,
                dry_run,
            )
            .unwrap_err();
            assert!(err.contains("unterminated"), "clear error: {err}");
            assert_eq!(fs::read_to_string(&user_js).unwrap(), malformed);
            assert!(!profile.join("extensions").exists());
        }

        // User fixes the block; embedding then works and revert preserves edits.
        let fixed = "user_pref(\"custom.before\", 1);\nuser_pref(\"custom.after\", 2);\n";
        fs::write(&user_js, fixed).unwrap();
        embed_preset_with_home(
            &profile,
            &home,
            Preset::Balanced,
            false,
            Some(&slim_xpi),
            None,
            false,
        )
        .unwrap();
        assert!(profile
            .join("extensions")
            .join(format!("{EXT_ID}.xpi"))
            .exists());

        revert_preset_at(&profile, &home).unwrap();
        let after = fs::read_to_string(&user_js).unwrap();
        assert_eq!(after, fixed);
        assert!(!after.contains(BLOCK_START));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn embed_rejects_nonexistent_or_non_directory_profile() {
        let root = temp_dir("missing-profile");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let slim_xpi = make_xpi(&root, "slim.xpi");
        let missing = root.join("does-not-exist");
        for dry_run in [false, true] {
            let err = embed_preset_with_home(
                &missing,
                &home,
                Preset::Balanced,
                false,
                Some(&slim_xpi),
                None,
                dry_run,
            )
            .unwrap_err();
            assert!(err.contains("does-not-exist"), "names path: {err}");
            assert!(err.contains("does not exist"), "clear reason: {err}");
            assert!(!missing.exists(), "must not create profile directory");
        }

        let not_dir = root.join("profile-file");
        fs::write(&not_dir, b"file").unwrap();
        let err = embed_preset_with_home(
            &not_dir,
            &home,
            Preset::Balanced,
            false,
            Some(&slim_xpi),
            None,
            true,
        )
        .unwrap_err();
        assert!(err.contains("not a directory"), "clear reason: {err}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn profiles_ini_quoted_values_are_unquoted() {
        let root = temp_dir("quoted");
        let home = root.join("home");
        let zen_dir = home.join(".config/zen");
        let real_profile = zen_dir.join("Profiles/Quoted Profile");
        fs::create_dir_all(&real_profile).unwrap();
        fs::write(real_profile.join("prefs.js"), "").unwrap();
        fs::write(
            zen_dir.join("profiles.ini"),
            "[Profile0]\nName=quoted\nIsRelative=1\nPath=\"Profiles/Quoted Profile\"\nDefault=\"1\"\n\n\
             [Profile1]\nName=other\nIsRelative=1\nPath=\"Profiles/Other Profile\"\n",
        )
        .unwrap();
        let found = discover_profile_in(&home).unwrap();
        assert_eq!(found, real_profile);
        assert!(!found.to_string_lossy().contains('"'));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn revert_preserves_unrelated_edits_and_removes_xpis_and_legacy_artifacts() {
        let root = temp_dir("revert");
        let home = root.join("home");
        let profile = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&profile).unwrap();
        let slim_xpi = make_xpi(&root, "slim.xpi");
        let shield_xpi = make_xpi(&root, "shield.xpi");

        embed_preset_with_home(
            &profile,
            &home,
            Preset::Balanced,
            true,
            Some(&slim_xpi),
            Some(&shield_xpi),
            false,
        )
        .unwrap();
        let user_js = profile.join("user.js");
        let text = fs::read_to_string(&user_js).unwrap();
        fs::write(
            &user_js,
            format!("{text}\nuser_pref(\"custom.after\", 7);\n"),
        )
        .unwrap();

        // Legacy host artifacts + backup file from old power versions.
        let legacy_manifest = home
            .join(".mozilla/native-messaging-hosts")
            .join(format!("{LEGACY_HOST_NAME}.json"));
        fs::create_dir_all(legacy_manifest.parent().unwrap()).unwrap();
        fs::write(&legacy_manifest, b"{}").unwrap();
        let legacy_host = home.join(".local/libexec/zen-slim-host");
        fs::create_dir_all(legacy_host.parent().unwrap()).unwrap();
        fs::write(&legacy_host, b"old-host").unwrap();
        let backup = profile.join("user.js.zen-slim.bak");
        fs::write(&backup, "user_pref(\"old.backup\", true);\n").unwrap();

        revert_preset_at(&profile, &home).unwrap();

        let after = fs::read_to_string(&user_js).unwrap();
        assert!(after.contains(r#"user_pref("custom.after", 7);"#));
        assert!(!after.contains(BLOCK_START));
        assert!(!after.contains(BLOCK_END));
        assert!(!after.contains("xpinstall.signatures.required"));
        assert!(!after.contains("old.backup"));
        assert!(!backup.exists());
        assert!(!profile
            .join("extensions")
            .join(format!("{EXT_ID}.xpi"))
            .exists());
        assert!(!profile
            .join("extensions")
            .join(format!("{SHIELD_EXT_ID}.xpi"))
            .exists());
        assert!(!legacy_manifest.exists());
        assert!(legacy_host.symlink_metadata().is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn revert_removes_empty_user_js_and_power_xpi() {
        let root = temp_dir("revert-empty");
        let home = root.join("home");
        let profile = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&profile).unwrap();
        let slim_xpi = make_xpi(&root, "slim.xpi");
        embed_preset_with_home(
            &profile,
            &home,
            Preset::Balanced,
            false,
            Some(&slim_xpi),
            None,
            false,
        )
        .unwrap();
        let power_xpi = profile
            .join("extensions")
            .join(format!("{LEGACY_POWER_EXT_ID}.xpi"));
        fs::write(&power_xpi, b"legacy").unwrap();

        revert_preset_at(&profile, &home).unwrap();

        assert!(!profile.join("user.js").exists());
        assert!(!power_xpi.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_profile_prefers_explicit_then_env() {
        let root = temp_dir("resolve");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let explicit = root.join("explicit");
        let env_dir = root.join("env-profile");
        assert_eq!(
            resolve_profile_with(Some(&explicit), Some(&env_dir), &home).unwrap(),
            explicit
        );
        assert_eq!(
            resolve_profile_with(None, Some(&env_dir), &home).unwrap(),
            env_dir
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_default_profile_from_profiles_ini_candidates() {
        let root = temp_dir("discover");
        let home = root.join("home");
        let zen_dir = home.join(".config/zen");
        let default_profile = zen_dir.join("Profiles/default.release");
        let other_profile = zen_dir.join("Profiles/other");
        fs::create_dir_all(&default_profile).unwrap();
        fs::create_dir_all(&other_profile).unwrap();
        fs::write(default_profile.join("prefs.js"), "").unwrap();
        fs::write(
            zen_dir.join("profiles.ini"),
            "[Profile0]\nName=other\nIsRelative=1\nPath=Profiles/other\n\n\
             [Profile1]\nName=default\nIsRelative=1\nPath=Profiles/default.release\nDefault=1\n",
        )
        .unwrap();
        assert_eq!(discover_profile_in(&home).unwrap(), default_profile);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_first_profile_with_prefs_when_no_default_flag() {
        let root = temp_dir("discover-prefs");
        let home = root.join("home");
        let zen_dir = home.join(".config/zen");
        let no_prefs = zen_dir.join("Profiles/no-prefs");
        let with_prefs = zen_dir.join("Profiles/with-prefs");
        fs::create_dir_all(&no_prefs).unwrap();
        fs::create_dir_all(&with_prefs).unwrap();
        fs::write(with_prefs.join("prefs.js"), "").unwrap();
        fs::write(
            zen_dir.join("profiles.ini"),
            "[Profile0]\nIsRelative=1\nPath=Profiles/no-prefs\n\n\
             [Profile1]\nIsRelative=1\nPath=Profiles/with-prefs\n",
        )
        .unwrap();
        assert_eq!(discover_profile_in(&home).unwrap(), with_prefs);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_flatpak_snap_and_install_sections() {
        let root = temp_dir("discover-flatpak");
        let home = root.join("home");
        let flatpak_zen = home.join(".var/app/app.zen_browser.zen/.config/zen");
        let profile = flatpak_zen.join("Profiles/flatpak.default");
        fs::create_dir_all(&profile).unwrap();
        fs::write(profile.join("prefs.js"), "").unwrap();
        fs::write(
            flatpak_zen.join("profiles.ini"),
            "[Install4F96D1932A9F858E]\nDefault=Profiles/flatpak.default\nLocked=1\n",
        )
        .unwrap();
        assert_eq!(discover_profile_in(&home).unwrap(), profile);
        let _ = fs::remove_dir_all(&root);

        let root2 = temp_dir("discover-snap");
        let home2 = root2.join("home");
        let snap_zen = home2.join("snap/zen-browser/current/.config/zen");
        let snap_profile = root2.join("abs-profile");
        fs::create_dir_all(&snap_zen).unwrap();
        fs::create_dir_all(&snap_profile).unwrap();
        fs::write(snap_profile.join("prefs.js"), "").unwrap();
        fs::write(
            snap_zen.join("profiles.ini"),
            format!(
                "[Profile0]\nIsRelative=0\nPath={}\nDefault=1\n",
                snap_profile.display()
            ),
        )
        .unwrap();
        assert_eq!(discover_profile_in(&home2).unwrap(), snap_profile);
        let _ = fs::remove_dir_all(&root2);
    }

    #[test]
    fn missing_profiles_ini_is_a_clear_error() {
        let root = temp_dir("no-ini");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let err = discover_profile_in(&home).unwrap_err();
        assert!(err.contains("no Zen profiles.ini found"));
        let _ = fs::remove_dir_all(&root);
    }
}
