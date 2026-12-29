// Jump back in: an instance's recent worlds and its server list for the home screen, each server's live player count
// and ping, and Quick Play, which starts the game straight into a world or onto a server.
use crate::mc::game_dir;
use crate::store::e;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

/// Where Play goes straight into: a world (its folder name) or a server (its address).
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Quick {
    pub world: String,
    pub server: String,
}

#[derive(Serialize)]
pub struct Server {
    name: String,
    address: String,
    /// The icon the server last sent, as a data: URL (or "").
    icon: String,
}

#[derive(Serialize)]
pub struct Recents {
    worlds: Vec<crate::content::World>,
    servers: Vec<Server>,
}

/// The newest worlds and the server list of an instance.
#[tauri::command(async)]
pub fn recents(instance: String) -> Result<Recents, String> {
    let mut worlds = crate::content::list_worlds(instance.clone()).unwrap_or_default();
    worlds.truncate(6);
    Ok(Recents { worlds, servers: servers(&instance).into_iter().take(6).collect() })
}

fn servers(instance: &str) -> Vec<Server> {
    let Ok(dir) = game_dir(instance) else { return Vec::new() };
    let Ok(bytes) = std::fs::read(dir.join("servers.dat")) else { return Vec::new() };
    let Some(root) = nbt(&bytes) else { return Vec::new() };
    root.get("servers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|s| {
            // Ones joined by typing the address: the game keeps them, but not in the list you see.
            if s.get("hidden").and_then(Value::as_i64) == Some(1) {
                return None;
            }
            let address = s.get("ip")?.as_str()?.trim().to_string();
            if address.is_empty() {
                return None;
            }
            let icon = s.get("icon").and_then(Value::as_str).filter(|i| i.len() < 64_000 && !i.contains('"'));
            Some(Server {
                name: s.get("name").and_then(Value::as_str).filter(|n| !n.trim().is_empty()).unwrap_or(&address).to_string(),
                icon: icon.map(|i| format!("data:image/png;base64,{i}")).unwrap_or_default(),
                address,
            })
        })
        .collect()
}

// ---------------------------------------------------------------- servers.dat (uncompressed NBT)

/// The file's root compound as JSON: compounds become objects, lists arrays, numbers numbers, strings strings.
fn nbt(b: &[u8]) -> Option<Map<String, Value>> {
    let mut r = Nbt { b, i: 0 };
    if r.u8()? != 10 {
        return None;
    }
    let len = r.u16()? as usize;
    r.take(len)?;
    match r.value(10, 0)? {
        Value::Object(m) => Some(m),
        _ => None,
    }
}

/// Java's own way of writing text: like UTF-8, but an emoji is two halves of three bytes each, and a zero is two bytes.
fn java_text(b: &[u8]) -> String {
    let mut units: Vec<u16> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let at = |n: usize| b.get(i + n).map_or(0, |x| (x & 0x3f) as u16);
        let (unit, size) = match b[i] {
            c if c < 0x80 => (c as u16, 1),
            c if c >> 5 == 0b110 => (((c & 0x1f) as u16) << 6 | at(1), 2),
            c if c >> 4 == 0b1110 => (((c & 0x0f) as u16) << 12 | at(1) << 6 | at(2), 3),
            _ => (0xfffd, 1),
        };
        units.push(unit);
        i += size;
    }
    String::from_utf16_lossy(&units)
}

struct Nbt<'a> {
    b: &'a [u8],
    i: usize,
}

