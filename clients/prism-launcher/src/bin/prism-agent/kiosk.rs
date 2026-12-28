//! Reading, writing, verifying and rolling back the Assigned Access configuration.
//!
//! The configuration is reached through the MDM bridge (`MDM_AssignedAccess`), which only
//! answers LocalSystem. A change takes effect at the kiosk account's next sign-in, so the
//! Agent watches that sign-in and puts the last good configuration back when the Launcher
//! does not come up.
use crate::admin::LAUNCHER_EXE;
use crate::host_ops::run_powershell;
use crate::kiosk_xml as xml_ops;
use crate::protocol::PowerShellFlavor;
use crate::sessions::{self, UserSession};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_BACKUPS: usize = 20;
const CONFIRM_AFTER: Duration = Duration::from_secs(30);
const ROLLBACK_AFTER: Duration = Duration::from_secs(180);

const READ_SCRIPT: &str = r#"
try {
  $o = Get-CimInstance -Namespace 'root\cimv2\mdm\dmmap' -ClassName 'MDM_AssignedAccess' -ErrorAction Stop
  $c = [string]$o.Configuration
  if ($c -and -not $c.TrimStart([char]0xFEFF, ' ', "`r", "`n", "`t").StartsWith('<')) { $c = [System.Net.WebUtility]::HtmlDecode($c) }
  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($c))
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
"#;

// The bridge may say nothing about a kiosk set up another way (Settings, a provisioning package).
// Windows keeps what is in force under these keys, with the original text below `RawData`.
// First line: whether a kiosk is in force. Second: its XML when the text is there.
const REGISTRY_SCRIPT: &str = r#"
try {
  $active = "__ROOT__\AssignedAccessConfiguration"
  $inForce = $false
  foreach ($name in 'Profiles', 'Configs', 'GroupConfigs') {
    $key = Get-Item -LiteralPath "$active\$name" -ErrorAction SilentlyContinue
    if ($key -and ($key.SubKeyCount -or $key.ValueCount)) { $inForce = $true }
  }
  $found = ''
  if ($inForce) {
    foreach ($root in $active, "__ROOT__\AssignedAccessCsp") {
      foreach ($key in @(Get-Item -LiteralPath $root -ErrorAction SilentlyContinue) + @(Get-ChildItem -LiteralPath $root -Recurse -ErrorAction SilentlyContinue)) {
        if (-not $key) { continue }
        foreach ($name in $key.GetValueNames()) {
          $text = (@($key.GetValue($name)) -join "`n").Trim([char]0xFEFF, [char]0, ' ', "`r", "`n", "`t")
          if ($text.StartsWith('&lt;')) { $text = [System.Net.WebUtility]::HtmlDecode($text) }
          if (-not $found -and $text.StartsWith('<') -and $text.Contains('AssignedAccessConfiguration')) { $found = $text }
        }
      }
    }
  }
  [string]$inForce
  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($found))
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
"#;

// An empty file clears the configuration.
const WRITE_SCRIPT: &str = r#"
try {
  $c = [IO.File]::ReadAllText('__FILE__', [Text.Encoding]::UTF8)
  $o = Get-CimInstance -Namespace 'root\cimv2\mdm\dmmap' -ClassName 'MDM_AssignedAccess' -ErrorAction Stop
  if (-not $o) { throw 'MDM_AssignedAccess is not available' }
  if ($c.Trim()) { $o.Configuration = [System.Net.WebUtility]::HtmlEncode($c) } else { $o.Configuration = $null }
  Set-CimInstance -CimInstance $o -ErrorAction Stop
} catch {
  $message = $_.Exception.Message
  # Microsoft fixed kiosk deployment failing on these builds in 26100.7705 / 26200.7705.
  $v = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction SilentlyContinue
  if ($v.CurrentBuild -in '26100', '26200' -and $v.UBR -ge 4484 -and $v.UBR -lt 7705) {
    $message += "。此 Windows 版本（$($v.CurrentBuild).$($v.UBR)）有已知的 kiosk 配置故障，请先更新系统再试"
  }
  [Console]::Error.WriteLine($message); exit 1
}
"#;

