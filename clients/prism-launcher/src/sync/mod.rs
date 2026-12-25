//! Making a folder here match the same folder on another machine (`host.sync.*`).
//!
//! The machine being changed does the work: it lists and hashes both sides, downloads what was
//! chosen next to its destination, and only then closes the game and swaps the files in.
mod files;
mod firewall;
mod rules;
mod swap;
mod wire;

use crate::host_ops::{EffectiveRoots, validate_existing_path, validate_target_path};
use crate::tasks;
use files::{Hashes, Listing, Stamp, folder_id, key};
use rules::{Patterns, Rules, WORK_DIR};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use wire::{Address, Failure, Source};

const KEPT_TASKS: usize = 8;
const MAX_PAGE: usize = 500;
const DOWNLOADS: usize = 4;
/// Left free on the disk after the downloads.
const SPARE_BYTES: u64 = 512 * 1024 * 1024;
/// More of the shared files differing than this looks like two versions of the game.
const OTHER_VERSION: f64 = 0.2;

/// What happened to the game around a swap.
pub struct Paused {
    pub game: Option<String>,
    /// Why it is not running again.
    pub restart_error: Option<String>,
}

/// Runs the work with no game running and nobody able to start one.
pub type Pause = Arc<dyn Fn(&mut dyn FnMut() -> Result<(), String>) -> Result<Paused, String> + Send + Sync>;

#[derive(Clone)]
pub struct Host {
    pub local_roots: Vec<String>,
    pub remote_roots: Vec<String>,
    pub state_dir: PathBuf,
    pub pause: Pause,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    /// Only on the other machine.
    New,
    Changed,
    /// Only here.
    Extra,
    /// On both, but one side cannot be read.
    Unreadable,
}

#[derive(Debug, Clone)]
struct Diff {
    path: String,
    kind: Kind,
    theirs: Option<Stamp>,
    ours: Option<Stamp>,
    keep: bool,
    error: Option<String>,
}

/// The outcome of a comparison, which is what may be applied.
struct Compared {
    root: PathBuf,
    diffs: Vec<Diff>,
    /// The same, with whole folders as one line.
    entries: Vec<Value>,
}

struct Task {
    id: String,
    op: &'static str,
    title: String,
    root: PathBuf,
    /// As the platform described the other machine, for it to recognise later.
    source: Value,
    state: Mutex<State>,
    done: AtomicU64,
    total: AtomicU64,
    cancel: AtomicBool,
    /// Files are being swapped, which is not interrupted.
    committed: AtomicBool,
    started: Instant,
}

struct State {
    status: &'static str,
    current: Option<String>,
    error: Option<String>,
    details: Value,
    compared: Option<Arc<Compared>>,
}

static TASKS: Mutex<Vec<Arc<Task>>> = Mutex::new(Vec::new());

impl Task {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn active(&self) -> bool {
        matches!(self.state().status, "comparing" | "transferring" | "applying")
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    fn checkpoint(&self) -> Result<(), String> {
        if self.cancelled() { Err("已取消".into()) } else { Ok(()) }
    }

    fn at(&self, status: &'static str, current: Option<&str>) {
        let mut state = self.state();
        state.status = status;
        state.current = current.map(str::to_string);
    }

    fn progress(&self, bytes: u64) {
        self.done.fetch_add(bytes, Ordering::AcqRel);
    }

    fn snapshot(&self) -> Value {
        let state = self.state();
        let done = self.done.load(Ordering::Acquire);
        let speed = (done as f64 / self.started.elapsed().as_secs_f64().max(1.0)) as u64;
        let active = matches!(state.status, "comparing" | "transferring");
        json!({
            "taskId": self.id,
            "op": self.op,
            "status": state.status,
            "title": self.title,
            "destDir": self.root.to_string_lossy(),
            "source": self.source,
            "currentFile": state.current,
            "error": state.error,
            "downloadedBytes": done,
            "totalBytes": self.total.load(Ordering::Acquire),
            "bytesPerSec": if active { speed } else { 0 },
            "details": state.details,
        })
    }

