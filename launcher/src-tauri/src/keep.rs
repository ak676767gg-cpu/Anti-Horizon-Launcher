// The saved setup: a copy of what someone has in the launcher, kept in a folder of its own (AntiHorizonKeep, next to the
// launcher's), so it can all come back after the launcher's folder is gone: the versions with their mods, mod sets,
// controls and server lists, the settings, and the Wardrobe presets. Mods are kept as fingerprints and come back from
// Modrinth, so the copy stays small. Worlds aren't in it, and neither is anything you sign in with, only your name.
//
// It also knows what the launcher should say when it opens: hello, welcome back, or nothing.
use crate::mc::{self, game_dir, instance_dir, now, safe_name, safe_rel, save_instance};
use crate::net::{self, Job};
use crate::store::{e, read_json, root, write_json, Settings};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

const FOLDERS: [&str; 3] = ["mods", "resourcepacks", "shaderpacks"];
/// Small files of a version that are worth having back: its controls and video settings, and its server list.
const OWN: [&str; 2] = ["options.txt", "servers.dat"];

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct Kept {
    id: String,
    name: String,
    version: String,
    loader: String,
    loader_version: String,
    memory_mb: u32,
    created: u64,
    last_played: u64,
    play_seconds: u64,
    preset: String,
    picture: bool,
    sets: BTreeMap<String, Vec<String>>,
    /// What each file is called and where it came from (the Content tab's own list).
    content: Value,
    files: Vec<File>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct File {
    /// "mods/sodium.jar", with ".disabled" at the end when it's switched off.
    path: String,
    sha1: String,
    size: u64,
    /// When the file last changed, so it's only read again after it did.
    changed: u64,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct Saved {
    /// Which launcher folder wrote it: another one means everything was set up again since.
    home: String,
    saved: u64,
    account: String,
    settings: Option<Settings>,
    instances: Vec<Kept>,
}

fn dir() -> PathBuf {
    crate::platform::data_dir().join("AntiHorizonKeep")
}

fn home_dir() -> PathBuf {
    crate::platform::home().join(".anti-horizon")
}

fn marker() -> PathBuf {
    root().join("welcomed")
}

/// Left by the uninstaller, which doesn't touch your versions.
fn removed() -> PathBuf {
    root().join("was-removed")
}

fn load(name: &str) -> Option<Saved> {
    read_json::<Saved>(&dir().join(name)).filter(|s| !s.instances.is_empty())
}

/// The copy to offer: the one from before everything was set up again, if there is one.
fn offer() -> Option<(Saved, PathBuf)> {
    load("saved-before.json").or_else(|| load("saved.json")).map(|s| (s, dir()))
}

fn presets_in(folder: &Path) -> Vec<Value> {
    read_json::<Vec<Value>>(&folder.join("presets.json")).unwrap_or_default()
}

// ---------------------------------------------------------------- saving

fn files_of(id: &str, before: Option<&Kept>) -> Vec<File> {
    let Ok(game) = game_dir(id) else { return Vec::new() };
    let known: HashMap<&str, &File> = before.into_iter().flat_map(|k| &k.files).map(|f| (f.path.as_str(), f)).collect();
    let mut out = Vec::new();
    for folder in FOLDERS {
        for x in std::fs::read_dir(game.join(folder)).into_iter().flatten().flatten() {
            let name = x.file_name().to_string_lossy().into_owned();
            let Ok(meta) = x.metadata() else { continue };
            // The client comes with the launcher.
            if !meta.is_file() || name.starts_with("anti-horizon-client") {
                continue;
            }
            let path = format!("{folder}/{name}");
            let changed = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
            let sha1 = match known.get(path.as_str()) {
                Some(f) if f.size == meta.len() && f.changed == changed => f.sha1.clone(),
                _ => match std::fs::read(x.path()) {
                    Ok(b) => net::sha1_hex(&b),
                    Err(_) => continue,
                },
            };
            out.push(File { path, sha1, size: meta.len(), changed });
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

fn copy(from: &Path, to: &Path) -> bool {
    to.parent().is_some_and(|d| std::fs::create_dir_all(d).is_ok()) && std::fs::copy(from, to).is_ok()
}

/// Copies presets.json and the skins it names. Presets already in `to` stay, up to the launcher's own limit of 24.
fn copy_presets(from: &Path, to: &Path, add: bool) -> usize {
    let mut list = if add { presets_in(to) } else { Vec::new() };
    let have: HashSet<String> = list.iter().map(|p| crate::store::text(p, "id")).collect();
    let mut n = 0;
    for p in presets_in(from) {
        if list.len() >= 24 || have.contains(&crate::store::text(&p, "id")) {
            continue;
        }
        let skin = crate::store::text(&p, "skin");
        if !skin.is_empty() && safe_rel(&skin).is_ok() {
            copy(&from.join(&skin), &to.join(&skin));
        }
        list.push(p);
        n += 1;
    }
    if n > 0 || !add {
        let _ = write_json(&to.join("presets.json"), &list);
    }
    n
}

fn save() -> Result<(), String> {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    let settings = crate::store::load_settings();
    let Ok(home) = std::fs::read_to_string(marker()) else { return Ok(()) };
    if !settings.keep_setup {
        return Ok(());
    }
    let old: Option<Saved> = load("saved.json");
    let list: Vec<mc::Instance> = mc::list_instances().iter().map(|v| v.inst().clone()).filter(|i| i.dev.is_empty()).collect();
    // Nothing here is never a reason to throw away the copy of something.
    if list.is_empty() {
        return Ok(());
    }
    if old.as_ref().is_some_and(|o| o.home != home) {
        std::fs::copy(dir().join("saved.json"), dir().join("saved-before.json")).map_err(e)?;
    }
    let mut instances = Vec::new();
    for i in &list {
        let before = old.as_ref().filter(|o| o.home == home).and_then(|o| o.instances.iter().find(|k| k.id == i.id));
        let picture = crate::pictures::file(&i.id).is_ok_and(|p| i.picture > 0 && copy(&p, &dir().join(&home).join(&i.id).join("picture.jpg")));
        if let Ok(game) = game_dir(&i.id) {
            for f in OWN {
                copy(&game.join(f), &dir().join(&home).join(&i.id).join(f));
            }
        }
        let at = instance_dir(&i.id)?;
        instances.push(Kept {
            id: i.id.clone(),
            name: i.name.clone(),
            version: i.version.clone(),
            loader: i.loader.clone(),
            loader_version: i.loader_version.clone(),
            memory_mb: i.memory_mb,
            created: i.created,
            last_played: i.last_played,
            play_seconds: i.play_seconds,
            preset: i.preset.clone(),
            picture,
            sets: read_json(&at.join("sets.json")).unwrap_or_default(),
            content: read_json(&at.join("content.json")).unwrap_or(Value::Null),
            files: files_of(&i.id, before),
        });
    }
    copy_presets(&home_dir(), &dir().join("presets"), false);
    write_json(&dir().join("saved.json"), &Saved { home, saved: now(), account: crate::auth::selected_name(), settings: Some(settings), instances })
}

/// Brings the copy up to date. Called a little after something changed; files that didn't change aren't read again.
#[tauri::command]
pub async fn keep_save() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(save).await.map_err(e)?
}

/// Switched off in Settings: the copy goes too.
#[tauri::command(async)]
pub fn keep_forget() -> Result<(), String> {
    if dir().exists() {
        std::fs::remove_dir_all(dir()).map_err(e)?;
    }
    Ok(())
}

#[tauri::command]
pub fn keep_open() {
    let _ = std::fs::create_dir_all(dir());
    crate::store::open_path(&dir());
}

// ---------------------------------------------------------------- what to say when the launcher opens

fn mode(welcomed: bool, removed: bool, used: bool, kept: bool) -> &'static str {
    match (removed && used, welcomed || used, kept) {
        (true, _, _) => "back",
        (_, true, _) => "none",
        (_, _, true) => "restore",
        _ => "new",
    }
}

/// "new" the first time on this PC, "restore" when only the saved copy is left, "back" after an uninstall that left
/// everything in place, and "none" otherwise. With it, what the copy holds.
#[tauri::command(async)]
pub fn welcome_state() -> Value {
    // Signing in doesn't count: closing the launcher half way through the welcome leaves it for next time.
    let used = root().join("settings.json").exists()
        || std::fs::read_dir(root().join("instances")).is_ok_and(|mut d| d.next().is_some());
    let kept = offer();
    let mode = mode(marker().exists(), removed().exists(), used, kept.is_some());
    if mode == "none" && !marker().exists() {
        // Here since before the launcher had a welcome.
        let _ = welcome_done();
    }
    json!({ "mode": mode, "before": dir().join("saved-before.json").exists(), "saved": kept.map(|(s, _)| view(&s)) })
}

fn view(s: &Saved) -> Value {
    json!({
        "saved": s.saved,
        "account": s.account,
        "settings": s.settings.is_some(),
        "presets": presets_in(&dir().join("presets")).len(),
        "instances": s.instances.iter().map(|k| json!({
            "id": k.id, "name": k.name, "version": k.version, "loader": k.loader, "last_played": k.last_played,
            "files": k.files.len(), "mods": k.files.iter().filter(|f| f.path.starts_with("mods/")).count(),
        })).collect::<Vec<_>>(),
    })
}

#[tauri::command(async)]
pub fn welcome_done() -> Result<(), String> {
    let _ = std::fs::remove_file(removed());
    if !marker().exists() {
        std::fs::write(marker(), format!("{:x}", mc::now_nanos())).map_err(e)?;
    }
    Ok(())
}

// ---------------------------------------------------------------- bringing it back

/// Where Modrinth keeps each of these files, by fingerprint. Files it doesn't have are left out.
async fn find(hashes: Vec<String>) -> Result<HashMap<String, String>, String> {
    let mut out = HashMap::new();
    for part in hashes.chunks(400) {
        let got: Value = net::client()
            .post(format!("{}/version_files", crate::mods::MODRINTH))
            .json(&json!({ "hashes": part, "algorithm": "sha1" }))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|err| format!("Couldn't reach Modrinth, so nothing was changed. Check your connection and try again. ({err})"))?
            .json()
            .await
            .map_err(e)?;
        for sha in part {
            let url = got.pointer(&format!("/{sha}/files")).and_then(Value::as_array).into_iter().flatten()
                .find(|f| f.pointer("/hashes/sha1").and_then(Value::as_str) == Some(sha))
                .and_then(|f| f.get("url")).and_then(Value::as_str);
            if let Some(u) = url.filter(|u| crate::mods::pack_url_ok(u)) {
                out.insert(sha.clone(), u.to_string());
            }
        }
    }
    Ok(out)
}

fn kept_file_ok(f: &File) -> bool {
    f.sha1.len() == 40 && f.sha1.bytes().all(|b| b.is_ascii_hexdigit())
        && f.path.split_once('/').is_some_and(|(folder, name)| FOLDERS.contains(&folder) && safe_name(name).is_ok())
}

/// Memory kept from another PC, cut to what this one can spare.
fn fits(mb: u32) -> u32 {
    match crate::platform::memory_mb() as u32 {
        0 => mb,
        all => mb.min(all.saturating_sub(2048).max(2048)),
    }
}

async fn bring(app: &AppHandle, k: &Kept, from: &Path, urls: &HashMap<String, String>) -> Result<(String, Vec<String>), String> {
    // Brought back before and still here: not a second time.
    let mark = format!("keep:{}", k.id);
    if let Some(have) = mc::list_instances().iter().find(|v| v.inst().origin == mark) {
        return Ok((have.inst().id.clone(), Vec::new()));
    }
    let mut inst = mc::create_instance(k.name.clone(), k.version.clone(), k.loader.clone(), k.loader_version.clone())?;
    inst.origin = mark;
    crate::mods::unfinished(&inst.id, true);
    let game = game_dir(&inst.id)?;
    let mut jobs: Vec<Job> = Vec::new();
    let mut missing = Vec::new();
    for f in k.files.iter().filter(|f| kept_file_ok(f)) {
        match urls.get(&f.sha1) {
            Some(url) => jobs.push(Job { url: url.clone(), path: game.join(safe_rel(&f.path)?), sha1: Some(f.sha1.clone()), size: Some(f.size) }),
            None => missing.push(f.path.rsplit('/').next().unwrap_or_default().trim_end_matches(".disabled").to_string()),
        }
    }
    let (app2, id2) = (app.clone(), k.id.clone());
    let got = net::download_all(jobs.clone(), move |done, total| {
        let _ = app2.emit("keep", json!({ "id": id2, "done": done, "total": total }));
    })
    .await;
    if let Err(err) = got {
        // One file that won't come doesn't cost you the rest: each is tried by itself, and what's missing is named.
        let mut here = 0;
        let mut lost = Vec::new();
        for job in &jobs {
            if net::present(job) || (lost.len() < 3 || here > 0) && net::fetch(job).await.is_ok() {
                here += 1;
            } else {
                lost.push(job.path.file_name().unwrap_or_default().to_string_lossy().trim_end_matches(".disabled").to_string());
            }
        }
        if here == 0 {
            let _ = std::fs::remove_dir_all(instance_dir(&inst.id)?);
            return Err(err);
        }
        missing.extend(lost);
    }
    let own = from.join(&k.id);
    for f in OWN {
        copy(&own.join(f), &game.join(f));
    }
    let at = instance_dir(&inst.id)?;
    if !k.sets.is_empty() {
        write_json(&at.join("sets.json"), &k.sets)?;
    }
    if k.content.is_object() {
        write_json(&at.join("content.json"), &k.content)?;
    }
    if k.picture && copy(&own.join("picture.jpg"), &at.join("picture.jpg")) {
        inst.picture = now();
    }
    inst.memory_mb = fits(k.memory_mb);
    inst.created = k.created;
    inst.last_played = k.last_played;
    inst.play_seconds = k.play_seconds;
    inst.preset = k.preset.clone();
    save_instance(&inst)?;
    crate::mods::unfinished(&inst.id, false);
    Ok((inst.id, missing))
}

/// Brings back the versions picked (by the ids they had), and the settings and presets if wanted. One version that
/// can't be fetched doesn't stop the others; what's missing is named.
#[tauri::command]
pub async fn keep_restore(app: AppHandle, ids: Vec<String>, settings: bool, presets: bool) -> Result<Value, String> {
    let (mut saved, at) = offer().ok_or("There's no saved setup any more.")?;
    let picked: Vec<&Kept> = saved.instances.iter().filter(|k| ids.contains(&k.id) && safe_name(&k.id).is_ok()).collect();
    let mut hashes: Vec<String> = picked.iter().flat_map(|k| &k.files).filter(|f| kept_file_ok(f)).map(|f| f.sha1.clone()).collect();
    hashes.sort();
    hashes.dedup();
    let urls = find(hashes).await?;
    let from = safe_name(&saved.home).map(|h| at.join(h))?;
    let mut rows = Vec::new();
    for k in &picked {
        rows.push(match bring(&app, k, &from, &urls).await {
            Ok((id, missing)) => json!({ "id": k.id, "now": id, "name": k.name, "missing": missing }),
            Err(err) => json!({ "id": k.id, "name": k.name, "error": err }),
        });
        let _ = app.emit("keep", json!({ "id": k.id, "row": rows.last() }));
    }
    if let Some(mut s) = saved.settings.clone().filter(|_| settings) {
        // A Java from another PC isn't here.
        if !s.java_path.is_empty() && !Path::new(&s.java_path).is_file() {
            s.java_path.clear();
        }
        s.memory_mb = fits(s.memory_mb);
        crate::store::save_settings(s)?;
    }
    let presets = if presets { copy_presets(&at.join("presets"), &home_dir(), true) } else { 0 };
    // Asked for and all here: there's no older setup to offer any more.
    // The copy belongs to this launcher folder from now on.
    if rows.iter().all(|r| r.get("error").is_none()) && picked.len() == saved.instances.len() {
        let before = at.join("saved-before.json");
        let _ = welcome_done();
        if before.exists() {
            let _ = std::fs::remove_file(before);
        } else if let Ok(home) = std::fs::read_to_string(marker()) {
            if std::fs::rename(&from, at.join(&home)).is_ok() || !from.exists() {
                saved.home = home;
                write_json(&at.join("saved.json"), &saved)?;
            }
        }
    }
    Ok(json!({ "versions": rows, "presets": presets }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_the_right_thing() {
        assert_eq!(mode(false, false, false, false), "new");
        assert_eq!(mode(false, false, false, true), "restore");
        assert_eq!(mode(false, false, true, true), "none"); // updated from a launcher without a welcome
        assert_eq!(mode(true, false, true, true), "none");
        assert_eq!(mode(true, true, true, true), "back");
        assert_eq!(mode(true, true, false, false), "none");
    }

    #[test]
    fn only_brings_back_real_files() {
        let f = |path: &str, sha1: &str| File { path: path.into(), sha1: sha1.into(), ..Default::default() };
        let sha = "a".repeat(40);
        assert!(kept_file_ok(&f("mods/sodium.jar", &sha)));
        assert!(kept_file_ok(&f("shaderpacks/Some pack.zip.disabled", &sha)));
        assert!(!kept_file_ok(&f("mods/../../evil.jar", &sha)));
        assert!(!kept_file_ok(&f("saves/world.dat", &sha)));
        assert!(!kept_file_ok(&f("mods/sodium.jar", "nope")));
    }

    #[test]
    fn presets_come_back_beside_the_ones_here() {
        let base = std::env::temp_dir().join(format!("ah-keep-{}", mc::now_nanos()));
        let (a, b) = (base.join("a"), base.join("b"));
        std::fs::create_dir_all(a.join("skins")).unwrap();
        std::fs::write(a.join("skins/x.png"), b"skin").unwrap();
        write_json(&a.join("presets.json"), &json!([{ "id": "1", "name": "One", "skin": "skins/x.png" }, { "id": "2", "name": "Two", "skin": "../out.png" }])).unwrap();
        write_json(&b.join("presets.json"), &json!([{ "id": "2", "name": "Mine" }])).unwrap();
        assert_eq!(copy_presets(&a, &b, true), 1);
        let now = presets_in(&b);
        assert_eq!(now.len(), 2);
        assert_eq!(crate::store::text(&now[0], "name"), "Mine");
        assert!(b.join("skins/x.png").exists());
        let _ = std::fs::remove_dir_all(base);
    }
}
