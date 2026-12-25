//! How two machines talk: one opens a folder for reading, the other asks it for files.
//!
//! The platform hands both the same one-time key. Every message is signed with it, so neither side
//! acts on anything else that reaches the port. File contents follow unsigned and are checked
//! against a signed SHA-256. Nothing is encrypted: this stays inside the shop's network.
use super::files::{self, Hashes, Listing, Stamp, is_plain_relative};
use super::rules::is_private;
use pbkdf2::hmac::{Hmac, KeyInit, Mac};
use pbkdf2::sha2::Sha256;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN};

const QUIET: Duration = Duration::from_secs(30);
/// While it hashes a big file, the serving side says so this often.
const STILL_WORKING: Duration = Duration::from_secs(2);
const CONNECT: Duration = Duration::from_secs(3);
/// A folder nobody reads from any more is closed after this.
const IDLE: Duration = Duration::from_secs(5 * 60);
const MAX_REQUEST: u32 = 64 * 1024;
const MAX_REPLY: u32 = 128 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 8;
const MAX_SHARES: usize = 4;
const RETRIES: u32 = 5;
/// One that never answered is more likely unreachable than busy.
const FIRST_RETRIES: u32 = 1;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    List,
    Hash { path: String },
    Get { path: String, offset: u64 },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "is", rename_all = "snake_case")]
enum Reply {
    Working { read: u64 },
    Listing(Listing),
    Hash { stamp: Stamp, sha256: String, read: u64 },
    /// This many bytes of the file follow.
    Data { length: u64 },
    Failed { error: String },
}

struct Wire {
    stream: TcpStream,
    key: Vec<u8>,
    serves: bool,
    sent: u64,
    received: u64,
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn sign(key: &[u8], parts: &[&[u8]]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    for part in parts {
        mac.update(part);
    }
    mac
}

pub fn random_hex(bytes: usize) -> Result<String, String> {
    let mut raw = vec![0u8; bytes];
    getrandom::fill(&mut raw).map_err(|e| format!("生成随机数失败: {e}"))?;
    Ok(hex::encode(raw))
}

impl Wire {
    /// Both sides add randomness, so nothing recorded earlier is worth anything.
    fn open(mut stream: TcpStream, key: &str, serves: bool) -> io::Result<Self> {
        stream.set_nonblocking(false)?;
        stream.set_nodelay(true)?;
        stream.set_read_timeout(Some(QUIET))?;
        stream.set_write_timeout(Some(QUIET))?;
        let mut mine = [0u8; 16];
        let mut theirs = [0u8; 16];
        getrandom::fill(&mut mine).map_err(|e| invalid(&e.to_string()))?;
        stream.write_all(&mine)?;
        stream.read_exact(&mut theirs)?;
        let (server, client) = if serves { (&mine, &theirs) } else { (&theirs, &mine) };
        let key = sign(key.as_bytes(), &[server, client]).finalize().into_bytes().to_vec();
        Ok(Self { stream, key, serves, sent: 0, received: 0 })
    }

    fn mac(&self, by_server: bool, count: u64, body: &[u8]) -> Hmac<Sha256> {
        sign(&self.key, &[&[by_server as u8], &count.to_le_bytes(), body])
    }

    fn send(&mut self, message: &impl Serialize) -> io::Result<()> {
        let body = serde_json::to_vec(message)?;
        let mut frame = (body.len() as u32).to_le_bytes().to_vec();
        frame.extend(self.mac(self.serves, self.sent, &body).finalize().into_bytes());
        frame.extend(body);
        self.sent += 1;
        self.stream.write_all(&frame)
    }

    fn receive<T: DeserializeOwned>(&mut self, limit: u32) -> io::Result<T> {
        let (mut length, mut mac) = ([0u8; 4], [0u8; 32]);
        self.stream.read_exact(&mut length)?;
        self.stream.read_exact(&mut mac)?;
        let length = u32::from_le_bytes(length);
        if length > limit {
            return Err(invalid("消息过长"));
        }
        let mut body = Vec::new();
        (&self.stream).take(length as u64).read_to_end(&mut body)?;
        if body.len() != length as usize {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        self.mac(!self.serves, self.received, &body).verify_slice(&mac).map_err(|_| invalid("消息签名不对"))?;
        self.received += 1;
        Ok(serde_json::from_slice(&body)?)
    }
}

/// Reading a whole game must not make the one being played stutter.
pub fn in_background() {
    let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN) };
}

// ---------------------------------------------------------------------------------------------
// The machine files are read from
// ---------------------------------------------------------------------------------------------

struct Share {
    root: PathBuf,
    key: String,
    port: u16,
    used: Arc<Mutex<Instant>>,
}

static SHARES: Mutex<Vec<Share>> = Mutex::new(Vec::new());

