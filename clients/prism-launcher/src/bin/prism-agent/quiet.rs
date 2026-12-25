//! Windows' own dialogs and notices, one switch each.
//!
//! Before a value is changed for the first time, what was there is written to `quiet.json`.
//! Turning a switch off puts exactly that back, unless someone else has changed the value since.
//! Settings of the kiosk account are changed while it is signed in and otherwise wait for it.
use crate::registry::{Data, Hive};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_HISTORY: usize = 100;

#[derive(Clone, Copy)]
enum To {
    Number(u32),
    Text(&'static str),
}

impl To {
    fn data(self) -> Data {
        match self {
            Self::Number(n) => Data::Number(n),
            Self::Text(text) => Data::Text(text.into()),
        }
    }
}

struct Setting {
    /// In the kiosk account's part of the registry.
    user: bool,
    key: &'static str,
    name: &'static str,
    to: To,
}

const fn machine(key: &'static str, name: &'static str, to: u32) -> Setting {
    Setting { user: false, key, name, to: To::Number(to) }
}
const fn user(key: &'static str, name: &'static str, to: u32) -> Setting {
    Setting { user: true, key, name, to: To::Number(to) }
}

struct Item {
    id: &'static str,
    settings: &'static [Setting],
}

pub const FIREWALL: &str = "firewall";
/// Windows only notices these when they are set through its firewall interface.
const FIREWALL_PROFILES: [(&str, &str); 3] = [
    (r"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\DomainProfile", "domainprofile"),
    (r"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\StandardProfile", "privateprofile"),
    (r"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\PublicProfile", "publicprofile"),
];

const ITEMS: &[Item] = &[
    Item { id: FIREWALL, settings: &[
        machine(FIREWALL_PROFILES[0].0, "DisableNotifications", 1),
        machine(FIREWALL_PROFILES[1].0, "DisableNotifications", 1),
        machine(FIREWALL_PROFILES[2].0, "DisableNotifications", 1),
    ] },
    // That the key exists is what counts.
    Item { id: "network", settings: &[machine(r"SYSTEM\CurrentControlSet\Control\Network\NewNetworkWindowOff", "PRiSM", 1)] },
    Item { id: "crash", settings: &[
        machine(r"SOFTWARE\Microsoft\Windows\Windows Error Reporting", "DontShowUI", 1),
        machine(r"SYSTEM\CurrentControlSet\Control\Windows", "ErrorMode", 2),
    ] },
    Item { id: "notifications", settings: &[
        machine(r"SOFTWARE\Policies\Microsoft\Windows Defender Security Center\Notifications", "DisableNotifications", 1),
        user(r"Software\Policies\Microsoft\Windows\CurrentVersion\PushNotifications", "NoToastApplicationNotification", 1),
    ] },
    Item { id: "update_notices", settings: &[
        machine(r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate", "SetUpdateNotificationLevel", 1),
        machine(r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate", "UpdateNotificationLevel", 2),
    ] },
    // Not restarting while someone is signed in only counts with scheduled installation.
    Item { id: "update_restart", settings: &[
        machine(r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU", "AUOptions", 4),
        machine(r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU", "ScheduledInstallDay", 0),
        machine(r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU", "ScheduledInstallTime", 5),
        machine(r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU", "NoAutoRebootWithLoggedOnUsers", 1),
    ] },
    Item { id: "welcome", settings: &[
        machine(r"SOFTWARE\Policies\Microsoft\Windows\OOBE", "DisablePrivacyExperience", 1),
        machine(r"SOFTWARE\Policies\Microsoft\Windows\CloudContent", "DisableSoftLanding", 1),
        machine(r"SOFTWARE\Policies\Microsoft\Windows\CloudContent", "DisableWindowsConsumerFeatures", 1),
        user(r"Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement", "ScoobeSystemSettingEnabled", 0),
        user(r"Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager", "SubscribedContent-310093Enabled", 0),
    ] },
    Item { id: "autoplay", settings: &[
        machine(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Explorer", "NoDriveTypeAutoRun", 0xff),
        machine(r"SOFTWARE\Policies\Microsoft\Windows\Explorer", "NoAutoplayfornonVolume", 1),
        user(r"Software\Microsoft\Windows\CurrentVersion\Explorer\AutoplayHandlers", "DisableAutoplay", 1),
    ] },
    // The shortcuts (Shift five times, and the like) without the bit that lets them ask.
    Item { id: "sticky_keys", settings: &[
        Setting { user: true, key: r"Control Panel\Accessibility\StickyKeys", name: "Flags", to: To::Text("506") },
        Setting { user: true, key: r"Control Panel\Accessibility\Keyboard Response", name: "Flags", to: To::Text("122") },
        Setting { user: true, key: r"Control Panel\Accessibility\ToggleKeys", name: "Flags", to: To::Text("58") },
    ] },
];

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Change {
    item: String,
    /// The SID of the account whose setting it is; absent for the whole machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account: Option<String>,
    key: String,
    name: String,
    before: Option<Data>,
    after: Data,
    /// The outermost key made for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    created: Option<String>,
    at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Note {
    at: u64,
    item: String,
    text: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Record {
    /// Items that were switched by hand. The others are on.
    choices: BTreeMap<String, bool>,
    changes: Vec<Change>,
    history: Vec<Note>,
}

/// Sets whether one firewall profile asks: `enable`, `disable` or `notconfigured`.
type SetFirewall = Box<dyn Fn(&str, &str) -> Result<(), String> + Send>;

pub struct Quiet {
    file: PathBuf,
    record: Record,
    /// Why the record cannot be used. Changing anything without it could not be undone.
    broken: Option<String>,
    errors: BTreeMap<String, String>,
    machine: Hive,
    users: Hive,
    set_firewall: SetFirewall,
    /// SID and name of the accounts whose settings can be reached now.
    accounts: Vec<(String, String)>,
}

fn shown(data: &Option<Data>) -> Value {
    match data {
        None => Value::Null,
        Some(Data::Number(n)) => json!(n),
        Some(Data::Text(text)) => json!(text),
        Some(Data::Raw { hex, .. }) => json!(format!("0x{hex}")),
    }
}

impl Quiet {
    pub fn load(data_dir: &Path) -> Self {
        Self::with(data_dir, Hive::machine(), Hive::users(), Box::new(crate::admin::set_firewall_questions))
    }

    fn with(data_dir: &Path, machine: Hive, users: Hive, set_firewall: SetFirewall) -> Self {
        let file = data_dir.join("quiet.json");
        let (record, broken) = match fs::read_to_string(&file) {
            Ok(raw) => match serde_json::from_str(&raw) {
                Ok(record) => (record, None),
                Err(e) => (Record::default(), Some(format!("弹窗设置的还原记录已损坏，为避免无法还原，没有做任何修改: {e}"))),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Record::default(), None),
            Err(e) => (Record::default(), Some(format!("读取弹窗设置的还原记录失败: {e}"))),
        };
        Self { file, record, broken, errors: BTreeMap::new(), machine, users, set_firewall, accounts: Vec::new() }
    }

    fn save(&self) -> Result<(), String> {
        let raw = serde_json::to_string_pretty(&self.record).map_err(|e| e.to_string())?;
        let tmp = self.file.with_extension("tmp");
        let write = || -> std::io::Result<()> {
            let mut file = fs::File::create(&tmp)?;
            std::io::Write::write_all(&mut file, raw.as_bytes())?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &self.file)
        };
        write().map_err(|e| format!("保存还原记录失败，没有修改系统设置: {e}"))
    }

    fn note(&mut self, item: &str, text: String) {
        ::log::info!("弹窗设置 {item}: {text}");
        self.record.history.push(Note { at: crate::protocol::current_time_millis(), item: item.into(), text });
        let extra = self.record.history.len().saturating_sub(MAX_HISTORY);
        self.record.history.drain(..extra);
    }

    /// Keep what the firewall rules went through with the rest.
    pub fn log_firewall(&mut self, changes: &[String]) {
        if self.broken.is_none() && !changes.is_empty() {
            changes.iter().for_each(|change| self.note(FIREWALL, change.clone()));
            let _ = self.save();
        }
    }

    pub fn usable(&self) -> bool {
        self.broken.is_none()
    }

    pub fn on(&self, id: &str) -> bool {
        self.broken.is_none() && self.record.choices.get(id).copied().unwrap_or(true)
    }

    fn hive(&self, sid: Option<&str>) -> Hive {
        sid.map_or_else(|| self.machine.clone(), |sid| self.users.sub(sid))
    }

    fn put(&self, sid: Option<&str>, key: &str, name: &str, data: Option<&Data>) -> Result<(), String> {
        if sid.is_none() {
            if let Some((_, profile)) = FIREWALL_PROFILES.iter().find(|(k, _)| *k == key) {
                return (self.set_firewall)(profile, match data {
                    None => "notconfigured",
                    Some(Data::Number(0)) => "enable",
                    Some(_) => "disable",
                });
            }
        }
        match data {
            Some(data) => self.hive(sid).write(key, name, data),
            None => self.hive(sid).delete(key, name),
        }
    }

    fn apply(&mut self, item: &Item) -> Result<(), String> {
        for setting in item.settings {
            let places: Vec<Option<(String, String)>> =
                if setting.user { self.accounts.iter().cloned().map(Some).collect() } else { vec![None] };
            for place in places {
                let sid = place.as_ref().map(|(sid, _)| sid.as_str());
                let hive = self.hive(sid);
                let after = setting.to.data();
                let now = hive.read(setting.key, setting.name)?;
                let known = self.record.changes.iter().any(|c| c.sid.as_deref() == sid && c.key == setting.key && c.name == setting.name);
                // 0.3.15 turned the firewall's question off without a record; Windows asks by default.
                let unrecorded = item.id == FIREWALL && !known && now.as_ref() == Some(&after);
                if !known && (unrecorded || now.as_ref() != Some(&after)) {
                    self.record.changes.push(Change {
                        item: item.id.into(),
                        sid: sid.map(str::to_string),
                        account: place.as_ref().map(|(_, name)| name.clone()),
                        key: setting.key.into(),
                        name: setting.name.into(),
                        before: if unrecorded { Some(Data::Number(0)) } else { now.clone() },
                        after: after.clone(),
                        created: hive.first_missing(setting.key),
                        at: crate::protocol::current_time_millis(),
                    });
                    // On disk before the change, so a power cut cannot lose what was there.
                    if let Err(e) = self.save() {
                        self.record.changes.pop();
                        return Err(e);
                    }
                }
                if now.as_ref() != Some(&after) {
                    self.put(sid, setting.key, setting.name, Some(&after))?;
                }
            }
        }
        Ok(())
    }

    fn restore(&mut self, id: &str) -> Result<(), String> {
        // Newest first, so a key is empty by the time the change that made it is undone.
        for index in (0..self.record.changes.len()).rev() {
            let change = self.record.changes[index].clone();
            let sid = change.sid.as_deref();
            // An account that is not signed in is dealt with when it is.
            if change.item != id || sid.is_some_and(|sid| !self.users.exists(sid)) {
                continue;
            }
            let hive = self.hive(sid);
            if hive.read(&change.key, &change.name)?.as_ref() == Some(&change.after) {
                self.put(sid, &change.key, &change.name, change.before.as_ref())?;
            } else {
                self.note(id, format!("{}\\{} 后来被改过，保持现状", change.key, change.name));
            }
            self.record.changes.remove(index);
            if let Some(top) = &change.created {
                hive.remove_empty(&change.key, top);
                // Another switch still has something in there and cleans up in its turn.
                let inside = |c: &&mut Change| c.sid == change.sid && format!("{}\\", c.key).starts_with(&format!("{top}\\"));
                if let Some(heir) = self.record.changes.iter_mut().find(inside) {
                    heir.created = Some(top.clone());
                }
            }
            self.save()?;
        }
        Ok(())
    }

    /// Bring Windows in line with the switches.
    pub fn sync(&mut self) {
        if self.broken.is_some() {
            return;
        }
        for item in ITEMS {
            let result = if self.on(item.id) { self.apply(item) } else { self.restore(item.id) };
            match result {
                Ok(()) => { self.errors.remove(item.id); }
                Err(e) => {
                    if self.errors.get(item.id) != Some(&e) {
                        ::log::error!("弹窗设置 {} 失败: {e}", item.id);
                    }
                    self.errors.insert(item.id.into(), e);
                }
            }
        }
    }

    /// `signed_in` are the accounts the Launcher runs under. Returns whether there was anything to do.
    pub fn accounts_changed(&mut self, signed_in: &[String]) -> bool {
        let mut accounts: Vec<(String, String)> = self
            .users
            .names()
            .into_iter()
            .filter(|sid| sid.starts_with("S-1-") && !sid.ends_with("_Classes"))
            .filter_map(|sid| match self.users.sub(&sid).read("Volatile Environment", "USERNAME") {
                Ok(Some(Data::Text(name))) => Some((sid, name)),
                _ => None,
            })
            .filter(|(sid, name)| {
                signed_in.iter().any(|user| user.eq_ignore_ascii_case(name))
                    || self.record.changes.iter().any(|c| c.sid.as_ref() == Some(sid))
            })
            .collect();
        accounts.sort();
        if accounts == self.accounts {
            return false;
        }
        self.accounts = accounts;
        true
    }

    pub fn set(&mut self, choices: &BTreeMap<String, bool>) -> Result<(), String> {
        if let Some(broken) = &self.broken {
            return Err(broken.clone());
        }
        if let Some(unknown) = choices.keys().find(|id| !ITEMS.iter().any(|item| item.id == id.as_str())) {
            return Err(format!("没有这个弹窗设置: {unknown}"));
        }
        for (id, on) in choices {
            if self.on(id) != *on {
                self.record.choices.insert(id.clone(), *on);
                self.note(id, if *on { "屏蔽弹窗" } else { "恢复原来的设置" }.into());
            }
        }
        self.save()?;
        self.sync();
        Ok(())
    }

    pub fn describe(&self) -> Value {
        let items: Vec<Value> = ITEMS
            .iter()
            .map(|item| {
                let on = self.on(item.id);
                let changes: Vec<&Change> = self.record.changes.iter().filter(|c| c.item == item.id).collect();
                let waiting = if on { item.settings.iter().any(|s| s.user) && self.accounts.is_empty() } else { !changes.is_empty() };
                json!({
                    "id": item.id,
                    "on": on,
                    // For the kiosk account to sign in.
                    "waiting": waiting && !self.errors.contains_key(item.id),
                    "error": self.errors.get(item.id),
                    "changes": changes.iter().map(|c| json!({
                        "place": format!("{}\\{}", if c.sid.is_some() { "HKCU" } else { "HKLM" }, c.key),
                        "account": c.account, "name": c.name, "before": shown(&c.before), "after": shown(&Some(c.after.clone())), "at": c.at,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();
        json!({ "items": items, "history": self.record.history.iter().rev().collect::<Vec<_>>(), "error": self.broken })
    }

    /// Put everything back when the service is removed, loading the settings of accounts that are
    /// not signed in. Returns what could not be put back.
    pub fn undo_everything(&mut self) -> Vec<String> {
        if let Some(broken) = &self.broken {
            return vec![broken.clone()];
        }
        let mut loaded = Vec::new();
        let mut sids: Vec<String> = self.record.changes.iter().filter_map(|c| c.sid.clone()).collect();
        sids.sort();
        sids.dedup();
        for sid in sids.into_iter().filter(|sid| !self.users.exists(sid)) {
            let list = format!(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\{sid}");
            let profile = match self.machine.read(&list, "ProfileImagePath") {
                Ok(Some(Data::Raw { hex, .. })) => hex::decode(hex).ok().map(|raw| {
                    let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|u| *u != 0).collect();
                    String::from_utf16_lossy(&units)
                }),
                Ok(Some(Data::Text(text))) => Some(text),
                _ => None,
            };
            let Some(profile) = profile else { continue };
            let file = Path::new(&crate::kiosk_xml::expand_env(&profile)).join("NTUSER.DAT");
            let args = ["load".into(), format!("HKU\\{sid}"), file.to_string_lossy().into_owned()];
            if crate::admin::run_tool("reg.exe", &args.each_ref().map(std::ffi::OsStr::new)).is_ok() {
                loaded.push(sid);
            }
        }
        for item in ITEMS {
            self.record.choices.insert(item.id.into(), false);
        }
        self.sync();
        for sid in loaded {
            let _ = crate::admin::run_tool("reg.exe", &["unload".into(), format!("HKU\\{sid}")].each_ref().map(std::ffi::OsStr::new));
        }
        // A later installation starts afresh; what is left here can still be put back by hand.
        self.record.choices.clear();
        let left: Vec<String> = self.record.changes.iter().map(|c| format!("{}\\{}", c.key, c.name)).collect();
        if left.is_empty() {
            let _ = fs::remove_file(&self.file);
        } else {
            let _ = self.save();
        }
        left
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        dir: PathBuf,
        root: Hive,
        machine: Hive,
        users: Hive,
    }

    const KIOSK: &str = "S-1-5-21-1-2-3-1001";
    const UPDATE: &str = r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate";

    /// Works in a corner of this account's registry and removes it again.
    impl Fixture {
        fn new(name: &str) -> Self {
            let id = format!("PRiSM-test-{name}-{}", std::process::id());
            let dir = std::env::temp_dir().join(&id);
            fs::create_dir_all(&dir).unwrap();
            let root = Hive::below_current_user(&format!("Software\\{id}"));
            let (machine, users) = (root.sub("machine"), root.sub("users"));
            for (key, _) in FIREWALL_PROFILES {
                machine.write(key, "DisableNotifications", &Data::Number(0)).unwrap();
            }
            Self { dir, root, machine, users }
        }

        fn sign_in(&self) {
            self.users.sub(KIOSK).write("Volatile Environment", "USERNAME", &Data::Text("Kiosk".into())).unwrap();
            self.users.sub(KIOSK).write(r"Control Panel\Accessibility\StickyKeys", "Flags", &Data::Text("510".into())).unwrap();
        }

        fn load(&self) -> Quiet {
            let machine = self.machine.clone();
            let set = move |profile: &str, word: &str| {
                let key = FIREWALL_PROFILES.iter().find(|(_, p)| *p == profile).unwrap().0;
                match word {
                    "enable" => machine.write(key, "DisableNotifications", &Data::Number(0)),
                    "disable" => machine.write(key, "DisableNotifications", &Data::Number(1)),
                    _ => machine.delete(key, "DisableNotifications"),
                }
            };
            Quiet::with(&self.dir, self.machine.clone(), self.users.clone(), Box::new(set))
        }

        fn everything(&self) -> Vec<(String, Option<Data>)> {
            let mut out = Vec::new();
            for setting in ITEMS.iter().flat_map(|i| i.settings) {
                let hive = if setting.user { self.users.sub(KIOSK) } else { self.machine.clone() };
                out.push((format!("{}\\{} {}", setting.key, setting.name, hive.exists(setting.key)), hive.read(setting.key, setting.name).unwrap()));
            }
            out
        }
    }

    fn clear(hive: &Hive) {
        for name in hive.names() {
            clear(&hive.sub(&name));
        }
        hive.delete_all_here();
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            clear(&self.root);
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn all(on: bool) -> BTreeMap<String, bool> {
        ITEMS.iter().map(|i| (i.id.to_string(), on)).collect()
    }

    #[test]
    fn every_switch_goes_back_to_exactly_what_was_there() {
        let f = Fixture::new("quiet");
        f.sign_in();
        // One value has a setting of its own, of a type nobody here writes.
        f.machine.write(UPDATE, "UpdateNotificationLevel", &Data::Raw { kind: 3, hex: "0102ff".into() }).unwrap();
        let before = f.everything();
        let mut quiet = f.load();
        assert!(quiet.accounts_changed(&["kiosk".into()]) && !quiet.accounts_changed(&["kiosk".into()]));
        quiet.sync();
        assert_eq!(quiet.errors, BTreeMap::new());
        let on = f.everything();
        assert!(ITEMS.iter().flat_map(|i| i.settings).zip(&on).all(|(s, (_, now))| *now == Some(s.to.data())));

        // One by one, and across a restart of the service.
        let mut quiet = f.load();
        quiet.accounts_changed(&[]);
        quiet.set(&BTreeMap::from([("update_notices".into(), false)])).unwrap();
        assert_eq!(f.machine.read(UPDATE, "UpdateNotificationLevel").unwrap(), Some(Data::Raw { kind: 3, hex: "0102ff".into() }));
        assert_eq!(f.machine.read(UPDATE, "SetUpdateNotificationLevel").unwrap(), None);
        assert_eq!(f.machine.read(&format!("{UPDATE}\\AU"), "AUOptions").unwrap(), Some(Data::Number(4)));
        let told = quiet.describe();
        let item = told["items"].as_array().unwrap().iter().find(|i| i["id"] == "sticky_keys").unwrap().clone();
        assert_eq!((&item["changes"][0]["before"], &item["changes"][0]["after"], &item["changes"][0]["account"]), (&json!("510"), &json!("506"), &json!("Kiosk")));
        quiet.set(&all(false)).unwrap();
        assert_eq!(f.everything(), before);
        assert!(quiet.record.changes.is_empty());
        // Switched off stays off.
        let mut quiet = f.load();
        quiet.accounts_changed(&["kiosk".into()]);
        quiet.sync();
        assert_eq!(f.everything(), before);
        quiet.set(&all(true)).unwrap();
        assert_eq!(f.everything(), on);
        assert!(quiet.undo_everything().is_empty());
        assert_eq!(f.everything(), before);
        assert!(!f.dir.join("quiet.json").exists());
        assert!(quiet.set(&BTreeMap::from([("nope".into(), true)])).is_err());
    }

    #[test]
    fn the_account_is_waited_for_and_other_peoples_changes_are_left_alone() {
        let f = Fixture::new("wait");
        let mut quiet = f.load();
        quiet.sync();
        let waiting = |quiet: &Quiet, id: &str| quiet.describe()["items"].as_array().unwrap().iter().find(|i| i["id"] == id).unwrap()["waiting"] == true;
        assert!(waiting(&quiet, "sticky_keys") && !waiting(&quiet, "crash"));
        f.sign_in();
        assert!(quiet.accounts_changed(&["Kiosk".into()]));
        quiet.sync();
        assert!(!waiting(&quiet, "sticky_keys"));

        let wer = r"SOFTWARE\Microsoft\Windows\Windows Error Reporting";
        f.machine.write(wer, "DontShowUI", &Data::Number(7)).unwrap();
        quiet.set(&BTreeMap::from([("crash".into(), false)])).unwrap();
        assert_eq!(f.machine.read(wer, "DontShowUI").unwrap(), Some(Data::Number(7)));
        assert!(quiet.describe()["history"].to_string().contains("后来被改过"));
    }

    #[test]
    fn an_unrecorded_firewall_change_goes_back_to_asking_and_a_broken_record_stops_everything() {
        let f = Fixture::new("old");
        for (key, _) in FIREWALL_PROFILES {
            f.machine.write(key, "DisableNotifications", &Data::Number(1)).unwrap();
        }
        let mut quiet = f.load();
        quiet.sync();
        quiet.set(&all(false)).unwrap();
        assert_eq!(f.machine.read(FIREWALL_PROFILES[2].0, "DisableNotifications").unwrap(), Some(Data::Number(0)));

        fs::write(f.dir.join("quiet.json"), "{").unwrap();
        let before = f.everything();
        let mut quiet = f.load();
        quiet.sync();
        assert_eq!(f.everything(), before);
        assert!(!quiet.on("crash") && quiet.set(&all(true)).is_err() && quiet.describe()["error"].is_string());
        assert!(f.dir.join("quiet.json").exists());
    }
}
