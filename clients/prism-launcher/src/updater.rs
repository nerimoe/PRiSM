//! Background and manual updates replace the on-disk executable; the running process is never restarted.
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use url::Url;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::host_ops::{EffectiveRoots, validate_existing_path};
use crate::http_download::{self, DownloadError, DownloadOptions};
use crate::protocol::{HostAction, UpdateSource};

const DEFAULT_GITHUB_MANIFEST_URL: &str =
    "https://github.com/nerimoe/PRiSM/releases/download/launcher-updates/launcher-update.json";
const MAX_DOWNLOAD: usize = 64 * 1024 * 1024;
const MAX_MANIFEST: usize = 32 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const CHUNK_READ_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_RETRIES: usize = 3;
const MAX_MANIFEST_ATTEMPTS: usize = 4;
const MAX_BINARY_ATTEMPTS: usize = 8;
const SELF_CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SELF_CHECK_OUTPUT: usize = 8 * 1024;
const BUILTIN_UPDATE_PUBLIC_KEY: Option<&str> = option_env!("PRISM_LAUNCHER_UPDATE_PUBKEY");

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// On a kiosk machine the Launcher cannot write its own directory; commands reach it only while the Agent is offline.
const NOT_STARTED: &str = "此机台的 Launcher 由后台服务更新，服务当前离线";

static UPDATE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
static UPDATER: OnceLock<Arc<Mutex<Updater>>> = OnceLock::new();
static REMOTE_SOURCE_OVERRIDE: OnceLock<StdMutex<Option<UpdateSource>>> = OnceLock::new();

type Probe = Arc<dyn Fn(&Path) -> Result<SelfCheckInfo, ProbeError> + Send + Sync>;

/// Another program's executable to keep up to date, and how to self-check it.
/// Without one, the updater looks after the running Launcher itself.
pub struct Managed {
    pub exe: PathBuf,
    pub probe: Probe,
}

pub struct StartConfig {
    pub managed: Option<Managed>,
    pub endpoint: String,
    pub token: String,
    pub local_update_url: Option<String>,
    pub local_public_key: Option<String>,
    pub auto_update: bool,
}

pub struct ApplyRequest {
    pub path: Option<String>,
    pub url: Option<String>,
    pub sha256: Option<String>,
    pub signature: Option<String>,
    pub force: bool,
}

#[derive(Debug, Deserialize)]
struct Manifest {
    version: String,
    url: String,
    sha256: String,
    target: String,
    #[serde(default)]
    signature: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawSelfCheckInfo {
    app: String,
    version: String,
    target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelfCheckInfo {
    pub version: semver::Version,
    pub target: String,
}

struct Updater {
    exe: PathBuf,
    platform_origin: Option<Url>,
    node_token: String,
    local_update_url: Option<String>,
    remote_source: Option<UpdateSource>,
    public_key: Option<[u8; 32]>,
    pending: Option<String>,
    /// Set when the executable belongs to another process.
    managed: Option<Probe>,
}

pub fn current_target() -> String {
    format!("{}-pc-windows-msvc", std::env::consts::ARCH)
}

pub const LAUNCHER_APP: &str = "prism-launcher";

pub fn self_check_json(app: &str) -> String {
    json!({
        "app": app,
        "version": env!("CARGO_PKG_VERSION"),
        "target": current_target(),
    })
    .to_string()
}

pub fn parse_public_key(raw: &str) -> Result<[u8; 32], String> {
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("更新公钥必须是 64 位十六进制 Ed25619 公钥".to_string());
    }
    let decoded = hex::decode(trimmed).map_err(|e| format!("解析更新公钥失败: {e}"))?;
    let key: [u8; 32] = decoded
        .try_into()
        .map_err(|_| "更新公钥长度无效".to_string())?;
    VerifyingKey::from_bytes(&key).map_err(|e| format!("更新公钥无效: {e}"))?;
    Ok(key)
}

pub fn resolve_public_key(local_key: Option<&str>) -> Option<[u8; 32]> {
    if let Some(raw) = local_key.map(str::trim).filter(|s| !s.is_empty()) {
        match parse_public_key(raw) {
            Ok(key) => return Some(key),
            Err(e) => log::warn!("忽略无效的本地 update_public_key: {e}"),
        }
    }
    if let Some(raw) = BUILTIN_UPDATE_PUBLIC_KEY.map(str::trim).filter(|s| !s.is_empty()) {
        match parse_public_key(raw) {
            Ok(key) => return Some(key),
            Err(e) => log::warn!("内置更新公钥无效: {e}"),
        }
    }
    None
}

pub fn platform_origin_from_endpoint(endpoint: &str) -> Option<Url> {
    let mut url = Url::parse(endpoint.trim()).ok()?;
    let http_scheme = match url.scheme() {
        "wss" | "https" => "https",
        "ws" | "http" => {
            let host = url.host_str().unwrap_or("");
            if is_loopback_host(host) { "http" } else { return None }
        }
        _ => return None,
    };
    url.set_scheme(http_scheme).ok()?;
    url.set_path("");
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

pub fn validate_remote_url(raw: &str) -> Result<(Url, bool), String> {
    let url = Url::parse(raw.trim()).map_err(|e| format!("更新地址无效: {e}"))?;
    match url.scheme() {
        "https" if url.host_str().is_some() => Ok((url, true)),
        "http" => {
            let host = url.host_str().unwrap_or("");
            if is_loopback_host(host) {
                Ok((url, false))
            } else {
                Err("更新仅支持 HTTPS 地址".to_string())
            }
        }
        _ => Err("更新仅支持 HTTPS 地址".to_string()),
    }
}

pub fn apply_mirror_prefix(github_url: &str, prefix: &str) -> Result<String, String> {
    let trimmed = prefix.trim();
    let (parsed, _) = validate_remote_url(trimmed)?;
    if parsed.scheme() != "https" {
        return Err("镜像前缀仅支持 HTTPS 地址".to_string());
    }
    let is_github_asset = github_url.starts_with("https://github.com/")
        || github_url.starts_with("https://objects.githubusercontent.com/")
        || github_url.starts_with("https://release-assets.githubusercontent.com/");
    if !is_github_asset || github_url.starts_with(trimmed) {
        return Ok(github_url.to_string());
    }
    let sep = if trimmed.ends_with('/') || trimmed.ends_with('?') || trimmed.ends_with('=') {
        ""
    } else {
        "/"
    };
    Ok(format!("{trimmed}{sep}{github_url}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ResolvedSource {
    Platform(Url),
    Github,
    Mirror { prefix: String },
    Custom { manifest_url: String },
}

fn resolve_manifest_target(
    local_update_url: Option<&str>,
    remote_source: Option<&UpdateSource>,
    platform_origin: Option<&Url>,
) -> Result<(String, ResolvedSource), String> {
    if let Some(local) = local_update_url.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok((
            local.to_string(),
            ResolvedSource::Custom {
                manifest_url: local.to_string(),
            },
        ));
    }
    match remote_source.unwrap_or(&UpdateSource::Platform) {
        UpdateSource::Platform => {
            if let Some(origin) = platform_origin {
                let mut url = origin.clone();
                url.set_path("/node/launcher/update.json");
                Ok((url.to_string(), ResolvedSource::Platform(origin.clone())))
            } else {
                Ok((DEFAULT_GITHUB_MANIFEST_URL.to_string(), ResolvedSource::Github))
            }
        }
        UpdateSource::Github => Ok((DEFAULT_GITHUB_MANIFEST_URL.to_string(), ResolvedSource::Github)),
        UpdateSource::Mirror { prefix } => {
            let url = apply_mirror_prefix(DEFAULT_GITHUB_MANIFEST_URL, prefix)?;
            Ok((
                url,
                ResolvedSource::Mirror {
                    prefix: prefix.trim().to_string(),
                },
            ))
        }
        UpdateSource::Custom { manifest_url } => {
            let trimmed = manifest_url.trim().to_string();
            Ok((
                trimmed.clone(),
                ResolvedSource::Custom {
                    manifest_url: trimmed,
                },
            ))
        }
    }
}

fn resolve_binary_url(manifest_url: &str, binary_raw: &str, mode: &ResolvedSource) -> Result<String, String> {
    let trimmed = binary_raw.trim();
    if trimmed.is_empty() {
        return Err("更新清单缺少下载地址".to_string());
    }
    match mode {
        ResolvedSource::Mirror { prefix } => {
            if Url::parse(trimmed).is_ok() {
                apply_mirror_prefix(trimmed, prefix)
            } else {
                let base = Url::parse(manifest_url).map_err(|e| format!("更新地址无效: {e}"))?;
                base.join(trimmed)
                    .map(|u| u.to_string())
                    .map_err(|e| format!("解析更新地址失败: {e}"))
            }
        }
        ResolvedSource::Custom { .. } => {
            if Url::parse(trimmed).is_ok() {
                Ok(trimmed.to_string())
            } else {
                let base = Url::parse(manifest_url).map_err(|e| format!("更新清单地址无效: {e}"))?;
                base.join(trimmed)
                    .map(|u| u.to_string())
                    .map_err(|e| format!("解析更新下载地址失败: {e}"))
            }
        }
        ResolvedSource::Platform(_) | ResolvedSource::Github => {
            if Url::parse(trimmed).is_ok() {
                Ok(trimmed.to_string())
            } else {
                let base = Url::parse(manifest_url).map_err(|e| format!("更新地址无效: {e}"))?;
                base.join(trimmed)
                    .map(|u| u.to_string())
                    .map_err(|e| format!("解析更新地址失败: {e}"))
            }
        }
    }
}

fn stored_remote_source() -> &'static StdMutex<Option<UpdateSource>> {
    REMOTE_SOURCE_OVERRIDE.get_or_init(|| StdMutex::new(None))
}

pub fn set_remote_source(source: Option<UpdateSource>) {
    if let Ok(mut guard) = stored_remote_source().lock() {
        *guard = source.clone();
    }
    if let Some(updater) = UPDATER.get() {
        if let Ok(mut state) = updater.try_lock() {
            state.remote_source = source;
        } else if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let updater = updater.clone();
            handle.spawn(async move {
                let mut state = updater.lock().await;
                if let Ok(guard) = stored_remote_source().lock() {
                    state.remote_source = guard.clone();
                } else {
                    state.remote_source = source;
                }
            });
        } else {
            let mut state = updater.blocking_lock();
            state.remote_source = source;
        }
    }
}

fn cleanup_old_backups(exe: &Path) {
    let _ = fs::remove_file(exe.with_extension("exe.old"));
    let Some(parent) = exe.parent() else { return };
    let Some(stem) = exe.file_stem().and_then(|s| s.to_str()) else { return };
    let prefix = format!("{stem}.exe.old.");
    let Ok(entries) = fs::read_dir(parent) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy().starts_with(&prefix) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub fn start(cfg: StartConfig) {
    let (exe, managed) = match cfg.managed {
        Some(m) => (m.exe, Some(m.probe)),
        None => match std::env::current_exe() {
            Ok(exe) => (exe, None),
            Err(_) => return,
        },
    };
    // A previous process may still hold the backup open briefly after handoff. Failure is harmless.
    cleanup_old_backups(&exe);
    let delayed_exe = exe.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        cleanup_old_backups(&delayed_exe);
    });

