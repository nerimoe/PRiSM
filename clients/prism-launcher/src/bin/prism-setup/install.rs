use crate::admin::{
    LAUNCHER_EXE, Layout, Res, SERVICE_NAME, ask_passphrase, manager, prompt, run_tool, set_firewall_questions, stop_service,
};
use crate::config::{self, AgentConfig};
use crate::ws::resolve_endpoint;
use serde_json::{Map, Value, json};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::os::windows::ffi::OsStrExt as _;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{PCWSTR, PWSTR, w};
use windows_service::service::{ServiceAccess, ServiceErrorControl, ServiceInfo, ServiceStartType, ServiceType};

static LAUNCHER: &[u8] = include_bytes!(env!("PRISM_SETUP_LAUNCHER"));
static AGENT: &[u8] = include_bytes!(env!("PRISM_SETUP_AGENT"));

pub const PAUSE_FLAG: &str = "--pause";
const USERS: &str = "*S-1-5-32-545";

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Options {
    /// `None` asks.
    kiosk: Option<bool>,
    url: Option<String>,
    launcher_token: Option<String>,
    agent_token: Option<String>,
    /// An existing `launcher.json` to take over.
    import: Option<PathBuf>,
}

impl Options {
    pub fn parse(args: &[String]) -> Res<Self> {
        let mut out = Self::default();
        let mut rest = args.iter();
        while let Some(arg) = rest.next() {
            let mut value = || rest.next().cloned().filter(|v| !v.trim().is_empty()).ok_or(format!("{arg} 缺少值"));
            match arg.as_str() {
                "--kiosk" => out.kiosk = Some(true),
                "--normal" => out.kiosk = Some(false),
                "--url" => out.url = Some(value()?),
                "--launcher-token" => out.launcher_token = Some(value()?),
                "--agent-token" => out.agent_token = Some(value()?),
                "--import" => out.import = Some(value()?.into()),
                PAUSE_FLAG => {}
                other => return Err(format!("不认识的参数 {other}")),
            }
        }
        Ok(out)
    }
}

fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(Some(0)).collect()
}

/// Quote for a Windows command line. Values here are URLs, tokens and paths.
fn quote(arg: &str) -> Res<String> {
    if arg.contains('"') || arg.ends_with('\\') {
        return Err(format!("参数包含不支持的字符：{arg}"));
    }
    Ok(format!("\"{arg}\""))
}

pub fn relaunch_elevated(args: &[String]) -> Res<()> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let line = args.iter().map(String::as_str).chain([PAUSE_FLAG]).map(quote).collect::<Res<Vec<_>>>()?.join(" ");
    let (exe, line) = (wide(exe), wide(line));
    let result = unsafe {
        ShellExecuteW(HWND::default(), w!("runas"), PCWSTR(exe.as_ptr()), PCWSTR(line.as_ptr()), PCWSTR::null(), SW_SHOWNORMAL)
    };
    if result.0 as usize > 32 { Ok(()) } else { Err("需要管理员权限才能安装".into()) }
}

/// Where a Launcher is running from, to find the configuration of an older install.
fn running_launcher() -> Option<PathBuf> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.ok()?;
    let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut found = None;
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok();
    while more && found.is_none() {
        let len = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
        if String::from_utf16_lossy(&entry.szExeFile[..len]).eq_ignore_ascii_case(LAUNCHER_EXE) {
            if let Ok(process) = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, entry.th32ProcessID) } {
                let mut path = vec![0u16; 32_768];
                let mut len = path.len() as u32;
                if unsafe { QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut len) }.is_ok() {
                    found = Some(PathBuf::from(String::from_utf16_lossy(&path[..len as usize])));
                }
                unsafe { let _ = CloseHandle(process); }
            }
        }
        more = unsafe { Process32NextW(snapshot, &mut entry) }.is_ok();
    }
    unsafe { let _ = CloseHandle(snapshot); }
    found
}

fn read_launcher_json(path: &Path) -> Res<Map<String, Value>> {
    let raw = fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| format!("解析 {} 失败: {e}", path.display()))
}

