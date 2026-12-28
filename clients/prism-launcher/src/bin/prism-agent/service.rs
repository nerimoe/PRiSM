//! Windows service entry point, and what a local administrator can do to it afterwards.
use crate::admin::{Layout, Res, SERVICE_NAME, ask_passphrase, cancel_update, manager, stop_service};
use crate::config;
use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use windows_service::service::{
    ServiceAccess, ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
use windows_service::{define_windows_service, service_dispatcher};

define_windows_service!(ffi_service_main, service_main);

pub fn dispatch() -> Res<()> {
    service_dispatcher::start(SERVICE_NAME, ffi_service_main).map_err(|e| format!("只能由 Windows 服务管理器启动: {e}"))
}

fn service_main(_args: Vec<OsString>) {
    let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) else { return };
    let data = dir.join("data");
    crate::log::init_logger(data.join("agent.log"));
    ::log::info!("===== PRiSM Agent v{} 启动 =====", env!("CARGO_PKG_VERSION"));
    if let Err(e) = serve(&data) {
        ::log::error!("服务退出: {e}");
    }
}

fn serve(data: &Path) -> Res<()> {
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let stop = Mutex::new(Some(stop));
    let handle = service_control_handler::register(SERVICE_NAME, move |control| match control {
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        ServiceControl::Stop | ServiceControl::Shutdown => {
            if let Some(stop) = stop.lock().ok().and_then(|mut s| s.take()) {
                let _ = stop.send(());
            }
            ServiceControlHandlerResult::NoError
        }
        _ => ServiceControlHandlerResult::NotImplemented,
    })
    .map_err(|e| e.to_string())?;
    let report = |state: ServiceState, code: u32| {
        let running = state == ServiceState::Running;
        handle
            .set_service_status(ServiceStatus {
                service_type: ServiceType::OWN_PROCESS,
                current_state: state,
                controls_accepted: if running { ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN } else { ServiceControlAccept::empty() },
                exit_code: if code == 0 { ServiceExitCode::Win32(0) } else { ServiceExitCode::ServiceSpecific(code) },
                checkpoint: 0,
                wait_hint: Duration::default(),
                process_id: None,
            })
            .map_err(|e| e.to_string())
    };
    report(ServiceState::Running, 0)?;

    let result = config::load(&data.join("agent.json")).and_then(|config| {
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(|e| e.to_string())?;
        let result = runtime.block_on(async {
            tokio::select! {
                result = crate::node::run(data, config) => result,
                _ = stopped => Ok(()),
            }
        });
        // A command still running must not hold up a service stop.
        runtime.shutdown_timeout(Duration::from_secs(2));
        result
    });
    report(ServiceState::Stopped, u32::from(result.is_err()))?;
    result
}

pub fn set_passphrase() -> Res<()> {
    let manager = manager()?;
    let path = Layout::installed().agent_json();
    let mut config = config::load(&path)?;
    config.passphrase = ask_passphrase()?;
    config::save(&path, &config)?;
    let service = manager
        .open_service(SERVICE_NAME, ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::START)
        .map_err(|e| format!("打开服务失败: {e}"))?;
    stop_service(&service)?;
    service.start::<&OsStr>(&[]).map_err(|e| format!("启动服务失败: {e}"))?;
    println!("{}", if config.passphrase.is_some() { "维护口令已更新" } else { "已关闭 SYSTEM 命令" });
    Ok(())
}

pub fn uninstall() -> Res<()> {
    let service = manager()?
        .open_service(SERVICE_NAME, ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE)
        .map_err(|e| format!("打开服务失败: {e}"))?;
    cancel_update(&Layout::installed())?;
    stop_service(&service)?;
    service.delete().map_err(|e| format!("删除服务失败: {e}"))?;
    let data = Layout::installed().agent_data();
    if let Err(e) = crate::firewall::allow(&[], &data) {
        println!("没能删除 kiosk 程序的防火墙规则: {e}");
    }
    for left in crate::quiet::Quiet::load(&data).undo_everything() {
        println!("没能恢复 Windows 弹窗设置: {left}");
    }
    println!(
        "PRiSM 后台服务已删除，kiosk 配置保持不变。\n要让 Launcher 恢复自行更新，请运行 prism-setup.exe 并选择普通机台。\n服务的配置和备份仍在 {}，不再需要时可手动删除。",
        Layout::installed().agent_dir.display()
    );
    Ok(())
}
