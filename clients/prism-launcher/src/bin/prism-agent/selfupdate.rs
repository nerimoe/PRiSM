//! Replacing the running service with its own next version, and going back if that one does not work.
//!
//! The service downloads the new version, checks its signature and that it starts, and leaves a
//! record and a copy of itself (`prism-agent.previous.exe`). That copy, a plain process of its
//! own, puts the new file in place, restarts the service and waits for it to reach the platform.
//! Without that it puts the old version back. Where things stand is read off the files, and a
//! task started with Windows runs the copy again, so losing power at any point only delays this.
use crate::admin::{
    self, Layout, Res, SERVICE_NAME, UPDATE_LOCK, UPDATE_RECORD, UPDATE_TASK, manager, run_tool, stop_service, try_lock,
};
use crate::updater::{self, AgentSource};
use crate::{probe, protocol::current_time_millis};
use ::log::{error, info, warn};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs;
use std::io::Write as _;
use std::os::windows::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use windows_service::service::{ServiceAccess, ServiceState};

/// A test build must not take five minutes to give up on a version.
const TEST_BUILD: bool = cfg!(debug_assertions);
/// How long the new version has to reach the platform, from the moment it is started.
const HEALTHY_WITHIN: Duration = Duration::from_secs(if TEST_BUILD { 45 } else { 5 * 60 });
/// How long its connection has to hold to count.
pub const STEADY_AFTER: Duration = Duration::from_secs(if TEST_BUILD { 3 } else { 15 });
const FIRST_CHECK: Duration = Duration::from_secs(if TEST_BUILD { 3 } else { 60 });
const CHECK_EVERY: Duration = Duration::from_secs(if TEST_BUILD { 10 } else { 6 * 3600 });
/// Restarts of the machine during one update, after which the new version is taken to cause them.
const MAX_STARTS: u32 = 3;
/// Failures after which a version is only tried again when someone asks for it.
const MAX_FAILURES: u32 = 3;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// An update under way. While this file exists, the copy of the old version is in charge.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Record {
    id: String,
    from: String,
    to: String,
    /// SHA-256 of the two executables: which one is in place tells how far things got.
    old: String,
    new: String,
    starts: u32,
    /// Why the old version is being put back, once that is decided.
    #[serde(default)]
    back: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Past {
    /// The last update that worked.
    updated_from: Option<String>,
    updated_at: Option<u64>,
    failure: Option<Failure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Failure {
    version: String,
    reason: String,
    at: u64,
    count: u32,
}

#[derive(Clone)]
struct Files {
    exe: PathBuf,
    data: PathBuf,
}

impl Files {
    fn of(data: &Path) -> Self {
        Self { exe: data.parent().unwrap_or(data).join("prism-agent.exe"), data: data.to_path_buf() }
    }
    fn previous(&self) -> PathBuf { self.exe.with_file_name(admin::PREVIOUS_EXE) }
    fn staged(&self) -> PathBuf { self.exe.with_file_name("prism-agent.next.exe") }
    fn aside(&self) -> PathBuf { self.exe.with_file_name("prism-agent.replaced.exe") }
    fn record(&self) -> PathBuf { self.data.join(UPDATE_RECORD) }
    /// Holds the id of the update whose new version has reached the platform.
    fn healthy(&self) -> PathBuf { self.data.join("update-healthy") }
    fn past(&self) -> PathBuf { self.data.join("update-history.json") }

    fn load(&self) -> Option<Record> {
        serde_json::from_slice(&fs::read(self.record()).ok()?).ok()
    }
    fn save(&self, record: &Record) -> Res<()> {
        write_whole(&self.record(), &serde_json::to_vec_pretty(record).map_err(|e| e.to_string())?)
    }
    fn history(&self) -> Past {
        fs::read(self.past()).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
    }
    fn is_healthy(&self, id: &str) -> bool {
        fs::read_to_string(self.healthy()).is_ok_and(|seen| seen == id)
    }

    /// Put the program with this hash at the service's path. A running file can be renamed, not overwritten.
    fn place(&self, source: &Path, hash: &str) -> Res<()> {
        if hash_of(&self.exe).is_ok_and(|now| now == hash) {
            return Ok(());
        }
        let bytes = fs::read(source).map_err(|e| format!("读取 {} 失败: {e}", source.display()))?;
        if hex::encode(Sha256::digest(&bytes)) != hash {
            return Err(format!("{} 已损坏", source.display()));
        }
        let ready = self.exe.with_file_name("prism-agent.placing.exe");
        write_whole(&ready, &bytes)?;
        if self.exe.exists() {
            let mut aside = self.aside();
            if fs::remove_file(&aside).is_err() && aside.exists() {
                // Still running from there.
                aside = self.exe.with_file_name(format!("prism-agent.replaced-{}.exe", current_time_millis()));
            }
            fs::rename(&self.exe, &aside).map_err(|e| format!("移开 {} 失败: {e}", self.exe.display()))?;
        }
        fs::rename(&ready, &self.exe).map_err(|e| format!("写入 {} 失败: {e}", self.exe.display()))
    }

    /// Whatever an earlier update left behind; files still in use stay until next time.
    fn tidy(&self) {
        let Some(entries) = self.exe.parent().and_then(|dir| fs::read_dir(dir).ok()) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name.starts_with("prism-agent.") && name.ends_with(".exe") && name != "prism-agent.exe" {
                let _ = fs::remove_file(entry.path());
            }
        }
        let _ = fs::remove_file(self.healthy());
    }
}

