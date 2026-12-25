//! Replacing a set of files at once, so that it can be taken back.
//!
//! Every file that goes away is moved into a batch folder first. A batch that cannot be finished
//! is undone on the spot; a finished one can be restored later, which makes another batch.
use super::files::{is_plain_relative, key};
use super::rules::WORK_DIR;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const KEPT_BATCHES: usize = 3;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Batch {
    pub id: String,
    /// What it was made by, for people.
    pub label: String,
    pub added: Vec<String>,
    pub replaced: Vec<String>,
    pub deleted: Vec<String>,
    /// False on disk means the computer went down in the middle.
    pub finished: bool,
}

fn batches_dir(root: &Path) -> PathBuf {
    root.join(WORK_DIR).join("backup")
}

fn kept(batch_dir: &Path, path: &str) -> PathBuf {
    batch_dir.join("files").join(path)
}

/// Oldest first.
pub fn batches(root: &Path) -> Vec<Batch> {
    let mut out: Vec<Batch> = fs::read_dir(batches_dir(root))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let batch: Batch = serde_json::from_slice(&fs::read(entry.path().join("batch.json")).ok()?).ok()?;
            (entry.file_name().to_str() == Some(batch.id.as_str())).then_some(batch)
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

fn write_batch(dir: &Path, batch: &Batch) -> Result<(), String> {
    let raw = serde_json::to_vec_pretty(batch).map_err(|e| e.to_string())?;
    let tmp = dir.join("batch.tmp");
    fs::write(&tmp, raw).and_then(|_| fs::rename(&tmp, dir.join("batch.json"))).map_err(|e| format!("写入备份记录失败: {e}"))
}

/// A game that was just closed can hold on to its files for a moment.
fn rename(from: &Path, to: &Path) -> Result<(), String> {
    let mut tries = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && to.parent().is_some_and(|p| !p.exists()) => {
                fs::create_dir_all(to.parent().unwrap_or(to)).map_err(|e| format!("创建 {} 的目录失败: {e}", to.display()))?;
            }
            Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33)) && tries < 30 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => {
                // Name the file people know, not the one in the work folder.
                let ours = from.components().any(|c| c.as_os_str() == WORK_DIR);
                return Err(format!("替换 {} 失败: {e}", if ours { to } else { from }.display()));
            }
        }
    }
}

fn remove_empty_parents(root: &Path, path: &str) {
    let mut parent = Path::new(path).parent();
    while let Some(dir) = parent.filter(|d| !d.as_os_str().is_empty()) {
        // Refuses a folder with anything in it.
        if fs::remove_dir(root.join(dir)).is_err() {
            break;
        }
        parent = dir.parent();
    }
}

/// Move `puts` (path in the folder, file to put there) in and `deletes` out.
pub fn swap(root: &Path, label: &str, puts: &[(String, PathBuf)], deletes: &[String]) -> Result<Batch, String> {
    let mut batch = Batch {
        id: chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string(),
        label: label.into(),
        deleted: deletes.to_vec(),
        ..Batch::default()
    };
    for (path, _) in puts {
        if fs::symlink_metadata(root.join(path)).is_ok() { &mut batch.replaced } else { &mut batch.added }.push(path.clone());
    }
    let dir = batches_dir(root).join(&batch.id);
    fs::create_dir_all(&dir).map_err(|e| format!("创建备份目录失败: {e}"))?;
    write_batch(&dir, &batch)?;

    let replaced: HashSet<&String> = batch.replaced.iter().collect();
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut step = |from: PathBuf, to: PathBuf| rename(&from, &to).map(|()| moved.push((from, to)));
    let result = puts
        .iter()
        .try_for_each(|(path, staged)| {
            let target = root.join(path);
            if replaced.contains(path) {
                step(target.clone(), kept(&dir, path))?;
            }
            step(staged.clone(), target)
        })
        .and_then(|()| deletes.iter().try_for_each(|path| step(root.join(path), kept(&dir, path))));
    if let Err(error) = result {
        let stuck: Vec<String> = moved.iter().rev().filter_map(|(from, to)| rename(to, from).err()).collect();
        if stuck.is_empty() {
            for path in &batch.added {
                remove_empty_parents(root, path);
            }
            let _ = fs::remove_dir_all(&dir);
            return Err(format!("{error}。已全部退回，没有改动任何文件"));
        }
        return Err(format!("{error}。退回时又有 {} 个文件失败，请还原备份 {}：{}", stuck.len(), batch.id, stuck[0]));
    }
    for path in deletes {
        remove_empty_parents(root, path);
    }
    batch.finished = true;
    write_batch(&dir, &batch)?;
    Ok(batch)
}

/// Put back what the latest batch changed. Whatever is there now becomes a batch in turn.
pub fn restore(root: &Path, id: &str) -> Result<Batch, String> {
    let batch = batches(root).pop().ok_or("这个目录没有同步备份")?;
    if batch.id != id {
        return Err(format!("只能从最近一次开始还原，最近一次是 {}", batch.id));
    }
    let safe = |path: &&String| is_plain_relative(path);
    let dir = batches_dir(root).join(&batch.id);
    let puts: Vec<_> = batch
        .replaced
        .iter()
        .chain(&batch.deleted)
        .filter(safe)
        .map(|path| (path.clone(), kept(&dir, path)))
        .filter(|(_, from)| from.is_file())
        .collect();
    let back: HashSet<String> = puts.iter().map(|(path, _)| key(path)).collect();
    let deletes: Vec<String> =
        batch.added.iter().filter(safe).filter(|p| !back.contains(&key(p)) && root.join(p).is_file()).cloned().collect();
    let undone = swap(root, &format!("还原 {} 之前", batch.id), &puts, &deletes)?;
    let _ = fs::remove_dir_all(&dir);
    Ok(undone)
}

pub fn prune(root: &Path) {
    let all = batches(root);
    for batch in all.iter().take(all.len().saturating_sub(KEPT_BATCHES)) {
        let _ = fs::remove_dir_all(batches_dir(root).join(&batch.id));
    }
}