    fn record(&self) {
        let mut task = self.snapshot();
        if let Some(task) = task.as_object_mut() {
            task.remove("details");
        }
        tasks::record("sync", task);
    }
}

fn all_tasks() -> std::sync::MutexGuard<'static, Vec<Arc<Task>>> {
    TASKS.lock().unwrap_or_else(|e| e.into_inner())
}

fn find(id: Option<&str>) -> Option<Arc<Task>> {
    let tasks = all_tasks();
    match id {
        Some(id) => tasks.iter().find(|t| t.id == id).cloned(),
        None => tasks.last().cloned(),
    }
}

/// Called before the task list is read, so that it shows how far a running sync is.
pub fn refresh() {
    let tasks: Vec<_> = all_tasks().iter().filter(|t| t.active()).cloned().collect();
    tasks.iter().for_each(|t| t.record());
}

pub fn forget(id: &str) -> Result<(), String> {
    let mut tasks = all_tasks();
    if tasks.iter().any(|t| t.id == id && t.active()) {
        return Err("请先取消任务".into());
    }
    tasks.retain(|t| t.id != id);
    Ok(())
}

fn start(
    op: &'static str,
    status: &'static str,
    title: String,
    root: PathBuf,
    source: Value,
    work: impl FnOnce(&Arc<Task>) -> Result<Value, String> + Send + 'static,
) -> Result<Value, String> {
    let task = Arc::new(Task {
        id: format!("syn_{}", wire::random_hex(8)?),
        op,
        title,
        root,
        source,
        state: Mutex::new(State { status, current: None, error: None, details: Value::Null, compared: None }),
        done: AtomicU64::new(0),
        total: AtomicU64::new(0),
        cancel: AtomicBool::new(false),
        committed: AtomicBool::new(false),
        started: Instant::now(),
    });
    {
        let mut tasks = all_tasks();
        if tasks.iter().any(|t| t.active()) {
            return Err("已有同步任务正在进行，请等它结束或先取消".into());
        }
        if tasks.len() >= KEPT_TASKS {
            tasks.remove(0);
        }
        tasks.push(task.clone());
    }
    task.record();
    let running = task.clone();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work(&running)))
            .unwrap_or_else(|_| Err("同步任务意外中断，请查看启动器日志".into()));
        {
            let mut state = running.state();
            state.current = None;
            match result {
                Ok(details) => {
                    state.status = "completed";
                    state.details = details;
                }
                Err(_) if running.cancelled() && !running.committed.load(Ordering::Acquire) => state.status = "cancelled",
                Err(error) => {
                    ::log::error!("{}失败: {error}", running.title);
                    state.status = "failed";
                    state.error = Some(error);
                }
            }
        }
        running.record();
    });
    Ok(json!({ "task": task.snapshot() }))
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

#[derive(Deserialize)]
struct ShareParams {
    dir: String,
}

#[derive(Deserialize)]
struct Origin {
    #[serde(flatten)]
    address: Address,
    /// Returned as it came.
    #[serde(default)]
    label: Value,
}

impl Origin {
    fn name(&self) -> String {
        self.label["name"].as_str().unwrap_or("另一台机台").chars().take(60).collect()
    }
}