const BLOCKED_SCRIPT: &str = r#"
try {
  $events = @()
  try {
    $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-AppLocker/EXE and DLL'; Id = 8004; StartTime = (Get-Date).AddDays(-7) } -MaxEvents 500 -ErrorAction Stop)
  } catch { if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw } }
  $rows = @($events | ForEach-Object {
    $d = ([xml]$_.ToXml()).Event.UserData.RuleAndFileData
    $p = [string]$d.FullFilePath
    if (-not $p) { $p = [string]$d.FilePath }
    if ($p -like '*.exe') { [pscustomobject]@{ path = $p; at = ([DateTimeOffset]$_.TimeCreated).ToUnixTimeMilliseconds() } }
  } | Group-Object path | ForEach-Object {
    [pscustomobject]@{ path = $_.Name; count = $_.Count; lastAt = ($_.Group | Measure-Object at -Maximum).Maximum }
  } | Sort-Object lastAt -Descending | Select-Object -First 100)
  ConvertTo-Json -InputObject $rows -Compress
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
"#;

// A kiosk account must be an enabled, ordinary local account.
const ACCOUNTS_SCRIPT: &str = r#"
try {
  $admins = @()
  try { $admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { $_.SID.Value }) } catch {}
  $w = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
  $auto = if ($w.AutoAdminLogon -eq '1') { [string]$w.DefaultUserName } else { '' }
  $rows = @(Get-LocalUser -ErrorAction Stop | Where-Object { $_.Enabled -and $admins -notcontains $_.SID.Value } | ForEach-Object {
    [pscustomobject]@{ name = $_.Name; autoLogon = ($_.Name -eq $auto) }
  })
  ConvertTo-Json -InputObject $rows -Compress
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
"#;

/// What the machine says about its kiosk configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Current {
    /// Empty when there is none, or when it could not be read.
    pub xml: String,
    /// A kiosk is in force whose configuration Windows does not give back. It can be
    /// replaced, but never put back, so nothing may treat it as "no kiosk".
    pub hidden: bool,
}

/// Where the configuration lives; replaced by a fake in tests.
pub trait Policy: Send {
    fn read(&self) -> Result<Current, String>;
    fn write(&self, xml: &str) -> Result<(), String>;
}

pub struct MdmPolicy {
    pub work_dir: PathBuf,
}

/// Run one of the Agent's own scripts and return its standard output.
pub fn run_script(script: &str, cwd: &Path, timeout_ms: u64) -> Result<String, String> {
    let out = run_powershell(script, None, timeout_ms, PowerShellFlavor::PowerShell, &[], &[], Some(cwd))?;
    if out["timedOut"] == true {
        return Err("读取系统信息超时".into());
    }
    if out["exitCode"] != 0 {
        return Err(out["stderr"].as_str().unwrap_or("").trim().to_string());
    }
    if out["stdoutTruncated"] == true {
        return Err("系统返回内容过大".into());
    }
    Ok(out["stdout"].as_str().unwrap_or("").trim().trim_start_matches('\u{feff}').to_string())
}

fn decode_xml(raw: &str) -> Result<String, String> {
    let bytes = BASE64.decode(raw.trim()).map_err(|e| format!("读取 kiosk 配置失败: {e}"))?;
    let xml = String::from_utf8(bytes).map_err(|e| format!("读取 kiosk 配置失败: {e}"))?;
    Ok(xml.trim_start_matches('\u{feff}').trim().to_string())
}

fn read_registry(root: &str, work_dir: &Path) -> Result<Current, String> {
    let out = run_script(&REGISTRY_SCRIPT.replace("__ROOT__", root), work_dir, 30_000)
        .map_err(|e| format!("读取 kiosk 配置失败: {e}"))?;
    let (in_force, raw) = out.split_once('\n').unwrap_or((&out, ""));
    let xml = decode_xml(raw)?;
    let readable = xml_ops::validate(&xml).is_ok();
    Ok(Current {
        hidden: in_force.trim().eq_ignore_ascii_case("true") && !readable,
        xml: if readable { xml } else { String::new() },
    })
}

