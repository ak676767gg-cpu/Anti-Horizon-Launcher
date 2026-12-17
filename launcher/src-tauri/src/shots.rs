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

#[tauri::command(async)]
pub fn list_screenshots() -> Vec<Shot> {
    let mut out = Vec::new();
    for view in list_instances() {
        let inst = view.inst();
        let Ok(dir) = game_dir(&inst.id).map(|g| g.join("screenshots")) else { continue };
        for f in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = f.file_name().to_string_lossy().into_owned();
            if !is_picture(&name) {
                continue;
            }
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
    let file = safe_file(file)?;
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