fn hash_of(path: &Path) -> Res<String> {
    fs::read(path).map(|bytes| hex::encode(Sha256::digest(&bytes))).map_err(|e| format!("读取 {} 失败: {e}", path.display()))
}

/// Complete on disk before it gets its name, so that losing power cannot leave half a file there.
fn write_whole(path: &Path, bytes: &[u8]) -> Res<()> {
    let tmp = path.with_extension("part");
    fs::File::create(&tmp)
        .and_then(|mut file| file.write_all(bytes).and_then(|()| file.sync_all()))
        .and_then(|()| fs::rename(&tmp, path))
        .map_err(|e| format!("写入 {} 失败: {e}", path.display()))
}

// ---- The service's side ----

pub struct SelfUpdate {
    files: Files,
    source: AgentSource,
    key: Option<[u8; 32]>,
    auto: bool,
    /// Commands hold it for reading; an update waits for them and keeps new ones out.
    pub commands: Arc<RwLock<()>>,
    preparing: tokio::sync::Mutex<()>,
}

impl SelfUpdate {
    pub fn new(data: &Path, source: AgentSource, auto: bool) -> Self {
        Self {
            files: Files::of(data),
            source,
            key: updater::builtin_public_key(),
            auto,
            commands: Arc::default(),
            preparing: Default::default(),
        }
    }

    pub fn describe(&self) -> Value {
        let past = self.files.history();
        json!({
            "version": env!("CARGO_PKG_VERSION"),
            "supported": self.key.is_some(),
            "auto": self.auto,
            "updating": self.files.load().map(|record| record.to),
            "updatedFrom": past.updated_from,
            "updatedAt": past.updated_at,
            "failure": past.failure,
        })
    }

    /// The platform has been connected long enough for this version to count as working.
    pub fn report_healthy(&self) {
        let Some(record) = self.files.load().filter(|r| r.to == env!("CARGO_PKG_VERSION") && r.back.is_none()) else { return };
        if let Err(e) = write_whole(&self.files.healthy(), record.id.as_bytes()) {
            error!("{e}");
        }
    }