#[derive(Deserialize)]
struct CompareParams {
    dir: String,
    source: Origin,
    #[serde(default)]
    ignore: Option<Vec<String>>,
    #[serde(default)]
    keep: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyParams {
    task_id: String,
    source: Origin,
    #[serde(default)]
    include: Option<Vec<String>>,
    #[serde(default)]
    exclude: Vec<String>,
    /// Files covered by `keep` that are to be replaced anyway, one by one.
    #[serde(default)]
    overwrite_kept: Vec<String>,
    /// Files that exist only here and are to go.
    #[serde(default)]
    delete_extra: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreParams {
    dir: String,
    backup_id: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StatusParams {
    task_id: Option<String>,
    /// Only entries in this folder.
    folder: Option<String>,
    offset: usize,
    limit: Option<usize>,
}

pub fn handle(method: &str, params: Value, host: Host) -> Result<Value, String> {
    fn read<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, String> {
        serde_json::from_value(params).map_err(|e| format!("同步参数无效: {e}"))
    }
    match method {
        "host.sync.share" => {
            let p: ShareParams = read(params)?;
            let root = folder(&p.dir, &host)?;
            firewall::ensure_open()?;
            let offer = wire::share(&root, &host.sync_dir())?;
            Ok(json!({
                "dir": root.to_string_lossy(),
                "addresses": wire::addresses(),
                "port": offer.port,
                "key": offer.key,
            }))
        }
        "host.sync.compare" => start_compare(read(params)?, host),
        "host.sync.apply" => start_apply(read(params)?, host),
        "host.sync.restore" => {
            let p: RestoreParams = read(params)?;
            let root = folder(&p.dir, &host)?;
            work_dir(&root, &host)?;
            let dir = root.clone();
            start("restore", "applying", format!("还原同步 {}", p.backup_id), root, Value::Null, move |task| {
                task.committed.store(true, Ordering::Release);
                let mut undone = None;
                let paused = (host.pause)(&mut || {
                    undone = Some(swap::restore(&dir, &p.backup_id)?);
                    Ok(())
                })?;
                Ok(finished(undone.unwrap_or_default(), paused))
            })
        }
        "host.sync.status" => {
            let p: StatusParams = read(params)?;
            let Some(task) = find(p.task_id.as_deref()) else { return Ok(json!({ "task": null })) };
            let mut out = task.snapshot();
            if let Some(compared) = task.state().compared.clone() {
                let folder = p.folder.map(|f| key(&f.replace('\\', "/")).trim_matches('/').to_string()).filter(|f| !f.is_empty());
                let shown: Vec<Value> = match &folder {
                    // A folder shown as one line is opened up when it is asked for.
                    Some(folder) => {
                        let inside = format!("{folder}/");
                        compared.diffs.iter().filter(|d| key(&d.path).starts_with(&inside)).map(entry).collect()
                    }
                    None => compared.entries.clone(),
                };
                let total = shown.len();
                let page: Vec<Value> = shown.into_iter().skip(p.offset).take(p.limit.unwrap_or(100).clamp(1, MAX_PAGE)).collect();
                let next = p.offset + page.len();
                out["entries"] = json!(page);
                out["entriesTotal"] = json!(total);
                out["nextOffset"] = if next < total { json!(next) } else { Value::Null };
            }
            Ok(json!({ "task": out }))
        }
        "host.sync.cancel" => {
            let p: StatusParams = read(params)?;
            let Some(task) = find(p.task_id.as_deref()) else { return Ok(json!({ "task": null })) };
            if task.active() {
                if task.committed.load(Ordering::Acquire) {
                    return Err("正在替换文件，不能中断".into());
                }
                task.cancel.store(true, Ordering::Release);
            }
            Ok(json!({ "task": task.snapshot() }))
        }
        other => Err(format!("未知操作: {other}")),
    }
}

impl Host {
    fn roots(&self) -> EffectiveRoots {
        EffectiveRoots::resolve(&self.local_roots, &self.remote_roots)
    }

    fn sync_dir(&self) -> PathBuf {
        self.state_dir.join("sync")
    }

    fn rules_file(&self, root: &Path) -> PathBuf {
        self.sync_dir().join(format!("{}.rules.json", folder_id(root)))
    }

    fn rules(&self, root: &Path) -> Rules {
        fs::read(self.rules_file(root)).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_else(Rules::starting)
    }
}

fn folder(raw: &str, host: &Host) -> Result<PathBuf, String> {
    let root = validate_existing_path(raw, &host.roots(), true)?;
    if root.parent().is_none() {
        return Err("请选择游戏目录，不能同步整个磁盘".into());
    }
    Ok(root)
}

/// The work folder, made sure not to lead anywhere else.
fn work_dir(root: &Path, host: &Host) -> Result<PathBuf, String> {
    let dir = root.join(WORK_DIR);
    if validate_target_path(&dir.to_string_lossy(), &host.roots(), true)? != dir {
        return Err(format!("{} 是一个链接，请先移走它", dir.display()));
    }
    Ok(dir)
}

fn finished(batch: swap::Batch, paused: Paused) -> Value {
    json!({
        "backupId": batch.id,
        "added": batch.added.len(),
        "replaced": batch.replaced.len(),
        "deleted": batch.deleted.len(),
        "restartedGame": if paused.restart_error.is_none() { json!(paused.game) } else { Value::Null },
        "restartError": paused.restart_error,
    })
}

// ---------------------------------------------------------------------------------------------
// Comparing
// ---------------------------------------------------------------------------------------------

fn start_compare(p: CompareParams, host: Host) -> Result<Value, String> {
    let root = folder(&p.dir, &host)?;
    let mut rules = host.rules(&root);
    if p.ignore.is_some() || p.keep.is_some() {
        rules.ignore = p.ignore.unwrap_or(rules.ignore);
        rules.keep = p.keep.unwrap_or(rules.keep);
        let raw = serde_json::to_vec_pretty(&rules).map_err(|e| e.to_string())?;
        fs::create_dir_all(host.sync_dir())
            .and_then(|_| fs::write(host.rules_file(&root), raw))
            .map_err(|e| format!("保存同步规则失败: {e}"))?;
    }
    let title = format!("与「{}」对比", p.source.name());
    let dir = root.clone();
    start("compare", "comparing", title, root, p.source.label.clone(), move |task| {
        compare(task, &p.source.address, &dir, &host.sync_dir(), rules)
    })
}

fn by_key(listing: Listing, ignore: &Patterns, ignored: &mut usize) -> BTreeMap<String, (String, Stamp)> {
    let before = listing.files.len();
    let out: BTreeMap<_, _> =
        listing.files.into_iter().filter(|(path, _)| !ignore.matches(path)).map(|(path, stamp)| (key(&path), (path, stamp))).collect();
    *ignored += before - out.len();
    out
}

fn compare(task: &Arc<Task>, address: &Address, root: &Path, state: &Path, rules: Rules) -> Result<Value, String> {
    let (ignore, keep) = (Patterns::new(&rules.ignore), Patterns::new(&rules.keep));
    let cancelled = || task.cancelled();
    let mut source = Source::new(address, &cancelled);
    let theirs = source.list().map_err(Failure::text)?;
    let ours = files::list(root, &cancelled)?;
    let skipped = |listing: &Listing| {
        let list: Vec<_> = listing.skipped.iter().filter(|p| !ignore.matches(p)).collect();
        json!({ "count": list.len(), "first": list.iter().take(20).collect::<Vec<_>>() })
    };
    let skipped = json!({ "source": skipped(&theirs), "target": skipped(&ours) });
    let mut ignored = 0;
    let theirs = by_key(theirs, &ignore, &mut ignored);
    let ours = by_key(ours, &ignore, &mut ignored);

    // A different size settles it. The rest are read on both machines at the same time.
    let doubtful: Vec<(&String, &String, &String, Stamp, Stamp)> = theirs
        .iter()
        .filter_map(|(key, (path, stamp))| ours.get(key).map(|(own, own_stamp)| (key, path, own, *stamp, *own_stamp)))
        .filter(|(.., a, b)| a.size == b.size && a.size > 0)
        .collect();
    task.total.store(doubtful.iter().map(|(.., a, _)| a.size * 2).sum(), Ordering::Release);
    let hashes = Mutex::new(Hashes::load(state, root));
    let (remote, local) = std::thread::scope(|scope| {
        let remote = scope.spawn(|| -> Result<Vec<Result<String, String>>, String> {
            doubtful
                .iter()
                .map(|(_, path, _, stamp, _)| {
                    let mut told = 0;
                    let answer = source.hash(path, &mut |read| {
                        let read = read.min(stamp.size);
                        task.progress(read.saturating_sub(told));
                        told = told.max(read);
                    });
                    task.progress(stamp.size - told);
                    match answer {
                        Ok((at, hash)) if at.size == stamp.size => Ok(Ok(hash)),
                        Ok(_) => Ok(Err("源文件正在变化".into())),
                        Err(Failure::Refused(error)) => Ok(Err(error)),
                        Err(Failure::Stop(error)) => {
                            // The other half has nothing left to do either.
                            task.cancel.store(true, Ordering::Release);
                            Err(error)
                        }
                    }
                })
                .collect()
        });
        let local = scope.spawn(|| -> Result<Vec<Result<String, String>>, String> {
            wire::in_background();
            doubtful
                .iter()
                .map(|(_, _, path, _, stamp)| {
                    task.checkpoint()?;
                    task.at("comparing", Some(path));
                    if let Some(hash) = hashes.lock().ok().and_then(|h| h.get(path, *stamp)) {
                        task.progress(stamp.size);
                        return Ok(Ok(hash));
                    }
                    let mut told = 0;
                    let result = files::hash(&root.join(path), &mut |n| {
                        let n = n.min(stamp.size - told);
                        told += n;
                        task.progress(n);
                        task.checkpoint()
                    });
                    task.checkpoint()?;
                    task.progress(stamp.size - told);
                    Ok(result.map(|(at, hash)| {
                        if let Ok(mut hashes) = hashes.lock() {
                            hashes.put(path, at, &hash);
                        }
                        hash
                    }))
                })
                .collect()
        });
        (remote.join(), local.join())
    });
    if let Ok(mut hashes) = hashes.lock() {
        hashes.save();
    }
    let crashed = |_| "对比线程意外中断".to_string();
    // The connection's own error explains more than the cancellation it caused.
    let remote = match remote.map_err(crashed)? {
        Ok(remote) => remote,
        Err(error) => {
            if error != "已取消" {
                task.cancel.store(false, Ordering::Release);
            }
            return Err(error);
        }
    };
    let local = local.map_err(crashed)??;

    let mut verdicts: HashMap<&String, Result<bool, String>> = HashMap::new();
    for (((key, ..), a), b) in doubtful.iter().zip(remote).zip(local) {
        verdicts.insert(key, a.and_then(|a| b.map(|b| a == b)));
    }
    let mut diffs = Vec::new();
    let (mut same, mut same_bytes, mut changed_bytes) = (0usize, 0u64, 0u64);
    for (key, (path, stamp)) in &theirs {
        let Some((own_path, own)) = ours.get(key) else {
            diffs.push(Diff { path: path.clone(), kind: Kind::New, theirs: Some(*stamp), ours: None, keep: keep.matches(path), error: None });
            continue;
        };
        let (kind, error) = match verdicts.remove(key) {
            Some(Err(error)) => (Kind::Unreadable, Some(error)),
            Some(Ok(false)) => (Kind::Changed, None),
            None if own.size != stamp.size => (Kind::Changed, None),
            // Read and equal, or both empty.
            Some(Ok(true)) | None => {
                same += 1;
                same_bytes += stamp.size;
                continue;
            }
        };
        if kind == Kind::Changed {
            changed_bytes += stamp.size;
        }
        // Named as it is here.
        diffs.push(Diff { path: own_path.clone(), kind, theirs: Some(*stamp), ours: Some(*own), keep: keep.matches(own_path), error });
    }
    for (key, (path, stamp)) in &ours {
        if !theirs.contains_key(key) {
            diffs.push(Diff { path: path.clone(), kind: Kind::Extra, theirs: None, ours: Some(*stamp), keep: keep.matches(path), error: None });
        }
    }

    let count = |kind: Kind| {
        let of: Vec<_> = diffs.iter().filter(|d| d.kind == kind).collect();
        json!({ "files": of.len(), "bytes": of.iter().map(|d| d.theirs.or(d.ours).map_or(0, |s| s.size)).sum::<u64>(), "kept": of.iter().filter(|d| d.keep).count() })
    };
    let common = same_bytes + changed_bytes;
    let details = json!({
        "same": { "files": same, "bytes": same_bytes },
        "new": count(Kind::New),
        "changed": count(Kind::Changed),
        "extra": count(Kind::Extra),
        "unreadable": count(Kind::Unreadable),
        "ignoredFiles": ignored,
        "skipped": skipped,
        "maybeOtherVersion": common > 0 && changed_bytes as f64 / common as f64 > OTHER_VERSION,
        "rules": rules,
        "backups": swap::batches(root).iter().rev().map(describe).collect::<Vec<_>>(),
    });
    let entries = grouped(&diffs, &theirs, &ours);
    task.state().compared = Some(Arc::new(Compared { root: root.to_path_buf(), diffs, entries }));
    Ok(details)
}

fn describe(batch: &swap::Batch) -> Value {
    json!({
        "id": batch.id, "label": batch.label, "finished": batch.finished,
        "added": batch.added.len(), "replaced": batch.replaced.len(), "deleted": batch.deleted.len(),
    })
}

fn entry(diff: &Diff) -> Value {
    let mut out = json!({ "path": diff.path, "kind": diff.kind });
    for (name, stamp) in [("source", diff.theirs), ("target", diff.ours)] {
        if let Some(stamp) = stamp {
            out[name] = json!({ "size": stamp.size, "modified": stamp.modified });
        }
    }
    if diff.keep {
        out["keep"] = json!(true);
    }
    if let Some(error) = &diff.error {
        out["error"] = json!(error);
    }
    out
}

/// A folder only one machine has is one line, whatever is in it.
fn grouped(diffs: &[Diff], theirs: &BTreeMap<String, (String, Stamp)>, ours: &BTreeMap<String, (String, Stamp)>) -> Vec<Value> {
    let folders = |files: &BTreeMap<String, (String, Stamp)>| -> HashSet<String> {
        files.keys().flat_map(|k| k.match_indices('/').map(|(i, _)| k[..i].to_string()).collect::<Vec<_>>()).collect()
    };
    let (their_folders, our_folders) = (folders(theirs), folders(ours));
    let mut groups: BTreeMap<(Kind, String), Vec<&Diff>> = BTreeMap::new();
    for diff in diffs {
        let other = match diff.kind {
            Kind::New if !diff.keep => Some(&our_folders),
            Kind::Extra if !diff.keep => Some(&their_folders),
            _ => None,
        };
        // By characters, since lowercasing can change how many bytes a name takes.
        let whole = other.and_then(|other| {
            diff.path.match_indices('/').map(|(i, _)| &diff.path[..i]).find(|folder| !other.contains(&key(folder)))
        });
        groups.entry((diff.kind, whole.map_or_else(|| diff.path.clone(), |f| format!("{f}/")))).or_default().push(diff);
    }
    groups
        .into_iter()
        .map(|((kind, path), of)| match of.as_slice() {
            [one] => entry(one),
            many => json!({
                "path": path, "kind": kind, "files": many.len(),
                "bytes": many.iter().map(|d| d.theirs.or(d.ours).map_or(0, |s| s.size)).sum::<u64>(),
            }),
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------------------------

/// The files to bring over and the ones to remove.
fn choose<'a>(p: &ApplyParams, diffs: &'a [Diff]) -> Result<(Vec<&'a Diff>, Vec<&'a Diff>), String> {
    let include = p.include.as_ref().map(|i| Patterns::new(i));
    let (exclude, delete) = (Patterns::new(&p.exclude), Patterns::new(&p.delete_extra));
    let mut named: HashSet<String> = p.overwrite_kept.iter().map(|f| key(&f.replace('\\', "/"))).collect();
    let (mut puts, mut deletes) = (Vec::new(), Vec::new());
    for diff in diffs {
        match diff.kind {
            Kind::New | Kind::Changed if diff.keep => {
                if named.remove(&key(&diff.path)) {
                    puts.push(diff);
                }
            }
            Kind::New | Kind::Changed => {
                if include.as_ref().is_none_or(|i| i.matches(&diff.path)) && !exclude.matches(&diff.path) {
                    puts.push(diff);
                }
            }
            Kind::Extra => {
                if !diff.keep && delete.matches(&diff.path) && !exclude.matches(&diff.path) {
                    deletes.push(diff);
                }
            }
            Kind::Unreadable => {}
        }
    }
    if let Some(unknown) = named.iter().next() {
        return Err(format!("overwriteKept 里的 {unknown} 不在差异列表的保留文件中"));
    }
    if puts.is_empty() && deletes.is_empty() {
        return Err("没有选中任何要同步的文件".into());
    }
    Ok((puts, deletes))
}

fn start_apply(p: ApplyParams, host: Host) -> Result<Value, String> {
    let from = find(Some(&p.task_id)).ok_or("对比结果已过期，请重新对比")?;
    let compared = from.state().compared.clone().ok_or("这个任务没有可用的对比结果")?;
    // The limits may have changed since the comparison.
    if folder(&compared.root.to_string_lossy(), &host)? != compared.root {
        return Err("同步目录已变化，请重新对比".into());
    }
    choose(&p, &compared.diffs)?;
    let title = format!("从「{}」同步", p.source.name());
    start("apply", "transferring", title, compared.root.clone(), p.source.label.clone(), move |task| apply(task, &p, &compared, &host))
}

/// The first of these files that is no longer as it was compared.
fn moved_on(root: &Path, diffs: &[&Diff]) -> Option<String> {
    diffs
        .iter()
        .find(|d| match d.ours {
            Some(stamp) => Stamp::read(&root.join(&d.path)) != Some(stamp),
            None => fs::symlink_metadata(root.join(&d.path)).is_ok(),
        })
        .map(|d| d.path.clone())
}

fn free_bytes(dir: &Path) -> Result<u64, String> {
    use std::os::windows::ffi::OsStrExt as _;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    unsafe {
        windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(windows::core::PCWSTR(wide.as_ptr()), Some(&mut free), None, None)
    }
    .map_err(|e| format!("读取磁盘剩余空间失败: {e}"))?;
    Ok(free)
}

fn apply(task: &Arc<Task>, p: &ApplyParams, compared: &Compared, host: &Host) -> Result<Value, String> {
    let root = &compared.root;
    let (puts, deletes) = choose(p, &compared.diffs)?;
    let changing: Vec<&Diff> = puts.iter().chain(&deletes).copied().collect();
    let outdated = |path: String| format!("{path} 在对比之后又变了，请重新对比；如果它总在变化，请把它排除");
    if let Some(path) = moved_on(root, &changing) {
        return Err(outdated(path));
    }
    let roots = host.roots();
    for diff in &puts {
        // A folder on the way may be a link that leads out of here.
        let target = root.join(&diff.path);
        let real = validate_target_path(&target.to_string_lossy(), &roots, true)?;
        if key(&real.to_string_lossy()) != key(&target.to_string_lossy().replace('/', "\\")) {
            return Err(format!("{} 经过一个链接，不能同步", diff.path));
        }
    }

    // Fixed place, so a sync that broke off goes on where it stopped.
    let incoming = work_dir(root, host)?.join("incoming");
    fs::create_dir_all(&incoming).map_err(|e| format!("创建 {} 失败: {e}", incoming.display()))?;
    let size = |d: &Diff| d.theirs.map_or(0, |s| s.size);
    let total: u64 = puts.iter().map(|d| size(d)).sum();
    let waiting: u64 = puts.iter().map(|d| Stamp::read(&incoming.join(&d.path)).map_or(0, |s| s.size.min(size(d)))).sum();
    task.total.store(total, Ordering::Release);
    let (free, needed) = (free_bytes(root)?, total - waiting + SPARE_BYTES);
    if free < needed {
        return Err(format!("磁盘空间不足：需要 {} MB，剩余 {} MB", needed >> 20, free >> 20));
    }

    let hashes = download_all(task, &p.source.address, &puts, &incoming)?;
    task.checkpoint()?;

    let staged: Vec<(String, PathBuf)> = puts.iter().map(|d| (d.path.clone(), incoming.join(&d.path))).collect();
    let removed: Vec<String> = deletes.iter().map(|d| d.path.clone()).collect();
    task.committed.store(true, Ordering::Release);
    if task.cancelled() {
        task.committed.store(false, Ordering::Release);
        return Err("已取消".into());
    }
    task.at("applying", None);
    let mut batch = None;
    let paused = (host.pause)(&mut || {
        // Closing, the game may have saved something.
        if let Some(path) = moved_on(root, &changing) {
            return Err(outdated(path));
        }
        batch = Some(swap::swap(root, &format!("{} 之前", task.title), &staged, &removed)?);
        Ok(())
    })?;
    let _ = fs::remove_dir_all(&incoming);
    swap::prune(root);
    let mut known = Hashes::load(&host.sync_dir(), root);
    for (diff, hash) in puts.iter().zip(&hashes) {
        if let Some(stamp) = Stamp::read(&root.join(&diff.path)) {
            known.put(&diff.path, stamp, hash);
        }
    }
    known.save();
    Ok(finished(batch.unwrap_or_default(), paused))
}

/// Bring the files over, several at a time because small ones are mostly waiting. Returns their hashes.
fn download_all(task: &Task, address: &Address, puts: &[&Diff], incoming: &Path) -> Result<Vec<String>, String> {
    let next = AtomicUsize::new(0);
    let failed: Mutex<Option<String>> = Mutex::new(None);
    let stop = AtomicBool::new(false);
    let cancelled = || task.cancelled() || stop.load(Ordering::Acquire);
    let work = || {
        wire::in_background();
        let mut source = Source::new(address, &cancelled);
        let mut done = Vec::new();
        while !cancelled() {
            let index = next.fetch_add(1, Ordering::AcqRel);
            let Some(diff) = puts.get(index) else { break };
            task.at("transferring", Some(&diff.path));
            match download(task, &mut source, diff, &incoming.join(&diff.path)) {
                Ok(hash) => done.push((index, hash)),
                Err(error) => {
                    failed.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(error);
                    stop.store(true, Ordering::Release);
                }
            }
        }
        done
    };
    let mut hashes = vec![String::new(); puts.len()];
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..DOWNLOADS.min(puts.len())).map(|_| scope.spawn(work)).collect();
        for worker in workers {
            for (index, hash) in worker.join().map_err(|_| "下载线程意外中断")? {
                hashes[index] = hash;
            }
        }
        Ok::<_, &str>(())
    })?;
    match failed.into_inner().unwrap_or_else(|e| e.into_inner()) {
        Some(error) => Err(error),
        None => Ok(hashes),
    }
}

/// Bring one file over and check it. Returns its hash.
fn download(task: &Task, source: &mut Source, diff: &Diff, to: &Path) -> Result<String, String> {
    let expected = diff.theirs.ok_or("缺少源文件信息")?;
    let named = |error: String| format!("{}：{error}", diff.path);
    let changed = || named("源文件在对比之后又变了，请重新对比；如果它总在变化，请把它排除".into());
    let (stamp, hash) = source.hash(&diff.path, &mut |_| {}).map_err(|e| match e {
        Failure::Refused(error) => named(error),
        Failure::Stop(error) => error,
    })?;
    if stamp != expected {
        return Err(changed());
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).map_err(|e| named(e.to_string()))?;
    }
    let mut counted = 0;
    for fresh in [false, true] {
        let mut file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(fresh)
            .open(to)
            .map_err(|e| named(e.to_string()))?;
        let have = file.metadata().map_err(|e| named(e.to_string()))?.len();
        if have > expected.size {
            continue;
        }
        task.done.fetch_sub(counted, Ordering::AcqRel);
        task.progress(have);
        counted = have;
        if have < expected.size {
            source.fetch(&diff.path, expected.size, &mut file, &mut |n| {
                counted += n;
                task.progress(n);
            }).map_err(|e| match e {
                Failure::Refused(error) => named(error),
                Failure::Stop(error) => error,
            })?;
        }
        file.sync_all().map_err(|e| named(e.to_string()))?;
        drop(file);
        if files::hash(to, &mut |_| task.checkpoint())?.1 == hash {
            // Dated like the original, which also tells people what is newer.
            let modified = std::time::UNIX_EPOCH + Duration::from_millis(expected.modified);
            let _ = OpenOptions::new().write(true).open(to).and_then(|f| f.set_modified(modified));
            return Ok(hash);
        }
        // What an earlier attempt left was from another version of the file.
    }
    Err(changed())
}

#[cfg(test)]
mod tests;
