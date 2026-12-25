//! Self-checking a program as the account that will run it.
//!
//! The Agent is LocalSystem, so it never starts a downloaded Launcher itself. Its own next
//! version it does, after checking the signature: a kiosk's allow list would stop that one
//! for the account signed in, and SYSTEM is who will run it.
use crate::admin::LAUNCHER_EXE;
use crate::sessions;
use crate::updater::{ProbeError, SelfCheckInfo, LAUNCHER_APP, is_policy_block, parse_self_check_output};
use std::fs::File;
use std::io::Read as _;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt as _;
use std::os::windows::io::{FromRawHandle as _, OwnedHandle};
use std::path::Path;
use windows::Win32::Foundation::{BOOL, CloseHandle, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_OBJECT_0};
use windows::Win32::Security::SECURITY_ATTRIBUTES;
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::RemoteDesktop::WTSQueryUserToken;
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CreateProcessAsUserW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetExitCodeProcess, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};
use windows::core::{PCWSTR, PWSTR};

const TIMEOUT_MS: u32 = 5_000;
const MAX_OUTPUT: u64 = 8 * 1024;

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { let _ = CloseHandle(self.0); }
    }
}

pub fn probe(exe: &Path) -> Result<SelfCheckInfo, ProbeError> {
    let session = sessions::session_id_for(LAUNCHER_EXE);
    let mut token = HANDLE::default();
    session
        .ok_or(())
        .and_then(|id| unsafe { WTSQueryUserToken(id, &mut token) }.map_err(drop))
        .map_err(|()| ProbeError::Failed("机台上没有登录的账号，无法检查 Launcher，请稍后重试".into()))?;
    let token = Owned(token);
    let output = self_check(exe, Some(token.0))?;
    parse_self_check_output(&output, LAUNCHER_APP).map_err(ProbeError::Failed)
}

pub const AGENT_APP: &str = "prism-agent";

/// For this program's own versions, whose origin has been established.
pub fn probe_agent(exe: &Path) -> Result<SelfCheckInfo, String> {
    self_check(exe, None)
        .and_then(|output| parse_self_check_output(&output, AGENT_APP).map_err(ProbeError::Failed))
        .map_err(ProbeError::into_message)
}

/// Run `exe --self-check` as `token`'s account (the caller's own without one) and return its output.
fn self_check(exe: &Path, token: Option<HANDLE>) -> Result<String, ProbeError> {
    let failed = |what: &str, e: windows::core::Error| ProbeError::Failed(format!("{what}: {e}"));
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: BOOL(1),
    };
    let (mut read, mut write) = (HANDLE::default(), HANDLE::default());
    unsafe { CreatePipe(&mut read, &mut write, Some(&sa), 0) }.map_err(|e| failed("创建自检管道失败", e))?;
    let reader = File::from(unsafe { OwnedHandle::from_raw_handle(read.0 as _) });
    let write = Owned(write);
    unsafe { SetHandleInformation(read, HANDLE_FLAG_INHERIT.0, Default::default()) }.map_err(|e| failed("设置自检管道失败", e))?;

    // Hand over this one pipe and nothing else the service happens to have open.
    let mut size = 0;
    unsafe { let _ = InitializeProcThreadAttributeList(LPPROC_THREAD_ATTRIBUTE_LIST::default(), 1, 0, &mut size); }
    let mut buffer = vec![0usize; size.div_ceil(size_of::<usize>())];
    let attributes = LPPROC_THREAD_ATTRIBUTE_LIST(buffer.as_mut_ptr() as _);
    let inherited = [write.0];
    unsafe {
        InitializeProcThreadAttributeList(attributes, 1, 0, &mut size).map_err(|e| failed("准备自检进程失败", e))?;
        if let Err(e) = UpdateProcThreadAttribute(
            attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            Some(inherited.as_ptr() as _), size_of::<HANDLE>(), None, None,
        ) {
            DeleteProcThreadAttributeList(attributes);
            return Err(failed("准备自检进程失败", e));
        }
    }

    let wide = |s: &std::ffi::OsStr| s.encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let app = wide(exe.as_os_str());
    let mut command = wide(format!("\"{}\" --self-check", exe.display()).as_ref());
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdOutput = write.0;
    startup.lpAttributeList = attributes;
    let mut process = PROCESS_INFORMATION::default();
    let created = unsafe {
        CreateProcessAsUserW(
            token.unwrap_or_default(), PCWSTR(app.as_ptr()), PWSTR(command.as_mut_ptr()), None, None, true,
            CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, None, PCWSTR::null(), &startup.StartupInfo, &mut process,
        )
    };
    unsafe { DeleteProcThreadAttributeList(attributes) };
    drop(write);
    created.map_err(|e| {
        let message = format!("无法启动自检: {e}");
        let code = std::io::Error::from_raw_os_error(e.code().0 & 0xffff);
        if is_policy_block(&code) { ProbeError::BlockedByPolicy(message) } else { ProbeError::Failed(message) }
    })?;
    let (process, _thread) = (Owned(process.hProcess), Owned(process.hThread));

    let output = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = reader.take(MAX_OUTPUT).read_to_end(&mut out);
        out
    });
    let exited = unsafe { WaitForSingleObject(process.0, TIMEOUT_MS) } == WAIT_OBJECT_0;
    let mut code = 1u32;
    unsafe {
        if exited {
            let _ = GetExitCodeProcess(process.0, &mut code);
        } else {
            let _ = TerminateProcess(process.0, 1);
        }
    }
    let output = output.join().unwrap_or_default();
    if !exited {
        return Err(ProbeError::Failed("自检超时".into()));
    }
    if code != 0 {
        return Err(ProbeError::Failed(format!("自检退出异常 ({code})")));
    }
    String::from_utf8(output).map_err(|_| ProbeError::Failed("自检输出编码无效".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn captures_output_and_exit_code_of_the_checked_program() {
        // `whoami --self-check` rejects its argument: started, but not a passing check.
        let refused = self_check(&crate::admin::system32("whoami.exe"), None);
        assert!(matches!(refused, Err(ProbeError::Failed(ref e)) if e.contains("退出异常")), "{refused:?}");
        let missing = self_check(Path::new(r"C:\no\such.exe"), None);
        assert!(matches!(missing, Err(ProbeError::Failed(ref e)) if e.contains("无法启动")), "{missing:?}");
        if let Some(launcher) = std::env::var_os("PRISM_TEST_LAUNCHER") {
            let info = parse_self_check_output(&self_check(Path::new(&launcher), None).unwrap(), LAUNCHER_APP).unwrap();
            assert_eq!(info.version.to_string(), env!("CARGO_PKG_VERSION"));
        }
    }
}