    let initial_remote_source = stored_remote_source()
        .lock()
        .ok()
        .and_then(|g| g.clone());

    let updater = Updater {
        exe,
        platform_origin: platform_origin_from_endpoint(&cfg.endpoint),
        node_token: cfg.token,
        local_update_url: cfg
            .local_update_url
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        remote_source: initial_remote_source,
        public_key: resolve_public_key(cfg.local_public_key.as_deref()),
        pending: None,
        managed,
    };

    let _ = UPDATER.set(Arc::new(Mutex::new(updater)));
    if cfg.auto_update {
        tokio::spawn(async {
            loop {
                if let Err(e) = check().await {
                    log::warn!("更新检查失败: {e}");
                }
                tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
            }
        });
    }
}

fn next_task_id() -> String {
    format!(
        "update-{}",
        UPDATE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

pub async fn check() -> Result<Value, String> {
    let updater = UPDATER.get().ok_or(NOT_STARTED)?;
    let Ok(mut state) = updater.try_lock() else {
        return Ok(json!({"status":"checking"}));
    };
    // The running process still reports the old version; a managed executable is asked again each time.
    if let (Some(version), None) = (&state.pending, &state.managed) {
        return Ok(json!({"status":"pending", "version":version}));
    }
    let task_id = next_task_id();
    crate::tasks::record(
        "update",
        json!({"taskId":task_id, "title":"Launcher", "status":"checking"}),
    );
    let result = state.download(&task_id).await.map_err(|e| e.to_string());
    let snapshot = match &result {
        Ok(value) => json!({
            "taskId": task_id,
            "title": "Launcher",
            "status": value["status"],
            "version": value["version"]
        }),
        Err(e) => json!({"taskId":task_id, "title":"Launcher", "status":"failed", "error":e}),
    };
    crate::tasks::record("update", snapshot);
    crate::tasks::remember(&json!({"taskId":task_id}), HostAction::UpdateCheck);
    result
}

pub async fn apply(
    req: ApplyRequest,
    local_roots: Vec<String>,
    remote_roots: Vec<String>,
) -> Result<Value, String> {
    let updater = UPDATER.get().ok_or(NOT_STARTED)?;
    let Ok(mut state) = updater.try_lock() else {
        return Err("已有更新任务正在进行中，请稍后再试".to_string());
    };
    let task_id = next_task_id();
    let retry_action = HostAction::UpdateApply {
        path: req.path.clone(),
        url: req.url.clone(),
        sha256: req.sha256.clone(),
        signature: req.signature.clone(),
        force: req.force,
    };
    crate::tasks::record(
        "update",
        json!({"taskId":task_id, "title":"Launcher 手动更新", "status":"checking"}),
    );
    crate::tasks::remember(&json!({"taskId":task_id}), retry_action);
    let result = state
        .apply_manual(&task_id, &req, &local_roots, &remote_roots)
        .await
        .map_err(|e| e.to_string());
    let snapshot = match &result {
        Ok(value) => json!({
            "taskId": task_id,
            "title": "Launcher 手动更新",
            "status": value["status"],
            "version": value["version"]
        }),
        Err(e) => json!({"taskId":task_id, "title":"Launcher 手动更新", "status":"failed", "error":e}),
    };
    crate::tasks::record("update", snapshot);
    result
}

impl Updater {
    fn probe(&self, path: &Path) -> Result<SelfCheckInfo, ProbeError> {
        match &self.managed {
            Some(probe) => probe(path),
            None => probe_candidate_at(path),
        }
    }

    fn installed_version(&self) -> Result<semver::Version, String> {
        match &self.managed {
            Some(probe) => probe(&self.exe).map(|info| info.version).map_err(ProbeError::into_message),
            None => semver::Version::parse(env!("CARGO_PKG_VERSION")).map_err(|e| format!("解析当前版本失败: {e}")),
        }
    }

    fn token_for_url(&self, url: &Url) -> Option<&str> {
        if self.node_token.trim().is_empty() {
            return None;
        }
        let origin = self.platform_origin.as_ref()?;
        if same_origin(url, origin) {
            Some(self.node_token.as_str())
        } else {
            None
        }
    }

    async fn download(&mut self, task_id: &str) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        let (manifest_url_raw, source_mode) = resolve_manifest_target(
            self.local_update_url.as_deref(),
            self.remote_source.as_ref(),
            self.platform_origin.as_ref(),
        )?;
        let (manifest_url, manifest_https_only) = validate_remote_url(&manifest_url_raw)?;
        let manifest_client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .https_only(manifest_https_only)
            .build()?;
        let manifest_token = self.token_for_url(&manifest_url);
        let raw = download_update_bytes(
            &manifest_client,
            manifest_url.as_str(),
            manifest_token,
            MAX_MANIFEST,
            None,
            false,
            MAX_MANIFEST_ATTEMPTS,
        )
        .await?;
        let manifest: Manifest = serde_json::from_slice(&raw)?;
        let remote = semver::Version::parse(manifest.version.trim_start_matches('v'))?;
        let current = self.installed_version()?;
        if remote <= current || !remote.pre.is_empty() {
            return Ok(json!({"status":"current"}));
        }
        if manifest.target != current_target() {
            return Err("更新架构不匹配".into());
        }
        let expected_sha = manifest.sha256.trim().to_ascii_lowercase();
        if expected_sha.len() != 64 || !expected_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("更新清单 SHA-256 格式无效".into());
        }
        if let Some(pk) = &self.public_key {
            let sig = manifest
                .signature
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("更新清单缺少数字签名")?;
            verify_signature(pk, &remote.to_string(), &manifest.target, &expected_sha, sig)?;
        }

        let bin_url_raw = resolve_binary_url(manifest_url.as_str(), &manifest.url, &source_mode)?;
        let (bin_url, bin_https_only) = validate_remote_url(&bin_url_raw)?;
        let bin_client = if bin_https_only == manifest_https_only {
            manifest_client
        } else {
            reqwest::Client::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .https_only(bin_https_only)
                .build()?
        };
        let bin_token = self.token_for_url(&bin_url);
        let bytes = download_update_bytes(
            &bin_client,
            bin_url.as_str(),
            bin_token,
            MAX_DOWNLOAD,
            Some((task_id, "Launcher")),
            true,
            MAX_BINARY_ATTEMPTS,
        )
        .await?;
        verify(&bytes, &expected_sha)?;
        verify_pe_arch(&bytes)?;

        let staged = write_staged(&self.exe, &bytes)?;
        let installed = install_verified_with(&self.exe, &staged, &|path| self.probe(path), |info| {
            if info.version != remote {
                return Err(format!(
                    "更新文件实际版本 v{} 与清单声明 v{} 不一致",
                    info.version, remote
                ));
            }
            if info.target != manifest.target {
                return Err(format!(
                    "更新文件架构 {} 与清单声明 {} 不一致",
                    info.target, manifest.target
                ));
            }
            Ok(())
        });
        if let Err(e) = installed {
            let _ = fs::remove_file(&staged);
            return Err(e.into_message().into());
        }
        self.pending = Some(remote.to_string());
        log::info!("新版 {} 已下载，下次启动生效", remote);
        Ok(json!({"status":"pending", "version":remote.to_string()}))
    }

    async fn apply_manual(
        &mut self,
        task_id: &str,
        req: &ApplyRequest,
        local_roots: &[String],
        remote_roots: &[String],
    ) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        let bytes = if let Some(raw_path) = &req.path {
            let roots = EffectiveRoots::resolve(local_roots, remote_roots);
            let canonical = validate_existing_path(raw_path, &roots, false)?;
            let meta = fs::metadata(&canonical).map_err(|e| format!("读取更新文件信息失败: {e}"))?;
            if meta.len() == 0 {
                return Err("更新文件为空".into());
            }
            if meta.len() > MAX_DOWNLOAD as u64 {
                return Err("更新文件过大".into());
            }
            fs::read(&canonical).map_err(|e| format!("读取更新文件失败: {e}"))?
        } else if let Some(raw_url) = &req.url {
            let (url, https_only) = validate_remote_url(raw_url)?;
            let client = reqwest::Client::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .https_only(https_only)
                .build()?;
            let token = self.token_for_url(&url);
            crate::tasks::record(
                "update",
                json!({"taskId":task_id, "title":"Launcher 手动更新", "status":"downloading"}),
            );
            download_update_bytes(
                &client,
                url.as_str(),
                token,
                MAX_DOWNLOAD,
                Some((task_id, "Launcher 手动更新")),
                req.sha256.is_some(),
                MAX_BINARY_ATTEMPTS,
            )
            .await?
        } else {
            return Err("请提供本地路径或 HTTPS 下载链接".into());
        };

        if bytes.is_empty() {
            return Err("更新文件为空".into());
        }
        if bytes.len() > MAX_DOWNLOAD {
            return Err("更新文件过大".into());
        }

        let actual_sha = hex::encode(Sha256::digest(&bytes));
        if let Some(expected_sha) = req.sha256.as_deref() {
            verify(&bytes, expected_sha)?;
        }
        verify_pe_arch(&bytes)?;

        // A forced install must also work when the installed Launcher is too broken to answer.
        let current = if req.force { None } else { Some(self.installed_version()?) };
        let staged = write_staged(&self.exe, &bytes)?;
        let result = install_verified_with(&self.exe, &staged, &|path| self.probe(path), |info| {
            if let Some(current) = current.as_ref().filter(|current| info.version <= **current) {
                return Err(format!(
                    "目标版本 v{} 不高于当前版本 v{}（如需覆盖或降级请启用强制安装）",
                    info.version, current
                ));
            }
            if let Some(sig) = req.signature.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let pk = self
                    .public_key
                    .as_ref()
                    .ok_or_else(|| "未配置更新验签公钥，无法校验签名".to_string())?;
                verify_signature(pk, &info.version.to_string(), &info.target, &actual_sha, sig)?;
            }
            Ok(())
        });

        let info = match result {
            Ok(info) => info,
            Err(e) => {
                let _ = fs::remove_file(&staged);
                return Err(e.into_message().into());
            }
        };

        self.pending = Some(info.version.to_string());
        log::info!("手动更新版本 {} 已校验并写入，下次启动生效", info.version);
        Ok(json!({"status":"pending", "version":info.version.to_string()}))
    }
}

