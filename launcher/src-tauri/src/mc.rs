// Minecraft: Java Edition itself: Mojang's version list, instances, installing (the game, its libraries and assets,
// the right Java) and launching. Game files live in one shared store, so ten instances of a version download it once.
use crate::console;
use crate::net::{self, Job};
use crate::store::{self, e, read_json, root, text, write_json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const MANIFEST: &str = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const JAVA_RUNTIMES: &str =
    "https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json";
const RESOURCES: &str = "https://resources.download.minecraft.net/";
const LIBRARIES: &str = "https://libraries.minecraft.net/";
const LOADERS: [&str; 5] = ["vanilla", "fabric", "quilt", "forge", "neoforge"];

/// Aikar's widely used G1 settings: fewer, shorter garbage-collector pauses, so frame times stay even.
const TUNED_GC: [&str; 16] = [
    "-XX:+UnlockExperimentalVMOptions",
    "-XX:+UseG1GC",
    "-XX:+ParallelRefProcEnabled",
    "-XX:MaxGCPauseMillis=200",
    "-XX:+DisableExplicitGC",
    "-XX:G1NewSizePercent=30",
    "-XX:G1MaxNewSizePercent=40",
    "-XX:G1HeapRegionSize=8M",
    "-XX:G1ReservePercent=20",
    "-XX:G1HeapWastePercent=5",
    "-XX:G1MixedGCCountTarget=4",
    "-XX:InitiatingHeapOccupancyPercent=15",
    "-XX:G1MixedGCLiveThresholdPercent=90",
    "-XX:SurvivorRatio=32",
    "-XX:MaxTenuringThreshold=1",
    "-XX:+PerfDisableSharedMem",
];

static BUSY: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// Running games: the instance id and its Java process id.
static RUNNING: Mutex<Vec<(String, u32)>> = Mutex::new(Vec::new());
/// Games the player force-closed, so their exit isn't reported as a crash.
static STOPPED: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// One install at a time, so two instances of the same version never write the same file together.
static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Holds back installs and launches while shared files are cleared. None while one is going on.
pub(crate) fn hold_installs() -> Option<tokio::sync::MutexGuard<'static, ()>> {
    let hold = INSTALL.try_lock().ok()?;
    BUSY.lock().unwrap().is_empty().then_some(hold)
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Whether a version is being downloaded or got ready.
pub(crate) fn getting_ready() -> bool {
    !BUSY.lock().unwrap().is_empty()
}

/// Whether any game is open.
pub fn any_running() -> bool {
    !RUNNING.lock().unwrap().is_empty()
}

/// The instances whose game is open.
pub(crate) fn running_ids() -> Vec<String> {
    RUNNING.lock().unwrap().iter().map(|(x, _)| x.clone()).collect()
}

/// A number that differs every call, for new file names.
pub fn now_nanos() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
}

/// A name used as a folder (an instance or version id). Refuses anything that could point elsewhere on disk.
pub fn safe_name(s: &str) -> Result<&str, String> {
    let bad = s.is_empty()
        || s.len() > 96
        || s.starts_with('.')
        || s.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'));
    if bad {
        Err(format!("\"{s}\" can't be used as a name."))
    } else {
        Ok(s)
    }
}

/// A relative path from downloaded metadata, refused if it could climb out of its folder.
pub(crate) fn safe_rel(rel: &str) -> Result<&str, String> {
    let bad = rel.is_empty() || rel.starts_with(['/', '\\']) || rel.contains(':') || rel.split(['/', '\\']).any(|p| p == "..");
    if bad {
        Err(format!("Refused an unsafe path in the game files: {rel}"))
    } else {
        Ok(rel)
    }
}

fn opt(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from)
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect()
}

