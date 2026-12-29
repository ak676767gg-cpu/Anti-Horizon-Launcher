// Bringing instances over from other launchers (the Modrinth App, Prism Launcher and PolyMC, CurseForge, the
// official launcher) or from any game folder. The original is only read: its files are copied into a new instance,
// and the other launcher keeps working exactly as before.
use crate::mc::{self, load_instance, save_instance, Instance};
use crate::platform::{data_dir, home};
use crate::store::{e, read_json, root, text};
use serde::Serialize;
use serde_json::Value;
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

#[derive(Serialize, Clone)]
pub struct Found {
    /// The game folder (where mods, saves and options.txt are): what gets copied.
    path: String,
    name: String,
    /// The launcher it's in ("Modrinth App", "Prism Launcher", ...).
    from: String,
    /// Empty when it couldn't be worked out; the window asks.
    version: String,
    loader: String,
    loader_version: String,
    mods: usize,
    worlds: usize,
    /// An instance here was already copied from it.
    imported: bool,
}

/// Folders a game makes for itself again, and the official launcher's own files (its sign-in and Java among them):
/// none of it belongs in an instance.
fn left_out(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with("launcher_")
        || matches!(
            n.as_str(),
            "logs" | "crash-reports" | ".cache" | ".fabric" | ".mixin.out" | ".quilt" | "downloads" | "debug" | "versions" | "libraries" | "assets"
                | "natives" | "runtime" | "bin" | "webcache" | "webcache2" | "treatment_tags.json" | "minecraftinstance.json" | "profile.json"
        )
}

fn count(dir: &Path, want: impl Fn(&std::fs::DirEntry) -> bool) -> usize {
    std::fs::read_dir(dir).into_iter().flatten().flatten().filter(|d| want(d)).count()
}

fn found(path: &Path, name: &str, from: &str, version: String, loader: String, loader_version: String) -> Found {
    let mods = count(&path.join("mods"), |d| d.file_name().to_string_lossy().to_ascii_lowercase().ends_with(".jar"));
    let worlds = count(&path.join("saves"), |d| d.path().join("level.dat").is_file());
    Found { path: path.to_string_lossy().into_owned(), name: name.to_string(), from: from.to_string(), version, loader, loader_version, mods, worlds, imported: false }
}

/// A folder a game ran in, and not a whole drive or this launcher's own files.
fn looks_like_game(path: &Path) -> bool {
    path.is_dir()
        && path.components().count() > 2
        && !path.starts_with(root())
        && ["options.txt", "saves", "mods"].iter().any(|f| path.join(f).exists())
}

/// Forge's own version as this launcher stores it: Forge builds carry their Minecraft version ("1.20.1-47.2.0"), and
/// so does NeoForge's one build line for 1.20.1.
fn loader_build(loader: &str, mc: &str, v: &str) -> String {
    if v.is_empty() {
        return String::new();
    }
    match loader {
        "forge" if !v.starts_with(&format!("{mc}-")) => format!("{mc}-{v}"),
        "neoforge" if mc == "1.20.1" && !v.starts_with("1.20.1-") => format!("1.20.1-{v}"),
        _ => v.to_string(),
    }
}

/// The version and loader from the game's last log, the one record every launcher leaves behind.
fn from_log(game: &Path) -> Option<(String, String, String)> {
    let mut f = std::fs::File::open(game.join("logs").join("latest.log")).ok()?;
    let mut buf = Vec::new();
    f.by_ref().take(512 * 1024).read_to_end(&mut buf).ok()?;
    let log = String::from_utf8_lossy(&buf);
    for line in log.lines() {
        if let Some(rest) = line.split("Loading Minecraft ").nth(1) {
            let mut words = rest.split_whitespace();
            let mc = words.next()?.to_string();
            let loader = if rest.contains("Quilt Loader") { "quilt" } else { "fabric" };
            let lv = rest.rsplit(' ').next().unwrap_or_default().to_string();
            return Some((mc, loader.into(), lv));
        }
        if line.contains("--fml.mcVersion") {
            let arg = |key: &str| line.split(key).nth(1).and_then(|r| r.trim_start_matches([',', ' ']).split([',', ']', ' ']).next()).map(String::from);
            let mc = arg("--fml.mcVersion")?;
            return Some(match arg("--fml.neoForgeVersion") {
                Some(v) => (mc.clone(), "neoforge".into(), loader_build("neoforge", &mc, &v)),
                None => (mc.clone(), "forge".into(), loader_build("forge", &mc, &arg("--fml.forgeVersion").unwrap_or_default())),
            });
        }
    }
    None
}