fn write_staged(exe: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    let temp = exe.with_extension("exe.tmp");
    fs::write(&temp, bytes).map_err(|e| format!("写入更新临时文件失败: {e}"))?;
    Ok(temp)
}

/// Why a candidate could not be self-checked.
#[derive(Debug)]
pub enum ProbeError {
    /// Windows refused to start it from this path (AppLocker / SRP / WDAC, e.g. kiosk machines).
    BlockedByPolicy(String),
    Failed(String),
}

impl ProbeError {
    pub fn into_message(self) -> String {
        match self {
            Self::BlockedByPolicy(msg) | Self::Failed(msg) => msg,
        }
    }
}

#[derive(Debug)]
enum InstallError {
    /// The candidate is not acceptable. The old executable is in place and the candidate is back at its staged path.
    Rejected(String),
    /// Swapping files on disk failed; the candidate itself was not judged bad.
    Io(String),
}

impl InstallError {
    fn into_message(self) -> String {
        match self {
            Self::Rejected(msg) | Self::Io(msg) => msg,
        }
    }
}

/// Self-check the candidate at `staged`, run `check` on what it reports, then make it `exe`.
///
/// Kiosk policies commonly allow only the Launcher's own path, so the candidate cannot be
/// started from its staged name. In that case it is swapped into `exe` first and probed
/// there; anything short of a passing self-check and `check` swaps the old executable back.
fn install_verified(
    exe: &Path,
    staged: &Path,
    check: impl Fn(&SelfCheckInfo) -> Result<(), String>,
) -> Result<SelfCheckInfo, InstallError> {
    install_verified_with(exe, staged, &probe_candidate_at, check)
}