fn p2s(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn version_json(id: &str) -> PathBuf {
    root().join("versions").join(id).join(format!("{id}.json"))
}

/// Whether a version's file is here and whole. One cut short (the PC went off while it was written) is fetched again.
fn whole_version(id: &str) -> bool {
    read_json::<Value>(&version_json(id)).is_some_and(|v| v.get("mainClass").is_some_and(Value::is_string))
}

fn version_jar(id: &str) -> PathBuf {
    root().join("versions").join(id).join(format!("{id}.jar"))
}

pub fn instance_dir(id: &str) -> Result<PathBuf, String> {
    Ok(root().join("instances").join(safe_name(id)?))
}

pub fn game_dir(id: &str) -> Result<PathBuf, String> {
    let dir = instance_dir(id)?;
    // The dev client plays in its project's own run folder, so mods installed here are the ones it loads.
    if let Some(inst) = read_json::<Instance>(&dir.join("instance.json")) {
        if !inst.dev.is_empty() {
            return Ok(PathBuf::from(inst.dev).join("run"));
        }
    }
    Ok(dir.join("minecraft"))
}

pub(crate) fn progress(app: &AppHandle, id: &str, stage: &str, done: usize, total: usize) {
    let _ = app.emit("progress", json!({ "id": id, "stage": stage, "done": done, "total": total }));
}

pub(crate) fn is_busy(id: &str) -> bool {
    BUSY.lock().unwrap().iter().any(|x| x == id)
}

pub(crate) fn is_running(id: &str) -> bool {
    RUNNING.lock().unwrap().iter().any(|(x, _)| x == id)
}

/// Marks an instance as being set up until dropped, so a double click never starts two installs.
struct Busy(String);

impl Busy {
    fn take(id: &str) -> Result<Busy, String> {
        let mut busy = BUSY.lock().unwrap();
        if busy.iter().any(|x| x == id) {
            return Err("It's already getting ready.".into());
        }
        busy.push(id.to_string());
        Ok(Busy(id.to_string()))
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.lock().unwrap().retain(|x| x != &self.0);
    }
}

pub fn no_window(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

// ---------------------------------------------------------------- versions

#[derive(Serialize, Deserialize, Clone)]
pub struct VersionEntry {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub url: String,
    #[serde(default)]
    pub sha1: String,
    #[serde(rename = "releaseTime", default)]
    pub release_time: String,
}

#[derive(Deserialize)]
struct Manifest {
    #[serde(default)]
    latest: HashMap<String, String>,
    versions: Vec<VersionEntry>,
}

/// Fresh when online, the last good copy when not.
async fn cached_json(url: &str, cache: &Path) -> Result<Value, String> {
    if net::away() {
        if let Some(v) = read_json(cache) {
            return Ok(v);
        }
    }
    match net::get_json::<Value>(url).await {
        Ok(v) => {
            let _ = write_json(cache, &v);
            Ok(v)
        }
        Err(err) => read_json(cache).ok_or(err),
    }
}

async fn manifest() -> Result<Manifest, String> {
    let v = cached_json(MANIFEST, &root().join("cache").join("version_manifest_v2.json")).await?;
    serde_json::from_value(v).map_err(e)
}

#[derive(Serialize)]
pub struct VersionList {
    pub(crate) latest_release: String,
    pub(crate) latest_snapshot: String,
    versions: Vec<VersionEntry>,
}

impl VersionList {
    pub(crate) fn has(&self, id: &str) -> bool {
        self.versions.iter().any(|v| v.id == id)
    }
}

#[tauri::command]
pub async fn get_versions() -> Result<VersionList, String> {
    let m = manifest().await?;
    Ok(VersionList {
        latest_release: m.latest.get("release").cloned().unwrap_or_default(),
        latest_snapshot: m.latest.get("snapshot").cloned().unwrap_or_default(),
        versions: m.versions,
    })
}

/// Numbers inside a loader build ("1.20.1-47.2.0" -> 1,20,1,47,2,0), for newest-first sorting.
fn version_key(s: &str) -> Vec<u64> {
    s.split(|c: char| !c.is_ascii_digit()).filter(|p| !p.is_empty()).map(|p| p.parse().unwrap_or(0)).collect()
}

/// NeoForge numbers its builds after the Minecraft version: 1.21.1 -> 21.1.x, 1.21 -> 21.0.x, 26.1 -> 26.1.0.x and
/// 26.1.1 -> 26.1.1.x.
fn neoforge_prefix(mc: &str) -> String {
    match mc.strip_prefix("1.") {
        Some(rest) => {
            let mut p: Vec<&str> = rest.split('.').collect();
            if p.len() == 1 {
                p.push("0");
            }
            format!("{}.{}.", p[0], p[1])
        }
        None if mc.split('.').count() == 2 => format!("{mc}.0."),
        None => format!("{mc}."),
    }
}

#[tauri::command]
pub async fn get_loader_versions(loader: String, mc_version: String) -> Result<Vec<String>, String> {
    let mc = safe_name(&mc_version)?.to_string();
    let mut list: Vec<String> = match loader.as_str() {
        "fabric" | "quilt" => {
            let url = if loader == "fabric" {
                format!("https://meta.fabricmc.net/v2/versions/loader/{mc}")
            } else {
                format!("https://meta.quiltmc.org/v3/versions/loader/{mc}")
            };
            let v: Vec<Value> = net::get_json(&url).await?;
            // Already newest first, with stable builds marked by the loader itself.
            return Ok(finished_first(v.iter().filter_map(|x| x.pointer("/loader/version").and_then(Value::as_str).map(String::from)).collect()));
        }
        "forge" => {
            let v: Value = net::get_json("https://files.minecraftforge.net/net/minecraftforge/forge/maven-metadata.json").await?;
            strings(v.get(&mc))
        }
        "neoforge" if mc == "1.20.1" => {
            let v: Value = net::get_json("https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/forge").await?;
            strings(v.get("versions")).into_iter().filter(|s| s.starts_with("1.20.1-")).collect()
        }
        "neoforge" => {
            let prefix = neoforge_prefix(&mc);
            let v: Value = net::get_json("https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge").await?;
            strings(v.get("versions")).into_iter().filter(|s| s.starts_with(&prefix)).collect()
        }
        _ => Vec::new(),
    };
    list.sort_by(|a, b| version_key(b).cmp(&version_key(a)));
    Ok(finished_first(list))
}

/// The first build in the list is the one a new version gets, so test builds go after the finished ones.
fn finished_first(list: Vec<String>) -> Vec<String> {
    let test = |v: &String| ["alpha", "beta", "-rc", "-pre", "snapshot"].iter().any(|t| v.to_ascii_lowercase().contains(t));
    let (tests, mut out): (Vec<String>, Vec<String>) = list.into_iter().partition(test);
    out.extend(tests);
    out
}

// ---------------------------------------------------------------- instances

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Instance {
    pub id: String,
    pub name: String,
    pub version: String,
    pub loader: String,
    pub loader_version: String,
    /// The version id that actually launches (a Fabric or Forge profile), filled in by the first install.
    pub profile: String,
    pub created: u64,
    pub last_played: u64,
    pub play_seconds: u64,
    /// A Fabric development project this instance runs instead of a downloaded game (the Anti-Horizon client).
    pub dev: String,
    /// The preset it was made from (Presets page), if any.
    pub preset: String,
    /// Memory for this instance alone, in MB; 0 uses the amount in Settings.
    pub memory_mb: u32,
    /// The other launcher's game folder it was copied from, so the import list can say it's already here.
    pub origin: String,
    /// When its player gave it a picture of their own (pictures.rs); 0 shows Minecraft's.
    pub picture: u64,
}

#[derive(Serialize)]
pub struct InstanceView {
    #[serde(flatten)]
    inst: Instance,
    running: bool,
}

impl InstanceView {
    pub(crate) fn inst(&self) -> &Instance {
        &self.inst
    }
}

pub fn load_instance(id: &str) -> Result<Instance, String> {
    let mut inst: Instance =
        read_json(&instance_dir(id)?.join("instance.json")).ok_or_else(|| "That version isn't here any more.".to_string())?;
    inst.id = id.to_string();
    Ok(inst)
}

pub(crate) fn save_instance(inst: &Instance) -> Result<(), String> {
    write_json(&instance_dir(&inst.id)?.join("instance.json"), inst)
}

/// Changes something about an instance as it is now. Starting a game takes a while, and saving a copy read before it
/// would undo a new name or memory given meanwhile.
pub(crate) fn change_instance(id: &str, change: impl FnOnce(&mut Instance)) -> Result<Instance, String> {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap();
    let mut inst = load_instance(id)?;
    change(&mut inst);
    save_instance(&inst)?;
    Ok(inst)
}

#[tauri::command]
pub fn list_instances() -> Vec<InstanceView> {
    #[cfg(debug_assertions)]
    offer_dev_instance();
    let running: Vec<String> = RUNNING.lock().unwrap().iter().map(|(x, _)| x.clone()).collect();
    let mut list: Vec<Instance> = std::fs::read_dir(root().join("instances"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|d| {
            let mut inst: Instance = read_json(&d.path().join("instance.json"))?;
            inst.id = d.file_name().to_string_lossy().into_owned();
            Some(inst)
        })
        .collect();
    list.sort_by_key(|i| std::cmp::Reverse(i.last_played.max(i.created)));
    list.into_iter().map(|inst| InstanceView { running: running.contains(&inst.id), inst }).collect()
}

/// A version without a name is called what it is, "26.4", and a second one "26.4 (2)".
fn free_name(version: &str, taken: &[String]) -> String {
    let mut name = version.to_string();
    let mut n = 2;
    while taken.contains(&name) {
        name = format!("{version} ({n})");
        n += 1;
    }
    name
}

/// Gives it another name; an empty one goes back to its version.
#[tauri::command(async)]
pub fn rename_instance(instance: String, name: String) -> Result<(), String> {
    let version = load_instance(&instance)?.version;
    let name = match name.trim() {
        "" => free_name(&version, &list_instances().iter().filter(|v| v.inst.id != instance).map(|v| v.inst.name.clone()).collect::<Vec<_>>()),
        n => n.chars().take(48).collect(),
    };
    change_instance(&instance, |inst| inst.name = name).map(|_| ())
}

#[tauri::command]
pub fn create_instance(name: String, version: String, loader: String, loader_version: String) -> Result<Instance, String> {
    safe_name(&version)?;
    if !LOADERS.contains(&loader.as_str()) {
        return Err("Pick a mod loader.".into());
    }
    let loader_version = if loader == "vanilla" { String::new() } else { safe_name(&loader_version)?.to_string() };
    let name = match name.trim() {
        "" => free_name(&version, &list_instances().iter().map(|v| v.inst.name.clone()).collect::<Vec<_>>()),
        n => n.chars().take(48).collect(),
    };
    let slug: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let slug: String = slug.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-").chars().take(40).collect();
    // Windows keeps a few names for itself: no folder can be called "con" or "aux".
    let kept = ["con", "prn", "aux", "nul"].contains(&slug.as_str()) || (slug.len() == 4 && (slug.starts_with("com") || slug.starts_with("lpt")) && slug.ends_with(|c: char| c.is_ascii_digit()));
    let slug = if slug.is_empty() || kept { format!("instance-{slug}").trim_end_matches('-').to_string() } else { slug };
    let mut id = slug.clone();
    let mut n = 2;
    while root().join("instances").join(&id).exists() {
        id = format!("{slug}-{n}");
        n += 1;
    }
    let inst = Instance { id, name, version, loader, loader_version, created: now(), ..Default::default() };
    std::fs::create_dir_all(game_dir(&inst.id)?).map_err(e)?;
    save_instance(&inst)?;
    crate::presets::preinstall(&inst);
    Ok(inst)
}

/// Into the Recycle Bin or the Trash rather than gone for good: an instance holds the player's worlds.
pub(crate) fn to_recycle_bin(path: &Path) -> Result<(), String> {
    crate::platform::to_bin(path)
}

#[tauri::command(async)]
pub fn delete_instance(id: String) -> Result<(), String> {
    if is_running(&id) || BUSY.lock().unwrap().iter().any(|x| x == &id) {
        return Err("Close Minecraft before deleting this version.".into());
    }
    let dir = instance_dir(&id)?;
    if !dir.join("instance.json").exists() {
        return Err("That version isn't here any more.".into());
    }
    to_recycle_bin(&dir)
}

#[tauri::command]
pub fn open_instance_folder(id: String, sub: String) -> Result<(), String> {
    let base = game_dir(&id)?;
    let dir = match sub.as_str() {
        "" => base,
        "mods" | "resourcepacks" | "shaderpacks" | "saves" | "logs" | "screenshots" => base.join(&sub),
        _ => return Err("Unknown folder.".into()),
    };
    std::fs::create_dir_all(&dir).map_err(e)?;
    store::open_path(&dir);
    Ok(())
}

// ---------------------------------------------------------------- version files

async fn vanilla_json(id: &str) -> Result<Value, String> {
    let m = manifest().await?;
    let entry = m.versions.iter().find(|v| v.id == id).ok_or_else(|| format!("Minecraft {id} isn't in Mojang's version list."))?;
    let job = Job { url: entry.url.clone(), path: version_json(id), sha1: Some(entry.sha1.clone()).filter(|s| !s.is_empty()), size: None };
    net::fetch(&job).await?;
    read_json(&job.path).ok_or_else(|| format!("The file for Minecraft {id} couldn't be read."))
}

async fn changed_since(id: &str) -> bool {
    if net::away() {
        return false;
    }
    let Ok(m) = manifest().await else { return false };
    let Some(entry) = m.versions.iter().find(|v| v.id == id && !v.sha1.is_empty()) else { return false };
    std::fs::read(version_json(id)).is_ok_and(|b| !net::sha1_hex(&b).eq_ignore_ascii_case(&entry.sha1))
}

/// The Java a version asks for, when its file is here already.
pub(crate) fn wanted_java(mc: &str) -> Option<u64> {
    read_json::<Value>(&version_json(mc))?.pointer("/javaVersion/majorVersion")?.as_u64()
}

/// Left in an instance whose game crashed: the next Play looks inside every game file, not only at its size.
const LOOK_CLOSER: &str = ".check-files";

/// A profile and the versions it builds on (a Fabric profile on its Minecraft version, and so on), top first.
async fn version_chain(top: &str) -> Result<Vec<Value>, String> {
    let mut chain = Vec::new();
    let mut next = Some(top.to_string());
    while let Some(id) = next {
        if chain.len() > 5 {
            return Err("These version files refer to each other in a loop.".into());
        }
        safe_name(&id)?;
        let v = match read_json::<Value>(&version_json(&id)) {
            // Mojang sometimes mends a version's file after its release.
            Some(v) if v.get("inheritsFrom").is_none() && changed_since(&id).await => vanilla_json(&id).await.unwrap_or(v),
            Some(v) => v,
            None => vanilla_json(&id).await?,
        };
        next = v.get("inheritsFrom").and_then(Value::as_str).map(String::from);
        chain.push(v);
    }
    Ok(chain)
}

/// Folds a profile onto the versions it builds on: its libraries come first (they win), its arguments add on.
fn merge(mut chain: Vec<Value>) -> Value {
    let mut merged = chain.pop().unwrap_or(Value::Null);
    while let Some(child) = chain.pop() {
        let mut out = merged.as_object().cloned().unwrap_or_default();
        for (k, v) in child.as_object().cloned().unwrap_or_default() {
            if k == "inheritsFrom" {
                continue;
            } else if k == "libraries" {
                let mut libs = v.as_array().cloned().unwrap_or_default();
                libs.extend(out.get("libraries").and_then(Value::as_array).cloned().unwrap_or_default());
                out.insert(k, Value::Array(libs));
            } else if k == "arguments" {
                let mut args = out.get("arguments").and_then(Value::as_object).cloned().unwrap_or_default();
                for side in ["game", "jvm"] {
                    let mut list = args.get(side).and_then(Value::as_array).cloned().unwrap_or_default();
                    list.extend(v.get(side).and_then(Value::as_array).cloned().unwrap_or_default());
                    args.insert(side.to_string(), Value::Array(list));
                }
                out.insert(k, Value::Object(args));
            } else {
                out.insert(k, v);
            }
        }
        merged = Value::Object(out);
    }
    merged
}

/// This system's name in Mojang's version files (and in the natives lists of old versions).
const OS: &str = if cfg!(target_os = "macos") {
    "osx"
} else if cfg!(target_os = "linux") {
    "linux"
} else {
    "windows"
};

fn os_matches(os: &Value) -> bool {
    let name = match os.get("name").and_then(Value::as_str) {
        None => true,
        Some(n) if n == OS || (n == "macos" && OS == "osx") => true,
        // windows-arm64, osx-arm64, linux-arm64: only on an ARM computer.
        Some(n) => n.strip_prefix(OS).is_some_and(|rest| rest == "-arm64") && cfg!(target_arch = "aarch64"),
    };
    let arch = match os.get("arch").and_then(Value::as_str) {
        None => true,
        Some("x86") => cfg!(target_arch = "x86"),
        Some("arm64") | Some("aarch64") => cfg!(target_arch = "aarch64"),
        Some("x86_64") | Some("x64") => cfg!(target_arch = "x86_64"),
        Some(_) => false,
    };
    name && arch
}

/// Mojang's allow/disallow rules: the last rule that matches this PC decides; no rules means allowed.
fn allowed(rules: Option<&Value>) -> bool {
    let Some(rules) = rules.and_then(Value::as_array) else { return true };
    let mut ok = false;
    for rule in rules {
        // Optional features (demo mode, a custom window size, quick play) are all off.
        let matches = rule.get("os").map_or(true, os_matches)
            && rule.get("features").and_then(Value::as_object).map_or(true, |f| f.values().all(|v| v.as_bool() == Some(false)));
        if matches {
            ok = rule.get("action").and_then(Value::as_str) == Some("allow");
        }
    }
    ok
}

fn arg_list(v: &Value, side: &str) -> Vec<String> {
    let mut out = Vec::new();
    for a in v.pointer(&format!("/arguments/{side}")).and_then(Value::as_array).into_iter().flatten() {
        match a {
            Value::String(s) => out.push(s.clone()),
            Value::Object(o) if allowed(o.get("rules")) => match o.get("value") {
                Some(Value::String(s)) => out.push(s.clone()),
                Some(Value::Array(list)) => out.extend(list.iter().filter_map(|x| x.as_str().map(String::from))),
                _ => {}
            },
            _ => {}
        }
    }
    out
}

/// Fills ${name} placeholders in one pass, so a value can never bring in another placeholder.
fn fill(s: &str, vars: &HashMap<&str, String>) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        match rest[start + 2..].find('}') {
            Some(len) => {
                let key = &rest[start + 2..start + 2 + len];
                match vars.get(key) {
                    Some(v) => out.push_str(v),
                    None => out.push_str(&rest[start..start + 3 + len]),
                }
                rest = &rest[start + 3 + len..];
            }
            None => {
                out.push_str(&rest[start..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

// ---------------------------------------------------------------- libraries, assets, Java

struct Lib {
    key: String,
    path: PathBuf,
    /// None for files a loader's installer makes on the spot (Forge's patched game).
    job: Option<Job>,
    /// Some(excluded prefixes) for the old natives jars that get unpacked rather than put on the classpath.
    extract: Option<Vec<String>>,
}

/// group:artifact[:classifier], the identity of a library whatever its version.
fn lib_key(name: &str) -> String {
    let p: Vec<&str> = name.split('@').next().unwrap_or(name).split(':').collect();
    match p.len() {
        0..=2 => name.to_string(),
        3 => format!("{}:{}", p[0], p[1]),
        _ => format!("{}:{}:{}", p[0], p[1], p[3]),
    }
}

/// Where a Maven coordinate lives: group/artifact/version/artifact-version[-classifier].ext
fn maven_path(name: &str) -> Option<String> {
    let (coords, ext) = name.split_once('@').unwrap_or((name, "jar"));
    let p: Vec<&str> = coords.split(':').collect();
    if p.len() < 3 {
        return None;
    }
    let file = match p.get(3) {
        Some(c) => format!("{}-{}-{}.{ext}", p[1], p[2], c),
        None => format!("{}-{}.{ext}", p[1], p[2]),
    };
    Some(format!("{}/{}/{}/{file}", p[0].replace('.', "/"), p[1], p[2]))
}

fn lib_entry(dir: &Path, key: String, rel: Option<String>, url: Option<String>, sha1: Option<String>, size: Option<u64>, extract: Option<Vec<String>>) -> Result<Option<Lib>, String> {
    let Some(rel) = rel else { return Ok(None) };
    let path = dir.join(safe_rel(&rel)?);
    let job = url.filter(|u| !u.is_empty()).map(|url| Job { url, path: path.clone(), sha1, size });
    Ok(Some(Lib { key, path, job, extract }))
}

fn libraries(v: &Value) -> Result<Vec<Lib>, String> {
    let dir = root().join("libraries");
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for lib in v.get("libraries").and_then(Value::as_array).into_iter().flatten() {
        if !allowed(lib.get("rules")) {
            continue;
        }
        let Some(name) = lib.get("name").and_then(Value::as_str) else { continue };
        let downloads = lib.get("downloads");
        let natives = lib.get("natives");
        let maven_base = lib.get("url").and_then(Value::as_str).unwrap_or(LIBRARIES).trim_end_matches('/').to_string();
        let artifact = downloads.and_then(|d| d.get("artifact"));

        // The library itself, for the classpath. The first copy wins, so a loader's newer build beats the game's.
        if (artifact.is_some() || (downloads.is_none() && natives.is_none())) && seen.insert(lib_key(name)) {
            let entry = match artifact {
                Some(a) => lib_entry(&dir, lib_key(name), opt(a, "path").or_else(|| maven_path(name)), opt(a, "url"), opt(a, "sha1"), a.get("size").and_then(Value::as_u64), None)?,
                None => {
                    let rel = maven_path(name);
                    let url = rel.as_ref().map(|r| format!("{maven_base}/{r}"));
                    lib_entry(&dir, lib_key(name), rel, url, opt(lib, "sha1"), lib.get("size").and_then(Value::as_u64), None)?
                }
            };
            out.extend(entry);
        }

        // Natives the old way (before 1.19): a separate jar per system, unpacked next to the game.
        if let Some(classifier) = natives.and_then(|n| n.get(OS)).and_then(Value::as_str) {
            let classifier = classifier.replace("${arch}", if cfg!(target_pointer_width = "32") { "32" } else { "64" });
            let exclude = strings(lib.pointer("/extract/exclude"));
            let key = format!("{}:{classifier}", lib_key(name));
            let entry = match downloads.and_then(|d| d.get("classifiers")).and_then(|c| c.get(&classifier)) {
                Some(a) => lib_entry(&dir, key, opt(a, "path"), opt(a, "url"), opt(a, "sha1"), a.get("size").and_then(Value::as_u64), Some(exclude))?,
                None => {
                    let rel = maven_path(&format!("{name}:{classifier}"));
                    let url = rel.as_ref().map(|r| format!("{maven_base}/{r}"));
                    lib_entry(&dir, key, rel, url, None, None, Some(exclude))?
                }
            };
            out.extend(entry);
        }
    }
    Ok(out)
}

/// An asset's SHA-1, which is also its file name in the store.
fn asset_hash(obj: &Value) -> Option<String> {
    Some(text(obj, "hash")).filter(|h| h.len() == 40 && h.bytes().all(|b| b.is_ascii_hexdigit()))
}

async fn asset_jobs(v: &Value, jobs: &mut Vec<Job>) -> Result<(String, Value), String> {
    let ai = v.get("assetIndex").ok_or("This version has no asset list.")?;
    let id = opt(ai, "id").unwrap_or_else(|| "legacy".into());
    let path = root().join("assets").join("indexes").join(format!("{}.json", safe_name(&id)?));
    let job = Job { url: text(ai, "url"), path: path.clone(), sha1: opt(ai, "sha1"), size: ai.get("size").and_then(Value::as_u64) };
    if !net::present(&job) {
        net::fetch(&job).await?;
    }
    let index: Value = read_json(&path).ok_or("The asset list couldn't be read.")?;
    let objects = root().join("assets").join("objects");
    for obj in index.get("objects").and_then(Value::as_object).into_iter().flat_map(|m| m.values()) {
        let Some(hash) = asset_hash(obj) else { continue };
        let pre = &hash[..2];
        jobs.push(Job {
            url: format!("{RESOURCES}{pre}/{hash}"),
            path: objects.join(pre).join(&hash),
            sha1: Some(hash.clone()),
            size: obj.get("size").and_then(Value::as_u64),
        });
    }
    Ok((id, index))
}

/// This computer in Mojang's Java listing, then the build to fall back on when there's none for it (Intel Java runs
/// on Apple silicon through Rosetta, x64 Java on Windows on ARM).
fn platform() -> [&'static str; 2] {
    let arm = cfg!(target_arch = "aarch64");
    if cfg!(target_os = "macos") {
        [if arm { "mac-os-arm64" } else { "mac-os" }, "mac-os"]
    } else if cfg!(target_os = "linux") {
        [if cfg!(target_arch = "x86") { "linux-i386" } else { "linux" }, "linux"]
    } else if arm {
        ["windows-arm64", "windows-x64"]
    } else if cfg!(target_arch = "x86") {
        ["windows-x86", "windows-x64"]
    } else {
        ["windows-x64", "windows-x64"]
    }
}

/// Mojang's own Java build for a version (the same one the official launcher uses), queued for download.
async fn java_jobs(component: &str, jobs: &mut Vec<Job>) -> Result<PathBuf, String> {
    safe_name(component)?;
    let all = cached_json(JAVA_RUNTIMES, &root().join("cache").join("java-runtimes.json")).await?;
    let entry = platform()
        .iter()
        .find_map(|p| all.get(*p).and_then(|x| x.get(component)).and_then(|x| x.get(0)))
        .ok_or_else(|| format!("Mojang has no Java ({component}) for this computer."))?;
    let m = entry.get("manifest").ok_or("The Java listing has no file list.")?;
    let list = root().join("runtime").join("manifests").join(format!("{component}.json"));
    let want = opt(m, "sha1");
    let fresh = std::fs::read(&list).map(|b| Some(net::sha1_hex(&b)) == want).unwrap_or(false);
    if !fresh {
        // Without internet, the list of the Java that's here already does.
        if let Err(err) = net::fetch(&Job { url: text(m, "url"), path: list.clone(), sha1: want, size: None }).await {
            if !net::is_no_way(&err) || !list.exists() {
                return Err(err);
            }
        }
    }
    let files: Value = read_json(&list).ok_or("The Java file list couldn't be read.")?;
    let dir = root().join("runtime").join(component);
    for (rel, f) in files.get("files").and_then(Value::as_object).into_iter().flatten() {
        let rel = safe_rel(rel)?;
        match f.get("type").and_then(Value::as_str) {
            Some("file") => {
                if let Some(raw) = f.pointer("/downloads/raw") {
                    jobs.push(Job { url: text(raw, "url"), path: dir.join(rel), sha1: opt(raw, "sha1"), size: raw.get("size").and_then(Value::as_u64) });
                }
            }
            Some("directory") => {
                let _ = std::fs::create_dir_all(dir.join(rel));
            }
            _ => {}
        }
    }
    Ok(java_program(&files, &dir))
}

/// The java program in a Mojang Java build: bin/javaw.exe on Windows (no console window), bin/java on Linux, and
/// inside jre.bundle on a Mac.
fn java_program(files: &Value, dir: &Path) -> PathBuf {
    if cfg!(windows) {
        return dir.join("bin").join("javaw.exe");
    }
    files
        .get("files")
        .and_then(Value::as_object)
        .and_then(|m| m.keys().filter(|k| k.as_str() == "bin/java" || k.ends_with("/bin/java")).min_by_key(|k| k.len()))
        .and_then(|k| safe_rel(k).ok())
        .map(|rel| dir.join(rel))
        .unwrap_or_else(|| dir.join("bin").join("java"))
}

/// After a Mojang Java build downloads on macOS or Linux: marks its programs as runnable and makes its links, which a
/// plain download can't carry.
#[cfg(unix)]
fn finish_java(component: &str) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let list = root().join("runtime").join("manifests").join(format!("{component}.json"));
    let files: Value = read_json(&list).ok_or("The Java file list couldn't be read.")?;
    let dir = root().join("runtime").join(component);
    for (rel, f) in files.get("files").and_then(Value::as_object).into_iter().flatten() {
        let path = dir.join(safe_rel(rel)?);
        match f.get("type").and_then(Value::as_str) {
            Some("file") if f.get("executable").and_then(Value::as_bool) == Some(true) => {
                let mode = std::fs::metadata(&path).map_err(|err| format!("{}: {err}", path.display()))?.permissions().mode();
                if mode & 0o111 != 0o111 {
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode | 0o755)).map_err(e)?;
                }
            }
            Some("link") => {
                let target = text(f, "target");
                if target.is_empty() || target.starts_with('/') || std::fs::symlink_metadata(&path).is_ok() {
                    continue;
                }
                let Some(parent) = path.parent() else { continue };
                // Only links that point somewhere inside this Java build.
                if !normal(&parent.join(&target)).starts_with(&dir) {
                    continue;
                }
                std::fs::create_dir_all(parent).map_err(e)?;
                std::os::unix::fs::symlink(&target, &path).map_err(e)?;
            }
            _ => {}
        }
    }
    Ok(())
}

/// A path with its ".." parts worked out, without looking at the disk.
#[cfg(unix)]
fn normal(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

fn unpack_natives(jar: &Path, dir: &Path, exclude: &[String]) -> Result<(), String> {
    let file = std::fs::File::open(jar).map_err(|err| format!("{}: {err}", jar.display()))?;
    let mut zip = zip::ZipArchive::new(file).map_err(e)?;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(e)?;
        if entry.is_dir() || exclude.iter().any(|x| entry.name().starts_with(x.as_str())) {
            continue;
        }
        // enclosed_name refuses entries like ../../x that would land outside the folder.
        let Some(rel) = entry.enclosed_name().map(|p| p.to_path_buf()) else { continue };
        let out = dir.join(rel);
        if std::fs::metadata(&out).map(|m| m.len() == entry.size()).unwrap_or(false) {
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(e)?;
        }
        let mut f = std::fs::File::create(&out).map_err(e)?;
        std::io::copy(&mut entry, &mut f).map_err(e)?;
    }
    Ok(())
}

/// Very old versions read their sounds and textures from a plain folder tree instead of the hashed store.
fn copy_assets(index: &Value, to: &Path) -> Result<(), String> {
    let objects = root().join("assets").join("objects");
    for (rel, obj) in index.get("objects").and_then(Value::as_object).into_iter().flatten() {
        let Some(hash) = asset_hash(obj) else { continue };
        let out = to.join(safe_rel(rel)?);
        if out.exists() {
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(e)?;
        }
        std::fs::copy(objects.join(&hash[..2]).join(&hash), &out).map_err(e)?;
    }
    Ok(())
}

// ---------------------------------------------------------------- installing

/// Everything one profile needs, downloaded and ready to launch.
struct Prepared {
    top: String,
    merged: Value,
    java: PathBuf,
    java_major: u64,
    classpath: Vec<PathBuf>,
    natives: PathBuf,
    asset_index: String,
    game_assets: PathBuf,
    log_arg: Option<String>,
}

async fn prepare(app: &AppHandle, id: &str, top: &str) -> Result<Prepared, String> {
    progress(app, id, "Checking game files", 0, 0);
    let chain = version_chain(top).await?;
    let base = chain.last().map(|v| text(v, "id")).unwrap_or_default();
    let merged = merge(chain);
    let mut jobs = Vec::new();

    // Java: Mojang's own build for this version, unless Settings names one.
    let java_path = store::load_settings().java_path.trim().to_string();
    let mut java_major = merged.pointer("/javaVersion/majorVersion").and_then(Value::as_u64).unwrap_or(8);
    let mut component = java_path
        .is_empty()
        .then(|| merged.pointer("/javaVersion/component").and_then(Value::as_str).unwrap_or("jre-legacy").to_string());
    // The client on 1.20 to 1.20.4 needs a newer Java than those versions ask for: Mojang's Java 21.
    if component.is_some() && java_major < 21 && crate::presets::wants_java21(&load_instance(id)?, &game_dir(id)?) {
        component = Some("java-runtime-delta".to_string());
        java_major = 21;
    }
    let java = match &component {
        Some(c) => java_jobs(c, &mut jobs).await?,
        None => {
            let own = PathBuf::from(java_path);
            java_major = crate::platform::java_version(&own).unwrap_or(java_major);
            own
        }
    };

    // The game itself.
    let jar_id = merged.get("jar").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(base.as_str()).to_string();
    safe_name(&jar_id)?;
    if let Some(c) = merged.pointer("/downloads/client") {
        jobs.push(Job { url: text(c, "url"), path: version_jar(&jar_id), sha1: opt(c, "sha1"), size: c.get("size").and_then(Value::as_u64) });
    }

    let libs = libraries(&merged)?;
    jobs.extend(libs.iter().filter_map(|l| l.job.clone()));
    let (asset_index, index) = asset_jobs(&merged, &mut jobs).await?;

    let mut log_arg = None;
    if let (Some(arg), Some(file)) = (merged.pointer("/logging/client/argument").and_then(Value::as_str), merged.pointer("/logging/client/file")) {
        let path = root().join("assets").join("log_configs").join(safe_name(&text(file, "id"))?);
        jobs.push(Job { url: text(file, "url"), path: path.clone(), sha1: opt(file, "sha1"), size: file.get("size").and_then(Value::as_u64) });
        log_arg = Some(arg.replace("${path}", &p2s(&path)));
    }

    let (app2, id2) = (app.clone(), id.to_string());
    let closer = instance_dir(id)?.join(LOOK_CLOSER);
    if closer.exists() {
        progress(app, id, "Looking for damaged files", 0, 0);
        let all = jobs.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || net::drop_damaged(&all)).await;
        let _ = std::fs::remove_file(&closer);
    }
    net::download_all(jobs, move |done, total| progress(&app2, &id2, "Downloading game files", done, total)).await?;
    #[cfg(unix)]
    if let Some(c) = &component {
        finish_java(c)?;
    }
    #[cfg(not(unix))]
    let _ = &component;

    let natives = instance_dir(id)?.join("natives");
    std::fs::create_dir_all(&natives).map_err(e)?;
    for lib in &libs {
        if let Some(exclude) = &lib.extract {
            unpack_natives(&lib.path, &natives, exclude)?;
        }
    }

    let mut game_assets = root().join("assets");
    if index.get("map_to_resources").and_then(Value::as_bool) == Some(true) {
        game_assets = game_dir(id)?.join("resources");
        copy_assets(&index, &game_assets)?;
    } else if index.get("virtual").and_then(Value::as_bool) == Some(true) {
        game_assets = root().join("assets").join("virtual").join(&asset_index);
        copy_assets(&index, &game_assets)?;
    }

    // The game jar under the profile's own name, as Mojang's launcher keeps it (Forge relies on that name).
    let main_jar = version_jar(top);
    let length = |p: &Path| std::fs::metadata(p).map(|m| m.len()).ok();
    if top != jar_id && (!main_jar.exists() || length(&main_jar) != length(&version_jar(&jar_id))) {
        if let Some(dir) = main_jar.parent() {
            std::fs::create_dir_all(dir).map_err(e)?;
        }
        // Under another name until it's whole.
        let part = main_jar.with_extension("jar.part");
        let _ = std::fs::remove_file(&part);
        if std::fs::hard_link(version_jar(&jar_id), &part).is_err() {
            std::fs::copy(version_jar(&jar_id), &part).map_err(e)?;
        }
        std::fs::rename(&part, &main_jar).map_err(e)?;
    }
    if let Some(missing) = libs.iter().find(|l| !l.path.exists()) {
        return Err(format!("A game file is missing ({}). Press Play again to repair it.", missing.key));
    }
    let mut classpath: Vec<PathBuf> = libs.iter().filter(|l| l.extract.is_none()).map(|l| l.path.clone()).collect();
    classpath.push(main_jar);
    Ok(Prepared { top: top.to_string(), merged, java, java_major, classpath, natives, asset_index, game_assets, log_arg })
}

/// Fabric and Quilt publish a ready-made profile per game and loader version.
async fn loader_profile(inst: &Instance) -> Result<String, String> {
    let (mc, lv) = (safe_name(&inst.version)?, safe_name(&inst.loader_version)?);
    let (id, url) = if inst.loader == "fabric" {
        (format!("fabric-loader-{lv}-{mc}"), format!("https://meta.fabricmc.net/v2/versions/loader/{mc}/{lv}/profile/json"))
    } else {
        (format!("quilt-loader-{lv}-{mc}"), format!("https://meta.quiltmc.org/v3/versions/loader/{mc}/{lv}/profile/json"))
    };
    if whole_version(&id) {
        return Ok(id);
    }
    let v: Value = net::get_json(&url).await?;
    let id = opt(&v, "id").unwrap_or(id);
    write_json(&version_json(safe_name(&id)?), &v)?;
    Ok(id)
}

/// The most one list inside an installer or a modpack may be.
const ENTRY_MAX: u64 = 64 << 20;

pub(crate) fn zip_entry(jar: &Path, name: &str) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(jar).map_err(e)?;
    let mut zip = zip::ZipArchive::new(file).map_err(e)?;
    let entry = zip.by_name(name).map_err(|_| format!("{name} is missing from the installer."))?;
    let mut buf = Vec::new();
    entry.take(ENTRY_MAX + 1).read_to_end(&mut buf).map_err(e)?;
    if buf.len() as u64 > ENTRY_MAX {
        return Err(format!("{name} is far too big to be real."));
    }
    Ok(buf)
}

/// Files Forge's installer builds itself (the patched game); if any is gone the installer runs again.
async fn missing_generated(id: &str) -> Result<bool, String> {
    let merged = merge(version_chain(id).await?);
    Ok(libraries(&merged)?.iter().any(|l| l.job.is_none() && !l.path.exists()))
}

/// An old Forge installer holds Forge itself and the version file to start it with: both go where the game looks.
fn old_forge(jar: &Path, root: &Path) -> Result<String, String> {
    let profile: Value = serde_json::from_slice(&zip_entry(jar, "install_profile.json")?).map_err(e)?;
    let (Some(mut info), Some(install)) = (profile.get("versionInfo").cloned(), profile.get("install")) else {
        return Err("This Forge version's installer isn't one the launcher can read. Pick a newer Forge version.".into());
    };
    let id = opt(&info, "id").ok_or("The installer has no version id.")?;
    safe_name(&id)?;
    let rel = maven_path(&text(install, "path")).ok_or("The installer doesn't say where Forge goes.")?;
    let forge = root.join("libraries").join(safe_rel(&rel)?);
    let bytes = zip_entry(jar, &text(install, "filePath"))?;
    std::fs::create_dir_all(forge.parent().ok_or("The installer doesn't say where Forge goes.")?).map_err(e)?;
    std::fs::write(&forge, bytes).map_err(e)?;

    let own = lib_key(&text(install, "path"));
    for lib in info.get_mut("libraries").and_then(Value::as_array_mut).into_iter().flatten() {
        let mine = lib.get("name").and_then(Value::as_str).is_some_and(|n| lib_key(n) == own);
        let Some(o) = lib.as_object_mut() else { continue };
        if mine {
            // Made here, like the files newer installers make: nothing to download.
            o.insert("downloads".into(), json!({ "artifact": { "path": rel, "url": "" } }));
        } else if o.get("url").and_then(Value::as_str).is_some_and(|u| u.contains("files.minecraftforge.net")) {
            // Forge's files have moved since.
            o.insert("url".into(), json!("https://maven.minecraftforge.net/"));
        }
    }
    if let Some(o) = info.as_object_mut() {
        o.entry("inheritsFrom").or_insert_with(|| json!(text(install, "minecraft")));
    }
    write_json(&root.join("versions").join(&id).join(format!("{id}.json")), &info)?;
    Ok(id)
}

/// Forge and NeoForge patch the game with their own installer, run headless into the launcher's folder.
async fn forge_install(app: &AppHandle, inst: &Instance, java: &Path) -> Result<String, String> {
    let v = safe_name(&inst.loader_version)?.to_string();
    let name = if inst.loader == "forge" { "Forge" } else { "NeoForge" };
    let url = match inst.loader.as_str() {
        "forge" => format!("https://maven.minecraftforge.net/net/minecraftforge/forge/{v}/forge-{v}-installer.jar"),
        _ if v.starts_with("1.20.1-") => format!("https://maven.neoforged.net/releases/net/neoforged/forge/{v}/forge-{v}-installer.jar"),
        _ => format!("https://maven.neoforged.net/releases/net/neoforged/neoforge/{v}/neoforge-{v}-installer.jar"),
    };
    let jar = root().join("cache").join("installers").join(format!("{}-{v}-installer.jar", inst.loader));
    // It's a program, so it only runs when it is the file its makers published, a copy kept from last time too.
    let want = net::published_sha1(&url).await?.ok_or_else(|| format!("{name} publishes no checksum for {v}, so its installer wasn't run. Pick another {name} version."))?;
    if !std::fs::read(&jar).is_ok_and(|b| net::sha1_hex(&b) == want) {
        progress(app, &inst.id, "Downloading the installer", 0, 0);
        net::fetch(&Job { url, path: jar.clone(), sha1: Some(want), size: None }).await?;
    }
    // Forge's installers from before 2018 can't run without a window: what they'd do is done here instead.
    if inst.loader == "forge" && zip_entry(&jar, "version.json").is_err() {
        return old_forge(&jar, &root());
    }
    let profile: Value = serde_json::from_slice(&zip_entry(&jar, "version.json")?).map_err(e)?;
    let id = opt(&profile, "id").ok_or("The installer has no version id.")?;
    safe_name(&id)?;
    if whole_version(&id) && !missing_generated(&id).await? {
        return Ok(id);
    }

    // The installer looks for a launcher profile file; ours stands in for the official launcher's.
    let profiles = root().join("launcher_profiles.json");
    if !profiles.exists() {
        std::fs::write(&profiles, b"{\"profiles\":{}}").map_err(e)?;
    }
    progress(app, &inst.id, &format!("Running the {name} installer"), 0, 0);
    let (java, target) = (java.to_path_buf(), root());
    let output = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = std::process::Command::new(&java);
        crate::platform::plain_env(&mut cmd);
        cmd.arg("-Djava.awt.headless=true").arg("-jar").arg(&jar).arg("--installClient").arg(&target).current_dir(&target);
        no_window(&mut cmd);
        run_for(cmd, std::time::Duration::from_secs(15 * 60))
    })
    .await
    .map_err(e)?
    .map_err(|err| format!("Java couldn't start the installer: {err}"))?;
    if !output.status.success() || !version_json(&id).exists() {
        let log = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        let tail: Vec<&str> = log.lines().filter(|l| !l.trim().is_empty()).collect();
        let tail = tail[tail.len().saturating_sub(4)..].join(" / ");
        return Err(format!("The {name} installer stopped: {tail}"));
    }
    Ok(id)
}

