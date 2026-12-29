#![forbid(unsafe_code)]

mod presets;
mod profile;

use std::path::PathBuf;

use presets::Preset;

fn print_usage() {
    println!(
        "zen-slim — embed lightweight tab sleeping and safe prefs into a Zen profile\n\
         \n\
         Usage:\n\
           zen-slim embed [--profile PATH] [--preset balanced|aggressive] [--with-shield] [--xpi PATH] [--shield-xpi PATH] [--dry-run]\n\
           zen-slim apply ... (alias of embed)\n\
           zen-slim revert [--profile PATH]\n\
           zen-slim audit [--profile PATH]\n"
    );
}

fn next_val(args: &[String], idx: &mut usize, flag: &str) -> Result<String, String> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| format!("missing value for {flag}"))
}

fn cmd_embed(args: &[String]) -> Result<(), String> {
    let mut profile_path: Option<PathBuf> = None;
    let mut preset = Preset::Balanced;
    let mut with_shield = false;
    let mut xpi_path: Option<PathBuf> = None;
    let mut shield_xpi_path: Option<PathBuf> = None;
    let mut dry_run = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--profile" => profile_path = Some(PathBuf::from(next_val(args, &mut i, "--profile")?)),
            "--preset" => preset = Preset::parse(&next_val(args, &mut i, "--preset")?)?,
            "--with-shield" => with_shield = true,
            "--xpi" => xpi_path = Some(PathBuf::from(next_val(args, &mut i, "--xpi")?)),
            "--shield-xpi" => {
                shield_xpi_path = Some(PathBuf::from(next_val(args, &mut i, "--shield-xpi")?))
            }
            "--dry-run" => dry_run = true,
            other => return Err(format!("unknown embed option: {other}")),
        }
        i += 1;
    }

    if shield_xpi_path.is_some() && !with_shield {
        return Err("--shield-xpi requires --with-shield".to_string());
    }

    let profile = profile::resolve_profile_dir(profile_path.as_deref())?;
    profile::embed_preset(
        &profile,
        preset,
        with_shield,
        xpi_path.as_deref(),
        shield_xpi_path.as_deref(),
        dry_run,
    )
}

fn cmd_revert(args: &[String]) -> Result<(), String> {
    let mut profile_path: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--profile" => profile_path = Some(PathBuf::from(next_val(args, &mut i, "--profile")?)),
            other => return Err(format!("unknown revert option: {other}")),
        }
        i += 1;
    }
    let profile = profile::resolve_profile_dir(profile_path.as_deref())?;
    let home = profile::home_dir()?;
    profile::revert_preset_at(&profile, &home)
}

fn cmd_audit(args: &[String]) -> Result<(), String> {
    let mut profile_path: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--profile" => profile_path = Some(PathBuf::from(next_val(args, &mut i, "--profile")?)),
            other => return Err(format!("unknown audit option: {other}")),
        }
        i += 1;
    }
    let profile = profile::resolve_profile_dir(profile_path.as_deref())?;
    profile::audit_profile(&profile)
}

fn main() {
    let raw_args: Vec<String> = std::env::args().collect();
    let result = match raw_args.get(1).map(String::as_str) {
        Some("embed") | Some("apply") => cmd_embed(&raw_args[2..]),
        Some("revert") => cmd_revert(&raw_args[2..]),
        Some("audit") => cmd_audit(&raw_args[2..]),
        Some("-h") | Some("--help") | None => {
            print_usage();
            Ok(())
        }
        Some(other) => Err(format!(
            "unknown command: {other} (expected embed, revert, or audit)"
        )),
    };

    if let Err(e) = result {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}