impl Nbt<'_> {
    fn take(&mut self, n: usize) -> Option<&[u8]> {
        let s = self.b.get(self.i..self.i.checked_add(n)?)?;
        self.i += n;
        Some(s)
    }
    fn u8(&mut self) -> Option<u8> {
        self.take(1).map(|s| s[0])
    }
    fn u16(&mut self) -> Option<u16> {
        self.take(2).map(|s| u16::from_be_bytes([s[0], s[1]]))
    }
    fn i32(&mut self) -> Option<i32> {
        self.take(4).map(|s| i32::from_be_bytes([s[0], s[1], s[2], s[3]]))
    }
    fn count(&mut self) -> Option<usize> {
        usize::try_from(self.i32()?.max(0)).ok()
    }
    fn string(&mut self) -> Option<String> {
        let n = self.u16()? as usize;
        Some(java_text(self.take(n)?))
    }
    fn value(&mut self, tag: u8, depth: u32) -> Option<Value> {
        if depth > 32 {
            return None;
        }
        Some(match tag {
            1 => Value::from(self.u8()? as i8),
            2 => Value::from(self.u16()? as i16),
            3 => Value::from(self.i32()?),
            4 => Value::from(i64::from_be_bytes(self.take(8)?.try_into().ok()?)),
            5 => Value::from(f32::from_be_bytes(self.take(4)?.try_into().ok()?)),
            6 => Value::from(f64::from_be_bytes(self.take(8)?.try_into().ok()?)),
            7 => {
                let n = self.count()?;
                self.take(n)?;
                Value::Null
            }
            8 => Value::String(self.string()?),
            9 => {
                let inner = self.u8()?;
                let n = self.count()?;
                let mut list = Vec::with_capacity(n.min(1024));
                for _ in 0..n {
                    list.push(self.value(inner, depth + 1)?);
                }
                Value::Array(list)
            }
            10 => {
                let mut map = Map::new();
                loop {
                    let t = self.u8()?;
                    if t == 0 {
                        break;
                    }
                    let name = self.string()?;
                    let v = self.value(t, depth + 1)?;
                    map.insert(name, v);
                }
                Value::Object(map)
            }
            11 => {
                let n = self.count()?;
                self.take(n.checked_mul(4)?)?;
                Value::Null
            }
            12 => {
                let n = self.count()?;
                self.take(n.checked_mul(8)?)?;
                Value::Null
            }
            _ => return None,
        })
    }
}

// ---------------------------------------------------------------- the server list ping

#[derive(Serialize)]
pub struct Status {
    online: i64,
    max: i64,
    /// Round trip in milliseconds.
    ms: u64,
    /// The server's message of the day, as plain text.
    motd: String,
    version: String,
}

/// Host and port of an address as a player types it: "host", "host:port" or "[v6]:port". The flag says whether a
/// port was given (without one, the server's SRV record may name another host and port).
fn split(address: &str) -> (String, u16, bool) {
    let a = address.trim();
    if let Some(rest) = a.strip_prefix('[') {
        if let Some((host, tail)) = rest.split_once(']') {
            let port = tail.strip_prefix(':').and_then(|p| p.parse().ok());
            return (host.to_string(), port.unwrap_or(25565), port.is_some());
        }
    }
    if a.matches(':').count() == 1 {
        if let Some((host, port)) = a.split_once(':') {
            if let Ok(p) = port.parse() {
                return (host.to_string(), p, true);
            }
        }
    }
    (a.to_string(), 25565, false)
}

/// The server a "_minecraft._tcp" SRV record points to, the way Minecraft looks it up.
#[cfg(windows)]
fn srv(host: &str) -> Option<(String, u16)> {
    use windows_sys::Win32::NetworkManagement::Dns::{DnsFree, DnsFreeRecordList, DnsQuery_W, DNS_QUERY_STANDARD, DNS_RECORDA, DNS_RECORDW, DNS_TYPE_SRV};
    let name: Vec<u16> = format!("_minecraft._tcp.{host}").encode_utf16().chain([0]).collect();
    // windows-sys types the answer as DNS_RECORDA; from DnsQuery_W its strings are UTF-16 (DNS_RECORDW).
    let mut first: *mut DNS_RECORDA = std::ptr::null_mut();
    // SAFETY: the name is a terminated UTF-16 string; Windows fills `first` with a list freed below.
    let status = unsafe { DnsQuery_W(name.as_ptr(), DNS_TYPE_SRV, DNS_QUERY_STANDARD, std::ptr::null_mut(), &mut first, std::ptr::null_mut()) };
    if status != 0 || first.is_null() {
        return None;
    }
    let mut found = None;
    let mut r = first as *mut DNS_RECORDW;
    // SAFETY: walking the list Windows handed back, reading SRV data only from SRV records.
    unsafe {
        while !r.is_null() {
            if (*r).wType == DNS_TYPE_SRV {
                let data = (*r).Data.SRV;
                let target = data.pNameTarget;
                if !target.is_null() {
                    let len = (0..).take_while(|&i| *target.add(i) != 0).count();
                    let text = String::from_utf16_lossy(std::slice::from_raw_parts(target, len));
                    found = Some((text.trim_end_matches('.').to_string(), data.wPort));
                }
                break;
            }
            r = (*r).pNext;
        }
        DnsFree(first as *const std::ffi::c_void, DnsFreeRecordList);
    }
    found
}