// ---------------------------------------------------------------- the launchers

fn modrinth() -> Vec<Found> {
    let mut out = Vec::new();
    for app in ["ModrinthApp", "com.modrinth.theseus"] {
        for d in std::fs::read_dir(data_dir().join(app).join("profiles")).into_iter().flatten().flatten() {
            let path = d.path();
            if !looks_like_game(&path) {
                continue;
            }
            let name = d.file_name().to_string_lossy().into_owned();
            // The old app kept a profile.json; the new one keeps its records in a database, so the log tells.
            let (version, loader, lv) = match read_json::<Value>(&path.join("profile.json")) {
                Some(p) => {
                    let m = p.get("metadata").cloned().unwrap_or(Value::Null);
                    let loader = text(&m, "loader");
                    let mc = text(&m, "game_version");
                    let lv = m.pointer("/loader_version/id").and_then(Value::as_str).unwrap_or_default();
                    let lv = loader_build(&loader, &mc, lv);
                    (mc, loader, lv)
                }
                None => from_log(&path).unwrap_or_default(),
            };
            out.push(found(&path, &name, "Modrinth App", version, loader, lv));
        }
    }
    out
}

/// A text as Prism's settings files keep it: in quotes when it needs them, special letters as codes ("\xe9").
fn cfg_text(raw: &str) -> String {
    let raw = raw.trim();
    let raw = raw.strip_prefix('"').and_then(|t| t.strip_suffix('"')).unwrap_or(raw);
    let mut out: Vec<u16> = Vec::new();
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.extend(c.encode_utf16(&mut [0; 2]).iter());
            continue;
        }
        match chars.next() {
            Some('x') => {
                let mut code = String::new();
                while code.len() < 4 && chars.peek().is_some_and(char::is_ascii_hexdigit) {
                    code.extend(chars.next());
                }
                // Half of a pair (an emoji) comes as a code of its own, so they're joined at the end.
                out.extend(u16::from_str_radix(&code, 16));
            }
            Some('n') => out.extend('\n'.encode_utf16(&mut [0; 2]).iter()),
            Some('t') => out.extend('\t'.encode_utf16(&mut [0; 2]).iter()),
            Some(other) => out.extend(other.encode_utf16(&mut [0; 2]).iter()),
            None => out.extend('\\'.encode_utf16(&mut [0; 2]).iter()),
        }
    }
    String::from_utf16_lossy(&out)
}

/// Whether a version id is a plain folder name.
fn safe_id(id: &str) -> bool {
    !id.is_empty() && !id.contains(['/', '\\', ':']) && !id.contains("..")
}

/// Prism Launcher, PolyMC and MultiMC keep the same instance.cfg and mmc-pack.json.
fn prism() -> Vec<Found> {
    let mut out = Vec::new();
    for (app, cfg, label) in [("PrismLauncher", "prismlauncher.cfg", "Prism Launcher"), ("PolyMC", "polymc.cfg", "PolyMC")] {
        let base = data_dir().join(app);
        // Prism can be told to keep its instances somewhere else.
        let dir = std::fs::read_to_string(base.join(cfg))
            .ok()
            .and_then(|c| c.lines().find_map(|l| l.strip_prefix("InstanceDir=").map(|v| v.trim().to_string())))
            .filter(|v| !v.is_empty())
            .map(|v| {
                let (read, raw) = (base.join(cfg_text(&v)), base.join(&v));
                if read.is_dir() { read } else { raw }
            })
            .unwrap_or_else(|| base.join("instances"));
        for d in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let inst = d.path();
            let Ok(cfg) = std::fs::read_to_string(inst.join("instance.cfg")) else { continue };
            let Some(game) = [".minecraft", "minecraft"].iter().map(|g| inst.join(g)).find(|g| looks_like_game(g)) else { continue };
            let name = cfg.lines().find_map(|l| l.strip_prefix("name=")).map(cfg_text).filter(|n| !n.is_empty()).unwrap_or_else(|| d.file_name().to_string_lossy().into_owned());
            let mut mc = String::new();
            let (mut loader, mut lv) = ("vanilla".to_string(), String::new());
            let pack: Value = read_json(&inst.join("mmc-pack.json")).unwrap_or(Value::Null);
            for c in pack.get("components").and_then(Value::as_array).into_iter().flatten() {
                let v = text(c, "version");
                match text(c, "uid").as_str() {
                    "net.minecraft" => mc = v,
                    "net.fabricmc.fabric-loader" => (loader, lv) = ("fabric".into(), v),
                    "org.quiltmc.quilt-loader" => (loader, lv) = ("quilt".into(), v),
                    "net.minecraftforge" => (loader, lv) = ("forge".into(), v),
                    "net.neoforged" => (loader, lv) = ("neoforge".into(), v),
                    _ => {}
                }
            }
            let lv = loader_build(&loader, &mc, &lv);
            out.push(found(&game, &name, label, mc, loader, lv));
        }
    }
    out
}

