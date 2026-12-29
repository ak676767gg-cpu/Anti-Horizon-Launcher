// The Screenshots page: every instance's screenshots (F2 in game) and saved replays in one place, newest first, with
// open, show in folder, copy and delete. The pictures reach the window through the launcher's own "ahshot" address,
// which serves only image files from instances' screenshots folders and nothing else.
use crate::mc::{game_dir, list_instances, safe_name};
use crate::mods::safe_file;
use serde::Serialize;
use std::time::UNIX_EPOCH;

#[derive(Serialize)]
pub struct Shot {
    instance: String,
    instance_name: String,
    file: String,
    modified: u64,
    size: u64,
}

fn is_picture(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.ends_with(".png") || n.ends_with(".jpg") || n.ends_with(".jpeg")
}

/// Pictures in the folder and in folders inside it ("builds/castle.png").
fn walk(dir: &std::path::Path, at: &str, depth: u8, out: &mut Vec<(String, std::fs::DirEntry)>) {
    for f in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = format!("{at}{}", f.file_name().to_string_lossy());
        match f.file_type() {
            Ok(t) if t.is_dir() && depth < 4 => walk(&f.path(), &format!("{name}/"), depth + 1, out),
            Ok(t) if t.is_file() && is_picture(&name) => out.push((name, f)),
            _ => {}
        }
    }
}

#[tauri::command(async)]
pub fn list_screenshots() -> Vec<Shot> {
    let mut out = Vec::new();
    for view in list_instances() {
        let inst = view.inst();
        let Ok(dir) = game_dir(&inst.id).map(|g| g.join("screenshots")) else { continue };
        let mut found = Vec::new();
        walk(&dir, "", 0, &mut found);
        for (name, f) in found {
            let meta = f.metadata().ok();
            out.push(Shot {
                instance: inst.id.clone(),
                instance_name: inst.name.clone(),
                file: name,
                modified: meta.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0),
                size: meta.map(|m| m.len()).unwrap_or(0),
            });
        }
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.modified));
    out
}

fn path(instance: &str, file: &str) -> Result<std::path::PathBuf, String> {
    safe_name(instance)?;
    let file = file.split('/').map(|part| safe_file(part).map(|p| p.to_string())).collect::<Result<Vec<_>, _>>()?.join("/");
    if !is_picture(&file) {
        return Err("That isn't a screenshot.".into());
    }
    let p = game_dir(instance)?.join("screenshots").join(file);
    if !p.is_file() {
        return Err("That screenshot isn't there any more.".into());
    }
    Ok(p)
}

#[tauri::command]
pub fn open_screenshot(instance: String, file: String) -> Result<(), String> {
    crate::platform::open(&path(&instance, &file)?);
    Ok(())
}

#[tauri::command]
pub fn reveal_screenshot(instance: String, file: String) -> Result<(), String> {
    crate::platform::reveal(&path(&instance, &file)?);
    Ok(())
}

#[tauri::command(async)]
pub fn delete_screenshot(instance: String, file: String) -> Result<(), String> {
    crate::mc::to_recycle_bin(&path(&instance, &file)?)
}

/// Saves a framed copy (a JPEG in base64, made in the window) beside the screenshot it came from. Answers with its name.
#[tauri::command(async)]
pub fn save_framed_screenshot(instance: String, file: String, data: String) -> Result<String, String> {
    let from = path(&instance, &file)?;
    let bytes = crate::cosmetics::unbase64(&data)
        .filter(|b| b.starts_with(&[0xFF, 0xD8, 0xFF]) && b.len() <= 40 * 1024 * 1024)
        .ok_or("The framed picture couldn't be made.")?;
    let stem = from.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    for n in 1..1000 {
        let name = if n == 1 { format!("{stem}-framed.jpg") } else { format!("{stem}-framed-{n}.jpg") };
        // create_new never writes over a picture that's already there.
        match std::fs::OpenOptions::new().write(true).create_new(true).open(from.with_file_name(&name)) {
            Ok(mut f) => {
                if let Err(err) = std::io::Write::write_all(&mut f, &bytes) {
                    drop(f);
                    let _ = std::fs::remove_file(from.with_file_name(&name));
                    return Err(crate::store::e(err));
                }
                return Ok(name);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(crate::store::e(err)),
        }
    }
    Err("There are too many framed copies of this one. Delete a few first.".into())
}

/// Opens an instance's replays folder (instant replays from the client's replay key).
#[tauri::command]
pub fn open_replays(instance: String) -> Result<(), String> {
    let dir = game_dir(&instance)?.join("replays");
    std::fs::create_dir_all(&dir).map_err(crate::store::e)?;
    crate::platform::open(&dir);
    Ok(())
}

/// The "ahshot" address: /<instance>/<file> answers with that screenshot, /.picture/<instance> with the picture its player
/// gave it, anything else with 404.
pub fn serve(request: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let raw = request.uri().path().trim_start_matches('/');
    let decoded = percent_decode(raw);
    let found = decoded
        .split_once('/')
        .and_then(|(inst, file)| if inst == ".picture" { crate::pictures::file(file).ok() } else { path(inst, file).ok() })
        .and_then(|p| std::fs::read(&p).ok().map(|b| (p, b)));
    match found {
        Some((p, bytes)) => {
            let png = p.extension().map(|x| x.eq_ignore_ascii_case("png")).unwrap_or(false);
            tauri::http::Response::builder()
                .header("Content-Type", if png { "image/png" } else { "image/jpeg" })
                .header("Access-Control-Allow-Origin", "*")
                .header("Cache-Control", "max-age=3600")
                .body(bytes)
                .unwrap_or_default()
        }
        None => tauri::http::Response::builder().status(404).body(Vec::new()).unwrap_or_default(),
    }
}

fn percent_decode(s: &str) -> String {
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