async fn install(app: &AppHandle, inst: &mut Instance) -> Result<Prepared, String> {
    let _one_at_a_time = match INSTALL.try_lock() {
        Ok(now) => now,
        Err(_) => {
            progress(app, &inst.id, "Waiting for another version's download", 0, 0);
            INSTALL.lock().await
        }
    };
    let profile = match inst.loader.as_str() {
        "fabric" | "quilt" => loader_profile(inst).await?,
        "forge" | "neoforge" => {
            let installed = safe_name(&inst.profile).is_ok() && whole_version(&inst.profile) && !missing_generated(&inst.profile).await?;
            if installed {
                inst.profile.clone()
            } else {
                // The installer needs the plain game and its Java in place first.
                let base = prepare(app, &inst.id, &inst.version).await?;
                forge_install(app, inst, &base.java).await?
            }
        }
        _ => inst.version.clone(),
    };
    let ready = prepare(app, &inst.id, &profile).await?;
    if inst.profile != profile {
        *inst = change_instance(&inst.id, |i| i.profile = profile)?;
    }
    Ok(ready)
}

#[tauri::command]
pub async fn install_instance(app: AppHandle, id: String) -> Result<(), String> {
    let _busy = Busy::take(&id)?;
    let mut inst = load_instance(&id)?;
    if !inst.dev.is_empty() {
        return Err("The dev client builds from its own project when you press Play.".into());
    }
    let result = install(&app, &mut inst).await;
    progress(&app, &id, if result.is_ok() { "Ready" } else { "Stopped" }, 0, 0);
    result.map(|_| ())
}