/// CurseForge's folder: the usual one, and the one its settings name when it was moved.
fn curseforge_dirs() -> Vec<PathBuf> {
    let mut out = vec![home().join("curseforge").join("minecraft")];
    let settings = std::fs::read_to_string(data_dir().join("CurseForge").join("storage.json")).unwrap_or_default();
    // The settings are JSON written inside a text in JSON, so the slashes are doubled more than once.
    if let Some(rest) = settings.split("minecraftRoot").nth(1) {
        let rest = rest.trim_start_matches(['\\', '"', ':', ' ']);
        let mut path = rest.split('"').next().unwrap_or_default().trim_end_matches('\\').to_string();
        while path.contains("\\\\") {
            path = path.replace("\\\\", "\\");
        }
        let path = PathBuf::from(path);
        if path.is_absolute() && !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

fn curseforge() -> Vec<Found> {
    let mut out = Vec::new();
    for d in curseforge_dirs().into_iter().filter_map(|d| std::fs::read_dir(d.join("Instances")).ok()).flatten().flatten() {
        let path = d.path();
        let Some(j) = read_json::<Value>(&path.join("minecraftinstance.json")) else { continue };
        if !looks_like_game(&path) {
            continue;
        }
        let mc = text(&j, "gameVersion");
        let base = j.get("baseModLoader").cloned().unwrap_or(Value::Null);
        let kind = text(&base, "name");
        let loader = ["neoforge", "forge", "fabric", "quilt"].into_iter().find(|l| kind.starts_with(&format!("{l}-"))).unwrap_or("vanilla");
        let lv = loader_build(loader, &mc, &text(&base, "forgeVersion"));
        let name = Some(text(&j, "name")).filter(|n| !n.is_empty()).unwrap_or_else(|| d.file_name().to_string_lossy().into_owned());
        out.push(found(&path, &name, "CurseForge", mc, loader.into(), lv));
    }
    out
}

fn official_dir() -> PathBuf {
    if cfg!(windows) {
        data_dir().join(".minecraft")
    } else if cfg!(target_os = "macos") {
        data_dir().join("minecraft")
    } else {
        home().join(".minecraft")
    }
}

/// The official launcher's installations. Several can share one game folder: each version of it is listed once.
async fn official() -> Vec<Found> {
    let base = official_dir();
    let Some(j) = read_json::<Value>(&base.join("launcher_profiles.json")) else { return Vec::new() };
    let mut list: Vec<(String, String, String, String)> = Vec::new(); // last used, name, version id, game folder
    for (_, p) in j.get("profiles").and_then(Value::as_object).into_iter().flatten() {
        let dir = Some(text(p, "gameDir")).filter(|d| !d.is_empty()).unwrap_or_else(|| base.to_string_lossy().into_owned());
        let name = match (text(p, "name"), text(p, "type").as_str()) {
            (n, _) if !n.is_empty() => n,
            (_, "latest-snapshot") => "Latest snapshot".into(),
            _ => "Latest release".into(),
        };
        list.push((text(p, "lastUsed"), name, text(p, "lastVersionId"), dir));
    }
    list.sort_by(|a, b| b.0.cmp(&a.0));
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for (_, name, id, dir) in list {
        let key = format!("{}|{id}", dir.to_lowercase());
        if seen.contains(&key) || !looks_like_game(Path::new(&dir)) {
            continue;
        }
        seen.push(key);
        let (mut mc, mut loader, lv) = parse_version_id(&id);
        // NeoForge's first versions, for 1.20.1, still call themselves Forge: what they load tells them apart.
        if loader == "forge" && mc == "1.20.1" && safe_id(&id) && std::fs::read_to_string(base.join("versions").join(&id).join(format!("{id}.json"))).is_ok_and(|t| t.contains("net.neoforged")) {
            loader = "neoforge".into();
        }
        if mc.starts_with("latest-") {
            mc = match mc::get_versions().await {
                Ok(v) if mc == "latest-snapshot" => v.latest_snapshot,
                Ok(v) => v.latest_release,
                Err(_) => String::new(),
            };
        }
        // A profile some other installer made ("1.21.1-OptiFine_HD_U_J1"): its own file says which Minecraft it builds on.
        if loader == "vanilla" && !mc.is_empty() {
            if let Some(on) = read_json::<Value>(&base.join("versions").join(&mc).join(format!("{mc}.json"))).map(|v| text(&v, "inheritsFrom")).filter(|v| !v.is_empty()) {
                mc = on;
            }
        }
        out.push(found(Path::new(&dir), &name, "Minecraft Launcher", mc, loader, lv));
    }
    out
}

/// What the official launcher's version ids mean: "fabric-loader-0.16.5-1.21.1", "quilt-loader-0.26.0-1.20.1",
/// "1.20.1-forge-47.2.0", "neoforge-21.1.77", or a plain Minecraft version.
fn parse_version_id(id: &str) -> (String, String, String) {
    for (prefix, loader) in [("fabric-loader-", "fabric"), ("quilt-loader-", "quilt")] {
        if let Some(rest) = id.strip_prefix(prefix) {
            if let Some((mut lv, mut mc)) = rest.split_once('-') {
                // A test build has a part more: "0.16.0-beta.1-1.21.1".
                if ["beta", "alpha", "rc", "pre"].iter().any(|p| mc.starts_with(p)) {
                    if let Some((extra, after)) = mc.split_once('-') {
                        (lv, mc) = (&rest[..lv.len() + 1 + extra.len()], after);
                    }
                }
                return (mc.to_string(), loader.into(), lv.to_string());
            }
        }
    }
    // Also "1.8.9-forge1.8.9-11.15.1.2318-1.8.9" and "1.7.10-Forge10.13.4.1614-1.7.10", as older ones are called.
    if let Some(at) = id.to_ascii_lowercase().find("-forge") {
        let (mc, fv) = (&id[..at], id[at + 6..].trim_start_matches('-'));
        return (mc.to_string(), "forge".into(), loader_build("forge", mc, fv));
    }
    if let Some(nv) = id.strip_prefix("neoforge-") {
        // 21.1.77 is for Minecraft 1.21.1, 26.1.0.5 for 26.1, 26.1.1.5 for 26.1.1.
        let parts: Vec<&str> = nv.split('.').collect();
        let mc = match parts.as_slice() {
            [major, minor, ..] if major.parse::<u32>().is_ok_and(|m| m < 25) => {
                if *minor == "0" { format!("1.{major}") } else { format!("1.{major}.{minor}") }
            }
            [major, minor, patch, ..] if parts.len() > 3 && *patch != "0" => format!("{major}.{minor}.{patch}"),
            [major, minor, ..] => format!("{major}.{minor}"),
            _ => String::new(),
        };
        return (mc, "neoforge".into(), nv.to_string());
    }
    // OptiFine's own installer names its profiles after the Minecraft version, then itself.
    let plain = id.split_once("-OptiFine").map_or(id, |(mc, _)| mc);
    (plain.to_string(), "vanilla".into(), String::new())
}

fn mark_imported(list: &mut [Found]) {
    let origins: Vec<(String, String)> = mc::list_instances().iter().map(|v| (v.inst().origin.to_lowercase(), v.inst().version.clone())).filter(|o| !o.0.is_empty()).collect();
    for f in list {
        f.imported = origins.iter().any(|(from, version)| *from == f.path.to_lowercase() && (f.version.is_empty() || f.version == *version));
    }
}

/// Every instance the other launchers on this computer have.
#[tauri::command]
pub async fn import_scan() -> Vec<Found> {
    let mut list = tokio::task::spawn_blocking(|| {
        let mut all = modrinth();
        all.extend(prism());
        all.extend(curseforge());
        all
    })
    .await
    .unwrap_or_default();
    list.extend(official().await);
    mark_imported(&mut list);
    list
}

/// A game folder the player points to, from any launcher.
#[tauri::command(async)]
pub fn import_inspect(path: String) -> Result<Found, String> {
    let path = PathBuf::from(path.trim().trim_matches('"'));
    // Pointing at a Prism instance (rather than the game folder inside it) is fine too.
    let game = [".minecraft", "minecraft"].iter().map(|g| path.join(g)).find(|g| looks_like_game(g)).unwrap_or(path.clone());
    if !looks_like_game(&game) {
        return Err("That folder doesn't look like a Minecraft game folder: it needs options.txt, saves or mods inside.".into());
    }
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Imported".into());
    let (version, loader, lv) = from_log(&game).unwrap_or_default();
    let mut list = vec![found(&game, &name, "A folder", version, loader, lv)];
    mark_imported(&mut list);
    Ok(list.remove(0))
}

/// What an import made, and what it couldn't bring along.
#[derive(Serialize)]
pub struct Imported {
    #[serde(flatten)]
    instance: Instance,
    /// Files something else had open.
    missed: Vec<String>,
    /// Folders that only point somewhere else on the disk.
    links: Vec<String>,
}

/// Copies a game folder into a new instance, leaving the original as it was.
#[tauri::command]
pub async fn import_instance(app: AppHandle, path: String, name: String, version: String, loader: String, loader_version: String) -> Result<Imported, String> {
    let source = PathBuf::from(&path);
    if !looks_like_game(&source) {
        return Err("That folder isn't there any more, or isn't a Minecraft game folder.".into());
    }
    if version.is_empty() {
        return Err("Pick the Minecraft version it runs.".into());
    }
    if mc::get_versions().await.is_ok_and(|v| !v.has(&version)) {
        return Err(format!("There's no Minecraft {version}. Check the version it runs."));
    }
    let loader_version = match (loader.as_str(), loader_version.is_empty()) {
        ("vanilla", _) => String::new(),
        (_, false) => loader_version,
        // The other launcher didn't say which build: the newest one for this version.
        (_, true) => mc::get_loader_versions(loader.clone(), version.clone())
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| format!("{} has no build for Minecraft {version}.", crate::mods::loader_label(&loader)))?,
    };
    let mut inst = mc::create_instance(name, version, loader, loader_version)?;
    inst.origin = path.clone();
    save_instance(&inst)?;
    let id = inst.id.clone();
    let dest = mc::game_dir(&id)?;
    let report = app.clone();
    crate::mods::unfinished_copy(&id, true);
    let copied = tokio::task::spawn_blocking(move || copy_game(&report, &id, &source, &dest, &[])).await.map_err(e)?;
    mc::progress(&app, &inst.id, "Ready", 0, 0);
    match copied {
        Ok((missed, links)) => {
            crate::mods::unfinished_copy(&inst.id, false);
            Ok(Imported { instance: load_instance(&inst.id)?, missed, links })
        }
        Err(err) => {
            // Only a half copy: the real one is where it was.
            let _ = std::fs::remove_dir_all(mc::instance_dir(&inst.id)?);
            Err(err)
        }
    }
}

/// Files that couldn't be copied, and folders that are links.
type LeftBehind = (Vec<String>, Vec<String>);

/// Copies a game folder file by file, leaving out what a game makes again (and `skip`, names at the top).
pub(crate) fn copy_game(app: &AppHandle, id: &str, from: &Path, to: &Path, skip: &[&str]) -> Result<LeftBehind, String> {
    let mut files: Vec<PathBuf> = Vec::new();
    let (mut missed, mut links) = (Vec::new(), Vec::new());
    let mut room = 0u64;
    let mut stack: Vec<PathBuf> = vec![from.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for d in std::fs::read_dir(&dir).map_err(e)?.flatten() {
            let Ok(kind) = d.file_type() else { continue };
            let name = d.file_name().to_string_lossy().into_owned();
            if dir == from && (left_out(&name) || skip.contains(&name.as_str())) {
                continue;
            }
            // Links could lead anywhere on the disk; only real files and folders are copied.
            if kind.is_symlink() {
                links.push(d.path().strip_prefix(from).map(|p| p.display().to_string()).unwrap_or(name));
                continue;
            }
            if kind.is_dir() {
                stack.push(d.path());
            } else if kind.is_file() {
                room += d.metadata().map(|m| m.len()).unwrap_or(0);
                files.push(d.path());
            }
        }
    }
    // Some room is left over: a full drive stops more than this copy.
    if let Some(free) = crate::platform::free_space(to).filter(|free| room + (512 << 20) > *free) {
        let gb = |n: u64| format!("{:.1} GB", n as f64 / (1u64 << 30) as f64);
        return Err(format!("There isn't enough room: this copy takes {} and {} is free.", gb(room), gb(free)));
    }
    let total = files.len();
    for (i, f) in files.iter().enumerate() {
        let rel = f.strip_prefix(from).map_err(e)?;
        let target = to.join(rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(e)?;
        }
        // The new instance comes with the Anti Horizon client already; a copy of the same file just replaces it.
        // A file something has open is left out and named; a disk that's full or gone stops the copy.
        if let Err(err) = std::fs::copy(f, &target) {
            let _ = std::fs::remove_file(&target);
            if std::fs::File::open(f).is_ok_and(|mut o| std::io::copy(&mut o, &mut std::io::sink()).is_ok()) {
                return Err(format!("Couldn't copy {}: {err}", rel.display()));
            }
            missed.push(rel.display().to_string());
        }
        if i % 64 == 0 {
            mc::progress(app, id, "Copying files", i, total);
        }
    }
    if total > 0 && missed.len() == total {
        return Err("None of its files could be read. Close the other launcher and its game, then try again.".into());
    }
    Ok((missed, links))
}

#[cfg(test)]
mod tests {
    use super::{cfg_text, loader_build, parse_version_id};

    #[test]
    fn prism_names() {
        assert_eq!(cfg_text("My world"), "My world");
        assert_eq!(cfg_text(r#""Caf\xe9, \"best\" \x65e5\x672c""#), "Café, \"best\" 日本");
        assert_eq!(cfg_text(r"\xd83d\xde00 a\\b"), "😀 a\\b");
    }

    #[test]
    fn official_version_ids() {
        assert_eq!(parse_version_id("fabric-loader-0.16.5-1.21.1"), ("1.21.1".into(), "fabric".into(), "0.16.5".into()));
        assert_eq!(parse_version_id("fabric-loader-0.16.0-beta.1-1.21.1"), ("1.21.1".into(), "fabric".into(), "0.16.0-beta.1".into()));
        assert_eq!(parse_version_id("1.8.9-forge1.8.9-11.15.1.2318-1.8.9"), ("1.8.9".into(), "forge".into(), "1.8.9-11.15.1.2318-1.8.9".into()));
        assert_eq!(parse_version_id("1.7.10-Forge10.13.4.1614-1.7.10"), ("1.7.10".into(), "forge".into(), "1.7.10-10.13.4.1614-1.7.10".into()));
        assert_eq!(parse_version_id("quilt-loader-0.26.0-1.20.1"), ("1.20.1".into(), "quilt".into(), "0.26.0".into()));
        assert_eq!(parse_version_id("1.20.1-forge-47.2.0"), ("1.20.1".into(), "forge".into(), "1.20.1-47.2.0".into()));
        assert_eq!(parse_version_id("neoforge-21.1.77"), ("1.21.1".into(), "neoforge".into(), "21.1.77".into()));
        assert_eq!(parse_version_id("neoforge-21.0.10"), ("1.21".into(), "neoforge".into(), "21.0.10".into()));
        assert_eq!(parse_version_id("1.21.1-OptiFine_HD_U_J1"), ("1.21.1".into(), "vanilla".into(), String::new()));
        assert_eq!(parse_version_id("1.21.11"), ("1.21.11".into(), "vanilla".into(), String::new()));
    }

    /// Reads (never changes) the other launchers on this PC: cargo test this_pc -- --ignored --nocapture
    #[test]
    #[ignore]
    fn this_pc() {
        for f in super::modrinth().into_iter().chain(super::prism()).chain(super::curseforge()) {
            println!("{} | {} | {} {} {} | {} mods, {} worlds | {}", f.from, f.name, f.version, f.loader, f.loader_version, f.mods, f.worlds, f.path);
        }
    }

    #[test]
    fn forge_builds_carry_the_minecraft_version() {
        assert_eq!(loader_build("forge", "1.20.1", "47.2.0"), "1.20.1-47.2.0");
        assert_eq!(loader_build("forge", "1.20.1", "1.20.1-47.2.0"), "1.20.1-47.2.0");
        assert_eq!(loader_build("neoforge", "1.20.1", "47.1.84"), "1.20.1-47.1.84");
        assert_eq!(loader_build("neoforge", "1.21.1", "21.1.77"), "21.1.77");
        assert_eq!(loader_build("fabric", "1.21.11", "0.19.5"), "0.19.5");
    }
}