impl Policy for MdmPolicy {
    fn read(&self) -> Result<Current, String> {
        let raw = run_script(READ_SCRIPT, &self.work_dir, 30_000).map_err(|e| format!("读取 kiosk 配置失败: {e}"))?;
        let xml = decode_xml(&raw)?;
        if !xml.is_empty() {
            return Ok(Current { xml, hidden: false });
        }
        read_registry(r"HKLM:\SOFTWARE\Microsoft\Windows", &self.work_dir)
    }

    fn write(&self, xml: &str) -> Result<(), String> {
        let file = self.work_dir.join("kiosk-apply.xml");
        fs::write(&file, xml).map_err(|e| format!("写入临时配置失败: {e}"))?;
        let script = WRITE_SCRIPT.replace("__FILE__", &file.to_string_lossy().replace('\'', "''"));
        let result = run_script(&script, &self.work_dir, 60_000);
        let _ = fs::remove_file(&file);
        result.map(drop).map_err(|e| format!("Windows 拒绝了 kiosk 配置: {e}"))
    }
}

/// A change whose first sign-in has not been seen yet.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Pending {
    /// The last configuration known to bring the Launcher up.
    previous: String,
    applied_at: u64,
    /// The Launcher's session when the change was made; `None` leaves nothing to judge by.
    session: Option<UserSession>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    Wait,
    Confirmed,
    RolledBack,
}

pub struct Kiosk<P: Policy> {
    policy: P,
    dir: PathBuf,
    /// The Launcher this machine should run.
    launcher: PathBuf,
    since: Option<(bool, Instant)>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

impl<P: Policy> Kiosk<P> {
    pub fn new(policy: P, dir: PathBuf, launcher: PathBuf) -> Self {
        Self { policy, dir, launcher, since: None }
    }

    fn pending_path(&self) -> PathBuf {
        self.dir.join("kiosk-pending.json")
    }

    fn rollback_path(&self) -> PathBuf {
        self.dir.join("kiosk-rollback.json")
    }

    fn pending(&self) -> Option<Pending> {
        serde_json::from_str(&fs::read_to_string(self.pending_path()).ok()?).ok()
    }

    /// Oldest first.
    fn backups(&self) -> Vec<PathBuf> {
        let mut files: Vec<PathBuf> = fs::read_dir(self.dir.join("backups"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e == "xml"))
            .collect();
        files.sort();
        files
    }

    fn back_up(&self, xml: &str) -> Result<(), String> {
        let dir = self.dir.join("backups");
        let mut at = now_ms();
        while dir.join(format!("{at}.xml")).exists() {
            at += 1;
        }
        fs::create_dir_all(&dir)
            .and_then(|()| fs::write(dir.join(format!("{at}.xml")), xml))
            .map_err(|e| format!("备份当前 kiosk 配置失败: {e}"))?;
        let files = self.backups();
        for old in files.iter().take(files.len().saturating_sub(MAX_BACKUPS)) {
            let _ = fs::remove_file(old);
        }
        Ok(())
    }

    /// Everything the configuration in force lets the kiosk account run.
    pub fn programs(&self) -> Result<Vec<String>, String> {
        let xml = self.policy.read()?.xml;
        let profiles = if xml.is_empty() { Vec::new() } else { xml_ops::inspect(&xml)? };
        Ok(profiles.into_iter().flat_map(|p| p.apps).map(|app| app.path).collect())
    }

