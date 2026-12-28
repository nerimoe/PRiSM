//! Where PRiSM lives on a machine, and what installing its service takes.
//! Shared by the Agent and the installer.
use crate::config::{self, PassphraseHash};
use std::ffi::OsStr;
use std::io::{BufRead as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use windows_service::service::{Service, ServiceState};
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};

pub const SERVICE_NAME: &str = "PRiSMAgent";
pub const LAUNCHER_EXE: &str = "prism-launcher.exe";

/// An update of the service by itself (`selfupdate.rs`): its copy of the old version, the task that
/// runs that copy when Windows starts, and in `data` the record of the update and the copy's lock.
pub const PREVIOUS_EXE: &str = "prism-agent.previous.exe";
pub const UPDATE_TASK: &str = "PRiSM Agent Update";
pub const UPDATE_RECORD: &str = "update.json";
pub const UPDATE_LOCK: &str = "update.lock";

pub type Res<T> = Result<T, String>;

/// `C:\Program Files\PRiSM`: ordinary accounts cannot create or replace anything there.
///
/// `Launcher` is opened to the game account only on machines without the Agent, so nothing
/// the Agent loads ever sits in a directory another account could have written.
pub struct Layout {
    pub launcher_dir: PathBuf,
    pub agent_dir: PathBuf,
}

impl Layout {
    pub fn at(root: &Path) -> Self {
        Self { launcher_dir: root.join("Launcher"), agent_dir: root.join("Agent") }
    }

    pub fn installed() -> Self {
        let program_files = std::env::var_os("ProgramW6432")
            .or_else(|| std::env::var_os("ProgramFiles"))
            .map(PathBuf::from)
            .unwrap_or_else(|| r"C:\Program Files".into());
        Self::at(&program_files.join("PRiSM"))
    }

    pub fn launcher_exe(&self) -> PathBuf {
        self.launcher_dir.join(LAUNCHER_EXE)
    }

    pub fn launcher_json(&self) -> PathBuf {
        self.launcher_dir.join("launcher.json")
    }

    pub fn agent_exe(&self) -> PathBuf {
        self.agent_dir.join("prism-agent.exe")
    }

    /// Token, passphrase hash, log and kiosk backups.
    pub fn agent_data(&self) -> PathBuf {
        self.agent_dir.join("data")
    }

    pub fn agent_json(&self) -> PathBuf {
        self.agent_data().join("agent.json")
    }
}

/// Full path of a system tool, never resolved through `PATH`.
pub fn system32(name: &str) -> PathBuf {
    std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| r"C:\Windows".into()).join("System32").join(name)
}

pub fn prompt(label: &str) -> Res<String> {
    print!("{label}");
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).map_err(|e| e.to_string())?;
    Ok(line.trim().to_string())
}

pub fn run_tool(tool: &str, args: &[&OsStr]) -> Res<()> {
    let out = Command::new(system32(tool))
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("运行 {tool} 失败: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    Err(format!("{tool} 失败 ({}): {}", out.status, String::from_utf8_lossy(&out.stderr).trim()))
}

/// Whether Windows asks on screen when a program without a firewall rule starts to listen:
/// `enable`, `disable` or `notconfigured`, for one profile such as `publicprofile`.
#[allow(dead_code)] // The installer leaves it to the Agent.
pub fn set_firewall_questions(profile: &str, value: &str) -> Res<()> {
    run_tool("netsh.exe", &["advfirewall", "set", profile, "settings", "inboundusernotification", value].map(OsStr::new))
}

pub fn manager() -> Res<ServiceManager> {
    ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE)
        .map_err(|_| "请以管理员身份运行".to_string())
}

pub fn stop_service(service: &Service) -> Res<()> {
    let state = || service.query_status().map(|s| s.current_state).map_err(|e| format!("查询服务状态失败: {e}"));
    if state()? == ServiceState::Stopped {
        return Ok(());
    }
    let _ = service.stop();
    let deadline = Instant::now() + Duration::from_secs(20);
    while state()? != ServiceState::Stopped {
        if Instant::now() > deadline {
            return Err("停止后台服务超时".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

/// Taken by one process at a time and released when that ends, however it does.
pub fn try_lock(path: &Path) -> Option<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt as _;
    std::fs::OpenOptions::new().write(true).create(true).truncate(false).share_mode(0).open(path).ok()
}

pub fn remove_update_task() {
    let _ = run_tool("schtasks.exe", &["/delete", "/f", "/tn", UPDATE_TASK].map(OsStr::new));
}

/// Call off an update under way, so that nothing touches the service's files behind the caller's back.
pub fn cancel_update(layout: &Layout) -> Res<()> {
    let data = layout.agent_data();
    if !data.exists() {
        return Ok(());
    }
    let record = data.join(UPDATE_RECORD);
    if record.exists() {
        std::fs::remove_file(&record).map_err(|e| format!("取消进行中的更新失败: {e}"))?;
    }
    let deadline = Instant::now() + Duration::from_secs(90);
    while try_lock(&data.join(UPDATE_LOCK)).is_none() {
        if Instant::now() > deadline {
            return Err("后台服务正在更新，请几分钟后重试".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    remove_update_task();
    let _ = std::fs::remove_file(layout.agent_dir.join(PREVIOUS_EXE));
    Ok(())
}

pub fn ask_passphrase() -> Res<Option<PassphraseHash>> {
    println!("\n维护口令用于从 PRiSM 以 SYSTEM 身份执行命令，每次执行都要输入。留空则不开放这项功能。");
    loop {
        let value = prompt(&format!("维护口令（至少 {} 个字符）：", config::MIN_PASSPHRASE_CHARS))?;
        if value.is_empty() {
            return Ok(None);
        }
        match PassphraseHash::create(&value) {
            Ok(hash) => return Ok(Some(hash)),
            Err(e) => println!("{e}"),
        }
    }
}