// ---------------------------------------------------------------- launching

/// Ends a game that won't close itself. Anything since its last autosave is lost, so the window asks first.
#[tauri::command]
pub fn stop_instance(id: String) -> Result<(), String> {
    let pid = RUNNING.lock().unwrap().iter().find(|(x, _)| x == &id).map(|(_, pid)| *pid).ok_or("That version isn't running.")?;
    let dev = load_instance(&id).map(|i| i.dev).unwrap_or_default();
    STOPPED.lock().unwrap().push(id.clone());
    // The development copy can run the client project, whose game runs under Gradle, outside this process tree.
    #[cfg(debug_assertions)]
    let game = !dev.is_empty() && kill_dev_game(&dev);
    #[cfg(not(debug_assertions))]
    let game = {
        let _ = dev; // only the development copy runs a client project
        false
    };
    if crate::platform::kill(pid) || game {
        Ok(())
    } else {
        // It's still open, so if it crashes later, that is a crash.
        STOPPED.lock().unwrap().retain(|x| x != &id);
        Err("The game couldn't be closed.".into())
    }
}

/// Plays an instance; `quick` starts it straight into a world or onto a server.
/// Runs a program and gives what it said, or stops it when it takes longer than this.
fn run_for(mut cmd: std::process::Command, most: std::time::Duration) -> std::io::Result<std::process::Output> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
    let read = |pipe: Option<Box<dyn Read + Send>>| std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_end(&mut b);
        }
        b
    });
    let a = read(out.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let b = read(err.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let from = std::time::Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait()? {
            break s;
        }
        if from.elapsed() > most {
            let _ = child.kill();
            let _ = child.wait();
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "it took too long and was stopped. Press Play to try again"));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    };
    Ok(std::process::Output { status, stdout: a.join().unwrap_or_default(), stderr: b.join().unwrap_or_default() })
}