fn install_verified_with(
    exe: &Path,
    staged: &Path,
    probe: &dyn Fn(&Path) -> Result<SelfCheckInfo, ProbeError>,
    check: impl Fn(&SelfCheckInfo) -> Result<(), String>,
) -> Result<SelfCheckInfo, InstallError> {
    let blocked = match probe(staged) {
        Ok(info) => {
            check(&info).map_err(InstallError::Rejected)?;
            replace_from_staged(exe, staged).map_err(|e| InstallError::Io(e.to_string()))?;
            return Ok(info);
        }
        Err(ProbeError::Failed(e)) => return Err(InstallError::Rejected(e)),
        Err(ProbeError::BlockedByPolicy(e)) => e,
    };

    log::warn!("{blocked}；改为换入正式路径后自检，未通过则回滚");
    let swap = swap_in(exe, staged).map_err(|e| InstallError::Io(e.to_string()))?;
    let verdict = match probe(exe) {
        Ok(info) => check(&info).map(|()| info),
        Err(ProbeError::BlockedByPolicy(e)) => Err(format!(
            "新版在正式路径同样被系统策略拦截，已回滚（策略按文件哈希或发布者放行时，需先将新版加入白名单）: {e}"
        )),
        Err(ProbeError::Failed(e)) => Err(e),
    };
    match verdict {
        Ok(info) => {
            swap.commit();
            Ok(info)
        }
        Err(reason) => match swap.rollback(exe, staged) {
            Ok(()) => Err(InstallError::Rejected(reason)),
            Err(e) => {
                log::error!("新版自检未通过且回滚失败: {e}");
                Err(InstallError::Io(format!("{reason}; 回滚失败: {e}")))
            }
        },
    }
}

fn map_update_download_error(err: DownloadError) -> String {
    match err {
        DownloadError::TooLarge { .. } => "更新文件过大".to_string(),
        DownloadError::HttpStatus(code) => format!("更新服务器返回 HTTP {code}"),
        other => other.to_string(),
    }
}

async fn download_update_bytes(
    client: &reqwest::Client,
    url: &str,
    auth_token: Option<&str>,
    max_bytes: usize,
    task_info: Option<(&str, &str)>,
    checksummed: bool,
    max_total_attempts: usize,
) -> Result<Vec<u8>, String> {
    let started = Instant::now();
    let opts = DownloadOptions {
        bearer_token: auth_token,
        user_agent: None,
        max_bytes: Some(max_bytes as u64),
        checksummed,
        chunk_timeout: CHUNK_READ_TIMEOUT,
        max_consecutive_retries: MAX_RETRIES,
        max_total_attempts,
        backoff_base: Duration::from_secs(1),
        cancel: None,
    };
    http_download::download_to_vec(client, url, &opts, |progress| {
        if let Some((task_id, title)) = task_info {
            if progress.bytes_per_sec.is_some()
                || progress.total_bytes == Some(progress.downloaded_bytes)
            {
                let bytes_per_sec = progress.bytes_per_sec.unwrap_or_else(|| {
                    (progress.downloaded_bytes as f64
                        / started.elapsed().as_secs_f64().max(0.001)) as u64
                });
                crate::tasks::record(
                    "update",
                    json!({
                        "taskId": task_id,
                        "title": title,
                        "status": "downloading",
                        "downloadedBytes": progress.downloaded_bytes,
                        "totalBytes": progress.total_bytes,
                        "bytesPerSec": bytes_per_sec,
                    }),
                );
            }
        }
    })
    .await
    .map_err(map_update_download_error)
}

fn verify(bytes: &[u8], expected: &str) -> Result<(), String> {
    if expected.len() != 64
        || !expected.bytes().all(|b| b.is_ascii_hexdigit())
        || hex::encode(Sha256::digest(bytes)) != expected.to_ascii_lowercase()
    {
        return Err("更新校验失败".into());
    }
    if !bytes.starts_with(b"MZ") {
        return Err("更新不是 Windows 可执行文件".into());
    }
    Ok(())
}

pub fn verify_pe_arch(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 64 || &bytes[0..2] != b"MZ" {
        return Err("更新不是有效的 Windows 可执行文件".into());
    }
    let e_lfanew = u32::from_le_bytes(bytes[60..64].try_into().unwrap()) as usize;
    if e_lfanew < 64 || e_lfanew.checked_add(6).is_none_or(|end| end > bytes.len()) {
        return Err("更新可执行文件头已损坏".into());
    }
    if &bytes[e_lfanew..e_lfanew + 4] != b"PE\0\0" {
        return Err("更新不是有效的 PE 可执行文件".into());
    }
    let machine = u16::from_le_bytes(bytes[e_lfanew + 4..e_lfanew + 6].try_into().unwrap());
    let expected_machine: u16 = match std::env::consts::ARCH {
        "x86_64" => 0x8664,
        "aarch64" => 0xAA64,
        "x86" => 0x014C,
        _ => return Err("当前运行架构不支持更新校验".into()),
    };
    if machine != expected_machine {
        return Err("更新架构与当前系统不匹配".into());
    }
    Ok(())
}

/// A newer version of the background service, its signature checked against the key built into this one.
#[allow(dead_code)] // For the Agent.
pub struct AgentRelease {
    pub version: semver::Version,
    pub bytes: Vec<u8>,
}

/// Where the background service asks for its own updates.
#[allow(dead_code)] // For the Agent.
pub struct AgentSource {
    pub endpoint: String,
    pub token: String,
    pub local_update_url: Option<String>,
}

/// The key the background service accepts updates of itself from: only the one compiled in.
#[allow(dead_code)] // For the Agent.
pub fn builtin_public_key() -> Option<[u8; 32]> {
    parse_public_key(BUILTIN_UPDATE_PUBLIC_KEY?).ok()
}

/// The service's manifest lies beside the Launcher's, whatever the source.
#[allow(dead_code)] // For the Agent.
fn agent_manifest_url(launcher_manifest: &str, mode: &ResolvedSource) -> Result<String, String> {
    if let ResolvedSource::Platform(origin) = mode {
        let mut url = origin.clone();
        url.set_path("/node/launcher/agent.json");
        return Ok(url.to_string());
    }
    if let Some(base) = launcher_manifest.strip_suffix("launcher-update.json") {
        return Ok(format!("{base}agent-update.json"));
    }
    Url::parse(launcher_manifest)
        .and_then(|url| url.join("agent-update.json"))
        .map(|url| url.to_string())
        .map_err(|e| format!("更新地址无效: {e}"))
}

