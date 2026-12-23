//! PRiSM installer: first installs, moves an existing Launcher into place, and upgrades the Agent.
//!
//! An ordinary machine gets only the Launcher, in a directory the game account can write so
//! that it keeps updating itself. A kiosk machine also gets the Agent, and its Launcher
//! directory becomes read-only to that account.
#[cfg(not(windows))]
fn main() {
    eprintln!("prism-setup 仅支持 Windows");
    std::process::exit(1);
}

#[cfg(windows)]
#[path = "../prism-agent/admin.rs"]
#[allow(dead_code)]
mod admin;
#[cfg(windows)]
#[path = "../prism-agent/config.rs"]
#[allow(dead_code)]
mod config;
#[cfg(windows)]
mod install;
#[cfg(windows)]
#[path = "../../ws.rs"]
#[allow(dead_code)]
mod ws;

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--version") {
        println!("prism-setup {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    // Started by double-click or elevated from there, the window closes with the program.
    let interactive = args.is_empty() || args.iter().any(|a| a == install::PAUSE_FLAG);
    if admin::manager().is_err() {
        match install::relaunch_elevated(&args) {
            Ok(()) => return,
            Err(e) => eprintln!("{e}"),
        }
    }
    let result = install::Options::parse(&args).and_then(install::run);
    if let Err(e) = &result {
        eprintln!("\n错误：{e}");
    }
    if interactive {
        let _ = admin::prompt("\n按回车键关闭…");
    }
    if result.is_err() {
        std::process::exit(1);
    }
}