#[tauri::command]
pub async fn launch_instance(app: AppHandle, id: String, quick: Option<crate::play::Quick>) -> Result<(), String> {
    if is_running(&id) {
        return Err("It's already running.".into());
    }
    let _busy = Busy::take(&id)?;
    if crate::mods::is_updating(&id) {
        return Err("Its modpack is being updated. Press Play again when that's done.".into());
    }
    let result = launch(&app, &id, quick.unwrap_or_default()).await;
    if result.is_err() {
        progress(&app, &id, "Stopped", 0, 0);
    }
    result
}

/// Between the entries of Java's classpath: ";" on Windows, ":" on macOS and Linux.
const CLASSPATH_SEPARATOR: &str = if cfg!(windows) { ";" } else { ":" };

/// Java options as someone types them: spaces between them, and quotes round one that has a space inside
/// (-Dfolder="C:\My files").
fn split_args(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let (mut now, mut quoted, mut any) = (String::new(), false, false);
    for c in line.chars() {
        if c == '"' {
            quoted = !quoted;
            any = true;
        } else if c.is_whitespace() && !quoted {
            if any {
                out.push(std::mem::take(&mut now));
                any = false;
            }
        } else {
            now.push(c);
            any = true;
        }
    }
    if any {
        out.push(now);
    }
    out
}