    /// Check now and every few hours, and pick up an update that was left unfinished.
    pub async fn run(self: Arc<Self>) {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            self.resume();
            if self.auto && self.key.is_some() {
                match self.check(false).await {
                    Ok(Some(version)) => info!("后台服务即将更新到 {version}"),
                    Ok(None) => {}
                    Err(e) => warn!("后台服务更新失败: {e}"),
                }
            }
            tokio::time::sleep(CHECK_EVERY).await;
        }
    }

    fn resume(&self) {
        if self.files.load().is_none() {
            // Not while an update is just being prepared.
            if let Ok(_preparing) = self.preparing.try_lock() {
                self.files.tidy();
            }
        } else if try_lock(&self.files.data.join(UPDATE_LOCK)).is_some() {
            warn!("上次的后台服务更新没有完成，继续处理");
            if let Err(e) = start_watcher(&self.files) {
                error!("{e}");
            }
        }
    }

    /// Get the newer version ready, if there is one, and hand over to the copy of this one shortly after.
    pub async fn check(self: &Arc<Self>, asked: bool) -> Res<Option<String>> {
        let key = self.key.as_ref().ok_or("此版本没有内置更新公钥，请重新运行一次安装程序")?;
        let _preparing = self.preparing.try_lock().map_err(|_| "后台服务正在检查更新，请稍后再试")?;
        if let Some(record) = self.files.load() {
            return Err(format!("正在更新到 {}", record.to));
        }
        let current = semver::Version::parse(env!("CARGO_PKG_VERSION")).map_err(|e| e.to_string())?;
        let past = self.files.history();
        let release = updater::fetch_agent(&self.source, key, &current, |version| {
            if asked { Ok(()) } else { may_try(&past, &version.to_string(), current_time_millis()) }
        })
        .await?;
        let Some(release) = release else { return Ok(None) };
        let version = release.version.to_string();
        let files = self.files.clone();
        let record = tokio::task::spawn_blocking(move || prepare(&files, &release.version.to_string(), &release.bytes))
            .await
            .map_err(|e| e.to_string())??;

        let this = self.clone();
        tokio::spawn(async move {
            // Leaves time for the reply to whoever asked.
            tokio::time::sleep(Duration::from_secs(2)).await;
            let launcher = updater::hold().await;
            let commands = this.commands.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _quiet = commands.write();
                if let Err(e) = this.hand_over(&record) {
                    error!("后台服务更新失败: {e}");
                    this.files.give_up(&record, &e);
                    return;
                }
                // The copy stops this service within seconds; nothing else may start until then.
                let deadline = Instant::now() + HEALTHY_WITHIN * 2;
                while Instant::now() < deadline && this.files.load().is_some_and(|now| now.id == record.id) {
                    std::thread::sleep(Duration::from_millis(500));
                }
            })
            .await;
            drop(launcher);
        });
        Ok(Some(version))
    }

    fn hand_over(&self, record: &Record) -> Res<()> {
        let task = format!("\"{}\" watch-update", self.files.previous().display());
        run_tool("schtasks.exe", &["/create", "/f", "/tn", UPDATE_TASK, "/sc", "onstart", "/ru", "SYSTEM", "/tr", &task].map(OsStr::new))?;
        self.files.save(record)?;
        start_watcher(&self.files)
    }
}

/// A version that keeps failing is left alone, and one that just failed gets some time.
fn may_try(past: &Past, version: &str, now: u64) -> Res<()> {
    let Some(failure) = past.failure.as_ref().filter(|f| f.version == version) else { return Ok(()) };
    if failure.count >= MAX_FAILURES {
        return Err(format!("{version} 已连续失败 {} 次，不再自动尝试", failure.count));
    }
    if now.saturating_sub(failure.at) < CHECK_EVERY.as_millis() as u64 {
        return Err(format!("{version} 刚更新失败过，稍后重试"));
    }
    Ok(())
}

