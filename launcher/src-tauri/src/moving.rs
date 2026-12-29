// Moving an instance to another Minecraft version. First a check: which of its mods have a build for that version.
// Then a copy of the instance on the new version, with its worlds, settings, packs and every mod that's ready. The
// original stays as it was. Mods that aren't out yet go on a waiting list, and the launcher says when one is.
use crate::installed::{identify, local_files};
use crate::mc::{self, game_dir, instance_dir, load_instance, Instance};
use crate::mods::{build_for, change_ledger, load_ledger, mr_loaders, MODRINTH};
use crate::store::{e, read_json, text, write_json};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::AppHandle;

#[derive(Serialize, Clone)]
pub struct MoveMod {
    file: String,
    title: String,
    icon: String,
    source: String,
    project: String,
    /// Its version for the new Minecraft version, when there is one.
    version: String,
}

#[derive(Serialize)]
pub struct MoveCheck {
    target: String,
    /// Have a build for the new version: they come along, updated.
    ready: Vec<MoveMod>,
    /// Have nothing for it yet: they wait, and the launcher says when they're out.
    missing: Vec<MoveMod>,
    /// Neither Modrinth nor CurseForge knows them (added by hand): they come along switched off.
    unknown: Vec<MoveMod>,
}

/// A mod waiting for a build for its instance's version.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Waiting {
    source: String,
    project: String,
    title: String,
    icon: String,
}

fn waiting_path(instance: &str) -> Result<std::path::PathBuf, String> {
    Ok(instance_dir(instance)?.join("waiting.json"))
}

async fn check(inst: &Instance, target: &str) -> Result<MoveCheck, String> {
    let base = game_dir(&inst.id)?;
    let files = local_files(base.clone()).await?;
    let mods: Vec<_> = files.into_iter().filter(|f| f.kind == "mod").collect();
    let mut ledger = load_ledger(&inst.id);
    let learned = identify(&mods, &mut ledger).await.unwrap_or_default();
    if !learned.is_empty() {
        change_ledger(&inst.id, |l| l.extend(learned))?;
    }
    let hashes: Vec<&str> = mods.iter().map(|f| f.sha1.as_str()).collect();
    let loaders = mr_loaders(&inst.loader, target);
    let latest = if hashes.is_empty() || loaders.is_empty() {
        serde_json::Value::Null
    } else {
        let body = json!({ "hashes": hashes, "algorithm": "sha1", "loaders": loaders, "game_versions": [target] });
        crate::installed::mr_post(&format!("{MODRINTH}/version_files/update"), &body).await?
    };
    let mut out = MoveCheck { target: target.to_string(), ready: Vec::new(), missing: Vec::new(), unknown: Vec::new() };
    for f in &mods {
        let name = f.file.trim_end_matches(".disabled");
        let entry = ledger.get(name).cloned().unwrap_or_default();
        // The Anti Horizon client goes into the new instance by itself when it supports that version.
        if entry.source == "anti-horizon" {
            continue;
        }
        let mut m = MoveMod {
            file: f.file.clone(),
            // With no record of where it came from, the name the jar gives itself, then its file name.
            title: if !entry.title.is_empty() {
                entry.title.clone()
            } else {
                Some(crate::installed::meta(&base.join("mods").join(&f.file), "mod").name)
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| name.trim_end_matches(".jar").to_string())
            },
            icon: entry.icon.clone(),
            source: entry.source.clone(),
            project: entry.project.clone(),
            version: String::new(),
        };
        if let Some(v) = latest.get(&f.sha1) {
            m.source = "modrinth".into();
            m.project = text(v, "project_id");
            m.version = text(v, "version_number");
            out.ready.push(m);
        } else if entry.project.is_empty() {
            out.unknown.push(m);
        } else {
            match build_for(&entry.source, &entry.project, target, &inst.loader).await {
                Ok(Some(v)) => {
                    m.version = v;
                    out.ready.push(m);
                }
                Ok(None) => out.missing.push(m),
                // The site didn't answer about this one: it waits, and is looked up again later.
                Err(_) => out.missing.push(m),
            }
        }
    }
    let by_title = |a: &MoveMod, b: &MoveMod| a.title.to_lowercase().cmp(&b.title.to_lowercase());
    out.ready.sort_by(by_title);
    out.missing.sort_by(by_title);
    out.unknown.sort_by(by_title);
    Ok(out)
}

