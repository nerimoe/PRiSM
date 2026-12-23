//! Assigned Access XML inspection and edits.
//!
//! Edits splice text into the original document, so profiles, start pins, accounts and
//! comments the Agent does not understand survive byte for byte.
use crate::admin::LAUNCHER_EXE;
use roxmltree::{Document, Node};
use serde::Serialize;
use sha2::{Digest, Sha256};

pub const MAX_XML_BYTES: usize = 40 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KioskApp {
    /// As written in the XML (may contain `%variables%`).
    pub path: String,
    /// Expanded, for comparing with real file paths.
    pub resolved: String,
    pub auto_launch: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KioskProfile {
    pub id: String,
    /// `allowed_apps` (restricted user experience) or `single_app`.
    pub kind: &'static str,
    pub apps: Vec<KioskApp>,
}

pub fn revision(xml: &str) -> String {
    hex::encode(Sha256::digest(xml.as_bytes()))
}

pub fn validate(xml: &str) -> Result<Document<'_>, String> {
    if xml.len() > MAX_XML_BYTES {
        return Err(format!("kiosk 配置超过 {} KiB 上限", MAX_XML_BYTES / 1024));
    }
    let doc = Document::parse(xml).map_err(|e| format!("kiosk 配置不是有效的 XML: {e}"))?;
    if doc.root_element().tag_name().name() != "AssignedAccessConfiguration" {
        return Err("XML 根元素必须是 AssignedAccessConfiguration".into());
    }
    Ok(doc)
}

pub fn expand_env(path: &str) -> String {
    let mut out = String::new();
    let mut rest = path;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let tail = &rest[start + 1..];
        let Some(end) = tail.find('%') else {
            out.push_str(&rest[start..]);
            return out;
        };
        match std::env::var(&tail[..end]) {
            Ok(value) if end > 0 => out.push_str(&value),
            _ => out.push_str(&rest[start..start + end + 2]),
        }
        rest = &tail[end + 1..];
    }
    out + rest
}

fn key(path: &str) -> String {
    expand_env(path.trim()).replace('/', "\\").to_lowercase()
}

fn attr<'a>(node: Node<'a, '_>, name: &str) -> Option<&'a str> {
    node.attributes().find(|a| a.name() == name).map(|a| a.value())
}

fn desktop_apps<'a, 'i>(allowed: Node<'a, 'i>) -> impl Iterator<Item = Node<'a, 'i>> {
    allowed.children().filter(|n| n.tag_name().name() == "App" && attr(*n, "DesktopAppPath").is_some())
}

fn profiles<'a, 'i>(doc: &'a Document<'i>) -> impl Iterator<Item = Node<'a, 'i>> {
    doc.descendants().filter(|n| n.is_element() && n.tag_name().name() == "Profile" && n.attribute("Id").is_some()
        && n.parent().is_some_and(|p| p.tag_name().name() == "Profiles"))
}

fn allowed_apps<'a, 'i>(profile: Node<'a, 'i>) -> Option<Node<'a, 'i>> {
    profile.descendants().find(|n| n.tag_name().name() == "AllowedApps")
}

pub fn inspect(xml: &str) -> Result<Vec<KioskProfile>, String> {
    let doc = validate(xml)?;
    Ok(profiles(&doc)
        .map(|profile| {
            let allowed = allowed_apps(profile);
            KioskProfile {
                id: profile.attribute("Id").unwrap_or_default().to_string(),
                kind: if allowed.is_some() { "allowed_apps" } else { "single_app" },
                apps: allowed.map(|a| desktop_apps(a).map(|app| {
                    let path = attr(app, "DesktopAppPath").unwrap_or_default();
                    KioskApp {
                        path: path.to_string(),
                        resolved: expand_env(path),
                        auto_launch: matches!(attr(app, "AutoLaunch"), Some("true" | "1")),
                    }
                }).collect()).unwrap_or_default(),
            }
        })
        .collect())
}

/// Only a full local `.exe` path can be allowed: Assigned Access takes neither folders nor wildcards.
pub fn validate_app_path(raw: &str) -> Result<String, String> {
    let path = raw.trim().replace('/', "\\");
    let bytes = path.as_bytes();
    let local = bytes.len() > 3 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":\\";
    let clean = !path.chars().any(|c| c.is_control() || "<>\"|?*%".contains(c)) && !path.chars().skip(2).any(|c| c == ':')
        && !path.split('\\').any(|seg| seg == ".." || seg == ".");
    if !local || !clean || !path.to_ascii_lowercase().ends_with(".exe") {
        return Err(format!("「{raw}」不是有效的本机 EXE 完整路径"));
    }
    Ok(path)
}

