//! The Agent's platform connection and the commands it accepts.
use crate::admin::{LAUNCHER_EXE, Layout, system32};
use crate::config::{AgentConfig, PassphraseGate};
use crate::host_ops::run_powershell;
use crate::firewall;
use crate::kiosk::{self, Kiosk, MdmPolicy, Verdict};
use crate::protocol::{
    DEFAULT_PS_TIMEOUT_MS, InboundFrame, LocalConfig, MAX_PS_SCRIPT_CHARS, MAX_PS_TIMEOUT_MS, MIN_PS_TIMEOUT_MS,
    PowerShellFlavor, ReplayCache, UpdateSource, current_time_millis, is_expired, node_heartbeat_frame,
    node_hello_frame, rpc_err_frame, rpc_ok_frame,
};
use crate::quiet::{self, Quiet};
use crate::selfupdate::{STEADY_AFTER, SelfUpdate};
use crate::{probe, sessions, updater};
use crate::ws::{ConnectError, init_websocket, resolve_endpoint};
use ::log::{error, info, warn};
use futures_util::{SinkExt, StreamExt};
use reqwest_websocket::Message;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, interval, sleep};

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);
/// A refused token may be a machine that was switched off for a while, so the Agent keeps asking.
const REFUSED_RETRY: Duration = Duration::from_secs(5 * 60);
const WATCH_INTERVAL: Duration = Duration::from_secs(5);
const MAX_FRAME_BYTES: usize = 1024 * 1024;

pub struct Agent {
    data_dir: PathBuf,
    passphrase: Option<crate::config::PassphraseHash>,
    gate: Mutex<PassphraseGate>,
    kiosk: Mutex<Kiosk<MdmPolicy>>,
    quiet: Mutex<Quiet>,
    replay: Mutex<ReplayCache>,
    /// From the Launcher's own configuration: where files for it may be read from.
    local_roots: Vec<String>,
    remote_roots: Mutex<Vec<String>>,
    own: Arc<SelfUpdate>,
}

/// What the platform pushes on connect and whenever the machine's Launcher settings change.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RuntimeConfig {
    allowed_roots: Vec<String>,
    update_source: Option<UpdateSource>,
}

#[derive(Debug, Deserialize)]
struct UpdateParams {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    signature: Option<String>,
    #[serde(default)]
    force: bool,
}

#[derive(Debug, Deserialize)]
struct QuietParams {
    items: BTreeMap<String, bool>,
}