/// Download the background service's own update, if there is one newer than `current`.
/// It runs as SYSTEM, so nothing unsigned is accepted, whatever the source.
#[allow(dead_code)] // For the Agent.
pub async fn fetch_agent(
    source: &AgentSource,
    key: &[u8; 32],
    current: &semver::Version,
    wanted: impl FnOnce(&semver::Version) -> Result<(), String>,
) -> Result<Option<AgentRelease>, String> {
    let origin = platform_origin_from_endpoint(&source.endpoint);
    let remote_source = stored_remote_source().lock().ok().and_then(|g| g.clone());
    let (launcher_manifest, mode) =
        resolve_manifest_target(source.local_update_url.as_deref(), remote_source.as_ref(), origin.as_ref())?;
    let get = |raw: String, max: usize, checksummed: bool, attempts: usize| {
        let origin = origin.clone();
        async move {
            let (url, https_only) = validate_remote_url(&raw)?;
            let client = reqwest::Client::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .https_only(https_only)
                .build()
                .map_err(|e| e.to_string())?;
            let token = origin.filter(|origin| same_origin(&url, origin)).map(|_| source.token.as_str());
            download_update_bytes(&client, url.as_str(), token, max, None, checksummed, attempts).await
        }
    };

    let manifest_url = agent_manifest_url(&launcher_manifest, &mode)?;
    let raw = get(manifest_url.clone(), MAX_MANIFEST, false, MAX_MANIFEST_ATTEMPTS).await?;
    let manifest: Manifest = serde_json::from_slice(&raw).map_err(|e| format!("更新清单无效: {e}"))?;
    let version = semver::Version::parse(manifest.version.trim_start_matches('v')).map_err(|e| format!("更新版本号无效: {e}"))?;
    if version <= *current || !version.pre.is_empty() {
        return Ok(None);
    }
    if manifest.target != current_target() {
        return Err("更新架构不匹配".into());
    }
    let sha = manifest.sha256.trim().to_ascii_lowercase();
    let signature = manifest.signature.as_deref().map(str::trim).filter(|s| !s.is_empty()).ok_or("更新清单缺少数字签名")?;
    verify_payload(key, &agent_sign_payload(&version.to_string(), &manifest.target, &sha), signature)?;
    wanted(&version)?;

    let bytes = get(resolve_binary_url(&manifest_url, &manifest.url, &mode)?, MAX_DOWNLOAD, true, MAX_BINARY_ATTEMPTS).await?;
    verify(&bytes, &sha)?;
    verify_pe_arch(&bytes)?;
    Ok(Some(AgentRelease { version, bytes }))
}

/// Keeps the Launcher's files from being swapped while this process is about to be stopped.
#[allow(dead_code)] // For the Agent.
pub async fn hold() -> Option<tokio::sync::OwnedMutexGuard<impl Sized>> {
    match UPDATER.get() {
        Some(updater) => Some(updater.clone().lock_owned().await),
        None => None,
    }
}

/// Signed apart from the Launcher's, so that one program can never be passed off as the other.
#[allow(dead_code)] // For the Agent.
fn agent_sign_payload(version: &str, target: &str, sha256_lower: &str) -> String {
    format!("prism-agent-update-v1\n{version}\n{target}\n{sha256_lower}")
}

pub fn canonical_sign_payload(version: &str, target: &str, sha256_lower: &str) -> String {
    format!("prism-launcher-update-v1\n{version}\n{target}\n{sha256_lower}")
}

fn decode_signature_bytes(raw: &str) -> Result<[u8; 64], String> {
    let trimmed = raw.trim();
    let vec = if trimmed.len() == 128 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        hex::decode(trimmed).map_err(|_| "更新签名十六进制格式无效".to_string())?
    } else {
        BASE64
            .decode(trimmed)
            .map_err(|_| "更新签名编码格式无效".to_string())?
    };
    vec.try_into().map_err(|_| "更新签名长度无效".to_string())
}

pub fn verify_signature(
    pubkey: &[u8; 32],
    version: &str,
    target: &str,
    sha256_lower: &str,
    sig_str: &str,
) -> Result<(), String> {
    verify_payload(pubkey, &canonical_sign_payload(version, target, &sha256_lower.to_ascii_lowercase()), sig_str)
}

fn verify_payload(pubkey: &[u8; 32], payload: &str, sig_str: &str) -> Result<(), String> {
    let verifying_key = VerifyingKey::from_bytes(pubkey).map_err(|_| "更新公钥无效".to_string())?;
    let sig_bytes = decode_signature_bytes(sig_str)?;
    let signature = Signature::from_bytes(&sig_bytes);
    verifying_key
        .verify_strict(payload.as_bytes(), &signature)
        .map_err(|_| "更新数字签名校验失败".to_string())
}

pub fn parse_self_check_output(raw: &str, app: &str) -> Result<SelfCheckInfo, String> {
    let info: RawSelfCheckInfo =
        serde_json::from_str(raw.trim()).map_err(|e| format!("新版自检输出无效: {e}"))?;
    if info.app != app {
        return Err(format!("更新程序并非 {app}"));
    }
    if info.target != current_target() {
        return Err(format!("更新架构不匹配 ({})", info.target));
    }
    let version = semver::Version::parse(info.version.trim().trim_start_matches('v'))
        .map_err(|e| format!("新版自检版本号无效: {e}"))?;
    Ok(SelfCheckInfo {
        version,
        target: info.target,
    })
}

pub fn probe_candidate(candidate_path: &Path) -> Result<SelfCheckInfo, String> {
    probe_candidate_at(candidate_path).map_err(ProbeError::into_message)
}

/// ERROR_ACCESS_DISABLED_BY_POLICY (AppLocker / Software Restriction Policies).
const ERROR_ACCESS_DISABLED_BY_POLICY: i32 = 1260;
/// ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION (WDAC / App Control).
const ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION: i32 = 4551;

pub fn is_policy_block(err: &std::io::Error) -> bool {
    matches!(
        err.raw_os_error(),
        Some(ERROR_ACCESS_DISABLED_BY_POLICY | ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION)
    )
}

fn probe_candidate_at(candidate_path: &Path) -> Result<SelfCheckInfo, ProbeError> {
    let mut cmd = Command::new(candidate_path);
    cmd.arg("--self-check")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd.spawn().map_err(|e| {
        let msg = format!("无法启动新版执行防砖自检: {e}");
        if is_policy_block(&e) {
            ProbeError::BlockedByPolicy(msg)
        } else {
            ProbeError::Failed(msg)
        }
    })?;
    wait_self_check(child).map_err(ProbeError::Failed)
}

fn wait_self_check(mut child: std::process::Child) -> Result<SelfCheckInfo, String> {
    let stdout = child.stdout.take();
    let reader = std::thread::spawn(move || -> Vec<u8> {
        let Some(mut pipe) = stdout else { return Vec::new() };
        let mut buf = Vec::new();
        let _ = (&mut pipe)
            .take((MAX_SELF_CHECK_OUTPUT + 1) as u64)
            .read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + SELF_CHECK_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return Err("新版自检超时".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return Err(format!("等待新版自检失败: {e}"));
            }
        }
    };

    let output = reader.join().unwrap_or_default();
    if !status.success() {
        return Err(format!("新版自检退出异常 ({status})"));
    }
    if output.len() > MAX_SELF_CHECK_OUTPUT {
        return Err("新版自检输出过大".to_string());
    }
    let text = String::from_utf8(output).map_err(|_| "新版自检输出编码无效".to_string())?;
    parse_self_check_output(&text, LAUNCHER_APP)
}

