// Discord status while a game runs: "Survival · Fabric 1.21.11", with how long you've been playing. It goes through
// the Discord app on this PC (a named pipe on Windows, a socket on a Mac or Linux), never over the internet from
// here, and does nothing when Discord isn't open or Settings has it off.
use crate::mc::Instance;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::sync::Mutex;

/// The Anti Horizon application on Discord (its name is what Discord shows after "Playing").
const APP_ID: &str = "1566673172739268750";
const LOGO: &str = "https://anti-horizon.com/apple-touch-icon.png";
const DOWNLOAD: &str = "https://anti-horizon.com/download/";

#[cfg(windows)]
type Pipe = std::fs::File;
#[cfg(unix)]
type Pipe = std::os::unix::net::UnixStream;

static PIPE: Mutex<Option<Pipe>> = Mutex::new(None);
static NONCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
/// What each running game shows, the newest last: the status follows the newest game still open.
static SHOWING: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());

fn open() -> Option<Pipe> {
    for i in 0..10 {
        #[cfg(windows)]
        if let Ok(f) = std::fs::OpenOptions::new().read(true).write(true).open(format!(r"\\.\pipe\discord-ipc-{i}")) {
            return Some(f);
        }
        #[cfg(unix)]
        {
            let dirs = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"].iter().filter_map(|k| std::env::var(k).ok()).chain(["/tmp".to_string()]);
            for dir in dirs {
                // Discord installed as a Flatpak or a Snap keeps its socket one folder down.
                for sub in ["", "app/com.discordapp.Discord/", "snap.discord/"] {
                    let path = format!("{}/{sub}discord-ipc-{i}", dir.trim_end_matches('/'));
                    // /tmp is everyone's: only a socket this user made can be their Discord.
                    let mine = std::fs::metadata(&path).is_ok_and(|m| std::os::unix::fs::MetadataExt::uid(&m) == unsafe { libc::getuid() });
                    if !mine {
                        continue;
                    }
                    if let Ok(s) = std::os::unix::net::UnixStream::connect(&path) {
                        let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                        return Some(s);
                    }
                }
            }
        }
    }
    None
}

/// One frame: what it is (0 hello, 1 a command), how long, then JSON.
fn send(pipe: &mut Pipe, op: u32, body: &Value) -> std::io::Result<()> {
    let data = serde_json::to_vec(body)?;
    let mut frame = Vec::with_capacity(8 + data.len());
    frame.extend(op.to_le_bytes());
    frame.extend((data.len() as u32).to_le_bytes());
    frame.extend(data);
    pipe.write_all(&frame)?;
    pipe.flush()
}

fn recv(pipe: &mut Pipe) -> std::io::Result<(u32, Value)> {
    let mut head = [0u8; 8];
    pipe.read_exact(&mut head)?;
    let op = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
    let len = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
    if len > 1 << 20 {
        return Err(std::io::Error::other("Discord sent too much"));
    }
    let mut buf = vec![0; len];
    pipe.read_exact(&mut buf)?;
    Ok((op, serde_json::from_slice(&buf).unwrap_or(Value::Null)))
}

fn connect() -> Option<Pipe> {
    let mut pipe = open()?;
    send(&mut pipe, 0, &json!({ "v": 1, "client_id": APP_ID })).ok()?;
    let (op, ready) = recv(&mut pipe).ok()?;
    (op == 1 && ready.get("evt").and_then(Value::as_str) == Some("READY")).then_some(pipe)
}

/// Shows this activity (or clears the status with null). Runs on its own thread: Discord can be slow to answer.
fn put(activity: Value) {
    std::thread::spawn(move || {
        let mut pipe = PIPE.lock().unwrap();
        for _ in 0..2 {
            if pipe.is_none() {
                *pipe = connect();
            }
            let Some(p) = pipe.as_mut() else { return };
            let nonce = NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_string();
            let cmd = json!({ "cmd": "SET_ACTIVITY", "args": { "pid": std::process::id(), "activity": activity }, "nonce": nonce });
            if send(p, 1, &cmd).is_ok() && recv(p).is_ok() {
                // Nothing left to show: let go of Discord, so it drops the status at once.
                if activity.is_null() {
                    *pipe = None;
                }
                return;
            }
            *pipe = None; // Discord restarted: connect again once
        }
    });
}

/// "Fabric 1.21.11", "Minecraft 1.8.9".
pub(crate) fn shown_name(inst: &Instance) -> String {
    let loader = match inst.loader.as_str() {
        "fabric" => "Fabric",
        "quilt" => "Quilt",
        "forge" => "Forge",
        "neoforge" => "NeoForge",
        _ => "Minecraft",
    };
    format!("{loader} {}", inst.version)
}

/// A game started: show it.
pub fn playing(id: &str, inst: &Instance) {
    if !crate::store::load_settings().discord_status {
        return;
    }
    // Discord wants 2 to 128 characters in each line.
    let mut details: String = inst.name.chars().take(100).collect();
    if details.chars().count() < 2 {
        details = format!("{details}  ");
    }
    let activity = json!({
        "details": details,
        "state": shown_name(inst),
        "timestamps": { "start": crate::mc::now() },
        "assets": { "large_image": LOGO, "large_text": "Anti Horizon Launcher" },
        "buttons": [{ "label": "Get Anti Horizon", "url": DOWNLOAD }],
    });
    let mut showing = SHOWING.lock().unwrap();
    showing.retain(|(x, _)| x != id);
    showing.push((id.to_string(), activity.clone()));
    put(activity);
}

/// A game closed: show the newest one still open, or nothing.
pub fn stopped(id: &str) {
    let mut showing = SHOWING.lock().unwrap();
    let before = showing.len();
    showing.retain(|(x, _)| x != id);
    if showing.len() == before {
        return;
    }
    put(showing.last().map(|(_, a)| a.clone()).unwrap_or(Value::Null));
}
