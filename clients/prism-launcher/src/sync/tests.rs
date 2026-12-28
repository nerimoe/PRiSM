//! Two folders on this computer stand in for two machines, over a real connection.
use super::*;
use std::net::IpAddr;

/// Only one sync runs at a time, so the tests take turns.
static TURN: Mutex<()> = Mutex::new(());

struct Pair {
    dir: PathBuf,
    a: PathBuf,
    b: PathBuf,
    host: Host,
    _turn: std::sync::MutexGuard<'static, ()>,
}

impl Pair {
    fn new(name: &str) -> Self {
        let turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("prism-sync-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let real = |p: &Path| validate_existing_path(&p.to_string_lossy(), &EffectiveRoots::resolve(&[], &[]), true).unwrap();
        let host = Host {
            local_roots: vec![],
            remote_roots: vec![],
            state_dir: dir.join("state"),
            pause: Arc::new(|work| work().map(|()| Paused { game: Some("mai".into()), restart_error: None })),
        };
        Self { a: real(&a), b: real(&b), dir, host, _turn: turn }
    }

    fn write(&self, side: &Path, files: &[(&str, &str)]) {
        for (path, content) in files {
            let path = side.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
    }

    fn source(&self) -> Value {
        let offer = wire::share(&self.a, &self.dir.join("state-a")).unwrap();
        json!({ "addresses": ["127.0.0.1"], "port": offer.port, "key": offer.key, "label": { "name": "A", "resourceId": "pc-a" } })
    }

    fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        handle(method, params, self.host.clone()).map(|v| v["task"].clone())
    }

    fn finish(&self, started: Result<Value, String>) -> Value {
        let id = started.unwrap()["taskId"].clone();
        for _ in 0..600 {
            let task = self.call("host.sync.status", json!({ "taskId": id, "limit": 500 })).unwrap();
            if !["comparing", "transferring", "applying"].contains(&task["status"].as_str().unwrap()) {
                return task;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("sync did not finish: {}", self.call("host.sync.status", json!({ "taskId": id })).unwrap());
    }

    fn compare(&self, rules: Value) -> Value {
        let mut params = json!({ "dir": self.b, "source": self.source() });
        params.as_object_mut().unwrap().extend(rules.as_object().unwrap().clone());
        self.finish(self.call("host.sync.compare", params))
    }

    fn apply(&self, compared: &Value, choice: Value) -> Value {
        let mut params = json!({ "taskId": compared["taskId"], "source": self.source() });
        params.as_object_mut().unwrap().extend(choice.as_object().unwrap().clone());
        self.finish(self.call("host.sync.apply", params))
    }

    fn restore(&self, id: &Value) -> Value {
        self.finish(self.call("host.sync.restore", json!({ "dir": self.b, "backupId": id })))
    }

    fn content(&self) -> BTreeMap<String, String> {
        files::list(&self.b, &|| false).unwrap().files.into_keys().map(|p| (p.clone(), fs::read_to_string(self.b.join(p)).unwrap())).collect()
    }
}

impl Drop for Pair {
    fn drop(&mut self) {
        wire::forget_shares();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn shown(task: &Value) -> Vec<(String, String)> {
    let text = |v: &Value| v.as_str().unwrap().to_string();
    task["entries"].as_array().unwrap().iter().map(|e| (text(&e["kind"]), text(&e["path"]))).collect()
}

#[test]
fn compares_copies_and_takes_it_back() {
    let pair = Pair::new("flow");
    pair.write(&pair.a, &[
        ("game.exe", "base"), ("Mods/aqua.dll", "new version"), ("songs/x/1.dat", "one"), ("songs/x/2.dat", "two"),
        ("segatools.ini", "keychip=A"), ("data/table.bin", "BBBB"), ("out.log", "a"), ("launcher.json", "secret"), ("empty", ""),
    ]);
    pair.write(&pair.b, &[
        ("game.exe", "base"), ("mods/Aqua.dll", "old"), ("segatools.ini", "keychip=B"), ("data/table.bin", "AAAA"),
        ("old/mod/x.dll", "x"), ("old/mod/y.dll", "y"), ("out.log", "bb"), ("empty", ""),
    ]);
    let before = pair.content();
    let compared = pair.compare(json!({}));
    assert_eq!(compared["status"], "completed", "{compared}");
    let row = |kind: &str, path: &str| (kind.to_string(), path.to_string());
    assert_eq!(shown(&compared), [
        row("new", "songs/"), row("changed", "data/table.bin"), row("changed", "mods/Aqua.dll"), row("changed", "segatools.ini"), row("extra", "old/"),
    ]);
    assert_eq!(compared["entries"][3]["keep"], true);
    assert_eq!((&compared["details"]["same"]["files"], &compared["details"]["ignoredFiles"]), (&json!(2), &json!(2)));
    assert_eq!(compared["source"]["resourceId"], "pc-a");
    assert_eq!(compared["downloadedBytes"], compared["totalBytes"]);
    let opened = pair.call("host.sync.status", json!({ "taskId": compared["taskId"], "folder": "Songs\\x", "limit": 1 })).unwrap();
    assert_eq!((shown(&opened), &opened["entriesTotal"], &opened["nextOffset"]), (vec![row("new", "songs/x/1.dat")], &json!(2), &json!(1)));
    assert_eq!(pair.content(), before);

    let applied = pair.apply(&compared, json!({ "exclude": ["data"], "deleteExtra": ["old/mod/x.dll"] }));
    assert_eq!(applied["status"], "completed", "{applied}");
    assert_eq!(applied["details"]["restartedGame"], "mai");
    let now = pair.content();
    assert_eq!(now["mods/Aqua.dll"], "new version");
    assert_eq!(now["songs/x/2.dat"], "two");
    assert_eq!((now["segatools.ini"].as_str(), now["data/table.bin"].as_str()), ("keychip=B", "AAAA"));
    assert!(!now.contains_key("old/mod/x.dll") && now.contains_key("old/mod/y.dll") && !now.contains_key("launcher.json"));
    assert_eq!(Stamp::read(&pair.a.join("songs/x/1.dat")), Stamp::read(&pair.b.join("songs/x/1.dat")));
    assert!(!pair.b.join(WORK_DIR).join("incoming").exists());

    // What was synced is equal now, and a kept file goes over when it is named.
    let again = pair.compare(json!({ "keep": ["*.ini"], "ignore": ["old"] }));
    assert_eq!(shown(&again), [row("changed", "data/table.bin"), row("changed", "out.log"), row("changed", "segatools.ini")]);
    assert!(pair.call("host.sync.apply", json!({ "taskId": again["taskId"], "source": pair.source(), "include": ["segatools.ini"] })).is_err());
    let second = pair.apply(&again, json!({ "include": [], "overwriteKept": ["SEGATOOLS.INI"] }));
    assert_eq!(second["status"], "completed", "{second}");
    assert_eq!(pair.content()["segatools.ini"], "keychip=A");
    // The rules were remembered.
    assert_eq!(pair.compare(json!({}))["details"]["rules"], json!({ "ignore": ["old"], "keep": ["*.ini"] }));

    // Back step by step, newest first.
    let failed = pair.restore(&applied["details"]["backupId"]);
    assert!(failed["error"].as_str().unwrap().contains("最近一次"));
    let back = pair.restore(&second["details"]["backupId"]);
    assert_eq!(pair.content(), now);
    // Taking a restore back is another restore.
    pair.restore(&back["details"]["backupId"]);
    assert_eq!(pair.content()["segatools.ini"], "keychip=A");
    let batches = swap::batches(&pair.b);
    assert_eq!(batches.len(), 2);
    pair.restore(&json!(batches[1].id));
    fs::remove_dir_all(pair.b.join(WORK_DIR).join("backup").join(&swap::batches(&pair.b)[1].id)).unwrap();
    pair.restore(&applied["details"]["backupId"]);
    assert_eq!(pair.content(), before);
    assert!(!pair.b.join("songs").exists());
}

#[test]
fn a_file_in_use_puts_everything_back() {
    use std::os::windows::fs::OpenOptionsExt as _;
    let pair = Pair::new("locked");
    pair.write(&pair.a, &[("a.dll", "new a"), ("b.dll", "new b"), ("new/c.dll", "c")]);
    pair.write(&pair.b, &[("a.dll", "old"), ("b.dll", "old b")]);
    let before = pair.content();
    let compared = pair.compare(json!({}));
    // Readable, but not to be moved.
    let held = OpenOptions::new().read(true).share_mode(1).open(pair.b.join("b.dll")).unwrap();
    let failed = pair.apply(&compared, json!({}));
    assert_eq!(failed["status"], "failed");
    let error = failed["error"].as_str().unwrap();
    assert!(error.contains("b.dll") && error.contains("已全部退回"), "{error}");
    assert_eq!(pair.content(), before);
    assert!(swap::batches(&pair.b).is_empty() && !pair.b.join("new").exists());
    drop(held);
    // What was downloaded is used, and only that: the other machine need not send it again.
    assert_eq!(pair.apply(&compared, json!({}))["status"], "completed");
    assert_eq!(pair.content()["new/c.dll"], "c");
}

#[test]
fn goes_on_with_a_broken_off_download_but_never_trusts_it() {
    let pair = Pair::new("resume");
    let long = "0123456789".repeat(100_000);
    pair.write(&pair.a, &[("good.bin", &long), ("bad.bin", &long), ("longer.bin", "short")]);
    let incoming = pair.b.join(WORK_DIR).join("incoming");
    pair.write(&incoming, &[("good.bin", &long[..400_000]), ("bad.bin", &"x".repeat(400_000)), ("longer.bin", "much longer")]);
    let compared = pair.compare(json!({}));
    let applied = pair.apply(&compared, json!({}));
    assert_eq!(applied["status"], "completed", "{applied}");
    assert_eq!(applied["downloadedBytes"], applied["totalBytes"]);
    let now = pair.content();
    assert!(now["good.bin"] == long && now["bad.bin"] == long && now["longer.bin"] == "short");
}

#[test]
fn files_that_change_after_the_comparison_stop_it() {
    let pair = Pair::new("moved");
    pair.write(&pair.a, &[("a.dll", "new a"), ("b.dll", "new b")]);
    pair.write(&pair.b, &[("a.dll", "old")]);
    let compared = pair.compare(json!({}));
    pair.write(&pair.b, &[("b.dll", "someone's own")]);
    let failed = pair.apply(&compared, json!({}));
    assert!(failed["error"].as_str().unwrap().contains("b.dll 在对比之后又变了"), "{failed}");
    let compared = pair.compare(json!({}));
    pair.write(&pair.a, &[("a.dll", "newer than compared")]);
    let failed = pair.apply(&compared, json!({}));
    assert!(failed["error"].as_str().unwrap().contains("源文件在对比之后又变了"), "{failed}");
    assert_eq!((pair.content()["a.dll"].as_str(), pair.content()["b.dll"].as_str()), ("old", "someone's own"));
}

#[test]
fn stays_inside_both_folders() {
    let pair = Pair::new("inside");
    pair.write(&pair.dir, &[("outside/secret.txt", "secret")]);
    pair.write(&pair.a, &[("link/x.dll", "x"), ("launcher.json", "token"), ("ok.dll", "ok")]);
    let junction = |at: &Path| {
        let done = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(at).arg(pair.dir.join("outside")).output().unwrap();
        assert!(done.status.success());
    };
    junction(&pair.b.join("link"));
    junction(&pair.a.join("way-out"));
    let origin: Origin = serde_json::from_value(pair.source()).unwrap();
    let never = || false;
    let mut source = Source::new(&origin.address, &never);
    assert!(source.hash("ok.dll", &mut |_| {}).is_ok());
    for path in ["way-out/secret.txt", "../outside/secret.txt", "launcher.json", "LAUNCH~1.JSO", "ok.dll:x"] {
        assert!(matches!(source.hash(path, &mut |_| {}), Err(Failure::Refused(_))), "{path}");
    }
    let compared = pair.compare(json!({}));
    assert_eq!(compared["details"]["skipped"]["source"]["first"], json!(["way-out"]));
    let failed = pair.apply(&compared, json!({}));
    assert!(failed["error"].as_str().unwrap().contains("经过一个链接"), "{failed}");
    assert!(!pair.dir.join("outside/x.dll").exists());

    let mut host = pair.host.clone();
    host.remote_roots = vec![pair.a.to_string_lossy().into_owned()];
    assert!(handle("host.sync.compare", json!({ "dir": pair.b, "source": pair.source() }), host.clone()).is_err());
    assert!(handle("host.sync.apply", json!({ "taskId": compared["taskId"], "source": pair.source() }), host).is_err());
    assert!(folder(r"C:\", &pair.host).is_err());
}

#[test]
fn says_when_the_other_machine_cannot_be_reached_or_the_key_is_wrong() {
    let pair = Pair::new("unreachable");
    let mut source = pair.source();
    source["key"] = json!("wrong");
    let failed = pair.finish(pair.call("host.sync.compare", json!({ "dir": pair.b, "source": source })));
    assert_eq!(failed["status"], "failed");
    assert!(failed["error"].as_str().unwrap().contains("连不上源机台"), "{failed}");
    let _: Vec<IpAddr> = wire::addresses().iter().map(|a| a.parse().unwrap()).collect();

    // It can be given up while it is still trying, and makes way for the next.
    let started = pair.call("host.sync.compare", json!({ "dir": pair.b, "source": source })).unwrap();
    assert!(pair.call("host.sync.compare", json!({ "dir": pair.b, "source": source })).is_err());
    assert!(forget(started["taskId"].as_str().unwrap()).is_err());
    pair.call("host.sync.cancel", json!({ "taskId": started["taskId"] })).unwrap();
    assert_eq!(pair.finish(Ok(started.clone()))["status"], "cancelled");
    forget(started["taskId"].as_str().unwrap()).unwrap();
    assert!(pair.call("host.sync.status", json!({ "taskId": started["taskId"] })).unwrap().is_null());
}