    pub fn describe(&self) -> Result<Value, String> {
        let Current { xml, hidden } = self.policy.read()?;
        let profiles = if xml.is_empty() { Vec::new() } else { xml_ops::inspect(&xml)? };
        let launcher = self.launcher.to_string_lossy();
        let mut launchers = profiles.iter().flat_map(|p| &p.apps).filter(|app| xml_ops::is_launcher(&app.path));
        let pending = self.pending();
        let rollback: Option<Value> = fs::read_to_string(self.rollback_path())
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok());
        Ok(json!({
            "configured": !xml.is_empty(),
            "hidden": hidden,
            "revision": xml_ops::revision(&xml),
            "xml": xml,
            "launcherPath": launcher,
            // The configuration starts a Launcher from somewhere else, e.g. before it was moved here.
            "launcherMoved": launchers.clone().next().is_some() && !launchers.any(|app| xml_ops::same_path(&app.path, &launcher)),
            "profiles": profiles,
            "pending": pending.map(|p| json!({ "appliedAt": p.applied_at, "watched": p.session.is_some() })),
            "lastRollback": rollback,
            "canRestore": !self.backups().is_empty(),
        }))
    }

    fn current(&self, revision: &str) -> Result<Current, String> {
        let current = self.policy.read()?;
        if xml_ops::revision(&current.xml) != revision {
            return Err("机台上的 kiosk 配置已变化，请刷新后重试".into());
        }
        Ok(current)
    }

    pub fn edit(&mut self, revision: &str, profile: Option<&str>, add: &[String], remove: &[String], launcher: Option<UserSession>) -> Result<Value, String> {
        let current = self.current(revision)?;
        if current.xml.is_empty() {
            return Err("读不到可编辑的 kiosk 配置，请先粘贴完整 XML".into());
        }
        require_files(add)?;
        let next = xml_ops::edit(&current.xml, profile, add, remove)?;
        self.commit(current, next, launcher)
    }

    pub fn replace(&mut self, revision: &str, xml: &str, launcher: Option<UserSession>) -> Result<Value, String> {
        let xml = xml.trim_start_matches('\u{feff}').trim();
        xml_ops::validate(xml)?;
        let current = self.current(revision)?;
        self.commit(current, xml.to_string(), launcher)
    }

    pub fn relocate_launcher(&mut self, revision: &str, launcher: Option<UserSession>) -> Result<Value, String> {
        let current = self.current(revision)?;
        let next = xml_ops::relocate_launcher(&current.xml, &self.launcher_file()?)?;
        self.commit(current, next, launcher)
    }

    /// Write a configuration from scratch. `signed_in` is the account's session, if it has one.
    pub fn create(&mut self, revision: &str, account: Option<&str>, apps: &[String], overwrite: bool, signed_in: Option<UserSession>) -> Result<Value, String> {
        let current = self.current(revision)?;
        if current.hidden && !overwrite {
            return Err("机台上已有 kiosk 配置，但读不到它的内容；重新生成会替换它".into());
        }
        require_files(apps)?;
        let mut id = [0u8; 16];
        getrandom::fill(&mut id).map_err(|e| format!("生成随机数失败: {e}"))?;
        let id = hex::encode_upper(id);
        let id = format!("{{{}-{}-4{}-A{}-{}}}", &id[..8], &id[8..12], &id[13..16], &id[17..20], &id[20..]);
        let next = xml_ops::generate(&id, account, &self.launcher_file()?, apps)?;
        // The account's next sign-in tells whether this works, even if it never ran a Launcher before.
        let watched = account.map(|name| signed_in.unwrap_or(UserSession { user: name.trim().to_string(), logon_time: 0 }));
        self.commit(current, next, watched)
    }

    fn launcher_file(&self) -> Result<String, String> {
        if !self.launcher.is_file() {
            return Err(format!("没有找到 {}，请重新运行 prism-setup.exe", self.launcher.display()));
        }
        Ok(self.launcher.to_string_lossy().into_owned())
    }

    /// Put the configuration from before the latest change back; repeating it undoes the undo.
    pub fn restore(&mut self, launcher: Option<UserSession>) -> Result<Value, String> {
        let newest = self.backups().pop().ok_or("没有可以恢复的 kiosk 配置")?;
        let previous = fs::read_to_string(&newest).map_err(|e| format!("读取备份失败: {e}"))?;
        let current = self.policy.read()?;
        self.commit(current, previous, launcher)
    }