fn escape(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Add and remove desktop apps in one profile's allow list.
pub fn edit(xml: &str, profile_id: Option<&str>, add: &[String], remove: &[String]) -> Result<String, String> {
    let doc = validate(xml)?;
    let candidates: Vec<_> = profiles(&doc)
        .filter(|p| profile_id.is_none_or(|id| p.attribute("Id").is_some_and(|v| v.eq_ignore_ascii_case(id))))
        .filter_map(allowed_apps)
        .collect();
    let allowed = match candidates.as_slice() {
        [one] => *one,
        [] => return Err("没有找到带允许程序列表的 kiosk 配置（单应用 kiosk 需要先换成受限用户体验）".into()),
        _ => return Err("有多个 kiosk 配置，请指定要修改哪一个".into()),
    };

    let mut present: Vec<String> = desktop_apps(allowed).filter_map(|n| attr(n, "DesktopAppPath")).map(key).collect();
    let mut cuts = Vec::new();
    for path in remove {
        let wanted = key(path);
        let mut found = false;
        for node in desktop_apps(allowed).filter(|n| attr(*n, "DesktopAppPath").is_some_and(|p| key(p) == wanted)) {
            if matches!(attr(node, "AutoLaunch"), Some("true" | "1")) || is_launcher(&wanted) {
                return Err("不能移除 PRiSM Launcher 或自动启动的程序，否则机台登录后没有界面".into());
            }
            let range = node.range();
            let start = xml[..range.start].trim_end().len();
            cuts.push(start..range.end);
            found = true;
        }
        if !found {
            return Err(format!("允许列表里没有「{path}」"));
        }
        present.retain(|p| *p != wanted);
    }

    let range = allowed.range();
    let source = &xml[range.clone()];
    let tag: String = source[1..].chars().take_while(|c| !c.is_whitespace() && *c != '>' && *c != '/').collect();
    let prefix = tag.rsplit_once(':').map(|(p, _)| format!("{p}:")).unwrap_or_default();
    let indent = allowed
        .children()
        .find(|n| n.is_element())
        .map(|n| {
            let before = &xml[..n.range().start];
            before[before.trim_end().len()..].to_string()
        })
        .unwrap_or_default();
    let mut added = String::new();
    for raw in add {
        let path = validate_app_path(raw)?;
        if present.contains(&key(&path)) {
            continue;
        }
        present.push(key(&path));
        added.push_str(&format!("{indent}<{prefix}App DesktopAppPath=\"{}\" />", escape(&path)));
    }

    let mut out = xml.to_string();
    if !added.is_empty() {
        if source.ends_with("/>") {
            let open = source[..source.len() - 2].trim_end();
            out.replace_range(range, &format!("{open}>{added}</{tag}>"));
        } else {
            let close = source.rfind("</").ok_or("无法定位 AllowedApps 结束标签")?;
            let at = range.start + source[..close].trim_end().len();
            out.insert_str(at, &added);
        }
    }
    // Cuts sit before the insertion point, so removing them back to front keeps offsets valid.
    cuts.sort_by_key(|c| std::cmp::Reverse(c.start));
    cuts.dedup();
    for cut in cuts {
        out.replace_range(cut, "");
    }
    validate(&out)?;
    Ok(out)
}

pub fn is_launcher(path: &str) -> bool {
    key(path).rsplit('\\').next() == Some(LAUNCHER_EXE)
}

/// Whether two paths name the same file once variables are expanded.
pub fn same_path(a: &str, b: &str) -> bool {
    key(a) == key(b)
}

/// Point every profile that allows a Launcher at the installed one, keeping its auto-launch.
pub fn relocate_launcher(xml: &str, launcher: &str) -> Result<String, String> {
    let launcher = validate_app_path(launcher)?;
    let doc = validate(xml)?;
    let mut edits = Vec::new();
    for allowed in profiles(&doc).filter_map(allowed_apps) {
        for attribute in desktop_apps(allowed).filter_map(|n| n.attributes().find(|a| a.name() == "DesktopAppPath")) {
            if is_launcher(attribute.value()) && !same_path(attribute.value(), &launcher) {
                edits.push(attribute.range_value());
            }
        }
    }
    if edits.is_empty() {
        return Err("kiosk 配置里没有需要更新位置的 PRiSM Launcher".into());
    }
    let mut out = xml.to_string();
    for range in edits.into_iter().rev() {
        out.replace_range(range, &escape(&launcher));
    }
    validate(&out)?;
    Ok(out)
}

/// A restricted user experience that starts the Launcher for `account`, or for an account
/// Windows creates and signs in by itself when there is none.
pub fn generate(profile_id: &str, account: Option<&str>, launcher: &str, apps: &[String]) -> Result<String, String> {
    let launcher = validate_app_path(launcher)?;
    let account = match account.map(str::trim) {
        Some(name) if name.is_empty() || name.chars().any(|c| c.is_control() || "\"/\\[]:;|=,+*?<>@".contains(c)) => {
            return Err(format!("「{name}」不是有效的本机账号名"));
        }
        Some(name) => format!("<Account>{}</Account>", escape(name)),
        None => "<AutoLogonAccount rs5:DisplayName=\"PRiSM\" />".to_string(),
    };
    let base = format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<AssignedAccessConfiguration xmlns="http://schemas.microsoft.com/AssignedAccess/2017/config" xmlns:rs5="http://schemas.microsoft.com/AssignedAccess/201810/config" xmlns:v5="http://schemas.microsoft.com/AssignedAccess/2022/config">
  <Profiles>
    <Profile Id="{profile_id}">
      <AllAppsList>
        <AllowedApps>
          <App DesktopAppPath="{}" rs5:AutoLaunch="true" />
        </AllowedApps>
      </AllAppsList>
      <v5:StartPins><![CDATA[{{"pinnedList":[]}}]]></v5:StartPins>
      <Taskbar ShowTaskbar="false" />
    </Profile>
  </Profiles>
  <Configs>
    <Config>
      {account}
      <DefaultProfile Id="{profile_id}" />
    </Config>
  </Configs>
</AssignedAccessConfiguration>"#,
        escape(&launcher)
    );
    edit(&base, None, apps, &[])
}