/// The Launcher's configuration, keeping whatever an earlier one says that is not being replaced.
fn launcher_json(earlier: Option<Map<String, Value>>, url: Option<&str>, token: Option<&str>, kiosk: bool) -> Map<String, Value> {
    let mut out = earlier.unwrap_or_default();
    for (key, value) in [("url", url), ("token", token)] {
        if let Some(value) = value {
            out.insert(key.into(), json!(value));
        }
    }
    if kiosk {
        out.insert("managed_by_agent".into(), json!(true));
    } else {
        out.remove("managed_by_agent");
    }
    out
}

fn text<'a>(config: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    config.get(key).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty())
}

/// Replace a file that may be running: a running image can be renamed but not overwritten.
fn put_exe(path: &Path, bytes: &[u8]) -> Res<()> {
    let tmp = path.with_extension("exe.tmp");
    let old = path.with_extension("exe.old");
    let fail = |e: std::io::Error| format!("写入 {} 失败: {e}", path.display());
    fs::write(&tmp, bytes).map_err(fail)?;
    if path.exists() {
        let _ = fs::remove_file(&old);
        fs::rename(path, &old).map_err(fail)?;
    }
    fs::rename(&tmp, path).map_err(fail)
}

fn write_json(path: &Path, value: &Map<String, Value>) -> Res<()> {
    let raw = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(path, raw).map_err(|e| format!("写入 {} 失败: {e}", path.display()))
}

fn icacls(dir: &Path, args: &[&str]) -> Res<()> {
    let mut all: Vec<&OsStr> = vec![dir.as_os_str()];
    all.extend(args.iter().map(OsStr::new));
    run_tool("icacls.exe", &all)
}

/// A directory the game account could write may hold anything, so a kiosk machine gets a new one.
fn fresh_launcher_dir(layout: &Layout) -> Res<()> {
    let dir = &layout.launcher_dir;
    if dir.exists() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        let aside = dir.with_file_name(format!("Launcher.old-{stamp}"));
        fs::rename(dir, &aside)
            .map_err(|e| format!("无法移开原来的 Launcher 目录，请先退出 Launcher 和游戏再重试: {e}"))?;
        println!("原 Launcher 目录已移到 {}", aside.display());
    }
    fs::create_dir_all(dir).map_err(|e| format!("创建 {} 失败: {e}", dir.display()))
}

/// Lets machines in the same network copy files from this one (`sync/firewall.rs` looks for this rule).
fn open_firewall(layout: &Layout) {
    let run = |action: &str, rest: &[String]| {
        let args: Vec<&OsStr> = ["advfirewall", "firewall", action, "rule", "name=PRiSM Launcher"]
            .into_iter()
            .chain(rest.iter().map(String::as_str))
            .map(OsStr::new)
            .collect();
        run_tool("netsh.exe", &args)
    };
    // An earlier rule may name another place. There being none is no problem.
    let _ = run("delete", &[]);
    let program = format!("program={}", layout.launcher_exe().display());
    let rule = ["dir=in", "action=allow", "protocol=TCP", "remoteip=localsubnet", &program].map(String::from);
    if let Err(e) = run("add", &rule) {
        println!("没能放行 Windows 防火墙，其他机台暂时不能从这台同步文件: {e}");
    }
}

fn service_installed() -> Res<bool> {
    Ok(manager()?.open_service(SERVICE_NAME, ServiceAccess::QUERY_STATUS).is_ok())
}