    fn commit(&mut self, current: Current, next: String, launcher: Option<UserSession>) -> Result<Value, String> {
        let Current { xml: current, hidden } = current;
        if hidden {
            // There is nothing to go back to: clearing the kiosk would open the desktop instead.
            self.policy.write(&next)?;
            if !xml_ops::same_policy(&self.policy.read()?.xml, &next) {
                return Err("写入后读回的 kiosk 配置不一致".into());
            }
            return Ok(json!({ "changed": true, "watched": false }));
        }
        if xml_ops::same_policy(&current, &next) {
            return Ok(json!({ "changed": false }));
        }
        self.back_up(&current)?;
        // Several changes before one restart all roll back to the same known good configuration.
        let earlier = self.pending();
        let pending = Pending {
            previous: earlier.as_ref().map_or_else(|| current.clone(), |p| p.previous.clone()),
            applied_at: now_ms(),
            session: earlier.as_ref().and_then(|p| p.session.clone()).or(launcher),
        };
        let watched = pending.session.is_some();
        let back_to_good = earlier.is_some() && xml_ops::same_policy(&pending.previous, &next);
        // On disk before the change: a power cut in between must still be recoverable.
        self.save_pending(&pending)?;
        let written = self.policy.write(&next).and_then(|()| {
            let kept = self.policy.read()?.xml;
            if xml_ops::same_policy(&kept, &next) { Ok(()) } else { Err("写入后读回的 kiosk 配置不一致".to_string()) }
        });
        if let Err(e) = written {
            let undone = self.policy.write(&current);
            if undone.is_ok() {
                match &earlier {
                    Some(p) => self.save_pending(p)?,
                    None => self.clear_pending(),
                }
            }
            return Err(match undone {
                Ok(()) => format!("{e}；已保留原配置"),
                Err(undo) => format!("{e}；恢复原配置也失败: {undo}"),
            });
        }
        self.since = None;
        let _ = fs::remove_file(self.rollback_path());
        if back_to_good || !watched {
            self.clear_pending();
        }
        Ok(json!({ "changed": true, "watched": watched && !back_to_good }))
    }

    fn save_pending(&self, pending: &Pending) -> Result<(), String> {
        let raw = serde_json::to_string(pending).map_err(|e| e.to_string())?;
        fs::write(self.pending_path(), raw).map_err(|e| format!("保存 kiosk 回滚信息失败: {e}"))
    }

    fn clear_pending(&mut self) {
        self.since = None;
        let _ = fs::remove_file(self.pending_path());
    }

    /// Judge a pending change by the kiosk account's sessions. Called every few seconds.
    pub fn watch(&mut self, sessions: &[(UserSession, bool)], now: Instant) -> Result<Verdict, String> {
        let Some(pending) = self.pending() else { return Ok(Verdict::Wait) };
        let Some(before) = &pending.session else { return Ok(Verdict::Wait) };
        let mut signed_in = sessions.iter().filter(|(s, _)| s.user.eq_ignore_ascii_case(&before.user)).peekable();
        // The old sign-in still runs under the old policy; with nobody signed in there is nothing to judge.
        if signed_in.peek().is_none() || signed_in.clone().any(|(s, _)| s.logon_time == before.logon_time) {
            self.since = None;
            return Ok(Verdict::Wait);
        }
        let up = signed_in.any(|(_, launcher)| *launcher);
        let started = match self.since {
            Some((state, at)) if state == up => at,
            _ => {
                self.since = Some((up, now));
                now
            }
        };
        let held = now.duration_since(started);
        if up && held >= CONFIRM_AFTER {
            self.clear_pending();
            return Ok(Verdict::Confirmed);
        }
        if !up && held >= ROLLBACK_AFTER {
            self.since = None;
            self.policy.write(&pending.previous)?;
            self.clear_pending();
            let note = json!({ "at": now_ms(), "reason": "kiosk 账号重新登录后 Launcher 没有启动" });
            let _ = fs::write(self.rollback_path(), note.to_string());
            return Ok(Verdict::RolledBack);
        }
        Ok(Verdict::Wait)
    }
}

