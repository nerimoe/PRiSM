//! Which files a sync leaves alone, as patterns people and AI clients already know from `.gitignore`.
use serde::{Deserialize, Serialize};

/// Folder a sync keeps its downloads and replaced files in, inside the synced folder so that
/// moving a file in or out is a rename.
pub const WORK_DIR: &str = ".prism-sync";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Rules {
    /// Not compared at all.
    pub ignore: Vec<String>,
    /// Compared and listed, but only replaced when named one by one.
    pub keep: Vec<String>,
}

impl Rules {
    /// What a folder starts with until someone says otherwise.
    pub fn starting() -> Self {
        let list = |items: &[&str]| items.iter().map(|s| s.to_string()).collect();
        Self {
            ignore: list(&["*.log", "*.dmp", "*.tmp", "Thumbs.db", "desktop.ini"]),
            keep: list(&["*.ini", "*.toml", "*.cfg", "*.conf", "config*.json"]),
        }
    }
}

/// The Launcher's and the Agent's settings hold tokens; backups and work files belong to one machine.
pub fn is_private(path: &str) -> bool {
    path.split('/').any(|segment| {
        let name = segment.trim_end_matches(['.', ' ']).to_lowercase();
        name == WORK_DIR
            || name.contains(".prism-bak-")
            || name.contains(".prism-new-")
            || ["launcher.json", "agent.json"].iter().any(|own| {
                name.strip_prefix(own).is_some_and(|rest| rest.is_empty() || rest.starts_with(".prism-"))
            })
    })
}

/// `*` and `?` stay within a name, `**` crosses folders. A pattern without `/` matches a name at
/// any depth, and one that matches a folder covers everything in it. Case never matters.
#[derive(Debug, Clone, Default)]
pub struct Patterns(Vec<(bool, Vec<char>)>);

impl Patterns {
    pub fn new(raw: &[String]) -> Self {
        Self(
            raw.iter()
                .map(|p| p.trim().replace('\\', "/").to_lowercase())
                .map(|p| {
                    let body = p.trim_start_matches("./").trim_end_matches('/');
                    (body.contains('/'), body.trim_start_matches('/').chars().collect::<Vec<_>>())
                })
                .filter(|(_, p)| !p.is_empty())
                .collect(),
        )
    }

    pub fn matches(&self, path: &str) -> bool {
        let path = path.to_lowercase();
        self.0.iter().any(|(anchored, pattern)| {
            let ends = path.match_indices('/').map(|(i, _)| i).chain([path.len()]);
            ends.into_iter().any(|end| {
                let whole = &path[..end];
                let subject = if *anchored { whole } else { whole.rsplit('/').next().unwrap_or(whole) };
                glob(pattern, &subject.chars().collect::<Vec<_>>())
            })
        })
    }
}

/// Dynamic programming over the pattern, so no pattern can make matching blow up.
fn glob(pattern: &[char], text: &[char]) -> bool {
    let mut reach = vec![false; text.len() + 1];
    reach[0] = true;
    let mut i = 0;
    while i < pattern.len() {
        let mut next = vec![false; text.len() + 1];
        if pattern[i] == '*' {
            let deep = pattern.get(i + 1) == Some(&'*');
            i += if deep { 2 } else { 1 };
            // `**/x` also matches `x` itself.
            let skip_slash = deep && pattern.get(i) == Some(&'/');
            let starts = reach.clone();
            for j in 0..=text.len() {
                next[j] = reach[j] || (j > 0 && next[j - 1] && (deep || text[j - 1] != '/'));
            }
            if skip_slash {
                i += 1;
                let mut after = vec![false; text.len() + 1];
                for j in 0..=text.len() {
                    after[j] = starts[j] || (j > 0 && next[j - 1] && text[j - 1] == '/');
                }
                next = after;
            }
        } else {
            for j in 0..text.len() {
                next[j + 1] = reach[j] && if pattern[i] == '?' { text[j] != '/' } else { pattern[i] == text[j] };
            }
            i += 1;
        }
        reach = next;
    }
    reach[text.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(pattern: &str, path: &str) -> bool {
        Patterns::new(&[pattern.to_string()]).matches(path)
    }

    #[test]
    fn patterns_read_like_gitignore() {
        assert!(hit("*.log", "a/b/Output.LOG"));
        assert!(!hit("*.log", "a/output.log.txt"));
        assert!(hit("logs", "bin/logs/2026/a.txt"));
        assert!(hit("logs/", "logs/a.txt"));
        assert!(hit("Mods/*.dll", "mods/A.dll"));
        assert!(!hit("Mods/*.dll", "mods/x/A.dll"));
        assert!(hit("Mods/**", "mods/x/A.dll"));
        assert!(hit(r"Mods\x", "mods/x/A.dll"));
        assert!(hit("**/cache/*.bin", "cache/a.bin"));
        assert!(hit("**/cache/*.bin", "a/b/cache/a.bin"));
        assert!(!hit("**/cache/*.bin", "a/mycache/a.bin"));
        assert!(hit("a?c", "x/abc"));
        assert!(!hit("", "a"));
        assert!(!hit(&"*a".repeat(200), &"a".repeat(150)));
        assert!(hit("**", "any/thing"));
    }

    #[test]
    fn tokens_backups_and_work_files_never_take_part() {
        for path in ["launcher.json", "x/AGENT.json", "launcher.json. ", "launcher.json.prism-old", ".prism-sync/incoming/a", "a.ini.prism-bak-20260101000000000"] {
            assert!(is_private(path), "{path}");
        }
        assert!(!is_private("mylauncher.json"));
        assert!(!is_private("launcher.json5"));
    }
}
