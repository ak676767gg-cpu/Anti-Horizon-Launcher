// Presets: a skin and a set of cosmetics saved together under a name, to switch to in one go, from the launcher or
// from the Presets tab of the in-game menu. They live in ~/.anti-horizon (presets.json and the skins beside it), where
// the client mod reads them too.
use crate::cosmetics::Look;
use crate::store::{e, read_json, write_json};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const MAX: usize = 24;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Preset {
    pub id: String,
    pub name: String,
    /// "classic" or "slim".
    pub variant: String,
    /// The skin file, relative to ~/.anti-horizon ("" keeps whatever skin is on).
    pub skin: String,
    #[serde(flatten)]
    pub look: Look,
    pub created: u64,
}

#[derive(Serialize)]
pub struct Shown {
    #[serde(flatten)]
    preset: Preset,
    /// The skin as a data: URL for the window ("" when the preset keeps the current skin).
    picture: String,
}

fn dir() -> PathBuf {
    crate::platform::home().join(".anti-horizon")
}

/// One change at a time: each one reads the file, changes it and writes it.
static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Presets one by one, so one that can't be read doesn't take the others with it.
fn load() -> Vec<Preset> {
    let all: Vec<serde_json::Value> = read_json(&dir().join("presets.json")).unwrap_or_default();
    all.into_iter().filter_map(|p| serde_json::from_value(p).ok()).collect()
}

/// Writes the list. A file that couldn't be read is kept beside it, never just written over.
fn store(all: &[Preset]) -> Result<(), String> {
    let path = dir().join("presets.json");
    if path.exists() && read_json::<Vec<Preset>>(&path).is_none() {
        std::fs::copy(&path, dir().join(format!("presets-damaged-{}.json", crate::mc::now()))).map_err(e)?;
    }
    write_json(&path, &all)
}

fn show(p: Preset) -> Shown {
    let picture = if p.skin.is_empty() || p.skin.contains("..") {
        String::new()
    } else {
        std::fs::read(dir().join(&p.skin))
            .ok()
            .filter(|b| b.starts_with(b"\x89PNG"))
            .map(|b| format!("data:image/png;base64,{}", crate::installed::base64(&b)))
            .unwrap_or_default()
    };
    Shown { preset: p, picture }
}

#[tauri::command]
pub fn presets_list() -> Vec<Shown> {
    load().into_iter().map(show).collect()
}

/// Saves a preset: a name, a skin (a data: URL of a 64 by 64 PNG, or "" for none) and its arm model, and cosmetics.
#[tauri::command]
pub fn preset_save(name: String, skin: String, variant: String, look: Look) -> Result<Shown, String> {
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    let mut all = load();
    if all.len() >= MAX {
        return Err(format!("You have {MAX} presets. Delete one to make room."));
    }
    let name: String = name.trim().chars().filter(|c| !c.is_control()).take(32).collect();
    let name = if name.is_empty() { format!("Preset {}", all.len() + 1) } else { name };
    let id = format!("p{}", crate::mc::now_nanos());
    let mut file = String::new();
    if let Some(b64) = skin.strip_prefix("data:image/png;base64,") {
        let png = crate::cosmetics::unbase64(b64).ok_or("That skin couldn't be read.")?;
        let ok = png.len() > 24 && png.starts_with(b"\x89PNG") && png[16..20] == 64u32.to_be_bytes() && matches!(u32::from_be_bytes([png[20], png[21], png[22], png[23]]), 64 | 32);
        if !ok {
            return Err("A skin is a 64 by 64 PNG.".into());
        }
        file = format!("preset-skins/{id}.png");
        let path = dir().join(&file);
        std::fs::create_dir_all(path.parent().unwrap_or(&dir())).map_err(e)?;
        std::fs::write(&path, &png).map_err(e)?;
    }
    let preset = Preset { id, name, variant: if variant == "slim" { "slim".into() } else { "classic".into() }, skin: file, look, created: crate::mc::now() };
    all.push(preset.clone());
    store(&all)?;
    Ok(show(preset))
}

#[tauri::command]
pub fn preset_delete(id: String) -> Result<(), String> {
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    let mut all = load();
    let Some(i) = all.iter().position(|p| p.id == id) else { return Ok(()) };
    let gone = all.remove(i);
    if !gone.skin.is_empty() && !gone.skin.contains("..") {
        let _ = std::fs::remove_file(dir().join(&gone.skin));
    }
    store(&all)
}
