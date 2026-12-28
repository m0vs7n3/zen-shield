#![forbid(unsafe_code)]

mod host;
#[allow(dead_code)]
mod policy;
mod presets;
mod proc_mem;
mod profile;

use std::path::PathBuf;
use std::thread;
use std::time::Duration;

use presets::Preset;

fn print_usage() {
    println!(
        "zen-slim — Rust memory supervisor & optimizer for Zen Browser\n\
         \n\
         Usage:\n\
           zen-slim apply [--profile PATH] [--preset balanced|aggressive] [--with-extension] [--with-shield] [--xpi PATH] [--shield-xpi PATH] [--host-manifest-dir PATH] [--dry-run]\n\
           zen-slim revert [--profile PATH] [--host-manifest-dir PATH]\n\
           zen-slim audit [--profile PATH]\n\
           zen-slim top [--watch SECS]\n\
           zen-slim host [--log PATH]\n"
    );
}

fn next_val(args: &[String], idx: &mut usize, flag: &str) -> Result<String, String> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| format!("missing value for {flag}"))
}

fn cmd_apply(args: &[String]) -> Result<(), String> {
    let mut profile_path: Option<PathBuf> = None;
    let mut preset = Preset::Balanced;
    let mut with_extension = false;
    let mut with_shield = false;
    let mut xpi_path: Option<PathBuf> = None;
    let mut shield_xpi_path: Option<PathBuf> = None;
    let mut host_manifest_dir: Option<PathBuf> = None;
    let mut dry_run = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--profile" => profile_path = Some(PathBuf::from(next_val(args, &mut i, "--profile")?)),
            "--preset" => preset = Preset::parse(&next_val(args, &mut i, "--preset")?)?,
            "--with-extension" => with_extension = true,
            "--with-shield" => with_shield = true,
            "--xpi" => xpi_path = Some(PathBuf::from(next_val(args, &mut i, "--xpi")?)),
            "--shield-xpi" => {
                shield_xpi_path = Some(PathBuf::from(next_val(args, &mut i, "--shield-xpi")?))
            }
            "--host-manifest-dir" => {
                host_manifest_dir = Some(PathBuf::from(next_val(
                    args,
                    &mut i,
                    "--host-manifest-dir",
                )?))
            }
            "--dry-run" => dry_run = true,
            other => return Err(format!("unknown apply option: {other}")),
        }
        i += 1;
    }

    let profile = match profile_path {
        Some(p) => p,
        None => profile::default_profile_dir()?,
    };
    profile::apply_preset(
        &profile,
        preset,
        with_extension,
        with_shield,
        xpi_path.as_deref(),
        shield_xpi_path.as_deref(),
        host_manifest_dir.as_deref(),
        dry_run,
    )
}

fn cmd_revert(args: &[String]) -> Result<(), String> {
    let mut profile_path: Option<PathBuf> = None;
    let mut host_manifest_dir: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--profile" => profile_path = Some(PathBuf::from(next_val(args, &mut i, "--profile")?)),
            "--host-manifest-dir" => {
                host_manifest_dir = Some(PathBuf::from(next_val(
                    args,
                    &mut i,
                    "--host-manifest-dir",
                )?))
            }
            other => return Err(format!("unknown revert option: {other}")),
        }
        i += 1;
    }
    let profile = match profile_path {
        Some(p) => p,
        None => profile::default_profile_dir()?,
    };
    let home = profile::home_dir()?;
    profile::revert_preset_at(&profile, &home, host_manifest_dir.as_deref())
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
    let profile = match profile_path {
        Some(p) => p,
        None => profile::default_profile_dir()?,
    };
    profile::audit_profile(&profile)
}

fn print_top_once() {
    if !cfg!(target_os = "linux") {
        println!("zen-slim memory inspection is only supported on Linux (/proc).");
        return;
    }
    let report = proc_mem::read_zen_tree(None);
    let snap = &report.snapshot;
    if snap.zen_procs == 0 {
        println!(
            "No running zen-bin processes found. (System RAM avail: {:.0} / {:.0} MiB, Swap free: {:.0} MiB)",
            snap.sys_avail_mib, snap.sys_total_mib, snap.swap_free_mib
        );
        return;
    }
    println!(
        "Zen total: {:.1} MiB PSS | {:.1} MiB USS | {:.1} MiB RSS | {} procs",
        snap.zen_pss_mib, snap.zen_uss_mib, snap.zen_rss_mib, snap.zen_procs
    );
    print!(
        "System RAM: {:.0} MiB avail / {:.0} MiB total | Swap free: {:.0} MiB",
        snap.sys_avail_mib, snap.sys_total_mib, snap.swap_free_mib
    );
    if let Some(psi) = snap.psi_some_avg10 {
        print!(" | PSI some avg10: {psi:.2}");
    }
    println!("\n");
    println!(
        "{:<20} {:>5} {:>10} {:>10} {:>10}",
        "Role", "Procs", "PSS (MiB)", "USS (MiB)", "RSS (MiB)"
    );
    println!(
        "{:<20} {:>5} {:>10} {:>10} {:>10}",
        "--------------------", "-----", "----------", "----------", "----------"
    );
    for (role, cnt, pss, uss, rss) in &report.by_role {
        println!(
            "{:<20} {:>5} {:>10.1} {:>10.1} {:>10.1}",
            role,
            cnt,
            *pss as f64 / 1024.0,
            *uss as f64 / 1024.0,
            *rss as f64 / 1024.0
        );
    }
}

fn cmd_top(args: &[String]) -> Result<(), String> {
    let mut watch_secs: Option<u64> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--watch" => {
                let v = next_val(args, &mut i, "--watch")?;
                watch_secs = Some(
                    v.parse::<u64>()
                        .map_err(|_| format!("invalid --watch value: {v}"))?,
                );
            }
            other => return Err(format!("unknown top option: {other}")),
        }
        i += 1;
    }

    match watch_secs {
        Some(secs) => loop {
            print!("\x1b[2J\x1b[H");
            print_top_once();
            thread::sleep(Duration::from_secs(secs.max(1)));
        },
        None => {
            print_top_once();
            Ok(())
        }
    }
}

fn cmd_host(args: &[String]) -> Result<(), String> {
    let mut log_path: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--log" => log_path = Some(PathBuf::from(next_val(args, &mut i, "--log")?)),
            other => return Err(format!("unknown host option: {other}")),
        }
        i += 1;
    }
    host::run_native_host(log_path.as_deref())
}

fn main() {
    let raw_args: Vec<String> = std::env::args().collect();
    // Auto-enter native messaging host mode when invoked via the zen-slim-host symlink.
    if let Some(arg0) = raw_args.first() {
        if arg0.ends_with("zen-slim-host") {
            let log = std::env::var_os("ZEN_SLIM_HOST_LOG").map(PathBuf::from);
            if let Err(e) = host::run_native_host(log.as_deref()) {
                eprintln!("zen-slim-host error: {e}");
                std::process::exit(1);
            }
            return;
        }
    }

    let result = match raw_args.get(1).map(String::as_str) {
        Some("apply") => cmd_apply(&raw_args[2..]),
        Some("revert") => cmd_revert(&raw_args[2..]),
        Some("audit") => cmd_audit(&raw_args[2..]),
        Some("top") => cmd_top(&raw_args[2..]),
        Some("host") => cmd_host(&raw_args[2..]),
        Some("-h") | Some("--help") | None => {
            print_usage();
            Ok(())
        }
        Some(other) => Err(format!("unknown command: {other}")),
    };

    if let Err(e) = result {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}
