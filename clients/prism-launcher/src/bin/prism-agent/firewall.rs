//! Windows asks over the game whether a program may be reached from the network, and a kiosk has
//! no mouse to answer with. The installer turns the question off; without an answer Windows
//! refuses, so every program the kiosk allows is let through here.
use crate::kiosk::run_script;
use crate::kiosk_xml::expand_env;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Mutex;

const GROUP: &str = "PRiSM Kiosk";

// Prints what differs, one change a line, and makes the changes unless only asked to look.
// Dismissing the question left rules that refuse, which win over ones that allow.
const SCRIPT: &str = r#"
try {
  $ErrorActionPreference = 'Stop'
  $apply = $__APPLY__
  $wanted = @([IO.File]::ReadAllLines('__FILE__', [Text.Encoding]::UTF8) | Where-Object { $_ })
  $have = @()
  foreach ($rule in @(Get-NetFirewallRule -Group '__GROUP__' -ErrorAction SilentlyContinue)) {
    $program = [string]($rule | Get-NetFirewallApplicationFilter).Program
    if ($wanted -contains $program) { $have += $program; continue }
    "remove $program"
    if ($apply) { $rule | Remove-NetFirewallRule }
  }
  foreach ($program in $wanted) {
    foreach ($rule in @(Get-NetFirewallApplicationFilter -Program $program -ErrorAction SilentlyContinue | Get-NetFirewallRule)) {
      if ($rule.Direction -eq 'Inbound' -and $rule.Action -eq 'Block' -and $rule.Enabled -eq 'True') {
        "unblock $program"
        if ($apply) { $rule | Disable-NetFirewallRule }
      }
    }
    if ($have -notcontains $program) {
      "allow $program"
      if ($apply) {
        $null = New-NetFirewallRule -DisplayName ('PRiSM Kiosk: ' + [IO.Path]::GetFileName($program)) -Group '__GROUP__' -Direction Inbound -Action Allow -Profile Any -Program $program
      }
    }
  }
  # Finding no rule would otherwise count as a failure of the whole script.
  exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
"#;

/// Programs worth letting through: not Windows' own, and not the Launcher, whose rule is narrower.
fn games(apps: &[String], windows: &str) -> BTreeSet<String> {
    apps.iter()
        .map(|app| expand_env(app).replace('/', "\\"))
        .filter(|app| {
            let lower = app.to_lowercase();
            lower.as_bytes().get(1..3) == Some(b":\\")
                && lower.ends_with(".exe")
                && !lower.contains(['\r', '\n'])
                && !lower.starts_with(&format!("{}\\", windows.trim_end_matches('\\').to_lowercase()))
                && !crate::kiosk_xml::is_launcher(app)
        })
        .collect()
}

fn run(apps: &[String], work_dir: &Path, apply: bool) -> Result<Vec<String>, String> {
    static TURN: Mutex<()> = Mutex::new(());
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let windows = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let list = games(apps, &windows).into_iter().collect::<Vec<_>>().join("\r\n");
    let file = work_dir.join("kiosk-firewall.txt");
    fs::write(&file, list).map_err(|e| format!("写入临时文件失败: {e}"))?;
    let script = SCRIPT
        .replace("__APPLY__", if apply { "true" } else { "false" })
        .replace("__GROUP__", GROUP)
        .replace("__FILE__", &file.to_string_lossy().replace('\'', "''"));
    let out = run_script(&script, work_dir, 120_000);
    let _ = fs::remove_file(&file);
    Ok(out?.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect())
}

/// Make the rules match the kiosk's programs. A failure only costs the game its network play.
pub fn allow(apps: &[String], work_dir: &Path) {
    match run(apps, work_dir, true) {
        Ok(changes) => changes.iter().for_each(|change| ::log::info!("防火墙: {change}")),
        Err(e) => ::log::warn!("放行 kiosk 程序失败: {e}"),
    }
}

/// Undo all of it when the service is removed.
pub fn reset(work_dir: &Path) {
    allow(&[], work_dir);
    if let Err(e) = crate::admin::set_firewall_questions(true) {
        println!("没能恢复 Windows 防火墙的询问弹窗: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_games_are_let_through() {
        let apps = [r"D:\Games\mai\Sinmai.exe", r"%SystemRoot%\System32\cmd.exe", r"c:\windows\explorer.exe",
            r"C:\Program Files\PRiSM\Launcher\prism-launcher.exe", "Microsoft.Calc_8wekyb3d8bbwe!App", r"D:\Games\run.bat"];
        let games = games(&apps.map(String::from), r"C:\Windows");
        assert_eq!(games.into_iter().collect::<Vec<_>>(), [r"D:\Games\mai\Sinmai.exe"]);
    }

    #[test]
    fn plans_the_rules_without_touching_the_computer() {
        let dir = std::env::temp_dir().join(format!("prism-fw-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let game = r"D:\No Such\音ゲー's\game.exe".to_string();
        assert_eq!(run(std::slice::from_ref(&game), &dir, false).unwrap(), [format!("allow {game}")]);
        assert!(run(&[], &dir, false).unwrap().is_empty());
        fs::remove_dir_all(dir).unwrap();
    }
}