fn quarantine_staged(staged: &Path) {
    let invalid = staged.with_extension("new.invalid");
    let _ = fs::remove_file(&invalid);
    let _ = fs::rename(staged, &invalid);
}

pub fn try_apply_staged_new(exe: &Path, public_key: Option<[u8; 32]>) -> Option<PathBuf> {
    let staged = exe.with_extension("exe.new");
    let Ok(meta) = fs::symlink_metadata(&staged) else {
        return None;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        log::warn!("忽略非普通文件 {}", staged.display());
        quarantine_staged(&staged);
        return None;
    }
    if meta.len() == 0 || meta.len() > MAX_DOWNLOAD as u64 {
        log::warn!("离线更新文件大小无效: {}", staged.display());
        quarantine_staged(&staged);
        return None;
    }
    let bytes = match fs::read(&staged) {
        Ok(b) => b,
        Err(e) => {
            log::warn!("读取离线更新文件失败: {e}");
            quarantine_staged(&staged);
            return None;
        }
    };
    if let Err(e) = verify_pe_arch(&bytes) {
        log::warn!("离线更新文件架构校验失败: {e}");
        quarantine_staged(&staged);
        return None;
    }
    let sig_path = exe.with_extension("exe.new.sig");
    let mut signature: Option<([u8; 32], String)> = None;
    if let Ok(sig_meta) = fs::symlink_metadata(&sig_path) {
        if sig_meta.is_file() {
            let Some(pk) = public_key else {
                log::warn!("存在签名文件 {} 但未配置公钥，已隔离更新", sig_path.display());
                quarantine_staged(&staged);
                return None;
            };
            match fs::read_to_string(&sig_path) {
                Ok(s) => signature = Some((pk, s.trim().to_string())),
                Err(e) => {
                    log::warn!("读取离线签名文件失败: {e}");
                    quarantine_staged(&staged);
                    return None;
                }
            }
        }
    }

    let sha = hex::encode(Sha256::digest(&bytes));
    let installed = install_verified(exe, &staged, |info| match &signature {
        Some((pk, sig)) => verify_signature(pk, &info.version.to_string(), &info.target, &sha, sig)
            .map_err(|e| format!("数字签名校验失败: {e}")),
        None => Ok(()),
    });
    match installed {
        Ok(_) => {}
        Err(InstallError::Rejected(e)) => {
            log::warn!("离线更新未通过校验，已隔离 {}: {e}", staged.display());
            quarantine_staged(&staged);
            return None;
        }
        Err(InstallError::Io(e)) => {
            log::error!("替换离线更新 {} 失败: {e}", staged.display());
            return None;
        }
    }
    let _ = fs::remove_file(&sig_path);
    Some(exe.to_path_buf())
}

/// A candidate now sitting at the executable path, with the previous executable kept aside.
struct SwappedIn {
    backup: PathBuf,
    ephemeral: bool,
}

impl SwappedIn {
    fn commit(self) {
        if self.ephemeral {
            let _ = fs::remove_file(&self.backup);
        }
    }

    /// Put the previous executable back and return the candidate to `staged`.
    fn rollback(self, exe: &Path, staged: &Path) -> std::io::Result<()> {
        fs::rename(exe, staged)?;
        fs::rename(&self.backup, exe)
    }
}

fn swap_in(exe: &Path, staged: &Path) -> std::io::Result<SwappedIn> {
    let primary_old = exe.with_extension("exe.old");
    let _ = fs::remove_file(&primary_old);
    let (backup, ephemeral) = if primary_old.exists() {
        let seq = UPDATE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        (exe.with_extension(format!("exe.old.{seq}")), true)
    } else {
        (primary_old, false)
    };
    fs::rename(exe, &backup)?;
    if let Err(e) = fs::rename(staged, exe) {
        let rollback = fs::rename(&backup, exe);
        return Err(std::io::Error::other(format!(
            "替换失败: {e}; 回滚: {rollback:?}"
        )));
    }
    Ok(SwappedIn { backup, ephemeral })
}

fn replace_from_staged(exe: &Path, staged: &Path) -> std::io::Result<()> {
    swap_in(exe, staged)?.commit();
    Ok(())
}

