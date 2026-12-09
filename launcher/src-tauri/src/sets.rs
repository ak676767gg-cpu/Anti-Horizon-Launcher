// Mod sets: named groups of an instance's mods ("PvP", "Building", "Recording") that switch on together in one click,
// with every other mod switched off. Kept in the instance's sets.json as the mods' file names. Nothing is downloaded
// or deleted: a set only switches files on and off, like the Content tab's switches.
use crate::mc::{game_dir, instance_dir};
use crate::store::{read_json, write_json};
use serde::Serialize;
use std::collections::BTreeMap;

type Sets = BTreeMap<String, Vec<String>>;

fn load(instance: &str) -> Result<Sets, String> {
    Ok(read_json(&instance_dir(instance)?.join("sets.json")).unwrap_or_default())
}

fn save(instance: &str, sets: &Sets) -> Result<(), String> {
    write_json(&instance_dir(instance)?.join("sets.json"), sets)
}

/// Every mod file in the instance, with whether it's on: (name without .disabled, on).
fn mods(instance: &str) -> Result<Vec<(String, bool)>, String> {
    Ok(std::fs::read_dir(game_dir(instance)?.join("mods"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|f| f.path().is_file())
        .filter_map(|f| {
            let name = f.file_name().to_string_lossy().into_owned();
            let on = !name.ends_with(".disabled");
            let base = name.trim_end_matches(".disabled").to_string();
            (base.ends_with(".jar") || base.ends_with(".zip")).then_some((base, on))
        })
        .collect())
}

#[derive(Serialize)]
pub struct SetView {
    name: String,
    mods: usize,
    /// Mods in the set that aren't in the instance any more.
    missing: usize,
    /// The mods switched on now are exactly this set.
    active: bool,
}

#[tauri::command(async)]
pub fn list_sets(instance: String) -> Result<Vec<SetView>, String> {
    let sets = load(&instance)?;
    let now = mods(&instance)?;
    let mut on: Vec<&String> = now.iter().filter(|m| m.1).map(|m| &m.0).collect();
    on.sort();
    Ok(sets
        .iter()
        .map(|(name, list)| {
            let mut want: Vec<&String> = list.iter().filter(|m| now.iter().any(|n| &n.0 == *m)).collect();
            want.sort();
            SetView { name: name.clone(), mods: list.len(), missing: list.len() - want.len(), active: want == on }
        })
        .collect())
}

/// Saves the mods switched on now as a set (replacing one with the same name).
#[tauri::command(async)]
pub fn save_set(instance: String, name: String) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() || name.chars().count() > 32 {
        return Err("Give the set a name (up to 32 letters).".into());
    }
    let mut sets = load(&instance)?;
    if sets.len() >= 24 && !sets.contains_key(&name) {
        return Err("That's a lot of sets: delete one first.".into());
    }
    sets.insert(name, mods(&instance)?.into_iter().filter(|m| m.1).map(|m| m.0).collect());
    save(&instance, &sets)
}

#[tauri::command(async)]
pub fn delete_set(instance: String, name: String) -> Result<(), String> {
    let mut sets = load(&instance)?;
    sets.remove(&name);
    save(&instance, &sets)
}

/// Switches on the set's mods and switches off the rest. Returns how many files changed.
#[tauri::command(async)]
pub fn apply_set(instance: String, name: String) -> Result<usize, String> {
    if crate::mc::is_running(&instance) {
        return Err("Close Minecraft before switching mod sets.".into());
    }
    let sets = load(&instance)?;
    let want = sets.get(&name).ok_or_else(|| "That set isn't there any more.".to_string())?;
    let dir = game_dir(&instance)?.join("mods");
    let mut changed = 0;
    for (base, on) in mods(&instance)? {
        let should = want.contains(&base);
        if should == on {
            continue;
        }
        let (from, to) = if should { (format!("{base}.disabled"), base.clone()) } else { (base.clone(), format!("{base}.disabled")) };
        std::fs::rename(dir.join(&from), dir.join(&to)).map_err(|err| format!("Couldn't switch {base}: {err}"))?;
        changed += 1;
    }
    Ok(changed)
}
