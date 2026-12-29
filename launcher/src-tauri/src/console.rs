// The console: what a running game prints, shown live in the launcher and saved to the instance's logs folder.
// Minecraft's own logging config prints XML events (meant for launchers to read); those become plain lines here.
use serde_json::json;
use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// How many lines the console keeps per instance; older ones are still in the log file.
const KEEP: usize = 5000;

/// The longest one line can be; the rest of it is skipped.
const LINE_MAX: u64 = 1 << 20;
/// The most one run writes to its log file.
const FILE_MAX: usize = 100 << 20;

/// Sign-in tokens of this run, which never belong in a log people share.
static HIDDEN: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn hide(token: &str) {
    let mut all = HIDDEN.lock().unwrap_or_else(|p| p.into_inner());
    if token.len() >= 16 && !all.iter().any(|t| t == token) {
        all.push(token.to_string());
    }
}

pub fn masked(text: &str) -> String {
    let all = HIDDEN.lock().unwrap_or_else(|p| p.into_inner());
    all.iter().fold(text.to_string(), |text, token| if text.contains(token.as_str()) { text.replace(token.as_str(), "(sign-in hidden)") } else { text })
}

/// Reads one line, up to LINE_MAX of it. False at the end.
fn next_line(reader: &mut impl BufRead, buf: &mut Vec<u8>) -> std::io::Result<bool> {
    buf.clear();
    if reader.by_ref().take(LINE_MAX).read_until(b'\n', buf)? == 0 {
        return Ok(false);
    }
    if buf.len() as u64 == LINE_MAX && !buf.ends_with(b"\n") {
        loop {
            let (skip, end) = {
                let more = reader.fill_buf()?;
                match more.iter().position(|b| *b == b'\n') {
                    Some(i) => (i + 1, true),
                    None => (more.len(), more.is_empty()),
                }
            };
            reader.consume(skip);
            if end {
                break;
            }
        }
        // The cut could be in the middle of a token.
        buf.truncate(buf.len() - 8192);
        buf.extend_from_slice(b" ... (line cut)");
    }
    Ok(true)
}

static LOGS: Mutex<Vec<(String, VecDeque<String>)>> = Mutex::new(Vec::new());

fn with_log<R>(id: &str, f: impl FnOnce(&mut VecDeque<String>) -> R) -> R {
    let mut logs = LOGS.lock().unwrap();
    if let Some(i) = logs.iter().position(|(x, _)| x == id) {
        return f(&mut logs[i].1);
    }
    logs.push((id.to_string(), VecDeque::new()));
    let last = logs.len() - 1;
    f(&mut logs[last].1)
}

/// Starts a fresh console for an instance that is about to launch.
pub fn reset(app: &AppHandle, id: &str) {
    with_log(id, VecDeque::clear);
    let _ = app.emit("game-log", json!({ "id": id, "reset": true, "lines": [] }));
}

/// Adds the launcher's own notes (what it is doing) to the console.
pub fn note(app: &AppHandle, id: &str, line: &str) {
    push(app, id, vec![format!("[{}] [Launcher] {line}", clock())]);
}

fn push(app: &AppHandle, id: &str, lines: Vec<String>) {
    if lines.is_empty() {
        return;
    }
    with_log(id, |log| {
        log.extend(lines.iter().cloned());
        while log.len() > KEEP {
            log.pop_front();
        }
    });
    let _ = app.emit("game-log", json!({ "id": id, "lines": lines }));
}

#[tauri::command]
pub fn get_game_log(id: String) -> Vec<String> {
    with_log(&id, |log| log.iter().cloned().collect())
}