#[derive(Debug, Deserialize)]
struct CreateParams {
    revision: String,
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    apps: Vec<String>,
    /// Replace a kiosk whose configuration could not be read.
    #[serde(default)]
    overwrite: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecParams {
    script: String,
    passphrase: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyParams {
    revision: String,
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    add: Vec<String>,
    #[serde(default)]
    remove: Vec<String>,
    #[serde(default)]
    xml: Option<String>,
    #[serde(default)]
    relocate_launcher: bool,
}

impl Agent {
    pub fn new(data_dir: PathBuf, launcher: PathBuf, local_roots: Vec<String>, config: &AgentConfig, own: SelfUpdate) -> Self {
        Self {
            passphrase: config.passphrase.clone(),
            gate: Mutex::default(),
            kiosk: Mutex::new(Kiosk::new(MdmPolicy { work_dir: data_dir.clone() }, data_dir.clone(), launcher)),
            quiet: Mutex::new(Quiet::load(&data_dir)),
            replay: Mutex::default(),
            local_roots,
            remote_roots: Mutex::default(),
            own: Arc::new(own),
            data_dir,
        }
    }

    fn execute(&self, method: &str, params: Value) -> Result<Value, String> {
        let _busy = self.own.commands.try_read().map_err(|_| "后台服务正在更新，请稍后再试".to_string())?;
        let bad = |e: serde_json::Error| format!("指令参数无效: {e}");
        let lock = || self.kiosk.lock().map_err(|_| "kiosk 状态锁定失败".to_string());
        match method {
            "agent.exec" => {
                let p: ExecParams = serde_json::from_value(params).map_err(bad)?;
                self.gate
                    .lock()
                    .map_err(|_| "口令状态锁定失败".to_string())?
                    .check(self.passphrase.as_ref(), &p.passphrase, Instant::now())?;
                self.exec(&p.script, p.timeout_ms.unwrap_or(DEFAULT_PS_TIMEOUT_MS))
            }
            "agent.kiosk.get" => lock()?.describe(),
            "agent.kiosk.accounts" => kiosk::accounts(&self.data_dir),
            "agent.kiosk.create" => {
                let p: CreateParams = serde_json::from_value(params).map_err(bad)?;
                let signed_in = p.account.as_deref().and_then(kiosk::session_of);
                lock()?.create(&p.revision, p.account.as_deref(), &p.apps, p.overwrite, signed_in)
            }
            "agent.kiosk.apply" => {
                let p: ApplyParams = serde_json::from_value(params).map_err(bad)?;
                let mut kiosk = lock()?;
                let launcher = kiosk::launcher_session();
                if p.relocate_launcher {
                    return kiosk.relocate_launcher(&p.revision, launcher);
                }
                match &p.xml {
                    Some(xml) => kiosk.replace(&p.revision, xml, launcher),
                    None => kiosk.edit(&p.revision, p.profile_id.as_deref(), &p.add, &p.remove, launcher),
                }
            }
            "agent.kiosk.restore" => lock()?.restore(kiosk::launcher_session()),
            "agent.kiosk.blocked" => kiosk::blocked(&self.data_dir),
            "agent.quiet.get" => Ok(self.quiet()?.describe()),
            "agent.quiet.set" => {
                let p: QuietParams = serde_json::from_value(params).map_err(bad)?;
                let mut quiet = self.quiet()?;
                quiet.set(&p.items)?;
                Ok(quiet.describe())
            }
            "agent.self.get" => Ok(self.own.describe()),
            "agent.self.update" => tokio::runtime::Handle::current()
                .block_on(self.own.check(true))
                .map(|version| json!({ "status": if version.is_some() { "updating" } else { "current" }, "version": version })),
            "agent.update.check" => tokio::runtime::Handle::current().block_on(updater::check()),
            "agent.update.apply" => {
                let p: UpdateParams = serde_json::from_value(params).map_err(bad)?;
                let request = updater::ApplyRequest { path: p.path, url: p.url, sha256: p.sha256, signature: p.signature, force: p.force };
                let remote_roots = self.remote_roots.lock().map(|roots| roots.clone()).map_err(|_| "目录配置锁定失败".to_string())?;
                tokio::runtime::Handle::current().block_on(updater::apply(request, self.local_roots.clone(), remote_roots))
            }
            "agent.reboot" => reboot().map(|()| json!({})),
            _ => Err("不支持的 Agent 指令".into()),
        }
    }

    /// Let the kiosk's programs through the firewall, as the configuration now stands.
    fn open_firewall(&self) {
        // Without a usable record nothing is changed, here neither.
        let Some(wanted) = self.quiet().ok().filter(|quiet| quiet.usable()).map(|quiet| quiet.on(quiet::FIREWALL)) else { return };
        let programs = if wanted {
            self.kiosk.lock().map_err(|_| "kiosk 状态锁定失败".to_string()).and_then(|kiosk| kiosk.programs())
        } else {
            Ok(Vec::new())
        };
        match programs.and_then(|programs| firewall::allow(&programs, &self.data_dir)) {
            Ok(changes) => if let Ok(mut quiet) = self.quiet() { quiet.log_firewall(&changes) },
            // Only costs the games being reached by other machines.
            Err(e) => warn!("更新 kiosk 程序的防火墙规则失败: {e}"),
        }
    }

    fn quiet(&self) -> Result<std::sync::MutexGuard<'_, Quiet>, String> {
        self.quiet.lock().map_err(|_| "弹窗设置锁定失败".to_string())
    }

    fn configure(&self, params: Value) {
        match serde_json::from_value::<RuntimeConfig>(params) {
            Ok(config) => {
                if let Ok(mut roots) = self.remote_roots.lock() {
                    *roots = config.allowed_roots;
                }
                updater::set_remote_source(config.update_source);
            }
            Err(e) => error!("解析下发配置失败: {e}"),
        }
    }

    /// Run from a file: `-EncodedCommand` alone caps a script at about 12,000 characters.
    fn exec(&self, script: &str, timeout_ms: u64) -> Result<Value, String> {
        if script.trim().is_empty() || script.chars().count() > MAX_PS_SCRIPT_CHARS {
            return Err("脚本为空或过长".into());
        }
        let file = self.data_dir.join(format!("exec-{}.ps1", current_time_millis()));
        // Windows PowerShell reads a file without a BOM as ANSI.
        std::fs::write(&file, format!("\u{feff}{script}")).map_err(|e| format!("写入脚本失败: {e}"))?;
        let wrapped = format!("$LASTEXITCODE = 0; & '{}'; if (-not $?) {{ if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}; exit 1 }}; exit $LASTEXITCODE", file.to_string_lossy().replace('\'', "''"));
        let result = run_powershell(
            &wrapped,
            None,
            timeout_ms.clamp(MIN_PS_TIMEOUT_MS, MAX_PS_TIMEOUT_MS),
            PowerShellFlavor::PowerShell,
            &[],
            &[],
            Some(&self.data_dir),
        );
        let _ = std::fs::remove_file(&file);
        result
    }

    fn watch(&self) {
        let sessions = sessions::user_sessions(LAUNCHER_EXE);
        let kiosk_users: Vec<String> = sessions.iter().filter(|(_, up)| *up).map(|(s, _)| s.user.clone()).collect();
        if let Ok(mut quiet) = self.quiet() {
            if quiet.accounts_changed(&kiosk_users) {
                quiet.sync();
            }
        }
        let Ok(mut kiosk) = self.kiosk.lock() else { return };
        match kiosk.watch(&sessions, Instant::now()) {
            Ok(Verdict::Confirmed) => info!("新 kiosk 配置已生效，Launcher 正常运行"),
            Ok(Verdict::RolledBack) => {
                warn!("重新登录后 Launcher 没有启动，已恢复上一份 kiosk 配置并重启机台");
                if let Err(e) = reboot() {
                    error!("{e}");
                }
            }
            Ok(Verdict::Wait) => {}
            Err(e) => error!("自动恢复 kiosk 配置失败，稍后重试: {e}"),
        }
    }
}

fn reboot() -> Result<(), String> {
    let status = std::process::Command::new(system32("shutdown.exe"))
        .args(["/r", "/t", "5"])
        .status()
        .map_err(|e| format!("重启机台失败: {e}"))?;
    if status.success() { Ok(()) } else { Err(format!("重启机台失败: {status}")) }
}

fn pushed_config(raw: &str) -> Option<Value> {
    let frame: InboundFrame = (raw.len() <= MAX_FRAME_BYTES).then(|| serde_json::from_str(raw).ok()).flatten()?;
    (frame.id.is_none() && frame.method.as_deref() == Some("node.setConfig")).then_some(frame.params)
}

/// Accept a command once and before it expires.
fn admit(raw: &str, replay: &Mutex<ReplayCache>, now_ms: u64) -> Option<Result<(String, String, Value), String>> {
    let frame: InboundFrame = (raw.len() <= MAX_FRAME_BYTES).then(|| serde_json::from_str(raw).ok()).flatten()?;
    let (id, method) = (frame.id?, frame.method?);
    let expires_at = frame.params["expires_at"].as_u64().unwrap_or(0);
    if is_expired(expires_at, now_ms) {
        return Some(Err(rpc_err_frame(&id, "指令已过期")));
    }
    if !replay.lock().map(|mut seen| seen.remember(&id)).unwrap_or(false) {
        return Some(Err(rpc_err_frame(&id, "重复指令")));
    }
    Some(Ok((id, method, frame.params)))
}

async fn run_session(ws: reqwest_websocket::WebSocket, agent: &Arc<Agent>, booted_at: Instant) {
    let (mut tx, mut rx) = ws.split();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(64);
    let beat_frame = || node_heartbeat_frame(None, booted_at.elapsed().as_secs(), None, None);
    for frame in [node_hello_frame(env!("CARGO_PKG_VERSION"), "PRiSM Agent", &[]), beat_frame()] {
        if tx.send(Message::Text(frame)).await.is_err() {
            return;
        }
    }
    let mut beat = interval(HEARTBEAT_INTERVAL);
    beat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    beat.tick().await;
    let steady = sleep(STEADY_AFTER);
    tokio::pin!(steady);
    let mut settled = false;
    loop {
        tokio::select! {
            _ = beat.tick() => if tx.send(Message::Text(beat_frame())).await.is_err() { break },
            _ = &mut steady, if !settled => {
                settled = true;
                let own = agent.own.clone();
                tokio::task::spawn_blocking(move || own.report_healthy());
            },
            Some(frame) = out_rx.recv() => if tx.send(Message::Text(frame)).await.is_err() { break },
            incoming = rx.next() => match incoming {
                Some(Ok(Message::Text(text))) => if let Some(params) = pushed_config(&text) {
                    let agent = agent.clone();
                    tokio::task::spawn_blocking(move || agent.configure(params));
                } else { match admit(&text, &agent.replay, current_time_millis()) {
                    Some(Ok((id, method, params))) => {
                        let (agent, out) = (agent.clone(), out_tx.clone());
                        tokio::task::spawn_blocking(move || {
                            info!("执行 {method}");
                            let reply = match agent.execute(&method, params) {
                                Ok(result) => rpc_ok_frame(&id, result),
                                Err(e) => { warn!("{method} 失败: {e}"); rpc_err_frame(&id, &e) }
                            };
                            let _ = out.blocking_send(reply);
                            if matches!(method.as_str(), "agent.kiosk.apply" | "agent.kiosk.create" | "agent.kiosk.restore" | "agent.quiet.set") {
                                agent.open_firewall();
                            }
                        });
                    }
                    Some(Err(refusal)) => { let _ = out_tx.try_send(refusal); }
                    None => {}
                } },
                Some(Ok(Message::Close { .. })) | Some(Err(_)) | None => break,
                _ => {}
            },
        }
    }
}

/// Keep the Agent connected until the service is asked to stop.
pub async fn run(data_dir: &Path, config: AgentConfig) -> Result<(), String> {
    let endpoint = resolve_endpoint(&config.url)?;
    let layout = Layout::installed();
    let launcher_config = std::fs::read_to_string(layout.launcher_json())
        .map_err(|e| e.to_string())
        .and_then(|raw| LocalConfig::parse_str(&raw))
        .map_err(|e| error!("读取 Launcher 配置失败，暂不更新 Launcher: {e}"))
        .ok();
    if let Some(launcher) = &launcher_config {
        updater::start(updater::StartConfig {
            managed: Some(updater::Managed { exe: layout.launcher_exe(), probe: Arc::new(probe::probe) }),
            endpoint: resolve_endpoint(&launcher.url)?,
            token: launcher.token.clone(),
            local_update_url: launcher.update_url.clone(),
            local_public_key: launcher.update_public_key.clone(),
            auto_update: launcher.auto_update,
        });
    }
    let own = SelfUpdate::new(
        data_dir,
        updater::AgentSource {
            endpoint: endpoint.clone(),
            token: config.token.clone(),
            local_update_url: launcher_config.as_ref().and_then(|c| c.update_url.clone()),
        },
        launcher_config.as_ref().is_none_or(|c| c.auto_update),
    );
    let local_roots = launcher_config.map(|c| c.allowed_roots).unwrap_or_default();
    let agent = Arc::new(Agent::new(data_dir.to_path_buf(), layout.launcher_exe(), local_roots, &config, own));
    tokio::spawn(agent.own.clone().run());

    let opener = agent.clone();
    tokio::task::spawn_blocking(move || {
        if let Ok(mut quiet) = opener.quiet() {
            quiet.sync();
        }
        opener.open_firewall();
    });

    // Independent of the network: a bad kiosk configuration must roll back offline too.
    let watcher = agent.clone();
    tokio::spawn(async move {
        loop {
            sleep(WATCH_INTERVAL).await;
            let agent = watcher.clone();
            let _ = tokio::task::spawn_blocking(move || agent.watch()).await;
        }
    });

    let booted_at = Instant::now();
    let mut delay = Duration::from_secs(2);
    loop {
        match init_websocket(&endpoint, &config.token).await {
            Ok(ws) => {
                info!("已连接到 PRiSM 平台");
                delay = Duration::from_secs(2);
                run_session(ws, &agent, booted_at).await;
                warn!("平台连接已断开");
            }
            Err(ConnectError::Unauthorized(status)) => {
                error!("Agent 令牌被拒绝 (HTTP {status})，5 分钟后重试；令牌已轮换时请用新命令重新运行 prism-setup.exe");
                sleep(REFUSED_RETRY).await;
                continue;
            }
            Err(ConnectError::Other(e)) => warn!("连接失败 ({e})，{delay:?} 后重试"),
        }
        sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(60));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(name: &str) -> Agent {
        let dir = std::env::temp_dir().join(format!("prism agent's {name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = updater::AgentSource { endpoint: String::new(), token: String::new(), local_update_url: None };
        let config = AgentConfig { url: String::new(), token: String::new(), passphrase: None };
        Agent::new(dir.clone(), dir.join(LAUNCHER_EXE), vec![], &config, SelfUpdate::new(&dir, source, false))
    }

    #[test]
    fn commands_need_an_id_and_run_once_before_they_expire() {
        let replay = Mutex::default();
        let frame = |id: &str, at: u64| format!(r#"{{"jsonrpc":"2.0","id":"{id}","method":"agent.reboot","params":{{"expires_at":{at}}}}}"#);
        assert!(matches!(admit(&frame("a", 100), &replay, 50), Some(Ok(_))));
        assert!(matches!(admit(&frame("a", 100), &replay, 50), Some(Err(e)) if e.contains("重复")));
        assert!(matches!(admit(&frame("b", 100), &replay, 100), Some(Err(e)) if e.contains("过期")));
        assert!(matches!(admit(r#"{"id":"c","method":"agent.reboot","params":{}}"#, &replay, 1), Some(Err(_))));
        let push = r#"{"method":"node.setConfig","params":{"allowedRoots":["D:\\"],"updateSource":{"mode":"github"}}}"#;
        assert!(admit(push, &replay, 1).is_none());
        let config: RuntimeConfig = serde_json::from_value(pushed_config(push).unwrap()).unwrap();
        assert_eq!((config.allowed_roots.len(), config.update_source), (1, Some(UpdateSource::Github)));
        assert!(pushed_config(&frame("d", 100)).is_none());
    }

    #[test]
    fn exec_is_refused_without_a_local_passphrase() {
        let agent = agent("closed");
        let err = agent.execute("agent.exec", json!({ "script": "whoami", "passphrase": "anything" })).unwrap_err();
        assert!(err.contains("没有开放"));
        assert!(agent.execute("host.powershell", json!({})).is_err());
        std::fs::remove_dir_all(&agent.data_dir).unwrap();
    }

    #[test]
    fn commands_wait_out_an_update() {
        let agent = agent("updating");
        assert_eq!(agent.execute("agent.self.get", json!({})).unwrap()["updating"], Value::Null);
        let _update = agent.own.commands.write().unwrap();
        assert!(agent.execute("agent.self.get", json!({})).unwrap_err().contains("正在更新"));
        std::fs::remove_dir_all(&agent.data_dir).unwrap();
    }

    #[test]
    fn exec_runs_long_unicode_scripts_and_reports_the_exit_code() {
        let agent = agent("exec");
        let script = format!("# {}\nWrite-Output '机台'\ncmd /c exit 3", "x".repeat(20_000));
        let out = agent.exec(&script, 60_000).unwrap();
        assert_eq!(out["stdout"].as_str().unwrap().trim(), "机台", "{out}");
        assert_eq!(out["exitCode"], 3);
        assert_eq!(agent.exec("Write-Output ok", 60_000).unwrap()["exitCode"], 0);
        assert_eq!(agent.exec("throw 'no'", 60_000).unwrap()["exitCode"], 1);
        assert_eq!(std::fs::read_dir(&agent.data_dir).unwrap().count(), 0);
        std::fs::remove_dir_all(&agent.data_dir).unwrap();
    }
}