pub fn run(options: Options) -> Res<()> {
    println!("PRiSM 安装程序 {}\n", env!("CARGO_PKG_VERSION"));
    let has_agent = service_installed()?;
    let kiosk = match options.kiosk {
        Some(kiosk) => kiosk,
        None if has_agent => true,
        None => loop {
            match prompt("这台机器使用 Windows kiosk 模式吗？(y/n)：")?.to_lowercase().as_str() {
                "y" | "yes" => break true,
                "n" | "no" => break false,
                _ => {}
            }
        },
    };
    if !kiosk && has_agent {
        return Err("这台机器装有 kiosk 后台服务，请先运行 prism-agent.exe uninstall".into());
    }

    let layout = Layout::installed();
    let source = options.import.clone().or_else(|| {
        let running = running_launcher().map(|exe| exe.with_file_name("launcher.json"));
        [Some(layout.launcher_json()), running].into_iter().flatten().find(|p| p.is_file())
    });
    let earlier = source.as_deref().map(read_launcher_json).transpose()?;
    if let Some(path) = &source {
        println!("沿用 {} 的配置", path.display());
    }
    let mut launcher = launcher_json(earlier, options.url.as_deref(), options.launcher_token.as_deref(), kiosk);

    // The Agent obeys whoever this address belongs to, so it never comes from a file the game account could edit.
    let known_agent = if kiosk { config::load(&layout.agent_json()).ok() } else { None };
    let url = match options.url.clone().or_else(|| known_agent.as_ref().map(|c| c.url.clone())) {
        Some(url) => url,
        None if !kiosk && text(&launcher, "url").is_some() => text(&launcher, "url").unwrap_or_default().to_string(),
        None => prompt("平台地址（wss://…/node/ws）：")?,
    };
    resolve_endpoint(&url)?;
    if text(&launcher, "url").is_none() {
        launcher.insert("url".into(), json!(url));
    }
    if text(&launcher, "token").is_none() {
        let token = prompt("Launcher 令牌：")?;
        if token.is_empty() {
            return Err("缺少 Launcher 令牌".into());
        }
        launcher.insert("token".into(), json!(token));
    }

    if kiosk { install_kiosk(&layout, options, url, known_agent, &launcher) } else { install_normal(&layout, &launcher) }
}

fn install_normal(layout: &Layout, launcher: &Map<String, Value>) -> Res<()> {
    fs::create_dir_all(&layout.launcher_dir).map_err(|e| format!("创建安装目录失败: {e}"))?;
    put_exe(&layout.launcher_exe(), LAUNCHER)?;
    write_json(&layout.launcher_json(), launcher)?;
    // The Launcher updates itself in place.
    icacls(&layout.launcher_dir, &["/grant", &format!("{USERS}:(OI)(CI)M")])?;
    open_firewall(layout);

    let account = std::env::var("USERNAME").unwrap_or_default();
    println!("\nLauncher 已安装到 {}", layout.launcher_dir.display());
    if prompt(&format!("当前账号 {account} 登录时自动启动 Launcher？(y/n)："))?.to_lowercase().starts_with('y') {
        let command = format!("\"{}\"", layout.launcher_exe().display());
        run_tool("reg.exe", &[
            "add", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "PRiSM Launcher", "/t", "REG_SZ", "/d", &command, "/f",
        ].map(OsStr::new))?;
        println!("已设置。以前在“启动”文件夹放过旧 Launcher 的快捷方式时，请删除它。");
    }
    println!("重新登录后生效，也可以现在直接运行 {}", layout.launcher_exe().display());
    Ok(())
}