/// Reads a process's output on background threads. Every line goes to `file` and, a few times a second, to the console.
pub fn pipe(app: &AppHandle, id: &str, child: &mut std::process::Child, file: File) {
    let (tx, rx) = mpsc::channel::<String>();
    let readers: Vec<Box<dyn Read + Send>> = [
        child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
        child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    .collect();
    for reader in readers {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(reader);
            let mut events = XmlEvents::default();
            let mut buf = Vec::new();
            loop {
                match next_line(&mut reader, &mut buf) {
                    Ok(false) | Err(_) => {
                        // The game ended in the middle of a message: what there is of it often says why.
                        for out in events.rest() {
                            let _ = tx.send(out);
                        }
                        break;
                    }
                    Ok(true) => {
                        let line = masked(&String::from_utf8_lossy(&buf));
                        for out in events.feed(line.trim_end_matches(['\r', '\n'])) {
                            if tx.send(out).is_err() {
                                return;
                            }
                        }
                    }
                }
            }
        });
    }
    drop(tx);
    let (app, id) = (app.clone(), id.to_string());
    std::thread::spawn(move || {
        let mut file = file;
        let mut batch: Vec<String> = Vec::new();
        let mut written = 0usize;
        loop {
            let done = match rx.recv_timeout(Duration::from_millis(120)) {
                Ok(line) => {
                    if written < FILE_MAX {
                        let _ = writeln!(file, "{line}");
                        written += line.len() + 1;
                        if written >= FILE_MAX {
                            let _ = writeln!(file, "[Launcher] This log is full. The console still shows new lines.");
                        }
                    }
                    batch.push(line);
                    if batch.len() < 500 {
                        continue;
                    }
                    false
                }
                Err(RecvTimeoutError::Timeout) => false,
                Err(RecvTimeoutError::Disconnected) => true,
            };
            push(&app, &id, std::mem::take(&mut batch));
            if done {
                let _ = file.flush();
                break;
            }
        }
    });
}

/// Turns Minecraft's XML log events into "[time] [thread/LEVEL]: message" lines. Anything else passes through.
#[derive(Default)]
struct XmlEvents {
    event: Option<String>,
}

impl XmlEvents {
    /// A message that never got its end, as it is.
    fn rest(&mut self) -> Vec<String> {
        let Some(event) = self.event.take() else { return Vec::new() };
        let text = event.split("<![CDATA[").skip(1).map(|t| t.split("]]>").next().unwrap_or_default()).collect::<Vec<_>>().join("\n");
        (if text.trim().is_empty() { event.as_str() } else { text.as_str() }).lines().filter(|l| !l.trim().is_empty()).map(String::from).collect()
    }

    fn feed(&mut self, line: &str) -> Vec<String> {
        if let Some(event) = &mut self.event {
            event.push('\n');
            event.push_str(line);
        } else if line.trim_start().starts_with("<log4j:Event") {
            self.event = Some(line.to_string());
        } else {
            return if line.trim().is_empty() { Vec::new() } else { vec![line.to_string()] };
        }
        let finished = self.event.as_deref().is_some_and(|e| e.contains("</log4j:Event>"));
        if !finished {
            // A runaway event (no closing tag) is shown as it is rather than held forever.
            if self.event.as_ref().is_some_and(|e| e.len() > 200_000) {
                return self.event.take().map(|e| e.lines().map(String::from).collect()).unwrap_or_default();
            }
            return Vec::new();
        }
        let event = self.event.take().unwrap_or_default();
        let level = attr(&event, "level").unwrap_or("INFO");
        let thread = attr(&event, "thread").unwrap_or("main");
        let mut out: Vec<String> = Vec::new();
        let message = cdata(&event, "log4j:Message").unwrap_or_default();
        let mut lines = message.lines();
        out.push(format!("[{}] [{thread}/{level}]: {}", clock(), lines.next().unwrap_or_default()));
        out.extend(lines.map(String::from));
        if let Some(trace) = cdata(&event, "log4j:Throwable") {
            out.extend(trace.lines().filter(|l| !l.trim().is_empty()).map(String::from));
        }
        out
    }
}

fn attr<'a>(event: &'a str, name: &str) -> Option<&'a str> {
    let key = format!(" {name}=\"");
    let start = event.find(&key)? + key.len();
    let len = event[start..].find('"')?;
    Some(&event[start..start + len])
}

fn cdata(event: &str, tag: &str) -> Option<String> {
    let open = event.find(&format!("<{tag}>"))?;
    let rest = &event[open..];
    let start = rest.find("<![CDATA[")? + "<![CDATA[".len();
    let end = rest[start..].find("]]>")?;
    Some(rest[start..start + end].to_string())
}

