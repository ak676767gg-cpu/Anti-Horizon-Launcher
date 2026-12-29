// Storage: how much room each instance takes (and on what: mods, worlds, backups, screenshots, logs), what all
// instances share (game versions, libraries, sounds and textures, Java), and a way to clear what's safe to clear:
// old logs and crash reports, the download cache, and game versions no instance uses. Everything cleared goes to the
// Recycle Bin or the Trash.
use crate::mc::{list_instances, Instance};
use crate::store::{read_json, root};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

fn size_of(p: &Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(p) else { return 0 };
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    std::fs::read_dir(p).into_iter().flatten().flatten().map(|x| size_of(&x.path())).sum()
}

#[derive(Serialize)]
struct InstanceUse {
    id: String,
    name: String,
    total: u64,
    mods: u64,
    worlds: u64,
    backups: u64,
    screenshots: u64,
    logs: u64,
}

/// Game versions some instance uses: its own version, its loader profile, and what that profile builds on.
fn used_versions(list: &[Instance]) -> HashSet<String> {
    let mut used = HashSet::new();
    for inst in list {
        for id in [&inst.version, &inst.profile] {
            if id.is_empty() {
                continue;
            }
            used.insert(id.clone());
            let json: Option<Value> = read_json(&root().join("versions").join(id).join(format!("{id}.json")));
            if let Some(parent) = json.as_ref().and_then(|v| v.get("inheritsFrom")).and_then(Value::as_str) {
                used.insert(parent.to_string());
            }
        }
    }
    used
}

fn unused_versions(list: &[Instance]) -> Vec<PathBuf> {
    let used = used_versions(list);
    std::fs::read_dir(root().join("versions"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|d| d.path().is_dir() && !used.contains(&d.file_name().to_string_lossy().into_owned()))
        .map(|d| d.path())
        .collect()
}

/// Sounds and textures, and Javas, that no version still in use asks for. Nothing when a list they're looked up in can't
/// be read: then it isn't sure.
fn loose(list: &[Instance]) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let assets = root().join("assets");
    let (mut indexes, mut javas) = (HashSet::new(), HashSet::from(["manifests".to_string(), "java-runtime-delta".to_string()]));
    for id in used_versions(list) {
        let Some(v) = read_json::<Value>(&root().join("versions").join(&id).join(format!("{id}.json"))) else { continue };
        for (at, set) in [("/assetIndex/id", &mut indexes), ("/javaVersion/component", &mut javas)] {
            set.extend(v.pointer(at).and_then(Value::as_str).map(String::from));
        }
        if v.get("inheritsFrom").is_none() && v.get("javaVersion").is_none() {
            javas.insert("jre-legacy".into());
        }
    }
    let java = std::fs::read_dir(root().join("runtime")).into_iter().flatten().flatten().map(|d| d.path())
        .filter(|p| p.is_dir() && !javas.contains(&*p.file_name().unwrap_or_default().to_string_lossy())).collect();
    let mut wanted = HashSet::new();
    for id in &indexes {
        let path = assets.join("indexes").join(format!("{id}.json"));
        if !path.exists() {
            continue; // not downloaded yet
        }
        let Some(v) = read_json::<Value>(&path) else { return (Vec::new(), java) };
        wanted.extend(v.get("objects").and_then(Value::as_object).into_iter().flat_map(|o| o.values()).filter_map(|o| o.get("hash")?.as_str().map(String::from)));
    }
    let files = std::fs::read_dir(assets.join("objects")).into_iter().flatten().flatten().flat_map(|d| std::fs::read_dir(d.path()).into_iter().flatten().flatten())
        .filter(|f| !wanted.contains(&*f.file_name().to_string_lossy())).map(|f| f.path()).collect();
    (files, java)
}

/// Each instance's logs and crash reports.
fn log_dirs(list: &[Instance]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for inst in list {
        if let Ok(game) = crate::mc::game_dir(&inst.id) {
            for d in ["logs", "crash-reports"] {
                if game.join(d).is_dir() {
                    out.push(game.join(d));
                }
            }
        }
    }
    out
}

