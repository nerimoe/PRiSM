//! Listing and hashing one folder.
use super::rules::is_private;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, Metadata};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

const MAX_FILES: usize = 300_000;
const MAX_CACHED: usize = 600_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stamp {
    pub size: u64,
    /// Milliseconds since 1970.
    pub modified: u64,
}

impl Stamp {
    pub fn of(meta: &Metadata) -> Self {
        let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok());
        Self { size: meta.len(), modified: modified.map_or(0, |d| d.as_millis() as u64) }
    }

    pub fn read(path: &Path) -> Option<Self> {
        fs::symlink_metadata(path).ok().filter(|m| m.is_file()).map(|m| Self::of(&m))
    }
}

/// Paths are relative with `/`, and one file has one key however its name is written.
pub fn key(path: &str) -> String {
    path.to_lowercase()
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Listing {
    pub files: BTreeMap<String, Stamp>,
    /// Folders and files that could not be read, and links, which are not followed.
    pub skipped: Vec<String>,
}

/// A path the other machine named, before it is joined to a folder here.
pub fn is_plain_relative(path: &str) -> bool {
    !path.is_empty()
        && !path.contains([':', '\\'])
        && !path.chars().any(char::is_control)
        && Path::new(path).components().all(|c| matches!(c, Component::Normal(_)))
        && !path.split('/').any(|s| s.is_empty() || s == "." || s == "..")
}

pub fn list(root: &Path, cancelled: &dyn Fn() -> bool) -> Result<Listing, String> {
    let mut out = Listing::default();
    let mut folders = vec![String::new()];
    while let Some(folder) = folders.pop() {
        if cancelled() {
            return Err("已取消".into());
        }
        let entries = match fs::read_dir(root.join(&folder)) {
            Ok(entries) => entries,
            Err(e) if folder.is_empty() => return Err(format!("读取 {} 失败: {e}", root.display())),
            Err(_) => {
                out.skipped.push(folder);
                continue;
            }
        };
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                out.skipped.push(format!("{folder}/{}", entry.file_name().to_string_lossy()));
                continue;
            };
            let path = if folder.is_empty() { name } else { format!("{folder}/{name}") };
            if is_private(&path) {
                continue;
            }
            match entry.metadata() {
                Ok(meta) if meta.is_dir() => folders.push(path),
                Ok(meta) if meta.is_file() => {
                    out.files.insert(path, Stamp::of(&meta));
                }
                _ => out.skipped.push(path),
            }
            if out.files.len() > MAX_FILES {
                return Err(format!("{} 里的文件超过 {MAX_FILES} 个，请选小一点的目录", root.display()));
            }
        }
    }
    Ok(out)
}

/// The SHA-256 of files that have not changed since they were last read.
pub struct Hashes {
    file: PathBuf,
    known: HashMap<String, (Stamp, String)>,
    dirty: bool,
}

impl Hashes {
    pub fn load(state: &Path, root: &Path) -> Self {
        let file = state.join(format!("{}.hashes.json", folder_id(root)));
        let known = fs::read(&file).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default();
        Self { file, known, dirty: false }
    }

    pub fn get(&self, path: &str, stamp: Stamp) -> Option<String> {
        self.known.get(&key(path)).filter(|(at, _)| *at == stamp).map(|(_, hash)| hash.clone())
    }

    pub fn put(&mut self, path: &str, stamp: Stamp, hash: &str) {
        if self.known.len() >= MAX_CACHED {
            self.known.clear();
        }
        self.known.insert(key(path), (stamp, hash.to_string()));
        self.dirty = true;
    }

    /// Losing this only costs reading the files again.
    pub fn save(&mut self) {
        if !std::mem::take(&mut self.dirty) {
            return;
        }
        if let (Some(dir), Ok(raw)) = (self.file.parent(), serde_json::to_vec(&self.known)) {
            let tmp = self.file.with_extension("tmp");
            let _ = fs::create_dir_all(dir).and_then(|_| fs::write(&tmp, raw)).and_then(|_| fs::rename(&tmp, &self.file));
        }
    }
}

pub fn folder_id(root: &Path) -> String {
    hex::encode(&Sha256::digest(key(&root.to_string_lossy()).as_bytes())[..12])
}

/// Let the disk serve the game first. The processor is not left to it the same way: any lower
/// priority hardly runs at all while every core is busy, and this takes up one at most.
fn read_politely(file: &File) {
    use std::os::windows::io::AsRawHandle as _;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{FILE_IO_PRIORITY_HINT_INFO, FileIoPriorityHintInfo, IoPriorityHintLow, SetFileInformationByHandle};
    let hint = FILE_IO_PRIORITY_HINT_INFO { PriorityHint: IoPriorityHintLow };
    let _ = unsafe {
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle() as isize), FileIoPriorityHintInfo, &hint as *const _ as *const _,
            size_of::<FILE_IO_PRIORITY_HINT_INFO>() as u32,
        )
    };
}

/// Hash a file, reporting how many bytes were read. Fails if it is written to meanwhile.
pub fn hash(path: &Path, read: &mut dyn FnMut(u64) -> Result<(), String>) -> Result<(Stamp, String), String> {
    let fail = |e: std::io::Error| format!("读取文件失败: {e}");
    let mut file = File::open(path).map_err(fail)?;
    read_politely(&file);
    let before = Stamp::of(&file.metadata().map_err(fail)?);
    let mut digest = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buffer).map_err(fail)?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
        read(n as u64)?;
    }
    if Stamp::of(&file.metadata().map_err(fail)?) != before {
        return Err("文件正在被写入".into());
    }
    Ok((before, hex::encode(digest.finalize())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_relative_paths_are_taken_from_another_machine() {
        assert!(is_plain_relative("Mods/A b/音.dll"));
        for path in ["", "../a", "a/../b", "/a", "a//b", "./a", "C:/a", "a\\b", "a:stream", "a/", "a\nb"] {
            assert!(!is_plain_relative(path), "{path:?}");
        }
    }
}
