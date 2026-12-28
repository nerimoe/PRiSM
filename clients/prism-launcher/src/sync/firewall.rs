//! Whether Windows lets another machine reach this program. Asked before listening, because
//! listening without permission puts a Windows dialog over the game.
use windows::Win32::NetworkManagement::WindowsFirewall::{
    INetFwPolicy2, INetFwRule, NET_FW_ACTION_ALLOW, NET_FW_PROFILE_TYPE2, NET_FW_PROFILE2_ALL, NET_FW_RULE_DIR_IN,
    NetFwPolicy2, NetFwRule,
};
use windows::Win32::Foundation::{VARIANT_FALSE, VARIANT_TRUE};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize};
use windows::core::{BSTR, Result};

const RULE: &str = "PRiSM Launcher";
const TCP: i32 = 6;

/// Same rule as the installer adds (`prism-setup/install.rs`).
fn command(exe: &str) -> String {
    format!(r#"netsh advfirewall firewall add rule name="{RULE}" dir=in action=allow protocol=TCP remoteip=localsubnet program="{exe}""#)
}

struct Com;
impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

/// Whether the firewall is off or lets `exe` in, adding the rule when `add` is set.
fn check(exe: &str, add: bool) -> Result<bool> {
    unsafe {
        // Fails harmlessly on a thread that is already set up another way.
        let _com = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok().then_some(Com);
        let policy: INetFwPolicy2 = CoCreateInstance(&NetFwPolicy2, None, CLSCTX_INPROC_SERVER)?;
        let current = policy.CurrentProfileTypes()?;
        let mut on = false;
        for profile in [1, 2, 4].into_iter().filter(|p| current & p != 0) {
            on |= policy.get_FirewallEnabled(NET_FW_PROFILE_TYPE2(profile))? == VARIANT_TRUE;
        }
        if !on {
            return Ok(true);
        }
        let rules = policy.Rules()?;
        if let Ok(rule) = rules.Item(&BSTR::from(RULE)) {
            if rule.Enabled()? != VARIANT_FALSE
                && rule.Direction()? == NET_FW_RULE_DIR_IN
                && rule.Action()? == NET_FW_ACTION_ALLOW
                && rule.ApplicationName()?.to_string().eq_ignore_ascii_case(exe)
            {
                return Ok(true);
            }
        }
        if !add {
            return Ok(false);
        }
        // Works where the Launcher runs as administrator, is refused quietly everywhere else.
        let rule: INetFwRule = CoCreateInstance(&NetFwRule, None, CLSCTX_INPROC_SERVER)?;
        rule.SetName(&BSTR::from(RULE))?;
        rule.SetApplicationName(&BSTR::from(exe))?;
        rule.SetProtocol(TCP)?;
        rule.SetRemoteAddresses(&BSTR::from("LocalSubnet"))?;
        rule.SetDirection(NET_FW_RULE_DIR_IN)?;
        rule.SetAction(NET_FW_ACTION_ALLOW)?;
        rule.SetProfiles(NET_FW_PROFILE2_ALL.0)?;
        rule.SetEnabled(VARIANT_TRUE)?;
        Ok(rules.Add(&rule).is_ok())
    }
}

pub fn ensure_open() -> std::result::Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?.to_string_lossy().into_owned();
    match check(&exe, true) {
        Ok(true) => Ok(()),
        Ok(false) => Err(format!("Windows 防火墙还没有放行启动器。请在这台机台上以管理员身份执行一次：{}", command(&exe))),
        Err(e) => Err(format!("无法读取 Windows 防火墙设置: {e}")),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_firewall_can_be_asked() {
        // Read only: a test must not change the computer it runs on.
        super::check(r"C:\no\such\program.exe", false).unwrap();
    }
}