/// The same on a Mac or Linux: asked straight from the DNS server this computer uses.
#[cfg(not(windows))]
fn srv(host: &str) -> Option<(String, u16)> {
    let conf = std::fs::read_to_string("/etc/resolv.conf").ok()?;
    let servers = conf.lines().filter_map(|l| l.trim().strip_prefix("nameserver")?.trim().parse::<std::net::IpAddr>().ok()).take(2);
    for server in servers {
        let any = if server.is_ipv4() { "0.0.0.0:0" } else { "[::]:0" };
        let Ok(socket) = std::net::UdpSocket::bind(any) else { continue };
        let _ = socket.set_read_timeout(Some(Duration::from_secs(2)));
        let id = crate::mc::now_nanos() as u16;
        let Some(ask) = srv_question(id, &format!("_minecraft._tcp.{host}")) else { return None };
        if socket.connect((server, 53)).is_err() || socket.send(&ask).is_err() {
            continue;
        }
        let mut buf = [0u8; 1500];
        if let Ok(n) = socket.recv(&mut buf) {
            return srv_answer(&buf[..n], id);
        }
    }
    None
}

/// A DNS question for a name's SRV record.
#[cfg(any(not(windows), test))]
fn srv_question(id: u16, name: &str) -> Option<Vec<u8>> {
    let mut out = id.to_be_bytes().to_vec();
    out.extend([1, 0, 0, 1, 0, 0, 0, 0, 0, 0]); // one question, please look it up for me
    for label in name.trim_end_matches('.').split('.') {
        if label.is_empty() || label.len() > 63 || !label.is_ascii() {
            return None;
        }
        out.push(label.len() as u8);
        out.extend(label.as_bytes());
    }
    out.extend([0, 0, 33, 0, 1]);
    Some(out)
}

/// A name inside a DNS answer (which can point back to one written earlier), and where the text goes on after it.
#[cfg(any(not(windows), test))]
fn dns_name(msg: &[u8], mut at: usize) -> Option<(String, usize)> {
    let mut labels: Vec<String> = Vec::new();
    let mut after = None;
    for _ in 0..64 {
        let len = *msg.get(at)? as usize;
        if len == 0 {
            return Some((labels.join("."), after.unwrap_or(at + 1)));
        }
        if len & 0xC0 == 0xC0 {
            after = after.or(Some(at + 2));
            at = (len & 0x3F) << 8 | *msg.get(at + 1)? as usize;
        } else {
            labels.push(String::from_utf8_lossy(msg.get(at + 1..at + 1 + len)?).into_owned());
            at += 1 + len;
        }
    }
    None
}

/// The host and port in the first SRV record of a DNS answer.
#[cfg(any(not(windows), test))]
fn srv_answer(msg: &[u8], id: u16) -> Option<(String, u16)> {
    let two = |at: usize| Some(u16::from_be_bytes([*msg.get(at)?, *msg.get(at + 1)?]));
    if two(0)? != id || two(2)? & 0x8000 == 0 {
        return None;
    }
    let mut at = 12;
    for _ in 0..two(4)? {
        at = dns_name(msg, at)?.1 + 4;
    }
    for _ in 0..two(6)? {
        at = dns_name(msg, at)?.1;
        let (kind, len) = (two(at)?, two(at + 8)? as usize);
        at += 10;
        if kind == 33 {
            let host = dns_name(msg, at + 6)?.0;
            return (!host.is_empty()).then_some((host, two(at + 4)?));
        }
        at += len;
    }
    None
}