#[tauri::command]
pub async fn move_check(instance: String, target: String) -> Result<MoveCheck, String> {
    let inst = load_instance(&instance)?;
    if !inst.dev.is_empty() {
        return Err("The dev client runs its own project; it can't be moved.".into());
    }
    if inst.version == target {
        return Err(format!("{} is already on Minecraft {target}.", inst.name));
    }
    mc::safe_name(&target)?;
    check(&inst, &target).await
}

#[derive(Serialize)]
pub struct Moved {
    instance: Instance,
    /// Mods that couldn't be added (the download failed), by title.
    failed: Vec<String>,
    waiting: usize,
}

/// Makes "<name> (<version>)" on the new version, copies everything but the mods, then adds each mod that's ready
/// at its build for that version.
#[tauri::command]
pub async fn move_instance(app: AppHandle, instance: String, target: String) -> Result<Moved, String> {
    let inst = load_instance(&instance)?;
    if !inst.dev.is_empty() {
        return Err("The dev client runs its own project; it can't be moved.".into());
    }
    if mc::is_running(&instance) {
        return Err("Close Minecraft first, so the worlds are copied whole.".into());
    }
    mc::safe_name(&target)?;
    let plan = check(&inst, &target).await?;
    let loader_version = if inst.loader == "vanilla" {
        String::new()
    } else {
        mc::get_loader_versions(inst.loader.clone(), target.clone())
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| format!("{} has no build for Minecraft {target} yet.", crate::mods::loader_label(&inst.loader)))?
    };
    // "Survival (1.21.4)" becomes "Survival (1.21.11)"; "Survival (modded)" keeps its own words.
    let base: String = inst.name.strip_suffix(&format!(" ({})", inst.version)).unwrap_or(&inst.name).chars().take(36).collect();
    // One that was only ever called by its version takes the new one's.
    let name = if base == inst.version { String::new() } else { format!("{base} ({target})") };
    let mut new = mc::create_instance(name, target.clone(), inst.loader.clone(), loader_version)?;
    new.memory_mb = inst.memory_mb;
    crate::pictures::carry(&instance, &mut new);
    mc::save_instance(&new)?;
    let id = new.id.clone();
    let (from, to) = (game_dir(&instance)?, game_dir(&id)?);
    let report = app.clone();
    let copy_id = id.clone();
    crate::mods::unfinished_copy(&id, true);
    let copied = tokio::task::spawn_blocking(move || crate::imports::copy_game(&report, &copy_id, &from, &to, &["mods"])).await.map_err(e)?;
    let missed = match copied {
        Ok((missed, _)) => missed,
        Err(err) => {
            mc::progress(&app, &id, "Ready", 0, 0);
            let _ = std::fs::remove_dir_all(instance_dir(&id)?);
            return Err(err);
        }
    };
    // Mod sets find their mods by what they are, so they work with the new files too.
    let _ = std::fs::copy(instance_dir(&instance)?.join("sets.json"), instance_dir(&id)?.join("sets.json"));
    // The packs came along: what's known about them (name, icon, where from) does too.
    let packs = load_ledger(&instance);
    let _ = change_ledger(&id, |l| {
        for (file, entry) in packs {
            if !file.to_ascii_lowercase().ends_with(".jar") {
                l.insert(file, entry);
            }
        }
    });

    let mut failed = missed;
    let mut off = Vec::new();
    let total = plan.ready.len();
    for (i, m) in plan.ready.iter().enumerate() {
        mc::progress(&app, &id, "Adding mods", i, total);
        // Already here as something another mod needed.
        if load_ledger(&id).values().any(|x| x.source == m.source && x.project == m.project) {
            continue;
        }
        match crate::mods::install_mod(id.clone(), m.source.clone(), m.project.clone(), "mod".into(), m.title.clone(), m.icon.clone(), None).await {
            Ok(files) => {
                // Switched off in the old instance: switched off here too.
                if m.file.ends_with(".disabled") {
                    off.extend(files.files.first().cloned());
                }
            }
            Err(_) => failed.push(m.title.clone()),
        }
    }
    // Only once all are in: a mod that needs one of these switches it on while it's added.
    for f in off {
        if game_dir(&id)?.join("mods").join(&f).is_file() {
            let _ = crate::mods::toggle_mod(id.clone(), "mod".into(), f);
        }
    }
    // Files no site knows come along switched off: the player can try them.
    let (old_mods, new_mods) = (game_dir(&instance)?.join("mods"), game_dir(&id)?.join("mods"));
    for m in &plan.unknown {
        let off = format!("{}.disabled", m.file.trim_end_matches(".disabled"));
        let _ = std::fs::create_dir_all(&new_mods);
        let _ = std::fs::copy(old_mods.join(&m.file), new_mods.join(off));
    }
    let waiting: Vec<Waiting> = plan
        .missing
        .iter()
        .map(|m| Waiting { source: m.source.clone(), project: m.project.clone(), title: m.title.clone(), icon: m.icon.clone() })
        .collect();
    if !waiting.is_empty() {
        write_json(&waiting_path(&id)?, &waiting)?;
    }
    crate::mods::unfinished_copy(&id, false);
    mc::progress(&app, &id, "Ready", 0, 0);
    Ok(Moved { instance: load_instance(&id)?, failed, waiting: waiting.len() })
}