#[tauri::command(async)]
pub fn storage_usage() -> Value {
    let list: Vec<Instance> = list_instances().into_iter().map(|v| v.inst().clone()).collect();
    let mut instances: Vec<InstanceUse> = list
        .iter()
        .filter_map(|inst| {
            let dir = crate::mc::instance_dir(&inst.id).ok()?;
            let game = crate::mc::game_dir(&inst.id).ok()?;
            Some(InstanceUse {
                id: inst.id.clone(),
                name: inst.name.clone(),
                total: size_of(&dir),
                mods: size_of(&game.join("mods")) + size_of(&game.join("resourcepacks")) + size_of(&game.join("shaderpacks")),
                worlds: size_of(&game.join("saves")),
                backups: size_of(&dir.join("backups")),
                screenshots: size_of(&game.join("screenshots")) + size_of(&game.join("replays")),
                logs: size_of(&game.join("logs")) + size_of(&game.join("crash-reports")),
            })
        })
        .collect();
    instances.sort_by_key(|i| std::cmp::Reverse(i.total));
    let unused: Vec<PathBuf> = unused_versions(&list);
    let (sounds, javas) = loose(&list);
    let logs: u64 = log_dirs(&list).iter().map(|d| size_of(d)).sum();
    json!({
        "instances": instances,
        "versions": size_of(&root().join("versions")),
        "libraries": size_of(&root().join("libraries")),
        "assets": size_of(&root().join("assets")),
        "java": size_of(&root().join("runtime")),
        "cache": size_of(&root().join("cache")),
        "logs": logs,
        "unused": unused.iter().map(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()).collect::<Vec<_>>(),
        "unusedSize": unused.iter().chain(&sounds).chain(&javas).map(|p| size_of(p)).sum::<u64>(),
    })
}

/// What a clean-up did: the bytes freed, and how many files or folders couldn't be cleared.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Cleaned {
    freed: u64,
    left: usize,
}

/// Clears one kind of thing ("logs", "cache" or "versions") into the Recycle Bin or Trash; returns the bytes freed.
#[tauri::command(async)]
pub fn storage_clean(what: String) -> Result<Cleaned, String> {
    let _hold = crate::mc::hold_installs().ok_or("A version is being set up. Try again when it's done.")?;
    let list: Vec<Instance> = list_instances().into_iter().map(|v| v.inst().clone()).collect();
    if list.iter().any(|i| crate::mc::is_running(&i.id)) && what != "cache" {
        return Err("Close Minecraft first.".into());
    }
    if what == "cache" && crate::mods::packs_busy() {
        return Err("A modpack is being installed from there. Try again when it's done.".into());
    }
    let targets: Vec<PathBuf> = match what.as_str() {
        // The newest log of each instance stays (it's the one the crash helper reads).
        "logs" => log_dirs(&list)
            .into_iter()
            .flat_map(|d| std::fs::read_dir(d).into_iter().flatten().flatten().map(|f| f.path()))
            .filter(|p| p.file_name().map(|n| n != "latest.log").unwrap_or(false))
            .collect(),
        "cache" => std::fs::read_dir(root().join("cache")).into_iter().flatten().flatten().map(|f| f.path()).collect(),
        "versions" => {
            let (sounds, javas) = loose(&list);
            // Thousands of small files: they go to the bin as one folder.
            let bag = root().join("assets").join("unused");
            for f in &sounds {
                let _ = std::fs::create_dir_all(&bag);
                let _ = std::fs::rename(f, bag.join(f.file_name().unwrap_or_default()));
            }
            unused_versions(&list).into_iter().chain(javas).chain(bag.is_dir().then_some(bag)).collect()
        }
        _ => return Err("Nothing to clear there.".into()),
    };
    let mut done = Cleaned::default();
    for t in targets {
        let n = size_of(&t);
        if crate::mc::to_recycle_bin(&t).is_ok() {
            done.freed += n;
        } else {
            done.left += 1;
        }
    }
    Ok(done)
}