pub struct Offer {
    pub port: u16,
    pub key: String,
}

/// Open `root` for reading until nobody has used it for a while.
pub fn share(root: &Path, state: &Path) -> Result<Offer, String> {
    let mut shares = SHARES.lock().map_err(|_| "共享状态锁定失败")?;
    if let Some(share) = shares.iter().find(|s| s.root == root) {
        *share.used.lock().map_err(|_| "共享状态锁定失败")? = Instant::now();
        return Ok(Offer { port: share.port, key: share.key.clone() });
    }
    if shares.len() >= MAX_SHARES {
        return Err("同时开放的目录太多，请几分钟后再试".into());
    }
    let fail = |e: io::Error| format!("无法开放目录: {e}");
    // Tests stay on this computer, where Windows does not ask about them.
    let on = if cfg!(test) { Ipv4Addr::LOCALHOST } else { Ipv4Addr::UNSPECIFIED };
    let listener = TcpListener::bind((on, 0)).map_err(fail)?;
    listener.set_nonblocking(true).map_err(fail)?;
    let port = listener.local_addr().map_err(fail)?.port();
    let key = random_hex(32)?;
    let used = Arc::new(Mutex::new(Instant::now()));
    let hashes = Arc::new(Mutex::new(Hashes::load(state, root)));
    shares.push(Share { root: root.to_path_buf(), key: key.clone(), port, used: used.clone() });
    let (root, offered) = (root.to_path_buf(), key.clone());
    std::thread::spawn(move || {
        let active = Arc::new(AtomicUsize::new(0));
        loop {
            match listener.accept() {
                Ok((stream, _)) if active.load(Ordering::Acquire) < MAX_CONNECTIONS => {
                    active.fetch_add(1, Ordering::AcqRel);
                    let (root, key, used, hashes, active) =
                        (root.clone(), offered.clone(), used.clone(), hashes.clone(), active.clone());
                    std::thread::spawn(move || {
                        in_background();
                        let _ = Wire::open(stream, &key, true).and_then(|wire| serve(wire, &root, &hashes, &used));
                        if let Ok(mut hashes) = hashes.lock() {
                            hashes.save();
                        }
                        active.fetch_sub(1, Ordering::AcqRel);
                    });
                }
                Ok(_) => {}
                Err(_) => std::thread::sleep(Duration::from_millis(100)),
            }
            if active.load(Ordering::Acquire) == 0 {
                // Under the lock, so a share is never handed out while it closes.
                let Ok(mut shares) = SHARES.lock() else { return };
                if used.lock().map_or(true, |at| at.elapsed() > IDLE) {
                    shares.retain(|s| s.key != offered);
                    return;
                }
            }
        }
    });
    Ok(Offer { port, key })
}

#[cfg(test)]
pub fn forget_shares() {
    SHARES.lock().unwrap().clear();
}

/// Every IPv4 address another machine might reach this one at, the likeliest first.
pub fn addresses() -> Vec<String> {
    let mut out: Vec<Ipv4Addr> = Vec::new();
    // Picks the interface that leads out; nothing is sent.
    let outward = UdpSocket::bind("0.0.0.0:0").and_then(|s| s.connect("192.0.2.1:9").and_then(|_| s.local_addr()));
    let named = std::env::var("COMPUTERNAME").ok().and_then(|name| (name.as_str(), 0).to_socket_addrs().ok());
    for address in outward.into_iter().chain(named.into_iter().flatten()) {
        if let IpAddr::V4(ip) = address.ip() {
            if !ip.is_loopback() && !ip.is_unspecified() && !out.contains(&ip) {
                out.push(ip);
            }
        }
    }
    out.sort_by_key(|ip| ip.is_link_local());
    out.iter().map(Ipv4Addr::to_string).collect()
}

/// The file a request names, if it is really in the folder.
fn shared_file(root: &Path, path: &str) -> Result<PathBuf, String> {
    let refused = || "这个文件不在同步范围内".to_string();
    if !is_plain_relative(path) || is_private(path) {
        return Err(refused());
    }
    let real = crate::host_ops::canonicalize_checked(&root.join(path))?;
    // Resolved, so neither a link nor a short name leads to something that is not shared.
    let inside = real.strip_prefix(root).map_err(|_| refused())?.to_string_lossy().replace('\\', "/");
    if is_private(&inside) || !real.is_file() { Err(refused()) } else { Ok(real) }
}