fn require_files(paths: &[String]) -> Result<(), String> {
    for path in paths {
        let path = xml_ops::validate_app_path(path)?;
        if !Path::new(&path).is_file() {
            return Err(format!("机台上没有这个文件：{path}"));
        }
    }
    Ok(())
}

fn items(script: &str, work_dir: &Path, what: &str) -> Result<Value, String> {
    let raw = run_script(script, work_dir, 30_000).map_err(|e| format!("{what}失败: {e}"))?;
    let items: Value = serde_json::from_str(if raw.is_empty() { "[]" } else { &raw }).map_err(|e| format!("{what}失败: {e}"))?;
    Ok(json!({ "items": items }))
}

pub fn accounts(work_dir: &Path) -> Result<Value, String> {
    items(ACCOUNTS_SCRIPT, work_dir, "读取本机账号")
}

/// Programs AppLocker refused in the last week, newest first.
pub fn blocked(work_dir: &Path) -> Result<Value, String> {
    items(BLOCKED_SCRIPT, work_dir, "读取拦截记录")
}

/// The session the Launcher is running in now.
pub fn launcher_session() -> Option<UserSession> {
    sessions::user_sessions(LAUNCHER_EXE).into_iter().find(|(_, up)| *up).map(|(s, _)| s)
}

pub fn session_of(account: &str) -> Option<UserSession> {
    sessions::user_sessions(LAUNCHER_EXE).into_iter().map(|(s, _)| s).find(|s| s.user.eq_ignore_ascii_case(account.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Fake {
        xml: RefCell<String>,
        /// Written text Windows refuses.
        refuse: Option<&'static str>,
        hidden: std::cell::Cell<bool>,
    }
    impl Policy for Fake {
        fn read(&self) -> Result<Current, String> {
            Ok(Current { xml: self.xml.borrow().clone(), hidden: self.hidden.get() })
        }
        fn write(&self, xml: &str) -> Result<(), String> {
            if self.refuse.is_some_and(|bad| xml.contains(bad)) {
                return Err("general error".into());
            }
            *self.xml.borrow_mut() = xml.to_string();
            self.hidden.set(false);
            Ok(())
        }
    }

    fn doc(app: &str) -> String {
        format!("<AssignedAccessConfiguration><Profiles><Profile Id=\"a\"><AllowedApps><App DesktopAppPath=\"C:\\{app}.exe\"/></AllowedApps></Profile></Profiles></AssignedAccessConfiguration>")
    }

    fn setup(name: &str) -> Kiosk<Fake> {
        let dir = std::env::temp_dir().join(format!("prism-agent-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Kiosk::new(Fake { xml: RefCell::new(doc("good")), refuse: Some("bad.exe"), hidden: Default::default() }, dir.clone(), dir.join(LAUNCHER_EXE))
    }

    fn session(logon_time: i64) -> UserSession {
        UserSession { user: "kiosk".into(), logon_time }
    }

    fn revision_of(kiosk: &Kiosk<Fake>) -> String {
        xml_ops::revision(&kiosk.policy.read().unwrap().xml)
    }

    #[test]
    fn rolls_back_when_the_launcher_does_not_return_after_sign_in() {
        let mut kiosk = setup("rollback");
        let t0 = Instant::now();
        let later = |s: u64| t0 + Duration::from_secs(s);
        for app in ["second", "third"] {
            let revision = revision_of(&kiosk);
            assert_eq!(kiosk.replace(&revision, &doc(app), Some(session(1))).unwrap()["watched"], true);
        }

        // Same sign-in with the Launcher gone, and nobody signed in: neither says anything about the change.
        for seen in [vec![(session(1), false)], vec![], vec![(UserSession { user: "admin".into(), logon_time: 9 }, false)]] {
            assert_eq!(kiosk.watch(&seen, later(0)).unwrap(), Verdict::Wait);
            assert_eq!(kiosk.watch(&seen, later(1000)).unwrap(), Verdict::Wait);
        }

        let missing = [(UserSession { user: "KIOSK".into(), logon_time: 2 }, false)];
        assert_eq!(kiosk.watch(&missing, later(2000)).unwrap(), Verdict::Wait);
        assert_eq!(kiosk.watch(&missing, later(2179)).unwrap(), Verdict::Wait);
        assert_eq!(kiosk.watch(&missing, later(2180)).unwrap(), Verdict::RolledBack);
        // Both changes are undone, not only the latest.
        assert_eq!(kiosk.policy.read().unwrap().xml, doc("good"));
        let state = kiosk.describe().unwrap();
        assert!(state["pending"].is_null());
        assert!(state["lastRollback"]["at"].is_u64());
        assert_eq!(kiosk.watch(&missing, later(9000)).unwrap(), Verdict::Wait);
        fs::remove_dir_all(&kiosk.dir).unwrap();
    }

    #[test]
    fn confirms_once_the_launcher_stays_up_and_can_restore_by_hand() {
        let mut kiosk = setup("confirm");
        let t0 = Instant::now();
        let revision = revision_of(&kiosk);
        kiosk.replace(&revision, &doc("next"), Some(session(1))).unwrap();
        assert_eq!(kiosk.watch(&[(session(2), false)], t0).unwrap(), Verdict::Wait);
        let up = [(session(2), true)];
        assert_eq!(kiosk.watch(&up, t0 + Duration::from_secs(100)).unwrap(), Verdict::Wait);
        assert_eq!(kiosk.watch(&up, t0 + Duration::from_secs(130)).unwrap(), Verdict::Confirmed);
        assert!(kiosk.pending().is_none());

        assert_eq!(kiosk.restore(Some(session(2))).unwrap()["changed"], true);
        assert_eq!(kiosk.policy.read().unwrap().xml, doc("good"));
        // Undoing before the restart returns to the configuration that is running: nothing to watch.
        assert_eq!(kiosk.restore(Some(session(2))).unwrap()["watched"], false);
        assert_eq!(kiosk.policy.read().unwrap().xml, doc("next"));
        assert!(kiosk.pending().is_none());
        fs::remove_dir_all(&kiosk.dir).unwrap();
    }

    #[test]
    fn keeps_the_old_configuration_when_windows_refuses_or_it_changed_meanwhile() {
        let mut kiosk = setup("refuse");
        assert!(kiosk.replace("stale", &doc("next"), None).unwrap_err().contains("已变化"));
        let revision = revision_of(&kiosk);
        assert!(kiosk.replace(&revision, &doc("bad"), Some(session(1))).unwrap_err().contains("已保留原配置"));
        assert_eq!(kiosk.policy.read().unwrap().xml, doc("good"));
        assert!(kiosk.pending().is_none());
        assert!(kiosk.edit(&revision, None, &[r"C:\definitely\missing.exe".into()], &[], None).unwrap_err().contains("没有这个文件"));
        // Without a running Launcher there is nothing to compare the next sign-in with.
        assert_eq!(kiosk.replace(&revision, &doc("next"), None).unwrap()["watched"], false);
        assert!(kiosk.pending().is_none());
        fs::remove_dir_all(&kiosk.dir).unwrap();
    }

    #[test]
    fn creates_a_configuration_and_judges_it_by_the_accounts_first_sign_in() {
        let mut kiosk = setup("create");
        *kiosk.policy.xml.borrow_mut() = String::new();
        let revision = revision_of(&kiosk);
        assert!(kiosk.create(&revision, Some("kiosk"), &[], false, None).unwrap_err().contains("prism-setup.exe"));
        fs::write(&kiosk.launcher, "").unwrap();
        let game = kiosk.dir.join("game.exe");
        fs::write(&game, "").unwrap();
        assert_eq!(kiosk.create(&revision, Some("kiosk"), &[game.to_string_lossy().into_owned()], false, None).unwrap()["watched"], true);
        let state = kiosk.describe().unwrap();
        assert_eq!(state["launcherMoved"], false);
        assert_eq!(state["profiles"][0]["apps"].as_array().unwrap().len(), 2);
        let id = state["profiles"][0]["id"].as_str().unwrap();
        assert_eq!((id.len(), id.matches('-').count()), (38, 4));

        let t0 = Instant::now();
        let missing = [(session(5), false)];
        kiosk.watch(&missing, t0).unwrap();
        assert_eq!(kiosk.watch(&missing, t0 + ROLLBACK_AFTER).unwrap(), Verdict::RolledBack);
        assert_eq!(kiosk.policy.read().unwrap().xml, "");
        fs::remove_dir_all(&kiosk.dir).unwrap();
    }

    #[test]
    fn never_takes_an_unreadable_kiosk_for_none() {
        let mut kiosk = setup("hidden");
        *kiosk.policy.xml.borrow_mut() = String::new();
        kiosk.policy.hidden.set(true);
        fs::write(&kiosk.launcher, "").unwrap();
        let state = kiosk.describe().unwrap();
        assert_eq!((&state["configured"], &state["hidden"]), (&json!(false), &json!(true)));
        let revision = revision_of(&kiosk);
        assert!(kiosk.create(&revision, Some("kiosk"), &[], false, Some(session(1))).unwrap_err().contains("替换"));
        assert!(kiosk.policy.hidden.get());
        // Replaced on request, with nothing to roll back to.
        assert_eq!(kiosk.create(&revision, Some("kiosk"), &[], true, Some(session(1))).unwrap()["watched"], false);
        assert!(kiosk.pending().is_none() && kiosk.backups().is_empty());
        fs::remove_dir_all(&kiosk.dir).unwrap();
    }

    #[test]
    fn finds_the_configuration_windows_keeps_in_the_registry() {
        let dir = std::env::temp_dir();
        let root = format!(r"HKCU:\Software\PRiSM-Agent-Test-{}", std::process::id());
        let ps = |script: String| run_script(&script, &dir, 30_000).unwrap();
        let read = || read_registry(&root, &dir).unwrap();
        // Windows creates these keys empty on every machine.
        ps(format!("foreach ($k in 'Profiles','Configs','RawData') {{ New-Item -Force \"{root}\\AssignedAccessConfiguration\\$k\" | Out-Null }}"));
        assert_eq!(read(), Current { xml: String::new(), hidden: false });
        ps(format!("New-Item -Force '{root}\\AssignedAccessConfiguration\\Profiles\\{{a}}' | Out-Null"));
        assert_eq!(read(), Current { xml: String::new(), hidden: true });
        let xml = doc("游戏");
        ps(format!("New-ItemProperty '{root}\\AssignedAccessConfiguration\\RawData' -Name Any -Value '{xml}' | Out-Null"));
        assert_eq!(read(), Current { xml, hidden: false });
        ps(format!("Remove-Item -Recurse -Force '{root}'"));
        // The real location answers without special rights; what it says depends on this machine.
        read_registry(r"HKLM:\SOFTWARE\Microsoft\Windows", &dir).unwrap();
    }

    #[test]
    fn offers_to_follow_a_moved_launcher() {
        let mut kiosk = setup("moved");
        *kiosk.policy.xml.borrow_mut() = doc(r"old\prism-launcher");
        fs::write(&kiosk.launcher, "").unwrap();
        assert_eq!(kiosk.describe().unwrap()["launcherMoved"], true);
        let revision = revision_of(&kiosk);
        kiosk.relocate_launcher(&revision, Some(session(1))).unwrap();
        assert_eq!(kiosk.describe().unwrap()["launcherMoved"], false);
        fs::remove_dir_all(&kiosk.dir).unwrap();
    }

    #[test]
    fn embedded_scripts_run_on_this_windows() {
        // Unprivileged runs may be refused by Windows, but the scripts must parse and fail cleanly.
        let dir = std::env::temp_dir();
        let accounts = accounts(&dir).unwrap();
        assert!(accounts["items"].is_array(), "{accounts}");
        match blocked(&dir) {
            Ok(value) => assert!(value["items"].is_array()),
            Err(e) => assert!(!e.contains("ParserError"), "{e}"),
        }
        if let Err(e) = (MdmPolicy { work_dir: dir }).read() {
            assert!(!e.contains("ParserError"), "{e}");
        }
    }
}