/// Everything that can fail does so here, while the service runs on undisturbed.
fn prepare(files: &Files, version: &str, bytes: &[u8]) -> Res<Record> {
    files.tidy();
    write_whole(&files.staged(), bytes)?;
    let reported = probe::probe_agent(&files.staged()).map_err(|e| format!("新版后台服务无法运行: {e}"));
    let checked = reported.and_then(|info| {
        if info.version.to_string() == version { Ok(()) } else { Err(format!("更新文件实际版本 {} 与清单声明 {version} 不一致", info.version)) }
    });
    let ready = checked.and_then(|()| {
        let own = fs::read(&files.exe).map_err(|e| format!("读取当前版本失败: {e}"))?;
        write_whole(&files.previous(), &own)?;
        // It has to be able to start from there, or nobody could undo a bad update.
        probe::probe_agent(&files.previous()).map_err(|e| format!("旧版副本无法运行，未做更新: {e}"))?;
        Ok(Record {
            id: format!("{}-{version}", current_time_millis()),
            from: env!("CARGO_PKG_VERSION").into(),
            to: version.into(),
            old: hex::encode(Sha256::digest(&own)),
            new: hex::encode(Sha256::digest(bytes)),
            starts: 0,
            back: None,
        })
    });
    if ready.is_err() {
        files.tidy();
    }
    ready
}

fn start_watcher(files: &Files) -> Res<()> {
    Command::new(files.previous())
        .arg("watch-update")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(drop)
        .map_err(|e| format!("启动旧版副本失败: {e}"))
}

// ---- The copy's side ----

trait Service {
    /// End the running process, whatever it takes, and start what is in place now.
    fn restart(&self) -> Res<()>;
}

struct Installed;