/// Whether Windows kept what was written, ignoring formatting it may normalise.
pub fn same_policy(a: &str, b: &str) -> bool {
    if a.trim() == b.trim() {
        return true;
    }
    let shape = |xml: &str| -> Option<Vec<String>> {
        let doc = Document::parse(xml).ok()?;
        Some(doc.descendants().filter_map(|n| {
            if n.is_text() {
                let text = n.text().unwrap_or_default().trim();
                return (!text.is_empty()).then(|| format!("t:{text}"));
            }
            if !n.is_element() {
                return None;
            }
            let mut attrs: Vec<String> = n.attributes().map(|a| format!("{}={}", a.name(), a.value())).collect();
            attrs.sort();
            Some(format!("e:{}:{}", n.tag_name().name(), attrs.join("|")))
        }).collect())
    };
    matches!((shape(a), shape(b)), (Some(a), Some(b)) if a == b)
}

#[cfg(test)]
mod tests {
    use super::*;

    const XML: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<AssignedAccessConfiguration xmlns="http://schemas.microsoft.com/AssignedAccess/2017/config" xmlns:rs5="http://schemas.microsoft.com/AssignedAccess/201810/config" xmlns:v5="http://schemas.microsoft.com/AssignedAccess/2022/config">
  <Profiles>
    <Profile Id="{9A2A490F-10F6-4764-974A-43B19E722C23}">
      <AllAppsList>
        <AllowedApps>
          <!-- 保留注释 -->
          <App DesktopAppPath="D:\PRiSM\prism-launcher.exe" rs5:AutoLaunch="true" />
          <App DesktopAppPath="D:\Games\old.exe" />
          <App AppUserModelId="Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" />
        </AllowedApps>
      </AllAppsList>
      <v5:StartPins><![CDATA[{"pinnedList":[]}]]></v5:StartPins>
      <Taskbar ShowTaskbar="false" />
    </Profile>
  </Profiles>
  <Configs><Config><Account>kiosk</Account><DefaultProfile Id="{9A2A490F-10F6-4764-974A-43B19E722C23}" /></Config></Configs>
</AssignedAccessConfiguration>"#;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|i| i.to_string()).collect()
    }

    #[test]
    fn edits_the_allow_list_and_leaves_everything_else_alone() {
        let out = edit(XML, None, &s(&[r"D:\Games\A&B\new.exe", r"d:\games\a&b\NEW.exe"]), &s(&[r"d:\games\OLD.exe"])).unwrap();
        let expected = XML
            .replace("\n          <App DesktopAppPath=\"D:\\Games\\old.exe\" />", "")
            .replace("!App\" />", "!App\" />\n          <App DesktopAppPath=\"D:\\Games\\A&amp;B\\new.exe\" />");
        assert_eq!(out, expected);

        let profiles = inspect(&out).unwrap();
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].kind, "allowed_apps");
        assert_eq!(profiles[0].apps.iter().map(|a| (a.path.as_str(), a.auto_launch)).collect::<Vec<_>>(), [
            (r"D:\PRiSM\prism-launcher.exe", true),
            (r"D:\Games\A&B\new.exe", false),
        ]);
    }

    #[test]
    fn already_allowed_paths_change_nothing() {
        assert_eq!(edit(XML, None, &s(&[r"D:\GAMES\old.exe"]), &[]).unwrap(), XML);
    }

    #[test]
    fn fills_empty_and_prefixed_lists() {
        for list in ["<AllowedApps/>", "<AllowedApps />", "<AllowedApps></AllowedApps>"] {
            let xml = format!("<AssignedAccessConfiguration><Profiles><Profile Id=\"a\"><AllAppsList>{list}</AllAppsList></Profile></Profiles></AssignedAccessConfiguration>");
            let out = edit(&xml, None, &s(&[r"C:\a.exe"]), &[]).unwrap();
            assert!(out.contains("<AllowedApps><App DesktopAppPath=\"C:\\a.exe\" /></AllowedApps>"), "{out}");
        }
        let xml = "<p:AssignedAccessConfiguration xmlns:p=\"x\"><p:Profiles><p:Profile Id=\"a\"><p:AllowedApps/></p:Profile></p:Profiles></p:AssignedAccessConfiguration>";
        let out = edit(xml, None, &s(&[r"C:\a.exe"]), &[]).unwrap();
        assert!(out.contains("<p:AllowedApps><p:App DesktopAppPath=\"C:\\a.exe\" /></p:AllowedApps>"), "{out}");
    }

    #[test]
    fn refuses_unsafe_or_ambiguous_edits() {
        assert!(edit(XML, None, &[], &s(&[r"D:\PRiSM\prism-launcher.exe"])).unwrap_err().contains("不能移除"));
        assert!(edit(XML, None, &[], &s(&[r"D:\none.exe"])).is_err());
        for bad in [r"games\a.exe", r"D:\Games", r"D:\Games\*.exe", r"\\nas\a.exe", r"D:\x\..\a.exe", r"D:\a.bat", "D:\\a\".exe", r"D:\a.txt:b.exe", "中文"] {
            assert!(edit(XML, None, &s(&[bad]), &[]).is_err(), "{bad}");
        }
        let single = "<AssignedAccessConfiguration><Profiles><Profile Id=\"a\"><KioskModeApp/></Profile></Profiles></AssignedAccessConfiguration>";
        assert_eq!(inspect(single).unwrap()[0].kind, "single_app");
        assert!(edit(single, None, &s(&[r"C:\a.exe"]), &[]).unwrap_err().contains("单应用"));
        let two = "<AssignedAccessConfiguration><Profiles><Profile Id=\"a\"><AllowedApps/></Profile><Profile Id=\"b\"><AllowedApps/></Profile></Profiles></AssignedAccessConfiguration>";
        assert!(edit(two, None, &s(&[r"C:\a.exe"]), &[]).unwrap_err().contains("多个"));
        assert_eq!(inspect(&edit(two, Some("B"), &s(&[r"C:\a.exe"]), &[]).unwrap()).unwrap()[1].apps.len(), 1);
        assert!(validate("<a/>").is_err());
        assert!(validate("<!DOCTYPE x><AssignedAccessConfiguration/>").is_err());
    }

    #[test]
    fn moves_the_launcher_and_keeps_its_auto_launch() {
        let new = r"C:\Program Files\PRiSM\Launcher\prism-launcher.exe";
        let out = relocate_launcher(XML, new).unwrap();
        assert_eq!(out, XML.replace(r"D:\PRiSM\prism-launcher.exe", new));
        assert!(relocate_launcher(&out, new).is_err());
    }

    #[test]
    fn generates_a_configuration_that_starts_the_launcher() {
        let launcher = r"C:\Program Files\PRiSM\Launcher\prism-launcher.exe";
        let xml = generate("{id}", Some("街机 1"), launcher, &s(&[r"D:\A&B\g.exe"])).unwrap();
        let profile = &inspect(&xml).unwrap()[0];
        assert_eq!(profile.apps.iter().map(|a| (a.path.as_str(), a.auto_launch)).collect::<Vec<_>>(), [(launcher, true), (r"D:\A&B\g.exe", false)]);
        assert!(xml.contains("<Account>街机 1</Account>"));
        assert!(generate("{id}", None, launcher, &[]).unwrap().contains("<AutoLogonAccount rs5:DisplayName=\"PRiSM\" />"));
        for bad in ["", "a\\b", "a<b"] {
            assert!(generate("{id}", Some(bad), launcher, &[]).is_err());
        }
    }

    #[test]
    fn compares_policy_without_formatting() {
        let compact: String = XML.lines().map(str::trim).collect::<Vec<_>>().join("\r\n");
        assert!(same_policy(XML, &compact));
        assert!(!same_policy(XML, &XML.replace("old.exe", "other.exe")));
        assert!(same_policy("", "  "));
        assert!(!same_policy(XML, ""));
    }

    #[test]
    fn expands_known_variables_only() {
        let root = std::env::var("PATH").unwrap();
        assert_eq!(expand_env("%PATH%\\a"), format!("{root}\\a"));
        assert_eq!(expand_env("%NOPE_XYZ%\\a 50%"), "%NOPE_XYZ%\\a 50%");
    }
}