/// The Java command for a prepared profile: JVM options, the main class and the game's own arguments.
fn command(p: &Prepared, account: &crate::auth::Account, settings: &store::Settings, game: &Path) -> Result<(Vec<String>, String, Vec<String>), String> {
    let classpath = p.classpath.iter().map(|x| p2s(x)).collect::<Vec<_>>().join(CLASSPATH_SEPARATOR);
    let vars: HashMap<&str, String> = HashMap::from([
        ("auth_player_name", account.name.clone()),
        ("auth_uuid", account.uuid.clone()),
        ("auth_access_token", account.mc_token.clone()),
        ("auth_session", format!("token:{}:{}", account.mc_token, account.uuid)),
        ("auth_xuid", account.xuid.clone()),
        ("clientid", crate::auth::CLIENT_ID.to_string()),
        ("user_type", "msa".to_string()),
        ("user_properties", "{}".to_string()),
        ("version_name", p.top.clone()),
        ("version_type", p.merged.get("type").and_then(Value::as_str).unwrap_or("release").to_string()),
        ("game_directory", p2s(game)),
        ("assets_root", p2s(&root().join("assets"))),
        ("game_assets", p2s(&p.game_assets)),
        ("assets_index_name", p.asset_index.clone()),
        ("natives_directory", p2s(&p.natives)),
        ("library_directory", p2s(&root().join("libraries"))),
        ("classpath", classpath),
        ("classpath_separator", CLASSPATH_SEPARATOR.to_string()),
        ("launcher_name", "anti-horizon-launcher".to_string()),
        ("launcher_version", env!("CARGO_PKG_VERSION").to_string()),
    ]);

    let mem = settings.memory_mb.clamp(1024, 65536);
    let mut jvm = vec![format!("-Xmx{mem}M"), format!("-Xms{}M", (mem / 2).max(512))];
    let own = split_args(&settings.jvm_args);
    // Java won't start with two garbage collectors, so a player's own choice replaces the launcher's.
    if settings.tuned_gc && !own.iter().any(|a| a.starts_with("-XX:+Use") && a.ends_with("GC")) {
        jvm.extend(TUNED_GC.iter().map(|s| s.to_string()));
    }
    let template = if p.merged.pointer("/arguments/jvm").is_some() {
        arg_list(&p.merged, "jvm")
    } else {
        vec!["-Djava.library.path=${natives_directory}".into(), "-cp".into(), "${classpath}".into()]
    };
    jvm.extend(template.iter().map(|a| fill(a, &vars)));
    jvm.extend(own);
    if let Some(arg) = &p.log_arg {
        jvm.push(arg.clone());
    }

    let game_args: Vec<String> = if p.merged.pointer("/arguments/game").is_some() {
        arg_list(&p.merged, "game").iter().map(|a| fill(a, &vars)).collect()
    } else {
        p.merged.get("minecraftArguments").and_then(Value::as_str).unwrap_or_default().split_whitespace().map(|a| fill(a, &vars)).collect()
    };
    let main_class = p.merged.get("mainClass").and_then(Value::as_str).ok_or("This version has no main class.")?.to_string();
    Ok((jvm, main_class, game_args))
}

async fn launch(app: &AppHandle, id: &str, quick: crate::play::Quick) -> Result<(), String> {
    let mut inst = load_instance(id)?;
    if !inst.dev.is_empty() {
        // Account-free launching of the client project exists only in the development copy, never in a release.
        #[cfg(debug_assertions)]
        return launch_dev(app, id, inst);
        #[cfg(not(debug_assertions))]
        return Err("This is a development version. It only runs in the launcher's development copy.".into());
    }
    let (account, offline) = crate::auth::account_to_play().await?;
    net::set_away(offline);
    if offline && !quick.server.is_empty() {
        return Err("You're offline, so servers can't be joined. Press Play for your own worlds.".into());
    }
    let mut settings = store::load_settings();
    // The client mod's Presets tab and friends list sign in to the cosmetics service with the launcher's token.
    {
        let account = account.clone();
        tauri::async_runtime::spawn(async move { crate::cosmetics::share_token(&account).await });
    }
    console::hide(&account.mc_token);
    console::reset(app, id);
    console::note(app, id, &format!("Getting {} ready", inst.name));
    if offline {
        console::note(app, id, &format!("No internet: playing offline as {}. Your worlds work; servers and Realms need a connection.", account.name));
    }
    let ready = install(app, &mut inst).await;
    net::set_away(false);
    let p = ready.map_err(|err| {
        if net::is_no_way(&err) {
            format!("You're offline, and {} isn't all on this PC yet. Play it once with internet, then it works without.", inst.name)
        } else {
            err
        }
    })?;
    // Memory given to it while it was getting ready counts too.
    if let Ok(now) = load_instance(id) {
        inst = now;
    }
    if inst.memory_mb > 0 {
        settings.memory_mb = inst.memory_mb;
    }
    progress(app, id, "Starting Minecraft", 0, 0);
    console::note(app, id, &format!("Starting Minecraft {} with Java {}", p.top, p.java_major));

    let game = game_dir(id)?;
    std::fs::create_dir_all(game.join("logs")).map_err(e)?;
    crate::presets::ensure_client(app, &inst, &game, settings.client_everywhere, p.java_major).await;
    // Anything the mods need that isn't installed, so the game doesn't stop at "Incompatible mods found".
    if !offline && (inst.loader == "fabric" || inst.loader == "quilt") {
        progress(app, id, "Checking what the mods need", 0, 0);
        if let Ok(f) = crate::deps::fix(id).await {
            if !f.added.is_empty() {
                console::note(app, id, &format!("Added what the mods need: {}", f.added.join(", ")));
            }
            if !f.unknown.is_empty() {
                console::note(app, id, &format!("Not found on Modrinth, so not added: {} (Minecraft may say these are missing)", f.unknown.join(", ")));
            }
        }
    }
    if settings.quiet_jei {
        crate::tweaks::quiet_jei(&game);
    }
    let (mut jvm, main_class, mut game_args) = command(&p, &account, &settings, &game)?;
    let jump = crate::play::quick_args(&p.merged, &game, &quick);
    if !jump.is_empty() {
        console::note(app, id, &format!("Going straight to {}", jump[1]));
        game_args.extend(jump);
    }
    // Newer versions point Java, JNA, LWJGL and Netty at sub-folders of the natives folder; make sure they exist.
    let natives = p2s(&p.natives);
    for arg in &jvm {
        if let Some((_, value)) = arg.split_once('=') {
            if value.starts_with(&natives) {
                let _ = std::fs::create_dir_all(value);
            }
        }
    }

    // A modded classpath can pass Windows' 32,767-character command limit; Java 9+ reads it from a file instead. Java
    // reads that file in the system's own text format, not UTF-8, so on Windows it's written in that: with UTF-8 a user
    // name like Zoë sent Java to folders that don't exist.
    if p.java_major >= 9 {
        if let Some(i) = jvm.iter().position(|a| a == "-cp" || a == "-classpath") {
            if let Some(cp) = jvm.get(i + 1).cloned() {
                let file = instance_dir(id)?.join("classpath.txt");
                std::fs::write(&file, crate::platform::system_text(&format!("-cp \"{}\"\n", cp.replace('\\', "/")))).map_err(e)?;
                jvm.splice(i..=i + 1, [format!("@{}", file.display())]);
            }
        }
    }


    let log = std::fs::File::create(game.join("logs").join("launcher-output.log")).map_err(e)?;
    // On a computer with two graphics chips: Windows' own per-app choice, set to the fast one for this Java.
    crate::gpu::prefer(&p.java, settings.fast_gpu);
    let mut cmd = std::process::Command::new(&p.java);
    crate::platform::plain_env(&mut cmd);
    cmd.args(&jvm)
        .arg(&main_class)
        .args(&game_args)
        .current_dir(&game)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|err| format!("Java didn't start ({}): {err}", p.java.display()))?;
    console::pipe(app, id, &mut child, log);
    if offline {
        let _ = app.emit("offline", json!({ "id": id, "name": account.name }));
    }
    watch(app, id, child, settings.minimize_on_launch, &account.uuid)
}