fn varint(out: &mut Vec<u8>, v: i32) {
    let mut v = v as u32;
    loop {
        if v & !0x7f == 0 {
            out.push(v as u8);
            return;
        }
        out.push((v as u8 & 0x7f) | 0x80);
        v >>= 7;
    }
}

fn read_varint(s: &mut impl Read) -> std::io::Result<i32> {
    let mut out = 0i32;
    for i in 0..5 {
        let mut b = [0u8];
        s.read_exact(&mut b)?;
        out |= i32::from(b[0] & 0x7f) << (7 * i);
        if b[0] & 0x80 == 0 {
            return Ok(out);
        }
    }
    Err(std::io::Error::other("bad number"))
}

fn packet(id: i32, body: &[u8]) -> Vec<u8> {
    let mut inner = Vec::new();
    varint(&mut inner, id);
    inner.extend_from_slice(body);
    let mut out = Vec::new();
    varint(&mut out, inner.len() as i32);
    out.extend(inner);
    out
}

/// A message of the day as plain text: a string, or a chat component with its "extra" parts, colour codes removed.
fn plain(v: &Value) -> String {
    let mut out = String::new();
    fn walk(v: &Value, out: &mut String) {
        match v {
            Value::String(s) => out.push_str(s),
            Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
            Value::Object(m) => {
                if let Some(t) = m.get("text") {
                    walk(t, out);
                }
                if let Some(x) = m.get("extra") {
                    walk(x, out);
                }
            }
            _ => {}
        }
    }
    walk(v, &mut out);
    let mut clean = String::new();
    let mut chars = out.chars();
    while let Some(c) = chars.next() {
        if c == '§' {
            chars.next();
        } else {
            clean.push(c);
        }
    }
    clean.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn ask(address: &str) -> Result<Status, String> {
    let (mut host, mut port, given) = split(address);
    if host.is_empty() {
        return Err("No address".into());
    }
    if !given && host.parse::<std::net::IpAddr>().is_err() {
        if let Some((h, p)) = srv(&host) {
            (host, port) = (h, p);
        }
    }
    // Every address it has: the first is often IPv6, which not every connection can reach.
    let mut targets: Vec<_> = (host.as_str(), port).to_socket_addrs().map_err(|_| "Can't find that server".to_string())?.collect();
    targets.dedup();
    if targets.is_empty() {
        return Err("Can't find that server".into());
    }
    let mut s = targets.iter().take(4).find_map(|t| TcpStream::connect_timeout(t, Duration::from_secs(4)).ok()).ok_or("Offline")?;
    s.set_read_timeout(Some(Duration::from_secs(4))).map_err(e)?;
    s.set_write_timeout(Some(Duration::from_secs(4))).map_err(e)?;

    let mut hello = Vec::new();
    varint(&mut hello, 767);
    varint(&mut hello, host.len() as i32);
    hello.extend_from_slice(host.as_bytes());
    hello.extend_from_slice(&port.to_be_bytes());
    varint(&mut hello, 1);
    let started = Instant::now();
    s.write_all(&[packet(0, &hello), packet(0, &[])].concat()).map_err(e)?;

    let len = read_varint(&mut s).map_err(|_| "No answer".to_string())?;
    if !(1..=1 << 21).contains(&len) {
        return Err("A strange answer".into());
    }
    let mut body = vec![0u8; len as usize];
    s.read_exact(&mut body).map_err(|_| "No answer".to_string())?;
    let mut cur = std::io::Cursor::new(&body[..]);
    read_varint(&mut cur).map_err(e)?;
    let n = read_varint(&mut cur).map_err(e)? as usize;
    let at = cur.position() as usize;
    let json: Value = serde_json::from_slice(body.get(at..at + n).ok_or("A strange answer")?).map_err(|_| "A strange answer".to_string())?;
    let mut ms = started.elapsed().as_millis() as u64;

    // The ping itself, for a fairer round trip than the status (which includes the server's work).
    let t = Instant::now();
    if s.write_all(&packet(1, &42i64.to_be_bytes())).is_ok() {
        let mut pong = [0u8; 10];
        if s.read_exact(&mut pong).is_ok() {
            ms = t.elapsed().as_millis() as u64;
        }
    }
    let num = |p: &str| json.pointer(p).and_then(Value::as_i64).unwrap_or(0);
    Ok(Status {
        online: num("/players/online"),
        max: num("/players/max"),
        ms,
        motd: plain(json.get("description").unwrap_or(&Value::Null)).chars().take(120).collect(),
        version: json.pointer("/version/name").and_then(Value::as_str).unwrap_or_default().chars().take(40).collect(),
    })
}

/// A server's players and ping, asked the way Minecraft's server list does.
#[tauri::command]
pub async fn ping_server(address: String) -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || ask(&address)).await.map_err(e)?
}