fn install_kiosk(layout: &Layout, options: Options, url: String, known: Option<AgentConfig>, launcher: &Map<String, Value>) -> Res<()> {
    let token = match options.agent_token.or_else(|| known.as_ref().map(|c| c.token.clone())) {
        Some(token) => token,
        None => prompt("后台服务令牌：")?,
    };
    if token.trim().is_empty() {
        return Err("缺少后台服务令牌".into());
    }
    let passphrase = match known {
        Some(known) => known.passphrase,
        None => ask_passphrase()?,
    };
    let agent = AgentConfig { url, token, passphrase };

    let managed = read_launcher_json(&layout.launcher_json()).is_ok_and(|c| c.get("managed_by_agent") == Some(&json!(true)));
    if !(managed && layout.launcher_exe().is_file()) {
        fresh_launcher_dir(layout)?;
        put_exe(&layout.launcher_exe(), LAUNCHER)?;
    }
    // Otherwise the Agent has been keeping the Launcher current, maybe beyond the one in here.
    write_json(&layout.launcher_json(), launcher)?;
    open_firewall(layout);

    // It would cover the game, on a machine without a mouse. The Agent lets the games through instead.
    if let Err(e) = set_firewall_questions(false) {
        println!("没能关闭 Windows 防火墙的询问弹窗: {e}");
    }

    let manager = manager()?;
    let access = ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::START | ServiceAccess::CHANGE_CONFIG;
    let existing = manager.open_service(SERVICE_NAME, access).ok();
    if let Some(service) = &existing {
        stop_service(service)?;
    }
    let data = layout.agent_data();
    fs::create_dir_all(&data).map_err(|e| format!("创建 {} 失败: {e}", data.display()))?;
    // Only SYSTEM and Administrators may open the token, the passphrase hash and the kiosk backups.
    icacls(&data, &["/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"])?;
    config::save(&layout.agent_json(), &agent)?;
    put_exe(&layout.agent_exe(), AGENT)?;

    let info = ServiceInfo {
        name: SERVICE_NAME.into(),
        display_name: "PRiSM Agent".into(),
        service_type: ServiceType::OWN_PROCESS,
        start_type: ServiceStartType::AutoStart,
        error_control: ServiceErrorControl::Normal,
        executable_path: layout.agent_exe(),
        launch_arguments: vec![OsString::from("service")],
        dependencies: vec![],
        account_name: None,
        account_password: None,
    };
    let service = match existing {
        Some(service) => {
            service.change_config(&info).map_err(|e| format!("更新服务失败: {e}"))?;
            service
        }
        None => manager.create_service(&info, access).map_err(|e| format!("创建服务失败: {e}"))?,
    };
    run_tool("sc.exe", &["failure", SERVICE_NAME, "reset=", "86400", "actions=", "restart/5000/restart/30000/restart/60000"].map(OsStr::new))?;
    run_tool("sc.exe", &["failureflag", SERVICE_NAME, "1"].map(OsStr::new))?;
    service.start::<&OsStr>(&[]).map_err(|e| format!("启动服务失败: {e}"))?;

    println!("\n已安装到 {}", layout.launcher_dir.parent().unwrap_or(&layout.launcher_dir).display());
    println!("后台服务已启动。接下来在 PRiSM 该机台操作页的 Kiosk 中设置允许的程序，重启后生效。");
    println!("旧位置的 Launcher 会继续工作到那时，本程序不会删除它。");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_the_command_the_platform_shows() {
        let options = Options::parse(&args(&["--kiosk", "--url", "wss://p/node/ws", "--agent-token", "prism_ag_x", PAUSE_FLAG])).unwrap();
        assert_eq!(options, Options {
            kiosk: Some(true), url: Some("wss://p/node/ws".into()), agent_token: Some("prism_ag_x".into()), ..Default::default()
        });
        assert!(Options::parse(&args(&["--url"])).is_err());
        assert!(Options::parse(&args(&["--nope"])).is_err());
        assert_eq!(quote(r"C:\a b\launcher.json").unwrap(), "\"C:\\a b\\launcher.json\"");
        assert!(quote("a\" --normal \"").is_err());
    }

    #[test]
    fn keeps_an_earlier_launcher_configuration() {
        let earlier = json!({ "url": "wss://old", "token": "t", "allowed_roots": ["D:\\Games"] }).as_object().unwrap().clone();
        let kiosk = launcher_json(Some(earlier), Some("wss://new"), None, true);
        assert_eq!(Value::Object(kiosk.clone()), json!({ "url": "wss://new", "token": "t", "allowed_roots": ["D:\\Games"], "managed_by_agent": true }));
        assert!(!launcher_json(Some(kiosk), None, None, false).contains_key("managed_by_agent"));
    }

    #[test]
    fn replaces_executables_and_sets_a_writable_directory_aside() {
        let root = std::env::temp_dir().join(format!("prism-setup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let layout = Layout::at(&root);
        fresh_launcher_dir(&layout).unwrap();
        put_exe(&layout.launcher_exe(), b"one").unwrap();
        put_exe(&layout.launcher_exe(), b"two").unwrap();
        assert_eq!(fs::read(layout.launcher_exe()).unwrap(), b"two");
        fs::write(layout.launcher_dir.join("planted.dll"), b"x").unwrap();
        fresh_launcher_dir(&layout).unwrap();
        assert_eq!(fs::read_dir(&layout.launcher_dir).unwrap().count(), 0);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn carries_both_programs() {
        for (exe, name) in [(LAUNCHER, "launcher"), (AGENT, "agent")] {
            assert!(exe.starts_with(b"MZ"), "{name}");
        }
    }
}
