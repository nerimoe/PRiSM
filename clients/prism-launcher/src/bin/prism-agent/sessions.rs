//! Signed-in Windows sessions and whether a program runs in them.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::c_void;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::RemoteDesktop::{
    ProcessIdToSessionId, WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW, WTSEnumerateSessionsW,
    WTSFreeMemory, WTSGetActiveConsoleSessionId, WTSINFOW, WTSQuerySessionInformationW, WTSSessionInfo,
};
use windows::core::PWSTR;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UserSession {
    pub user: String,
    /// FILETIME of the sign-in; tells two sign-ins of one account apart.
    pub logon_time: i64,
}

fn wide(raw: &[u16]) -> String {
    let len = raw.iter().position(|c| *c == 0).unwrap_or(raw.len());
    String::from_utf16_lossy(&raw[..len])
}

fn sessions_running(exe: &str) -> HashSet<u32> {
    let mut out = HashSet::new();
    let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return out;
    };
    let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok();
    while more {
        if wide(&entry.szExeFile).eq_ignore_ascii_case(exe) {
            let mut session = 0;
            if unsafe { ProcessIdToSessionId(entry.th32ProcessID, &mut session) }.is_ok() {
                out.insert(session);
            }
        }
        more = unsafe { Process32NextW(snapshot, &mut entry) }.is_ok();
    }
    unsafe { let _ = CloseHandle(snapshot); }
    out
}

/// The session `exe` runs in, else the one at the physical screen.
pub fn session_id_for(exe: &str) -> Option<u32> {
    sessions_running(exe).into_iter().min().or_else(|| {
        let id = unsafe { WTSGetActiveConsoleSessionId() };
        (id != u32::MAX).then_some(id)
    })
}

/// Every signed-in session, and whether `exe` runs in it.
pub fn user_sessions(exe: &str) -> Vec<(UserSession, bool)> {
    let running = sessions_running(exe);
    let mut list: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
    let mut count = 0u32;
    if unsafe { WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut list, &mut count) }.is_err() || list.is_null() {
        return Vec::new();
    }
    let ids: Vec<u32> = unsafe { std::slice::from_raw_parts(list, count as usize) }.iter().map(|s| s.SessionId).collect();
    unsafe { WTSFreeMemory(list as *mut c_void) };

    ids.into_iter()
        .filter_map(|id| {
            let mut buffer = PWSTR::null();
            let mut bytes = 0u32;
            unsafe { WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, WTSSessionInfo, &mut buffer, &mut bytes) }.ok()?;
            let info = (!buffer.is_null() && bytes as usize >= size_of::<WTSINFOW>())
                .then(|| unsafe { std::ptr::read_unaligned(buffer.0 as *const WTSINFOW) });
            unsafe { WTSFreeMemory(buffer.0 as *mut c_void) };
            let info = info?;
            let user = wide(&info.UserName);
            (!user.is_empty()).then(|| (UserSession { user, logon_time: info.LogonTime }, running.contains(&id)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_this_process_in_a_signed_in_session() {
        let exe = std::env::current_exe().unwrap().file_name().unwrap().to_string_lossy().into_owned();
        let running = sessions_running(&exe);
        assert_eq!(running.len(), 1);
        for (session, _) in user_sessions(&exe) {
            assert!(!session.user.is_empty());
            assert!(session.logon_time > 0);
        }
        assert!(!user_sessions("no-such-program.exe").iter().any(|(_, up)| *up));
    }
}
