//! The few registry operations `quiet` needs, relative to a hive that tests can replace.
use serde::{Deserialize, Serialize};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_ITEMS, ERROR_PATH_NOT_FOUND, WIN32_ERROR};
use windows::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, HKEY_USERS, KEY_READ, KEY_WRITE, REG_DWORD, REG_OPEN_CREATE_OPTIONS, REG_SZ, REG_VALUE_TYPE,
    RegCloseKey, RegCreateKeyExW, RegDeleteKeyW, RegDeleteValueW, RegEnumKeyExW, RegOpenKeyExW, RegQueryInfoKeyW,
    RegQueryValueExW, RegSetValueExW,
};
use windows::core::{PCWSTR, PWSTR};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Data {
    Number(u32),
    Text(String),
    /// Anything else, kept byte for byte.
    Raw { kind: u32, hex: String },
}

/// A place keys are looked up from.
#[derive(Clone)]
pub struct Hive {
    root: HKEY,
    prefix: String,
}

// A predefined key is a constant, not something a thread owns.
unsafe impl Send for Hive {}
unsafe impl Sync for Hive {}

struct Key(HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        unsafe { let _ = RegCloseKey(self.0); }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

fn missing(error: WIN32_ERROR) -> bool {
    error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND
}

fn done(error: WIN32_ERROR, what: &str) -> Result<(), String> {
    error.ok().map_err(|e| format!("{what}失败: {e}"))
}

impl Hive {
    pub fn machine() -> Self {
        Self { root: HKEY_LOCAL_MACHINE, prefix: String::new() }
    }

    pub fn users() -> Self {
        Self { root: HKEY_USERS, prefix: String::new() }
    }

    #[cfg(test)]
    pub fn below_current_user(prefix: &str) -> Self {
        Self { root: windows::Win32::System::Registry::HKEY_CURRENT_USER, prefix: format!("{prefix}\\") }
    }

    /// This key with its values; anything below it has to be gone.
    #[cfg(test)]
    pub fn delete_all_here(&self) {
        unsafe { let _ = RegDeleteKeyW(self.root, PCWSTR(self.path("").as_ptr())); }
    }

    pub fn sub(&self, name: &str) -> Self {
        Self { root: self.root, prefix: format!("{}{name}\\", self.prefix) }
    }

    fn path(&self, key: &str) -> Vec<u16> {
        wide(format!("{}{key}", self.prefix).trim_end_matches('\\'))
    }

    fn open(&self, key: &str, write: bool) -> Result<Option<Key>, String> {
        let mut out = HKEY::default();
        let access = if write { KEY_READ | KEY_WRITE } else { KEY_READ };
        let error = unsafe { RegOpenKeyExW(self.root, PCWSTR(self.path(key).as_ptr()), 0, access, &mut out) };
        if missing(error) {
            return Ok(None);
        }
        done(error, &format!("打开注册表 {key}"))?;
        Ok(Some(Key(out)))
    }

    pub fn exists(&self, key: &str) -> bool {
        self.open(key, false).is_ok_and(|k| k.is_some())
    }

    pub fn read(&self, key: &str, name: &str) -> Result<Option<Data>, String> {
        let Some(open) = self.open(key, false)? else { return Ok(None) };
        let name_w = wide(name);
        let (mut kind, mut length) = (REG_VALUE_TYPE::default(), 0u32);
        let error = unsafe { RegQueryValueExW(open.0, PCWSTR(name_w.as_ptr()), None, Some(&mut kind), None, Some(&mut length)) };
        if missing(error) {
            return Ok(None);
        }
        done(error, &format!("读取注册表 {name}"))?;
        let mut raw = vec![0u8; length as usize];
        let error = unsafe {
            RegQueryValueExW(open.0, PCWSTR(name_w.as_ptr()), None, Some(&mut kind), Some(raw.as_mut_ptr()), Some(&mut length))
        };
        done(error, &format!("读取注册表 {name}"))?;
        raw.truncate(length as usize);
        Ok(Some(match (kind, raw.as_slice()) {
            (REG_DWORD, &[a, b, c, d]) => Data::Number(u32::from_le_bytes([a, b, c, d])),
            (REG_SZ, raw) if raw.len() % 2 == 0 => {
                let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
                match String::from_utf16(units.strip_suffix(&[0]).unwrap_or(&units)) {
                    Ok(text) => Data::Text(text),
                    Err(_) => Data::Raw { kind: kind.0, hex: hex::encode(raw) },
                }
            }
            (_, raw) => Data::Raw { kind: kind.0, hex: hex::encode(raw) },
        }))
    }

    pub fn write(&self, key: &str, name: &str, data: &Data) -> Result<(), String> {
        let mut open = HKEY::default();
        let error = unsafe {
            RegCreateKeyExW(
                self.root, PCWSTR(self.path(key).as_ptr()), 0, PCWSTR::null(), REG_OPEN_CREATE_OPTIONS(0),
                KEY_READ | KEY_WRITE, None, &mut open, None,
            )
        };
        done(error, &format!("创建注册表 {key}"))?;
        let open = Key(open);
        let (kind, raw) = match data {
            Data::Number(n) => (REG_DWORD, n.to_le_bytes().to_vec()),
            Data::Text(text) => (REG_SZ, wide(text).iter().flat_map(|u| u.to_le_bytes()).collect()),
            Data::Raw { kind, hex } => (REG_VALUE_TYPE(*kind), hex::decode(hex).map_err(|e| e.to_string())?),
        };
        done(unsafe { RegSetValueExW(open.0, PCWSTR(wide(name).as_ptr()), 0, kind, Some(&raw)) }, &format!("写入注册表 {name}"))
    }

    pub fn delete(&self, key: &str, name: &str) -> Result<(), String> {
        let Some(open) = self.open(key, true)? else { return Ok(()) };
        let error = unsafe { RegDeleteValueW(open.0, PCWSTR(wide(name).as_ptr())) };
        if missing(error) { Ok(()) } else { done(error, &format!("删除注册表 {name}")) }
    }

    /// The outermost part of `key` that does not exist yet.
    pub fn first_missing(&self, key: &str) -> Option<String> {
        let ends = key.match_indices('\\').map(|(i, _)| i).chain([key.len()]);
        ends.map(|end| &key[..end]).find(|part| !self.exists(part)).map(str::to_string)
    }

    /// Remove `key` and the folders above it up to `top`, as far as they are empty.
    pub fn remove_empty(&self, key: &str, top: &str) {
        let mut at = key;
        while at.len() >= top.len() {
            let empty = self.open(at, false).ok().flatten().is_some_and(|open| {
                let (mut keys, mut values) = (0u32, 0u32);
                let error = unsafe {
                    RegQueryInfoKeyW(
                        open.0, PWSTR::null(), None, None, Some(&mut keys), None, None, Some(&mut values), None, None, None, None,
                    )
                };
                error.is_ok() && keys == 0 && values == 0
            });
            if !empty || unsafe { RegDeleteKeyW(self.root, PCWSTR(self.path(at).as_ptr())) }.is_err() {
                return;
            }
            let Some((parent, _)) = at.rsplit_once('\\') else { return };
            at = parent;
        }
    }

    pub fn names(&self) -> Vec<String> {
        let Ok(Some(open)) = self.open("", false) else { return Vec::new() };
        let mut out = Vec::new();
        for index in 0.. {
            let mut name = [0u16; 256];
            let mut length = name.len() as u32;
            let error = unsafe { RegEnumKeyExW(open.0, index, PWSTR(name.as_mut_ptr()), &mut length, None, PWSTR::null(), None, None) };
            if error == ERROR_NO_MORE_ITEMS || error.is_err() {
                break;
            }
            out.push(String::from_utf16_lossy(&name[..length as usize]));
        }
        out
    }
}
