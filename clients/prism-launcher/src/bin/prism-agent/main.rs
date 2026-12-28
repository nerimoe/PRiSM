//! PRiSM Agent: a LocalSystem service beside PRiSM Launcher.
//!
//! The Launcher runs as the locked-down kiosk account. The Agent does what that account
//! must not be able to do, so it takes orders only from its own authenticated platform
//! connection and never from anything running in the kiosk session.
#[cfg(not(windows))]
fn main() {
    eprintln!("PRiSM Agent 仅支持 Windows");
    std::process::exit(1);
}

#[cfg(windows)]
#[allow(dead_code)]
mod admin;
#[cfg(windows)]
mod config;
#[cfg(windows)]
#[path = "../../host_ops.rs"]
#[allow(dead_code)]
mod host_ops;
#[cfg(windows)]
#[path = "../../http_download.rs"]
#[allow(dead_code)]
mod http_download;
#[cfg(windows)]
mod firewall;
#[cfg(windows)]
mod kiosk;
#[cfg(windows)]
mod kiosk_xml;
#[cfg(windows)]
#[path = "../../log.rs"]
#[allow(dead_code)]
mod log;
#[cfg(windows)]
mod node;
#[cfg(windows)]
#[path = "../../protocol.rs"]
#[allow(dead_code)]
mod protocol;
#[cfg(windows)]
mod quiet;
#[cfg(windows)]
mod registry;
#[cfg(windows)]
mod probe;
#[cfg(windows)]
mod selfupdate;
#[cfg(windows)]
mod service;
#[cfg(windows)]
mod sessions;
/// The Launcher's updater reports progress to its task centre; the Agent has none.
#[cfg(windows)]
mod tasks {
    pub fn record(_kind: &str, _task: serde_json::Value) {}
    pub fn remember(_task: &serde_json::Value, _action: crate::protocol::HostAction) {}
}
#[cfg(windows)]
#[path = "../../updater.rs"]
#[allow(dead_code)]
mod updater;
#[cfg(windows)]
#[path = "../../ws.rs"]
#[allow(dead_code)]
mod ws;

#[cfg(windows)]
fn main() {
    let result = match std::env::args().nth(1).as_deref() {
        Some("service") => service::dispatch(),
        Some("uninstall") => service::uninstall(),
        Some("set-passphrase") => service::set_passphrase(),
        // Only for the copy a running update leaves behind.
        Some("watch-update") => selfupdate::watch(),
        Some("--self-check") => {
            println!("{}", updater::self_check_json(probe::AGENT_APP));
            Ok(())
        }
        Some("--version") => {
            println!("prism-agent {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => {
            println!(
                "PRiSM Agent {}（由 prism-setup.exe 安装）\n\n以管理员身份运行：\n  prism-agent.exe set-passphrase   设置或清除 SYSTEM 命令的维护口令\n  prism-agent.exe uninstall        卸载服务",
                env!("CARGO_PKG_VERSION")
            );
            Ok(())
        }
    };
    if let Err(e) = result {
        eprintln!("错误：{e}");
        std::process::exit(1);
    }
}