/// A running game as it's kept on disk, so a launcher that was closed or updated meanwhile finds it again.
#[derive(Serialize, Deserialize, Clone)]
struct Kept {
    id: String,
    pid: u32,
    /// Which process it was (process numbers are used again).
    mark: String,
    started: u64,
    /// The account it plays as.
    uuid: String,
}

fn kept_file() -> PathBuf {
    root().join("running.json")
}

fn change_kept(change: impl FnOnce(&mut Vec<Kept>)) {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap();
    let mut all: Vec<Kept> = read_json(&kept_file()).unwrap_or_default();
    change(&mut all);
    let _ = write_json(&kept_file(), &all);
}

/// Games that were open when the launcher closed: the ones still open are followed again, and the time of the ones that
/// ended meanwhile is added.
pub fn resume(app: &AppHandle) {
    let all: Vec<Kept> = read_json(&kept_file()).unwrap_or_default();
    for k in all {
        let Ok(inst) = load_instance(&k.id) else {
            change_kept(|all| all.retain(|x| x.id != k.id));
            continue;
        };
        let end = crate::platform::process_mark(k.pid).filter(|m| *m == k.mark).and_then(|_| crate::platform::process_end(k.pid, &k.mark));
        let Some(end) = end else {
            // Its log was last written when it closed.
            let log = game_dir(&k.id).map(|g| g.join("logs").join("latest.log"));
            let last = log.ok().and_then(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
            let _ = change_instance(&k.id, |i| i.play_seconds += last.saturating_sub(k.started));
            change_kept(|all| all.retain(|x| x.id != k.id));
            continue;
        };
        RUNNING.lock().unwrap().push((k.id.clone(), k.pid));
        crate::discord::playing(&k.id, &inst);
        crate::friends::online(&k.id, &inst, &k.uuid);
        let app = app.clone();
        std::thread::spawn(move || {
            let code = end();
            ended(&app, &k.id, now().saturating_sub(k.started), code, "Minecraft", false);
        });
    }
}

/// What a closed game says about how it ended. On a Mac or Linux a game the system killed has no code of its own, only
/// the signal, which a terminal shows as 128 and up.
fn exit_code(status: std::process::ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return Some(128 + signal);
    }
    status.code()
}

/// Marks a started game as running, then waits for it on a thread and reports when it closes.
fn watch(app: &AppHandle, id: &str, mut child: std::process::Child, minimize: bool, uuid: &str) -> Result<(), String> {
    let began = now();
    let inst = change_instance(id, |i| i.last_played = began)?;
    let pid = child.id();
    RUNNING.lock().unwrap().push((id.to_string(), pid));
    // The dev client's process is Gradle, which doesn't outlive the launcher in any useful way.
    if inst.dev.is_empty() {
        if let Some(mark) = crate::platform::process_mark(pid) {
            change_kept(|all| {
                all.retain(|x| x.id != id);
                all.push(Kept { id: id.into(), pid, mark, started: began, uuid: uuid.into() });
            });
        }
    }
    let _ = app.emit("game", json!({ "id": id, "running": true }));
    progress(app, id, "Playing", 0, 0);
    crate::discord::playing(id, &inst);
    crate::friends::online(id, &inst, uuid);
    // Into the tray when that's switched on; otherwise down to the taskbar.
    let mut lowered = false;
    if !crate::tray::game_started(app) && minimize {
        if let Some(w) = app.get_webview_window("main") {
            lowered = !w.is_minimized().unwrap_or(false) && w.minimize().is_ok();
        }
    }

    let (app2, id2) = (app.clone(), id.to_string());
    let what = if inst.dev.is_empty() { "Minecraft" } else { "The dev client" };
    std::thread::spawn(move || {
        let started = Instant::now();
        let code = child.wait().ok().and_then(exit_code);
        ended(&app2, &id2, started.elapsed().as_secs(), code, what, lowered);
    });
    Ok(())
}

/// A game closed: its time is added, and the window, Discord and friends hear of it. `lowered`: the launcher put its own
/// window down when the game started, so it comes back up (one the player put down stays down).
fn ended(app: &AppHandle, id: &str, seconds: u64, code: Option<i32>, what: &str, lowered: bool) {
    RUNNING.lock().unwrap().retain(|(x, _)| x != id);
    change_kept(|all| all.retain(|x| x.id != id));
    let forced = {
        let mut stopped = STOPPED.lock().unwrap();
        let was = stopped.iter().any(|x| x == id);
        stopped.retain(|x| x != id);
        was
    };
    let _ = change_instance(id, |i| i.play_seconds += seconds);
    if !forced && code.is_some_and(|c| c != 0) {
        if let Ok(dir) = instance_dir(id) {
            let _ = std::fs::write(dir.join(LOOK_CLOSER), b"");
        }
    }
    let note = match (code, forced) {
        (_, true) => "Force closed".to_string(),
        (Some(c), false) if c != 0 => format!("{what} stopped with code {c}: the lines above say why"),
        _ => format!("{what} closed"),
    };
    console::note(app, id, &note);
    crate::discord::stopped(id);
    crate::friends::stopped(id);
    let _ = app.emit("game", json!({ "id": id, "running": false, "code": code, "forced": forced }));
    crate::tray::game_ended(app);
    if lowered {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
        }
    }
}

// ---------------------------------------------------------------- the dev client
// Only in the development copy (debug builds): runs the Anti-Horizon client's own Fabric project for testing it.
// Release builds, the ones people install, leave all of this out.

#[cfg(debug_assertions)]
const DEV_ID: &str = "anti-horizon-client-dev";

#[cfg(debug_assertions)]
/// The Anti-Horizon client's Fabric project on this PC, if there is one.
fn dev_project() -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("USERPROFILE")?).join("anti-horizon-client");
    let ok = dir.join("gradlew.bat").is_file() && dir.join("src").join("main").join("resources").join("fabric.mod.json").is_file();
    ok.then_some(dir)
}

#[cfg(debug_assertions)]
/// Adds an instance for the client project the first time the launcher finds it. Deleting it keeps it gone.
fn offer_dev_instance() {
    let marker = root().join("dev-offered");
    if marker.exists() {
        return;
    }
    let Some(project) = dev_project() else { return };
    let props = std::fs::read_to_string(project.join("gradle.properties")).unwrap_or_default();
    let prop = |key: &str| {
        props
            .lines()
            .find_map(|l| l.trim().strip_prefix(key)?.trim_start().strip_prefix('=').map(|v| v.trim().to_string()))
            .unwrap_or_default()
    };
    let inst = Instance {
        id: DEV_ID.into(),
        name: "Anti-Horizon Client (dev)".into(),
        version: prop("minecraft_version"),
        loader: "fabric".into(),
        loader_version: prop("loader_version"),
        dev: p2s(&project),
        created: now(),
        ..Default::default()
    };
    if save_instance(&inst).is_ok() {
        let _ = std::fs::write(marker, b"");
    }
}

#[cfg(debug_assertions)]
/// The JDK the project builds with: the one its run-client.bat sets, or JAVA_HOME.
fn dev_java_home(project: &Path) -> Result<String, String> {
    let bat = std::fs::read_to_string(project.join("run-client.bat")).unwrap_or_default();
    let from_bat = bat.lines().find_map(|l| {
        let l = l.trim();
        let rest = l.strip_prefix("set \"JAVA_HOME=").or_else(|| l.strip_prefix("set JAVA_HOME="))?;
        Some(rest.trim_end_matches('"').to_string())
    });
    from_bat
        .into_iter()
        .chain(std::env::var("JAVA_HOME").ok())
        .find(|home| Path::new(home).join("bin").join("java.exe").is_file())
        .ok_or_else(|| "The dev client needs a JDK: set JAVA_HOME in its run-client.bat.".into())
}

#[cfg(debug_assertions)]
/// Runs the project's own `gradlew runClient`, which compiles the latest code first. No account is used: this is
/// Fabric's development setup, for testing the client on this PC.
fn launch_dev(app: &AppHandle, id: &str, inst: Instance) -> Result<(), String> {
    let project = PathBuf::from(&inst.dev);
    if !project.join("gradlew.bat").is_file() {
        return Err(format!("The client project isn't at {} any more.", project.display()));
    }
    let java_home = dev_java_home(&project)?;
    let logs = project.join("run").join("logs");
    std::fs::create_dir_all(&logs).map_err(e)?;
    console::reset(app, id);
    console::note(app, id, &format!("Building the client from {}, then starting it", project.display()));
    progress(app, id, "Building the client", 0, 0);
    let log = std::fs::File::create(logs.join("launcher-output.log")).map_err(e)?;
    // By its full path: Windows can be set to never run programs from the current folder by name alone.
    let mut cmd = std::process::Command::new(project.join("gradlew.bat"));
    cmd.args(["runClient", "--console=plain"])
        .current_dir(&project)
        .env("JAVA_HOME", &java_home)
        .env_remove("NoDefaultCurrentDirectoryInExePath")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|err| format!("Gradle didn't start: {err}"))?;
    console::pipe(app, id, &mut child, log);
    // Stays up while testing, so the console can be watched next to the game.
    watch(app, id, child, false, "")
}

