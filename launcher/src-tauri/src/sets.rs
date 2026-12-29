// Mod sets: named groups of an instance's mods ("PvP", "Building", "Recording") that switch on together in one click,
// with every other mod switched off. Kept in the instance's sets.json as "file name|mod ID": an update changes the file
// name, and then the ID still finds the mod. (Older sets had file names only; the ID is added when they're next read.)
// Nothing is downloaded or deleted: a set only switches files on and off, like the Content tab's switches.
use crate::mc::{game_dir, instance_dir};
use crate::store::{read_json, write_json};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

type Sets = BTreeMap<String, Vec<String>>;

fn load(instance: &str) -> Result<Sets, String> {
    let mut sets: Sets = read_json(&instance_dir(instance)?.join("sets.json")).unwrap_or_default();
    let mut added = false;
    for entry in sets.values_mut().flatten().filter(|x| !x.contains('|')) {
        if let Some(id) = id_of(instance, entry) {
            *entry = format!("{entry}|{id}");
            added = true;
        }
    }
    if added {
        let _ = save(instance, &sets);
    }
    Ok(sets)
}

fn id_of(instance: &str, file: &str) -> Option<String> {
    let dir = game_dir(instance).ok()?.join("mods");
    crate::installed::mod_id(&dir.join(file)).or_else(|| crate::installed::mod_id(&dir.join(format!("{file}.disabled"))))
}

fn entry(instance: &str, file: String) -> String {
    match id_of(instance, &file) {
        Some(id) => format!("{file}|{id}"),
        None => file,
    }
}

/// The files here that a set means: the ones it names, and for a name that's gone, the file that is the same mod now.
fn meant(instance: &str, set: &[String], now: &[(String, bool)]) -> BTreeSet<String> {
    let mut ids: Option<Vec<(String, String)>> = None;
    let mut out = BTreeSet::new();
    for x in set {
        let (file, id) = x.split_once('|').unwrap_or((x, ""));
        if now.iter().any(|n| n.0 == file) {
            out.insert(file.to_string());
        } else if !id.is_empty() {
            let ids = ids.get_or_insert_with(|| now.iter().filter_map(|n| Some((n.0.clone(), id_of(instance, &n.0)?))).collect());
            if let Some((f, _)) = ids.iter().find(|(_, i)| i == id) {
                out.insert(f.clone());
            }
        }
    }
    out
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
    let on: BTreeSet<String> = now.iter().filter(|m| m.1).map(|m| m.0.clone()).collect();
    Ok(sets
        .iter()
        .map(|(name, list)| {
            let want = meant(&instance, list, &now);
            SetView { name: name.clone(), mods: list.len(), missing: list.len().saturating_sub(want.len()), active: want == on }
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
    sets.insert(name, mods(&instance)?.into_iter().filter(|m| m.1).map(|m| entry(&instance, m.0)).collect());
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
    let set = sets.get(&name).ok_or_else(|| "That set isn't there any more.".to_string())?;
    let dir = game_dir(&instance)?.join("mods");
    let now = mods(&instance)?;
    let want = meant(&instance, set, &now);
    // Looked at before anything is switched: a name here both on and off would cost one of the two.
    if let Some(twice) = now.iter().find(|m| m.1 && now.contains(&(m.0.clone(), false))) {
        return Err(format!("{} is here twice, once on and once off. Remove one of the two first.", twice.0));
    }
    let mut done: Vec<(std::path::PathBuf, std::path::PathBuf)> = Vec::new();
    for (base, on) in now {
        let should = want.contains(&base);
        if should == on {
            continue;
        }
        let (from, to) = if should { (format!("{base}.disabled"), base.clone()) } else { (base.clone(), format!("{base}.disabled")) };
        let (from, to) = (dir.join(from), dir.join(to));
        if let Err(err) = std::fs::rename(&from, &to) {
            // All or nothing: the ones switched so far go back.
            for (was, is) in done.iter().rev() {
                let _ = std::fs::rename(is, was);
            }
            return Err(format!("Couldn't switch {base}: {err}. Your mods are as they were."));
        }
        done.push((from, to));
    }
    Ok(done.len())
}