#[cfg(test)]
fn replace(exe: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let temp = exe.with_extension("exe.tmp");
    fs::write(&temp, bytes)?;
    if let Err(e) = replace_from_staged(exe, &temp) {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use std::io::Write as _;
    use std::net::TcpListener;

    fn build_minimal_pe(machine: u16) -> Vec<u8> {
        let mut buf = vec![0u8; 0x90];
        buf[0..2].copy_from_slice(b"MZ");
        let pe_offset: u32 = 0x80;
        buf[60..64].copy_from_slice(&pe_offset.to_le_bytes());
        buf[0x80..0x84].copy_from_slice(b"PE\0\0");
        buf[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
        buf
    }

    #[test]
    fn checksum_rejects_corruption_and_non_executable() {
        let bytes = b"MZtest";
        assert!(verify(bytes, &hex::encode(Sha256::digest(bytes))).is_ok());
        assert!(verify(b"MZbad", &hex::encode(Sha256::digest(bytes))).is_err());
        assert!(verify(b"html", &hex::encode(Sha256::digest(b"html"))).is_err());
    }

    #[test]
    fn running_image_can_be_replaced() {
        if let Ok(marker) = std::env::var("PRISM_UPDATE_TEST_MARKER") {
            fs::write(marker, b"ready").unwrap();
            std::thread::sleep(Duration::from_secs(30));
            return;
        }
        let dir = std::env::temp_dir().join(format!("prism-live-update-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("launcher.exe");
        fs::copy(std::env::current_exe().unwrap(), &exe).unwrap();
        let marker = dir.join("ready");
        let mut child = std::process::Command::new(&exe)
            .args(["--exact", "updater::tests::running_image_can_be_replaced"])
            .env("PRISM_UPDATE_TEST_MARKER", &marker)
            .spawn()
            .unwrap();
        for _ in 0..100 {
            if marker.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let ready = marker.exists();
        let result = replace(&exe, b"new");
        let alive = child.try_wait().unwrap().is_none();
        let _ = child.kill();
        let _ = child.wait();
        fs::remove_dir_all(dir).unwrap();
        result.unwrap();
        assert!(ready);
        assert!(alive);
    }

    fn fake_info(version: &str) -> SelfCheckInfo {
        SelfCheckInfo { version: semver::Version::parse(version).unwrap(), target: current_target() }
    }

    /// A kiosk policy that only lets `allowed` run: every other path fails like os error 1260.
    fn kiosk_probe(allowed: Option<PathBuf>) -> impl Fn(&Path) -> Result<SelfCheckInfo, ProbeError> {
        move |path: &Path| {
            if allowed.as_deref() != Some(path) {
                return Err(ProbeError::BlockedByPolicy("blocked by group policy".into()));
            }
            match fs::read(path).unwrap().as_slice() {
                b"new" => Ok(fake_info("9.9.9")),
                _ => Err(ProbeError::Failed("新版自检退出异常".into())),
            }
        }
    }

    #[test]
    fn policy_blocked_candidate_is_probed_in_place_and_rolled_back_on_failure() {
        let dir = std::env::temp_dir().join(format!("prism-kiosk-update-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("launcher.exe");
        let staged = exe.with_extension("exe.tmp");
        let accept = |_: &SelfCheckInfo| Ok(());

        // Path rule: only the Launcher's own path may run, so the candidate is verified there.
        fs::write(&exe, b"old").unwrap();
        fs::write(&staged, b"new").unwrap();
        let info = install_verified_with(&exe, &staged, &kiosk_probe(Some(exe.clone())), accept).unwrap();
        assert_eq!(info, fake_info("9.9.9"));
        assert_eq!(fs::read(&exe).unwrap(), b"new");
        assert_eq!(fs::read(exe.with_extension("exe.old")).unwrap(), b"old");
        assert!(!staged.exists());

        // The candidate runs in place but the caller's check (version, signature) rejects it.
        fs::write(&exe, b"old").unwrap();
        fs::write(&staged, b"new").unwrap();
        let err = install_verified_with(&exe, &staged, &kiosk_probe(Some(exe.clone())), |_| Err("签名不符".into())).unwrap_err();
        assert!(matches!(err, InstallError::Rejected(ref m) if m == "签名不符"));
        assert_eq!(fs::read(&exe).unwrap(), b"old");
        assert_eq!(fs::read(&staged).unwrap(), b"new");

        // The candidate starts in place but fails its self-check.
        fs::write(&staged, b"broken").unwrap();
        let err = install_verified_with(&exe, &staged, &kiosk_probe(Some(exe.clone())), accept).unwrap_err();
        assert!(matches!(err, InstallError::Rejected(_)));
        assert_eq!(fs::read(&exe).unwrap(), b"old");
        assert_eq!(fs::read(&staged).unwrap(), b"broken");

        // Hash/publisher rule: the new build is blocked everywhere, so the old one must stay.
        fs::write(&staged, b"new").unwrap();
        let err = install_verified_with(&exe, &staged, &kiosk_probe(None), accept).unwrap_err();
        assert!(matches!(err, InstallError::Rejected(ref m) if m.contains("白名单")));
        assert_eq!(fs::read(&exe).unwrap(), b"old");
        assert_eq!(fs::read(&staged).unwrap(), b"new");

        // No policy in the way: a candidate failing at its staged path never touches the executable.
        let plain_failure = |_: &Path| Err(ProbeError::Failed("新版自检超时".into()));
        let err = install_verified_with(&exe, &staged, &plain_failure, accept).unwrap_err();
        assert!(matches!(err, InstallError::Rejected(_)));
        assert_eq!(fs::read(&exe).unwrap(), b"old");

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn replacement_preserves_backup() {
        let dir = std::env::temp_dir().join(format!("prism-update-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("launcher.exe");
        fs::write(&exe, b"old").unwrap();
        replace(&exe, b"new").unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"new");
        assert_eq!(fs::read(exe.with_extension("exe.old")).unwrap(), b"old");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn derives_platform_origin_and_gates_bearer_token() {
        let origin = platform_origin_from_endpoint("wss://prism.example:8443/node/ws").unwrap();
        assert_eq!(origin.as_str(), "https://prism.example:8443/");

        let (url, mode) =
            resolve_manifest_target(None, Some(&UpdateSource::Platform), Some(&origin)).unwrap();
        assert_eq!(url, "https://prism.example:8443/node/launcher/update.json");
        assert!(matches!(mode, ResolvedSource::Platform(_)));

        let local_origin = platform_origin_from_endpoint("ws://127.0.0.1:8787/node/ws").unwrap();
        assert_eq!(local_origin.as_str(), "http://127.0.0.1:8787/");
        assert!(platform_origin_from_endpoint("ws://remote.example/node/ws").is_none());

        let updater = Updater {
            exe: PathBuf::from("C:\\prism-launcher.exe"),
            platform_origin: Some(origin),
            node_token: "secret-node-token".into(),
            local_update_url: None,
            remote_source: None,
            public_key: None,
            pending: None,
            managed: None,
        };
        assert_eq!(
            updater.token_for_url(&Url::parse(&url).unwrap()),
            Some("secret-node-token")
        );
        assert_eq!(
            updater.token_for_url(&Url::parse("https://github.com/nerimoe/PRiSM").unwrap()),
            None
        );
        assert_eq!(
            updater.token_for_url(&Url::parse("https://prism.example/node/launcher/update.json").unwrap()),
            None
        );
    }

    #[test]
    fn rewrites_mirror_urls_and_resolves_custom_relative_paths() {
        let rewritten = apply_mirror_prefix(
            "https://github.com/nerimoe/PRiSM/releases/download/launcher-v0.3.8/prism-launcher.exe",
            "https://gh.mirror.example",
        )
        .unwrap();
        assert_eq!(
            rewritten,
            "https://gh.mirror.example/https://github.com/nerimoe/PRiSM/releases/download/launcher-v0.3.8/prism-launcher.exe"
        );
        let obj_rewritten = apply_mirror_prefix(
            "https://objects.githubusercontent.com/github-production/123",
            "https://dl.mirror.example/?url=",
        )
        .unwrap();
        assert_eq!(
            obj_rewritten,
            "https://dl.mirror.example/?url=https://objects.githubusercontent.com/github-production/123"
        );
        // No double prefixing
        assert_eq!(
            apply_mirror_prefix(&rewritten, "https://gh.mirror.example").unwrap(),
            rewritten
        );
        // Non-GitHub URL untouched
        assert_eq!(
            apply_mirror_prefix("https://cdn.example.com/prism.exe", "https://gh.mirror.example")
                .unwrap(),
            "https://cdn.example.com/prism.exe"
        );
        // Custom relative binary resolution
        let mode = ResolvedSource::Custom {
            manifest_url: "https://oss.example/launcher/update.json".into(),
        };
        assert_eq!(
            resolve_binary_url("https://oss.example/launcher/update.json", "0.3.8/prism-launcher.exe", &mode).unwrap(),
            "https://oss.example/launcher/0.3.8/prism-launcher.exe"
        );
    }

    #[test]
    fn validates_pe_architecture_header() {
        let current_machine = match std::env::consts::ARCH {
            "x86_64" => 0x8664u16,
            "aarch64" => 0xAA64u16,
            "x86" => 0x014Cu16,
            _ => unreachable!(),
        };
        assert!(verify_pe_arch(&build_minimal_pe(current_machine)).is_ok());
        assert!(verify_pe_arch(b"MZshort").is_err());
        assert!(verify_pe_arch(b"<html>not pe</html>").is_err());
        let wrong_machine = if current_machine == 0x8664 { 0x014C } else { 0x8664 };
        assert!(verify_pe_arch(&build_minimal_pe(wrong_machine)).is_err());
    }

    #[test]
    fn finds_the_agent_manifest_beside_the_launchers() {
        let origin = Url::parse("https://p.example").unwrap();
        let of = |local: Option<&str>, remote: UpdateSource| {
            let (url, mode) = resolve_manifest_target(local, Some(&remote), Some(&origin)).unwrap();
            agent_manifest_url(&url, &mode).unwrap()
        };
        let github = "https://github.com/nerimoe/PRiSM/releases/download/launcher-updates/agent-update.json";
        assert_eq!(of(None, UpdateSource::Platform), "https://p.example/node/launcher/agent.json");
        assert_eq!(of(None, UpdateSource::Github), github);
        assert_eq!(of(None, UpdateSource::Mirror { prefix: "https://m.example/?u=".into() }), format!("https://m.example/?u={github}"));
        assert_eq!(of(Some("https://cdn.example/a/latest.json"), UpdateSource::Github), "https://cdn.example/a/agent-update.json");
    }

    #[tokio::test]
    async fn agent_updates_need_their_own_signature() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let public = key.verifying_key().to_bytes();
        let exe = build_minimal_pe(0x8664);
        let sha = hex::encode(Sha256::digest(&exe));
        let sign = |payload: String| hex::encode(key.sign(payload.as_bytes()).to_bytes());
        let (version, target) = ("9.0.0", current_target());
        let serve = |signature: Option<String>| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let manifest = json!({ "version": version, "url": "prism-agent.exe", "sha256": sha, "target": target, "signature": signature }).to_string();
            let exe = exe.clone();
            std::thread::spawn(move || for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut request = [0u8; 4096];
                let read = stream.read(&mut request).unwrap_or(0);
                let body = if request[..read].starts_with(b"GET /agent-update.json") { manifest.as_bytes() } else { &exe[..] };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(body);
            });
            AgentSource { endpoint: String::new(), token: String::new(), local_update_url: Some(format!("http://{address}/latest.json")) }
        };
        let old = semver::Version::new(1, 0, 0);
        let good = sign(agent_sign_payload(version, &target, &sha));
        let release = fetch_agent(&serve(Some(good.clone())), &public, &old, |_| Ok(())).await.unwrap().unwrap();
        assert_eq!((release.version.to_string().as_str(), release.bytes), (version, exe.clone()));
        assert!(fetch_agent(&serve(Some(good.clone())), &public, &semver::Version::new(9, 0, 0), |_| Ok(())).await.unwrap().is_none());
        assert!(fetch_agent(&serve(Some(good)), &public, &old, |_| Err("以后再说".into())).await.is_err());
        // Neither unsigned nor signed as the Launcher.
        for signature in [None, Some(sign(canonical_sign_payload(version, &target, &sha)))] {
            assert!(fetch_agent(&serve(signature), &public, &old, |_| Ok(())).await.is_err());
        }
    }

    #[test]
    fn verifies_ed25519_manifest_signatures() {
        let signing_key = SigningKey::from_bytes(&[7u8; 32]);
        let pubkey = signing_key.verifying_key().to_bytes();
        let pubkey_hex = hex::encode(pubkey);
        assert_eq!(parse_public_key(&pubkey_hex).unwrap(), pubkey);

        let sha = "a".repeat(64);
        let payload = canonical_sign_payload("0.3.8", "x86_64-pc-windows-msvc", &sha);
        let sig = signing_key.sign(payload.as_bytes());
        let sig_hex = hex::encode(sig.to_bytes());
        let sig_b64 = BASE64.encode(sig.to_bytes());

        assert!(verify_signature(&pubkey, "0.3.8", "x86_64-pc-windows-msvc", &sha, &sig_hex).is_ok());
        assert!(verify_signature(&pubkey, "0.3.8", "x86_64-pc-windows-msvc", &sha, &sig_b64).is_ok());
        assert!(verify_signature(&pubkey, "0.3.9", "x86_64-pc-windows-msvc", &sha, &sig_hex).is_err());
        assert!(verify_signature(&pubkey, "0.3.8", "x86_64-pc-windows-msvc", &"b".repeat(64), &sig_hex).is_err());
    }

    #[test]
    fn parses_self_check_output_and_rejects_invalid_candidates() {
        let target = current_target();
        let valid = json!({"app": "prism-launcher", "version": "0.3.8", "target": target}).to_string();
        let parsed = parse_self_check_output(&valid, LAUNCHER_APP).unwrap();
        assert_eq!(parsed.version, semver::Version::new(0, 3, 8));

        let wrong_app = json!({"app": "other", "version": "0.3.8", "target": current_target()}).to_string();
        assert!(parse_self_check_output(&wrong_app, LAUNCHER_APP).is_err());

        let wrong_target = json!({"app": "prism-launcher", "version": "0.3.8", "target": "unknown-target"}).to_string();
        assert!(parse_self_check_output(&wrong_target, LAUNCHER_APP).is_err());

        let bad_ver = json!({"app": "prism-launcher", "version": "nope", "target": current_target()}).to_string();
        assert!(parse_self_check_output(&bad_ver, LAUNCHER_APP).is_err());

        let dir = std::env::temp_dir().join(format!("prism-probe-bad-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let bad_exe = dir.join("corrupt.exe");
        fs::write(&bad_exe, b"not an executable").unwrap();
        assert!(probe_candidate(&bad_exe).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn quarantines_corrupt_staged_exe_new_without_touching_exe() {
        let dir = std::env::temp_dir().join(format!("prism-staged-bad-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("prism-launcher.exe");
        let staged = exe.with_extension("exe.new");
        let invalid = exe.with_extension("exe.new.invalid");
        fs::write(&exe, b"original-exe").unwrap();
        fs::write(&staged, b"corrupt-new").unwrap();

        assert!(try_apply_staged_new(&exe, None).is_none());
        assert_eq!(fs::read(&exe).unwrap(), b"original-exe");
        assert!(!staged.exists());
        assert_eq!(fs::read(&invalid).unwrap(), b"corrupt-new");

        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn resumes_truncated_download_using_http_range() {
        let payload: Vec<u8> = (0..16384u32).map(|i| (i % 251) as u8).collect();
        let split = 5000usize;
        let payload_clone = payload.clone();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            for req_idx in 0..2 {
                let (mut socket, _) = listener.accept().unwrap();
                let mut req_buf = vec![0u8; 2048];
                let n = socket.read(&mut req_buf).unwrap();
                let req_str = String::from_utf8_lossy(&req_buf[..n]).to_string();
                if req_idx == 0 {
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nETag: \"v1-etag\"\r\nConnection: close\r\n\r\n",
                        payload_clone.len()
                    );
                    socket.write_all(hdr.as_bytes()).unwrap();
                    socket.write_all(&payload_clone[..split]).unwrap();
                    let _ = socket.shutdown(std::net::Shutdown::Both);
                } else {
                    assert!(req_str.to_ascii_lowercase().contains(&format!("range: bytes={split}-")));
                    assert!(req_str.to_ascii_lowercase().contains("if-range: \"v1-etag\""));
                    let rest = &payload_clone[split..];
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nETag: \"v1-etag\"\r\nConnection: close\r\n\r\n",
                        split,
                        payload_clone.len() - 1,
                        payload_clone.len(),
                        rest.len()
                    );
                    socket.write_all(hdr.as_bytes()).unwrap();
                    socket.write_all(rest).unwrap();
                    let _ = socket.shutdown(std::net::Shutdown::Both);
                }
            }
        });

        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let url = format!("http://{addr}/prism-launcher.exe");
        let downloaded = download_update_bytes(
            &client,
            &url,
            None,
            1024 * 1024,
            None,
            true,
            MAX_BINARY_ATTEMPTS,
        )
        .await
        .unwrap();
        server.join().unwrap();
        assert_eq!(downloaded, payload);
    }
}