impl Service for Installed {
    fn restart(&self) -> Res<()> {
        let service = manager()?
            .open_service(SERVICE_NAME, ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::START)
            .map_err(|e| format!("打开服务失败: {e}"))?;
        let process = || service.query_status().ok().and_then(|s| s.process_id).filter(|id| *id != 0);
        let before = process();
        if let Err(e) = stop_service(&service) {
            warn!("{e}，强制结束");
            if let Some(id) = process() {
                run_tool("taskkill.exe", &["/f", "/pid", &id.to_string()].map(OsStr::new))?;
            }
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut last = String::new();
        loop {
            let status = service.query_status().map_err(|e| format!("查询服务状态失败: {e}"))?;
            match status.current_state {
                // Windows may have restarted a killed one by itself.
                ServiceState::Running if status.process_id != before || before.is_none() => return Ok(()),
                ServiceState::Stopped => if let Err(e) = service.start::<&OsStr>(&[]) { last = format!(": {e}") },
                _ => {}
            }
            if Instant::now() > deadline {
                return Err(format!("服务没有启动{last}"));
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    }
}

#[derive(Debug, PartialEq)]
enum End {
    Updated,
    WentBack,
    /// The record is gone: someone ran the installer.
    Cancelled,
}

impl Files {
    fn still(&self, record: &Record) -> bool {
        self.load().is_some_and(|now| now.id == record.id)
    }

    fn give_up(&self, record: &Record, reason: &str) {
        let mut past = self.history();
        let count = past.failure.filter(|f| f.version == record.to).map_or(0, |f| f.count) + 1;
        past.failure = Some(Failure { version: record.to.clone(), reason: reason.into(), at: current_time_millis(), count });
        self.close(&past);
    }

    /// Without the record the task has nothing left to do, so that goes last.
    fn close(&self, past: &Past) {
        if let Err(e) = serde_json::to_vec_pretty(past).map_err(|e| e.to_string()).and_then(|raw| write_whole(&self.past(), &raw)) {
            error!("{e}");
        }
        let _ = fs::remove_file(self.record());
        let _ = fs::remove_file(self.healthy());
    }
}

/// Carry the recorded update on from wherever it stands.
fn drive(files: &Files, service: &dyn Service, within: Duration) -> Res<End> {
    let Some(mut record) = files.load() else { return Ok(End::Cancelled) };
    record.starts += 1;
    files.save(&record)?;
    if record.back.is_none() {
        match try_new(files, service, &record, within) {
            Ok(end) => {
                if end == End::Updated {
                    files.close(&Past { updated_from: Some(record.from.clone()), updated_at: Some(current_time_millis()), failure: None });
                }
                return Ok(end);
            }
            Err(reason) => {
                warn!("新版 {} 没有正常工作，换回 {}: {reason}", record.to, record.from);
                if !files.still(&record) {
                    return Ok(End::Cancelled);
                }
                record.back = Some(reason);
                files.save(&record)?;
            }
        }
    }
    files.place(&files.previous(), &record.old)?;
    service.restart()?;
    files.give_up(&record, record.back.as_deref().unwrap_or_default());
    Ok(End::WentBack)
}

fn try_new(files: &Files, service: &dyn Service, record: &Record, within: Duration) -> Res<End> {
    if !files.is_healthy(&record.id) {
        if record.starts > MAX_STARTS {
            return Err("更新期间机台多次重启".into());
        }
        files.place(&files.staged(), &record.new)?;
        service.restart()?;
    }
    let deadline = Instant::now() + within;
    loop {
        if !files.still(record) {
            return Ok(End::Cancelled);
        }
        if files.is_healthy(&record.id) {
            return Ok(End::Updated);
        }
        if Instant::now() > deadline {
            return Err(format!("{} 分钟内没有连上平台", within.as_secs().div_ceil(60)));
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// `prism-agent.previous.exe watch-update`
pub fn watch() -> Res<()> {
    let layout = Layout::installed();
    let files = Files::of(&layout.agent_data());
    let Some(_lock) = try_lock(&files.data.join(UPDATE_LOCK)) else { return Ok(()) };
    crate::log::init_logger(files.data.join("agent-update.log"));
    let end = drive(&files, &Installed, HEALTHY_WITHIN);
    match &end {
        Ok(end) => info!("更新结束: {end:?}"),
        // The record and the task stay, for another attempt when Windows starts.
        Err(e) => error!("更新没有完成，下次开机继续: {e}"),
    }
    if files.load().is_none() {
        admin::remove_update_task();
    }
    end.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const OLD: &[u8] = b"old program";
    const NEW: &[u8] = b"new program";

    fn sha(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    /// A service whose new version may or may not reach the platform.
    struct Fake<'a> {
        files: &'a Files,
        works: bool,
        ran: RefCell<Vec<Vec<u8>>>,
    }

    impl Service for Fake<'_> {
        fn restart(&self) -> Res<()> {
            let program = fs::read(&self.files.exe).map_err(|e| e.to_string())?;
            if program == NEW && self.works {
                fs::write(self.files.healthy(), self.files.load().unwrap().id).unwrap();
            }
            self.ran.borrow_mut().push(program);
            Ok(())
        }
    }

    fn files(name: &str) -> (Files, Record) {
        let root = std::env::temp_dir().join(format!("prism-agent-update-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("data")).unwrap();
        let files = Files::of(&root.join("data"));
        fs::write(&files.exe, OLD).unwrap();
        fs::write(files.previous(), OLD).unwrap();
        fs::write(files.staged(), NEW).unwrap();
        let record = Record { id: "1".into(), from: "1.0.0".into(), to: "1.1.0".into(), old: sha(OLD), new: sha(NEW), starts: 0, back: None };
        files.save(&record).unwrap();
        (files, record)
    }

    fn run(files: &Files, works: bool) -> (Res<End>, Vec<Vec<u8>>) {
        let service = Fake { files, works, ran: RefCell::default() };
        let end = drive(files, &service, Duration::from_millis(300));
        (end, service.ran.into_inner())
    }

    fn done(files: &Files) {
        assert!(files.load().is_none() && !files.healthy().exists());
        files.tidy();
        assert_eq!(fs::read_dir(files.exe.parent().unwrap()).unwrap().count(), 2, "the program and its data");
        fs::remove_dir_all(files.exe.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_working_version_stays() {
        let (files, _) = files("works");
        let (end, ran) = run(&files, true);
        assert_eq!((end.unwrap(), ran), (End::Updated, vec![NEW.to_vec()]));
        assert_eq!(fs::read(&files.exe).unwrap(), NEW);
        assert_eq!(files.history().updated_from.as_deref(), Some("1.0.0"));
        done(&files);
    }

    #[test]
    fn a_version_that_stays_silent_is_replaced_and_remembered() {
        let (files, record) = files("silent");
        let (end, ran) = run(&files, false);
        assert_eq!((end.unwrap(), ran), (End::WentBack, vec![NEW.to_vec(), OLD.to_vec()]));
        assert_eq!(fs::read(&files.exe).unwrap(), OLD);
        let failure = files.history().failure.unwrap();
        assert_eq!((failure.version.as_str(), failure.count), ("1.1.0", 1));

        let now = failure.at;
        let later = now + CHECK_EVERY.as_millis() as u64;
        assert!(may_try(&files.history(), "1.1.0", now).is_err());
        assert!(may_try(&files.history(), "1.1.0", later).is_ok());
        assert!(may_try(&files.history(), "1.2.0", now).is_ok());
        for _ in 0..2 {
            files.give_up(&record, "again");
        }
        assert!(may_try(&files.history(), "1.1.0", u64::MAX).is_err());
        done(&files);
    }

    #[test]
    fn picks_up_after_losing_power_anywhere() {
        // The old program was moved away and nothing put in its place yet.
        let (one, _) = files("gap");
        fs::rename(&one.exe, one.aside()).unwrap();
        assert_eq!(run(&one, true).0.unwrap(), End::Updated);
        done(&one);

        // The new one was in place already, or had even been found to work.
        let (two, record) = files("placed");
        two.place(&two.staged(), &record.new).unwrap();
        assert_eq!(run(&two, true).0.unwrap(), End::Updated);
        done(&two);
        let (three, record) = files("healthy");
        three.place(&three.staged(), &record.new).unwrap();
        fs::write(three.healthy(), &record.id).unwrap();
        assert_eq!(run(&three, false), (Ok(End::Updated), vec![]));
        done(&three);

        // Going back was decided: the new version gets no further chance.
        let (four, mut record) = files("back");
        four.place(&four.staged(), &record.new).unwrap();
        record.back = Some("why".into());
        four.save(&record).unwrap();
        assert_eq!(run(&four, true), (Ok(End::WentBack), vec![OLD.to_vec()]));
        assert_eq!(four.history().failure.unwrap().reason, "why");
        done(&four);
    }

    #[test]
    fn a_version_that_keeps_restarting_the_machine_is_replaced() {
        let (files, mut record) = files("reboots");
        files.place(&files.staged(), &record.new).unwrap();
        record.starts = MAX_STARTS;
        files.save(&record).unwrap();
        assert_eq!(run(&files, true), (Ok(End::WentBack), vec![OLD.to_vec()]));
        done(&files);
    }

    #[test]
    fn a_damaged_download_is_never_put_in_place() {
        let (files, _) = files("damaged");
        fs::write(files.staged(), b"half a prog").unwrap();
        assert_eq!(run(&files, true), (Ok(End::WentBack), vec![OLD.to_vec()]));
        done(&files);
    }

    #[test]
    fn stops_when_the_installer_takes_over() {
        let (files, _) = files("cancelled");
        struct Installer<'a>(&'a Files);
        impl Service for Installer<'_> {
            fn restart(&self) -> Res<()> {
                fs::remove_file(self.0.record()).map_err(|e| e.to_string())
            }
        }
        assert_eq!(drive(&files, &Installer(&files), Duration::from_secs(5)), Ok(End::Cancelled));
        assert!(files.history().failure.is_none());
        done(&files);
    }

    #[test]
    fn only_one_copy_works_at_a_time() {
        let (files, _) = files("lock");
        let path = files.data.join(UPDATE_LOCK);
        let held = try_lock(&path).unwrap();
        assert!(try_lock(&path).is_none());
        drop(held);
        assert!(try_lock(&path).is_some());
        fs::remove_dir_all(files.exe.parent().unwrap()).unwrap();
    }
}