// ---------------------------------------------------------------- Quick Play

/// The game arguments that start straight into a world or onto a server. Minecraft 1.20 and newer take Quick Play;
/// older versions take --server and --port (worlds can't be opened from outside on those).
pub fn quick_args(merged: &Value, game: &std::path::Path, quick: &Quick) -> Vec<String> {
    let modern = merged.pointer("/arguments/game").map(|a| a.to_string().contains("quickPlay")).unwrap_or(false);
    let world = quick.world.trim();
    let server = quick.server.trim();
    if !world.is_empty() {
        let safe = !world.contains(['/', '\\']) && world != ".." && game.join("saves").join(world).join("level.dat").exists();
        if modern && safe {
            return vec!["--quickPlaySingleplayer".into(), world.to_string()];
        }
    } else if !server.is_empty() && !server.starts_with('-') && !server.contains(char::is_whitespace) {
        if modern {
            return vec!["--quickPlayMultiplayer".into(), server.to_string()];
        }
        // These versions don't look up where a bare name points to, so it's done here.
        let (host, port, given) = split(server);
        let (host, port) = if given { (host, port) } else { srv(&host).unwrap_or((host, port)) };
        return vec!["--server".into(), host, "--port".into(), port.to_string()];
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_a_dns_answer() {
        let ask = super::srv_question(7, "_minecraft._tcp.example.com").unwrap();
        assert_eq!(&ask[..6], &[0, 7, 1, 0, 0, 1]);
        let mut answer = ask.clone();
        (answer[2], answer[7]) = (0x81, 1);
        // Its name points back to the question; the record: priority 0, weight 5, port 25570, "play" + the question's example.com.
        answer.extend([0xC0, 12, 0, 33, 0, 1, 0, 0, 0, 60, 0, 13, 0, 0, 0, 5]);
        answer.extend(25570u16.to_be_bytes());
        answer.extend([4, b'p', b'l', b'a', b'y', 0xC0, 28]);
        assert_eq!(super::srv_answer(&answer, 7), Some(("play.example.com".into(), 25570)));
        assert_eq!(super::srv_answer(&answer, 8), None);
        assert_eq!(super::srv_answer(&answer[..30], 7), None);
        assert_eq!(super::srv_answer(&ask, 7), None);
    }

    use super::*;

    #[test]
    fn addresses() {
        assert_eq!(split("play.example.net"), ("play.example.net".into(), 25565, false));
        assert_eq!(split("play.example.net:25570"), ("play.example.net".into(), 25570, true));
        assert_eq!(split("[::1]:25566"), ("::1".into(), 25566, true));
    }

    #[test]
    fn reads_a_server_list() {
        // {"": {servers: [{name: "Home", ip: "localhost"}]}}
        let mut b = vec![10, 0, 0];
        b.extend([9, 0, 7]);
        b.extend(b"servers");
        b.extend([10, 0, 0, 0, 1]);
        b.extend([8, 0, 4]);
        b.extend(b"name");
        b.extend([0, 4]);
        b.extend(b"Home");
        b.extend([8, 0, 2]);
        b.extend(b"ip");
        b.extend([0, 9]);
        b.extend(b"localhost");
        b.extend([0, 0]);
        let root = nbt(&b).unwrap();
        assert_eq!(root["servers"][0]["ip"], "localhost");
        assert_eq!(plain(&serde_json::json!({"text": "§aHello", "extra": [" world"]})), "Hello world");
    }
}