fn serve(mut wire: Wire, root: &Path, hashes: &Mutex<Hashes>, used: &Mutex<Instant>) -> io::Result<()> {
    let touch = || {
        if let Ok(mut at) = used.lock() {
            *at = Instant::now();
        }
    };
    loop {
        let asked = wire.receive::<Request>(MAX_REQUEST)?;
        touch();
        match asked {
            Request::List => {
                let reply = match files::list(root, &|| false) {
                    Ok(listing) => Reply::Listing(listing),
                    Err(error) => Reply::Failed { error },
                };
                wire.send(&reply)?;
            }
            Request::Hash { path } => {
                let mut broken = None;
                let (mut read, mut told) = (0, Instant::now());
                let reply = shared_file(root, &path).and_then(|file| {
                    let stamp = Stamp::read(&file).ok_or("文件不存在")?;
                    if let Some(sha256) = hashes.lock().ok().and_then(|h| h.get(&path, stamp)) {
                        return Ok(Reply::Hash { stamp, sha256, read: 0 });
                    }
                    let (stamp, sha256) = files::hash(&file, &mut |n| {
                        read += n;
                        if told.elapsed() > STILL_WORKING {
                            told = Instant::now();
                            touch();
                            if let Err(e) = wire.send(&Reply::Working { read }) {
                                broken = Some(e);
                                return Err("连接已断开".into());
                            }
                        }
                        Ok(())
                    })?;
                    if let Ok(mut hashes) = hashes.lock() {
                        hashes.put(&path, stamp, &sha256);
                    }
                    Ok(Reply::Hash { stamp, sha256, read })
                });
                if let Some(e) = broken {
                    return Err(e);
                }
                wire.send(&reply.unwrap_or_else(|error| Reply::Failed { error }))?;
            }
            Request::Get { path, offset } => {
                let opened = shared_file(root, &path).and_then(|file| {
                    let mut file = File::open(file).map_err(|e| format!("读取文件失败: {e}"))?;
                    let size = file.metadata().map_err(|e| e.to_string())?.len();
                    file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
                    Ok((file, size.saturating_sub(offset)))
                });
                match opened {
                    Err(error) => wire.send(&Reply::Failed { error })?,
                    Ok((file, length)) => {
                        wire.send(&Reply::Data { length })?;
                        let mut file = file.take(length);
                        let mut buffer = vec![0u8; 256 * 1024];
                        let mut left = length;
                        while left > 0 {
                            let n = file.read(&mut buffer)?;
                            if n == 0 {
                                // The file got shorter. Nothing else can be said on this connection.
                                return Err(io::ErrorKind::UnexpectedEof.into());
                            }
                            wire.stream.write_all(&buffer[..n])?;
                            left -= n as u64;
                            touch();
                        }
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The machine files are copied to
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct Address {
    pub addresses: Vec<IpAddr>,
    pub port: u16,
    pub key: String,
}

pub enum Failure {
    /// The other machine answered that it cannot.
    Refused(String),
    /// It could not be asked, or this side has to stop.
    Stop(String),
}

impl Failure {
    pub fn text(self) -> String {
        match self {
            Self::Refused(e) | Self::Stop(e) => e,
        }
    }
}

type Answer<T> = Result<T, Failure>;

/// A connection to a share that is made again when it breaks.
pub struct Source<'a> {
    address: &'a Address,
    cancelled: &'a (dyn Fn() -> bool + Sync),
    wire: Option<Wire>,
    answered: bool,
}

impl<'a> Source<'a> {
    pub fn new(address: &'a Address, cancelled: &'a (dyn Fn() -> bool + Sync)) -> Self {
        Self { address, cancelled, wire: None, answered: false }
    }

    fn connect(&self) -> io::Result<Wire> {
        let mut last = io::Error::other("没有可用的地址");
        for ip in &self.address.addresses {
            match TcpStream::connect_timeout(&SocketAddr::new(*ip, self.address.port), CONNECT)
                .and_then(|stream| Wire::open(stream, &self.address.key, false))
            {
                Ok(wire) => return Ok(wire),
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    /// Run `work` on a connection, again on a new one if it breaks before anything moved forward.
    fn attempt<T>(&mut self, mut work: impl FnMut(&mut Wire, &mut bool) -> io::Result<Answer<T>>) -> Answer<T> {
        let mut failures = 0;
        loop {
            if (self.cancelled)() {
                return Err(Failure::Stop("已取消".into()));
            }
            let mut progressed = false;
            let result = match self.wire.take() {
                Some(wire) => Ok(wire),
                None => self.connect(),
            }
            .and_then(|mut wire| {
                let answer = work(&mut wire, &mut progressed)?;
                self.wire = Some(wire);
                Ok(answer)
            });
            match result {
                Ok(answer) => {
                    self.answered = true;
                    return answer;
                }
                Err(e) => {
                    failures = if progressed { 1 } else { failures + 1 };
                    if failures > if self.answered { RETRIES } else { FIRST_RETRIES } {
                        let at: Vec<_> = self.address.addresses.iter().map(IpAddr::to_string).collect();
                        return Err(Failure::Stop(format!(
                            "连不上源机台（{} 端口 {}）：{e}。请确认两台机台在同一个网络，且源机台的防火墙已放行启动器",
                            at.join("、"), self.address.port,
                        )));
                    }
                    let until = Instant::now() + Duration::from_millis(250 << failures);
                    while Instant::now() < until && !(self.cancelled)() {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
            }
        }
    }

    pub fn list(&mut self) -> Answer<Listing> {
        self.attempt(|wire, _| {
            // A big folder on a slow disk takes a while to list.
            wire.stream.set_read_timeout(Some(Duration::from_secs(180)))?;
            wire.send(&Request::List)?;
            let reply = wire.receive(MAX_REPLY)?;
            wire.stream.set_read_timeout(Some(QUIET))?;
            match reply {
                Reply::Listing(mut listing) => {
                    listing.files.retain(|path, _| is_plain_relative(path) && !is_private(path));
                    Ok(Ok(listing))
                }
                Reply::Failed { error } => Ok(Err(Failure::Refused(error))),
                _ => Err(invalid("答非所问")),
            }
        })
    }

    /// `read` is told how much of the file the other machine has gone through.
    pub fn hash(&mut self, path: &str, read: &mut dyn FnMut(u64)) -> Answer<(Stamp, String)> {
        let cancelled = self.cancelled;
        self.attempt(|wire, progressed| {
            wire.send(&Request::Hash { path: path.into() })?;
            loop {
                match wire.receive(MAX_REPLY)? {
                    Reply::Working { read: n } => {
                        *progressed = true;
                        read(n);
                        if cancelled() {
                            return Err(invalid("已取消"));
                        }
                    }
                    Reply::Hash { stamp, sha256, .. } => return Ok(Ok((stamp, sha256))),
                    Reply::Failed { error } => return Ok(Err(Failure::Refused(error))),
                    _ => return Err(invalid("答非所问")),
                }
            }
        })
    }

    /// Append to `file` what is missing up to `size`.
    pub fn fetch(&mut self, path: &str, size: u64, file: &mut File, wrote: &mut dyn FnMut(u64)) -> Answer<()> {
        let cancelled = self.cancelled;
        let mut buffer = vec![0u8; 256 * 1024];
        self.attempt(|wire, progressed| {
            let local = |e: io::Error| Failure::Stop(format!("写入 {path} 失败: {e}"));
            let mut have = match file.seek(SeekFrom::End(0)) {
                Ok(have) => have,
                Err(e) => return Ok(Err(local(e))),
            };
            wire.send(&Request::Get { path: path.into(), offset: have })?;
            let length = match wire.receive(MAX_REPLY)? {
                Reply::Data { length } => length,
                Reply::Failed { error } => return Ok(Err(Failure::Refused(error))),
                _ => return Err(invalid("答非所问")),
            };
            if have + length != size {
                // Its size changed. The connection still has the bytes in it, so it goes too.
                wire.stream.shutdown(std::net::Shutdown::Both)?;
                return Ok(Err(Failure::Refused("源文件在对比之后又变了".into())));
            }
            while have < size {
                if cancelled() {
                    return Err(invalid("已取消"));
                }
                let want = buffer.len().min((size - have) as usize);
                let n = wire.stream.read(&mut buffer[..want])?;
                if n == 0 {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
                if let Err(e) = file.write_all(&buffer[..n]) {
                    // Unread bytes are still on the way.
                    let _ = wire.stream.shutdown(std::net::Shutdown::Both);
                    return Ok(Err(local(e)));
                }
                have += n as u64;
                *progressed = true;
                wrote(n as u64);
            }
            Ok(Ok(()))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        (listener.accept().unwrap().0, client)
    }

    #[test]
    fn only_messages_signed_with_the_same_key_are_read() {
        for (theirs, accepted) in [("key", true), ("other", false)] {
            let (server, client) = pair();
            let asking = std::thread::spawn(move || {
                let mut wire = Wire::open(client, theirs, false).unwrap();
                wire.send(&Request::List).unwrap();
                wire.send(&Request::List).unwrap();
                wire
            });
            let mut wire = Wire::open(server, "key", true).unwrap();
            assert_eq!(wire.receive::<Request>(MAX_REQUEST).is_ok(), accepted);
            // A message out of turn, as a replayed one would be, is refused as well.
            wire.received = 7;
            assert!(wire.receive::<Request>(MAX_REQUEST).is_err());
            drop(asking.join().unwrap());
        }
    }

    #[test]
    fn this_computer_has_an_address_to_offer() {
        assert!(addresses().iter().all(|a| a.parse::<Ipv4Addr>().is_ok_and(|ip| !ip.is_loopback())));
    }
}
