//! Local Agent configuration. The file lives in a directory only SYSTEM and Administrators can open.
use pbkdf2::pbkdf2_hmac;
use pbkdf2::sha2::Sha256;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::{Duration, Instant};

const ITERATIONS: u32 = 210_000;
pub const MIN_PASSPHRASE_CHARS: usize = 10;
const MAX_FAILURES: u32 = 5;
const LOCKOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentConfig {
    pub url: String,
    pub token: String,
    /// Absent means arbitrary SYSTEM commands are off. Only a local administrator can set it.
    #[serde(default)]
    pub passphrase: Option<PassphraseHash>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PassphraseHash {
    salt: String,
    hash: String,
    iterations: u32,
}

impl PassphraseHash {
    pub fn create(passphrase: &str) -> Result<Self, String> {
        if passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
            return Err(format!("维护口令至少 {MIN_PASSPHRASE_CHARS} 个字符"));
        }
        let mut salt = [0u8; 16];
        getrandom::fill(&mut salt).map_err(|e| format!("生成随机数失败: {e}"))?;
        Ok(Self {
            salt: hex::encode(salt),
            hash: hex::encode(derive(passphrase, &salt, ITERATIONS)),
            iterations: ITERATIONS,
        })
    }

    fn matches(&self, passphrase: &str) -> bool {
        let (Ok(salt), Ok(expected)) = (hex::decode(&self.salt), hex::decode(&self.hash)) else {
            return false;
        };
        let actual = derive(passphrase, &salt, self.iterations);
        expected.len() == actual.len()
            && expected.iter().zip(actual).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
    }
}

fn derive(passphrase: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut out = [0u8; 32];
    pbkdf2_hmac::<Sha256>(passphrase.as_bytes(), salt, iterations.max(1), &mut out);
    out
}

/// Checks the passphrase and locks out guessing, so a stolen platform account cannot brute-force it.
#[derive(Default)]
pub struct PassphraseGate {
    failures: u32,
    locked_until: Option<Instant>,
}

impl PassphraseGate {
    pub fn check(&mut self, stored: Option<&PassphraseHash>, given: &str, now: Instant) -> Result<(), String> {
        let stored = stored.ok_or("此机台没有开放 SYSTEM 命令：请在机台上以管理员身份运行 prism-agent.exe set-passphrase")?;
        if self.locked_until.is_some_and(|until| now < until) {
            return Err("维护口令错误次数过多，请 15 分钟后再试".into());
        }
        self.locked_until = None;
        if stored.matches(given) {
            self.failures = 0;
            return Ok(());
        }
        self.failures += 1;
        if self.failures >= MAX_FAILURES {
            self.failures = 0;
            self.locked_until = Some(now + LOCKOUT);
        }
        Err("维护口令错误".into())
    }
}

pub fn load(path: &Path) -> Result<AgentConfig, String> {
    let raw = std::fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| format!("解析 agent.json 失败: {e}"))
}

pub fn save(path: &Path, config: &AgentConfig) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, raw)
        .and_then(|()| std::fs::rename(&tmp, path))
        .map_err(|e| format!("写入 {} 失败: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passphrase_is_required_checked_and_locked_after_repeated_failures() {
        assert!(PassphraseHash::create("short").is_err());
        let mut hash = PassphraseHash::create("correct horse").unwrap();
        // Keep the test quick; the stored iteration count is what gets used.
        hash.iterations = 10;
        hash.hash = hex::encode(derive("correct horse", &hex::decode(&hash.salt).unwrap(), 10));

        let now = Instant::now();
        let mut gate = PassphraseGate::default();
        assert!(gate.check(None, "correct horse", now).unwrap_err().contains("没有开放"));
        assert!(gate.check(Some(&hash), "correct horse", now).is_ok());
        for _ in 0..MAX_FAILURES {
            assert_eq!(gate.check(Some(&hash), "wrong", now).unwrap_err(), "维护口令错误");
        }
        assert!(gate.check(Some(&hash), "correct horse", now).unwrap_err().contains("15 分钟"));
        assert!(gate.check(Some(&hash), "correct horse", now + LOCKOUT).is_ok());
    }
}