/// The local time as HH:MM:SS.
fn clock() -> String {
    let (h, m, s) = crate::platform::local_time();
    format!("{h:02}:{m:02}:{s:02}")
}

#[cfg(test)]
mod tests {
    use super::{hide, masked, next_line, XmlEvents, LINE_MAX};

    #[test]
    fn tokens_are_hidden() {
        hide("a-very-secret-token-1234");
        assert_eq!(masked("--accessToken a-very-secret-token-1234 --x"), "--accessToken (sign-in hidden) --x");
        hide("");
        assert_eq!(masked("plain"), "plain");
    }

    #[test]
    fn endless_lines_are_cut() {
        let mut text = vec![b'a'; LINE_MAX as usize * 3];
        text.extend_from_slice(b"\nnext\n");
        let mut reader = std::io::BufReader::new(&text[..]);
        let mut buf = Vec::new();
        assert!(next_line(&mut reader, &mut buf).unwrap());
        assert!(buf.len() < LINE_MAX as usize && buf.ends_with(b"(line cut)"));
        assert!(next_line(&mut reader, &mut buf).unwrap());
        assert_eq!(buf, b"next\n");
        assert!(!next_line(&mut reader, &mut buf).unwrap());
    }

    #[test]
    fn xml_events_become_lines() {
        let mut x = XmlEvents::default();
        assert!(x.feed(r#"<log4j:Event logger="net.minecraft.client.Minecraft" timestamp="1" level="WARN" thread="Render thread">"#).is_empty());
        assert!(x.feed("  <log4j:Message><![CDATA[first line").is_empty());
        assert!(x.feed("second line]]></log4j:Message>").is_empty());
        let out = x.feed("</log4j:Event>");
        assert_eq!(out.len(), 2);
        assert!(out[0].ends_with("[Render thread/WARN]: first line"), "{}", out[0]);
        assert_eq!(out[1], "second line");
        assert_eq!(x.feed("[12:00:00] [main/INFO] plain"), vec!["[12:00:00] [main/INFO] plain".to_string()]);
        assert!(x.feed("   ").is_empty());
    }

    #[test]
    fn throwables_are_kept() {
        let mut x = XmlEvents::default();
        let one = r#"<log4j:Event logger="a" timestamp="1" level="ERROR" thread="main"><log4j:Message><![CDATA[Crashed]]></log4j:Message><log4j:Throwable><![CDATA[java.lang.Boom
	at a.b(C.java:1)
]]></log4j:Throwable></log4j:Event>"#;
        let mut out = Vec::new();
        for l in one.lines() {
            out.extend(x.feed(l));
        }
        assert_eq!(out.len(), 3, "{out:?}");
        assert!(out[0].ends_with("[main/ERROR]: Crashed"));
        assert_eq!(out[1], "java.lang.Boom");
        assert_eq!(out[2], "\tat a.b(C.java:1)");
    }
}

/// Opens an instance's console in a window of its own, so it can sit beside the game or on another screen.
/// One window per instance: asking again brings the open one forward. Async, because building a window
/// from a command that runs on the main thread deadlocks on Windows.
#[tauri::command]
pub async fn console_window(app: AppHandle, id: String, name: String) -> Result<(), String> {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    // Window labels take letters, digits, '-' and '_'; anything else (and '_' itself) is spelled out in hex,
    // so two instance ids never share a window.
    let mut label = String::from("console-");
    for c in id.chars() {
        if c.is_ascii_alphanumeric() || c == '-' {
            label.push(c);
        } else {
            label.push_str(&format!("_{:x}", c as u32));
        }
    }
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let script = format!("window.__AH_CONSOLE__ = {};", serde_json::to_string(&id).map_err(|e| e.to_string())?);
    let title = if name.trim().is_empty() { "Console".to_string() } else { format!("{} \u{b7} Console", name.trim()) };
    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("console.html".into()))
        .title(title)
        .inner_size(1000.0, 680.0)
        .min_inner_size(560.0, 360.0)
        .theme(Some(tauri::Theme::Dark))
        .background_color(tauri::window::Color(14, 15, 20, 255))
        .initialization_script(&script)
        .build()
        .map_err(|e| e.to_string())?;
    crate::platform::taskbar_icon(&window);
    Ok(())
}