#[cfg(debug_assertions)]
/// The dev game runs under Gradle's background daemon, outside the launcher's process tree, so it is found by the
/// project it was started from.
fn kill_dev_game(project: &str) -> bool {
    let pattern = format!("*fabric.dli.config={}*", project.replace('\'', "''"));
    let script = format!(
        "$n = 0; Get-CimInstance Win32_Process -Filter \"Name='java.exe' or Name='javaw.exe'\" | Where-Object {{ $_.CommandLine -like '{pattern}' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force; $n++ }}; if ($n -eq 0) {{ exit 1 }}"
    );
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    no_window(&mut cmd);
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    #[test]
    fn finished_builds_come_first() {
        let list = ["21.4.9-beta", "21.4.8", "21.4.7-beta", "21.4.6"].map(String::from).to_vec();
        assert_eq!(super::finished_first(list), ["21.4.8", "21.4.6", "21.4.9-beta", "21.4.7-beta"]);
    }

    #[test]
    fn unpacks_an_old_forge_installer() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("ah-old-forge-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let jar = dir.join("installer.jar");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&jar).unwrap());
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("forge-universal.jar", opts).unwrap();
        zip.write_all(b"forge").unwrap();
        zip.start_file("install_profile.json", opts).unwrap();
        zip.write_all(br#"{"install":{"path":"net.minecraftforge:forge:1.7.10-10.13.4.1614-1.7.10","filePath":"forge-universal.jar","minecraft":"1.7.10"},
            "versionInfo":{"id":"1.7.10-Forge10.13.4.1614-1.7.10","mainClass":"net.minecraft.launchwrapper.Launch","libraries":[
            {"name":"net.minecraftforge:forge:1.7.10-10.13.4.1614-1.7.10","url":"http://files.minecraftforge.net/maven/"},
            {"name":"org.scala-lang:scala-library:2.11.1","url":"http://files.minecraftforge.net/maven/"},{"name":"lzma:lzma:0.0.1"}]}}"#).unwrap();
        zip.finish().unwrap();
        let id = super::old_forge(&jar, &dir).unwrap();
        let v: super::Value = super::read_json(&dir.join("versions").join(&id).join(format!("{id}.json"))).unwrap();
        let there = dir.join("libraries/net/minecraftforge/forge/1.7.10-10.13.4.1614-1.7.10/forge-1.7.10-10.13.4.1614-1.7.10.jar").is_file();
        let libs = super::libraries(&v).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(there);
        assert_eq!(v["inheritsFrom"], "1.7.10");
        assert!(libs[0].job.is_none());
        assert_eq!(libs[1].job.as_ref().unwrap().url, "https://maven.minecraftforge.net/org/scala-lang/scala-library/2.11.1/scala-library-2.11.1.jar");
        assert!(libs[2].job.is_some());
    }

    #[test]
    fn java_options_keep_their_spaces() {
        assert_eq!(super::split_args(r#"-Xss2M  -Dfolder="C:\My files\x" "-Da=b c""#), ["-Xss2M", r"-Dfolder=C:\My files\x", "-Da=b c"]);
        assert!(super::split_args("  ").is_empty());
    }

    #[test]
    fn follows_a_process_that_is_not_its_own() {
        // Something that takes a moment, on every system.
        let mut child = if cfg!(windows) {
            std::process::Command::new("ping").args(["-n", "3", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap()
        } else {
            std::process::Command::new("sleep").arg("2").spawn().unwrap()
        };
        let mark = crate::platform::process_mark(child.id()).unwrap();
        assert_eq!(crate::platform::process_mark(child.id()), Some(mark.clone()));
        let end = crate::platform::process_end(child.id(), &mark).unwrap();
        let pid = child.id();
        let reaper = std::thread::spawn(move || child.wait().unwrap());
        let code = end();
        reaper.join().unwrap();
        assert!(code.is_none() || code == Some(0));
        assert_ne!(crate::platform::process_mark(pid), Some(mark));
    }

    use super::*;

    #[test]
    fn unnamed_versions_get_their_number() {
        let taken = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        assert_eq!(free_name("26.4", &[]), "26.4");
        assert_eq!(free_name("26.4", &taken(&["26.3", "26.4"])), "26.4 (2)");
        assert_eq!(free_name("26.4", &taken(&["26.4", "26.4 (2)"])), "26.4 (3)");
    }

    // Builds the whole Java command for real version files (Mojang's and Fabric's) without downloading the game.
    // Needs the internet: cargo test -- --ignored --nocapture
    #[test]
    #[ignore]
    fn commands_for_real_versions() {
        let dir = std::env::temp_dir().join("ah-launcher-test");
        std::env::set_var("APPDATA", &dir);
        tauri::async_runtime::block_on(async {
            let fabric = Instance { loader: "fabric".into(), version: "26.3".into(), loader_version: "0.20.1".into(), ..Default::default() };
            let fabric = loader_profile(&fabric).await.unwrap();
            for top in ["26.3", fabric.as_str(), "1.12.2", "1.8.9", "b1.7.3"] {
                let merged = merge(version_chain(top).await.unwrap());
                let libs = libraries(&merged).unwrap();
                let mut keys = HashSet::new();
                for lib in libs.iter().filter(|l| l.extract.is_none()) {
                    assert!(keys.insert(lib.key.clone()), "{top}: {} is on the classpath twice", lib.key);
                }
                let mut classpath: Vec<PathBuf> = libs.iter().filter(|l| l.extract.is_none()).map(|l| l.path.clone()).collect();
                classpath.push(version_jar(top));
                let p = Prepared {
                    top: top.to_string(),
                    java: PathBuf::from("javaw.exe"),
                    java_major: merged.pointer("/javaVersion/majorVersion").and_then(Value::as_u64).unwrap_or(8),
                    classpath,
                    natives: dir.join("natives"),
                    asset_index: merged.pointer("/assetIndex/id").and_then(Value::as_str).unwrap_or_default().to_string(),
                    game_assets: dir.join("assets"),
                    log_arg: None,
                    merged,
                };
                let account = crate::auth::Account { uuid: "0123456789abcdef0123456789abcdef".into(), name: "Tester".into(), xuid: "42".into(), mc_token: "token".into(), ..Default::default() };
                let (jvm, main, game) = command(&p, &account, &store::Settings::default(), &dir.join("game")).unwrap();
                let shown: Vec<&String> = jvm.iter().filter(|a| !a.starts_with("-XX") && !a.contains(';')).collect();
                let natives = libs.iter().filter(|l| l.extract.is_some()).count();
                println!("\n{top}: {} libraries ({natives} native jars to unpack), Java {}\n  main: {main}\n  jvm: {shown:?}\n  game: {game:?}", libs.len(), p.java_major);
                let unfilled: Vec<&String> = jvm.iter().chain(&game).filter(|a| a.contains("${")).collect();
                assert!(unfilled.is_empty(), "{top}: placeholders left {unfilled:?}");
                assert!(jvm.iter().any(|a| a == "-cp"), "{top}: no classpath");
                if top == "1.8.9" {
                    assert!(natives > 0, "1.8.9 should have natives to unpack");
                }
            }
        });
    }
}

// ---------------------------------------------------------------- memory

/// How much memory an instance should get: a base for the game, more for each mod and for shader packs, kept well
/// under what this computer has. Its answer and the reasons, for the instance's Options tab.
/// The memory suggested for an instance, with what it's based on: (suggested MB, mods on, shader packs, this PC's MB).
pub(crate) fn suggested_memory(instance: &str) -> Result<(u64, u64, u64, u64), String> {
    let game = game_dir(instance)?;
    let count = |folder: &str| {
        std::fs::read_dir(game.join(folder)).into_iter().flatten().flatten().filter(|f| !f.file_name().to_string_lossy().ends_with(".disabled")).count() as u64
    };
    let mods = count("mods");
    let shaders = count("shaderpacks");
    let system = crate::platform::memory_mb();
    let mut want: u64 = 2048 + mods * 40 + if shaders > 0 { 1024 } else { 0 };
    if mods > 150 {
        want += 1024; // big packs also load big worlds and many textures
    }
    // Never more than half the computer (the system and the browser need theirs), never under 2 GB, in half-GB steps.
    let cap = if system > 0 { (system / 2).max(2048) } else { 8192 };
    want = want.clamp(2048, cap.min(16384));
    want = (want + 511) / 512 * 512;
    Ok((want, mods, shaders, system))
}

#[tauri::command(async)]
pub fn memory_advice(instance: String) -> Result<Value, String> {
    let (want, mods, shaders, system) = suggested_memory(&instance)?;
    let inst = load_instance(&instance)?;
    Ok(json!({ "recommended": want, "mods": mods, "shaders": shaders, "system": system, "current": inst.memory_mb, "default": store::load_settings().memory_mb }))
}

/// Sets this instance's own memory (0 goes back to the Settings amount).
#[tauri::command(async)]
pub fn set_instance_memory(instance: String, memory_mb: u32) -> Result<(), String> {
    change_instance(&instance, |inst| inst.memory_mb = if memory_mb == 0 { 0 } else { memory_mb.clamp(1024, 65536) }).map(|_| ())
}