#[derive(Serialize)]
pub struct Arrived {
    instance: String,
    instance_name: String,
    source: String,
    project: String,
    title: String,
    icon: String,
    version: String,
}

/// Mods on any instance's waiting list that now have a build for it. Ones added since (by hand, or as something
/// another mod needed) leave the list.
#[tauri::command]
pub async fn waiting_check() -> Result<Vec<Arrived>, String> {
    let mut out = Vec::new();
    let mut trouble = None;
    for view in mc::list_instances() {
        let inst = view.inst().clone();
        let Ok(path) = waiting_path(&inst.id) else { continue };
        let Some(list) = read_json::<Vec<Waiting>>(&path) else { continue };
        let ledger = load_ledger(&inst.id);
        let still: Vec<Waiting> = list.into_iter().filter(|w| !ledger.values().any(|x| x.project == w.project && x.source == w.source)).collect();
        for w in &still {
            let found = match build_for(&w.source, &w.project, &inst.version, &inst.loader).await {
                Ok(v) => v,
                Err(why) => {
                    trouble = Some(why);
                    None
                }
            };
            if let Some(version) = found {
                out.push(Arrived {
                    instance: inst.id.clone(),
                    instance_name: inst.name.clone(),
                    source: w.source.clone(),
                    project: w.project.clone(),
                    title: w.title.clone(),
                    icon: w.icon.clone(),
                    version,
                });
            }
        }
        // One you forgot while this was looking stays forgotten.
        let now: Vec<Waiting> = read_json(&path).unwrap_or_default();
        let still: Vec<Waiting> = still.into_iter().filter(|w| now.iter().any(|n| n.project == w.project && n.source == w.source)).collect();
        out.retain(|a| a.instance != inst.id || still.iter().any(|w| w.project == a.project && w.source == a.source));
        let _ = if still.is_empty() { std::fs::remove_file(&path).map_err(e) } else { write_json(&path, &still) };
    }
    // Nothing found and at least one couldn't be looked up: that isn't the same as nothing new.
    match trouble {
        Some(why) if out.is_empty() => Err(why),
        _ => Ok(out),
    }
}

/// What's still waiting in one instance (its Options tab lists them).
#[tauri::command]
pub fn waiting_list(instance: String) -> Vec<Waiting> {
    waiting_path(&instance).ok().and_then(|p| read_json(&p)).unwrap_or_default()
}

/// Takes a mod off an instance's waiting list (added, or the player gave up on it).
#[tauri::command]
pub fn waiting_forget(instance: String, project: String) -> Result<(), String> {
    let path = waiting_path(&instance)?;
    let list: Vec<Waiting> = read_json(&path).unwrap_or_default();
    let still: Vec<Waiting> = list.into_iter().filter(|w| w.project != project).collect();
    if still.is_empty() {
        let _ = std::fs::remove_file(&path);
        Ok(())
    } else {
        write_json(&path, &still)
    }
}
