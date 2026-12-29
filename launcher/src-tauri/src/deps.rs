// Mods that need other mods: the game refuses to start ("Incompatible mods found") when one is missing, and not every
// author lists what their mod needs on Modrinth. So this reads what each mod itself says it needs (its fabric.mod.json
// or quilt.mod.json, exactly what the game checks), and installs whatever isn't there, from Modrinth. It runs after
// installing mods and before every Play of a Fabric or Quilt instance.
use crate::mc::{game_dir, load_instance};
use crate::mods::{install_mod, mr_get};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;

/// Provided by the game and the loader themselves, never something to download.
const BUILT_IN: [&str; 10] = ["forge", "neoforge", "fml", "javafml", "minecraft", "java", "fabricloader", "fabric-loader", "quilt_loader", "mixinextras"];

/// Mod ids whose Modrinth project has a different name.
const KNOWN: [(&str, &str); 24] = [
    ("fabric-permissions-api-v0", "fabric-permissions-api"),
    ("cloth_config", "cloth-config"),
    ("kotlinforforge", "kotlin-for-forge"),
    ("yacl", "yacl"),
    ("quilted_fabric_api", "qsl"),
    ("quilt_base", "qsl"),
    ("fabric", "fabric-api"),
    ("fabric-api", "fabric-api"),
    ("fabric-language-kotlin", "fabric-language-kotlin"),
    ("cloth-config", "cloth-config"),
    ("cloth-config2", "cloth-config"),
    ("yet_another_config_lib_v3", "yacl"),
    ("yet-another-config-lib", "yacl"),
    ("owo", "owo-lib"),
    ("architectury", "architectury-api"),
    ("forgeconfigapiport", "forge-config-api-port"),
    ("puzzleslib", "puzzles-lib"),
    ("resourcefullib", "resourceful-lib"),
    ("modmenu", "modmenu"),
    ("geckolib", "geckolib"),
    ("playeranimator", "playeranimator"),
    ("libz", "libz"),
    ("cardinal-components", "cardinal-components-api"),
    ("lithostitched", "lithostitched"),
];

struct ModInfo {
    provides: Vec<String>,
    depends: Vec<String>,
}

/// The ids in a mods.toml: the mods it has, and the ones it can't start without.
fn toml_ids(toml: &str, info: &mut ModInfo) {
    let mut part = "";
    let (mut id, mut needed) = (String::new(), false);
    let mut done = |part: &str, id: &mut String, needed: &mut bool| {
        if !id.is_empty() && part == "mods" {
            info.provides.push(std::mem::take(id));
        } else if !id.is_empty() && part == "dependencies" && *needed {
            info.depends.push(std::mem::take(id));
        }
        id.clear();
        *needed = false;
    };
    for line in toml.lines().map(str::trim) {
        if line.starts_with('[') {
            done(part, &mut id, &mut needed);
            part = if line.starts_with("[[mods]]") { "mods" } else if line.starts_with("[[dependencies") { "dependencies" } else { "" };
        } else if let Some((key, value)) = line.split_once('=') {
            let value = value.split('#').next().unwrap_or_default().trim().trim_matches(['"', '\'']);
            match key.trim() {
                "modId" => id = value.to_string(),
                "mandatory" => needed = value == "true",
                "type" => needed = value.eq_ignore_ascii_case("required"),
                "side" if value.eq_ignore_ascii_case("SERVER") => id.clear(),
                _ => {}
            }
        }
    }
    done(part, &mut id, &mut needed);
}

fn bundled(zip: &mut zip::ZipArchive<std::io::Cursor<&[u8]>>, depth: u8, forge: bool, info: &mut ModInfo) {
    if depth >= 3 {
        return;
    }
    let names: Vec<String> = zip.file_names().filter(|n| (n.starts_with("META-INF/jars/") || n.starts_with("META-INF/jarjar/")) && n.ends_with(".jar")).map(String::from).collect();
    for n in names {
        let mut inner = Vec::new();
        if zip.by_name(&n).is_ok_and(|mut f| f.read_to_end(&mut inner).is_ok()) {
            if let Some(sub) = read_mod(&inner, depth + 1, forge) {
                info.provides.extend(sub.provides);
            }
        }
    }
}

/// What one mod file says: the ids it gives (its own, its "provides", and the mods bundled inside it) and the ids it
/// needs. Bundled jars are looked into as well, and the ones inside those. `forge`: read what it says to Forge and NeoForge.
fn read_mod(bytes: &[u8], depth: u8, forge: bool) -> Option<ModInfo> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).ok()?;
    if forge {
        let mut info = ModInfo { provides: Vec::new(), depends: Vec::new() };
        let mut toml = String::new();
        for name in ["META-INF/neoforge.mods.toml", "META-INF/mods.toml"] {
            if let Ok(mut f) = zip.by_name(name) {
                toml.clear();
                if f.read_to_string(&mut toml).is_ok() {
                    break;
                }
            }
        }
        toml_ids(&toml, &mut info);
        bundled(&mut zip, depth, forge, &mut info);
        return (!toml.is_empty() || depth > 0).then_some(info);
    }
    let mut text = String::new();
    let quilt = if zip.index_for_name("fabric.mod.json").is_some() {
        false
    } else if zip.index_for_name("quilt.mod.json").is_some() {
        true
    } else {
        return None;
    };
    zip.by_name(if quilt { "quilt.mod.json" } else { "fabric.mod.json" }).ok()?.read_to_string(&mut text).ok()?;
    // Some mods have raw control characters in their descriptions; drop them so the JSON still reads.
    let clean: String = text.chars().filter(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t')).collect();
    let v: Value = serde_json::from_str(&clean).ok()?;
    let mut info = ModInfo { provides: Vec::new(), depends: Vec::new() };
    let strings = |x: Option<&Value>| -> Vec<String> {
        x.and_then(Value::as_array).into_iter().flatten().filter_map(|p| p.as_str().or_else(|| p.get("id").and_then(Value::as_str))).map(String::from).collect()
    };
    if quilt {
        let q = v.get("quilt_loader")?;
        info.provides.push(q.get("id").and_then(Value::as_str)?.to_string());
        info.provides.extend(strings(q.get("provides")));
        for d in q.get("depends").and_then(Value::as_array).into_iter().flatten() {
            let optional = d.get("optional").and_then(Value::as_bool).unwrap_or(false);
            match d.as_str().or_else(|| d.get("id").and_then(Value::as_str)) {
                Some(id) if !optional => info.depends.push(id.to_string()),
                _ => {}
            }
        }
    } else {
        info.provides.push(v.get("id").and_then(Value::as_str)?.to_string());
        info.provides.extend(strings(v.get("provides")));
        if let Some(d) = v.get("depends").and_then(Value::as_object) {
            info.depends.extend(d.keys().cloned());
        }
    }
    bundled(&mut zip, depth, forge, &mut info);
    Some(info)
}

/// Every mod id the instance's switched-on mods need that none of them provides.
fn missing(game: &Path, forge: bool) -> Vec<String> {
    let mut provided: HashSet<String> = BUILT_IN.iter().map(|s| s.to_string()).collect();
    let mut needed: Vec<String> = Vec::new();
    for e in std::fs::read_dir(game.join("mods")).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().to_ascii_lowercase();
        if !name.ends_with(".jar") {
            continue;
        }
        let Ok(bytes) = std::fs::read(e.path()) else { continue };
        if let Some(info) = read_mod(&bytes, 0, forge) {
            provided.extend(info.provides);
            needed.extend(info.depends);
        }
    }
    let mut out: Vec<String> = needed.into_iter().filter(|id| !provided.contains(id)).collect();
    out.sort();
    out.dedup();
    out
}

/// The Modrinth project for a mod id: a known name, any Fabric API module, or a project with that id as its name whose
/// file really is that mod (a project can share its name with someone else's mod).
async fn project_for(id: &str, mc: &str, loader: &str) -> Option<String> {
    if let Some((_, p)) = KNOWN.iter().find(|(k, _)| *k == id) {
        return Some(p.to_string());
    }
    // Fabric API's own modules end in a version (fabric-rendering-v1); other mods can be called fabric-something-api.
    let module = id.rsplit_once("-v").is_some_and(|(_, n)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()));
    if id == "fabric-api-base" || id.starts_with("fabric-") && module {
        return Some("fabric-api".into());
    }
    if id.starts_with("cardinal-components") {
        return Some("cardinal-components-api".into());
    }
    for slug in [id.to_string(), id.replace('_', "-")] {
        if let Ok(v) = mr_get(&format!("https://api.modrinth.com/v2/project/{slug}"), &[]).await {
            if v.get("project_type").and_then(Value::as_str) == Some("mod") {
                let Some(project) = v.get("id").and_then(Value::as_str).map(String::from) else { continue };
                let Ok(bytes) = crate::mods::newest_jar(&project, mc, loader).await else { continue };
                if read_mod(&bytes, 0, loader.ends_with("forge")).is_some_and(|m| m.provides.iter().any(|p| p == id)) {
                    return Some(project);
                }
            }
        }
    }
    None
}

#[derive(Serialize, Default)]
pub struct Fixed {
    /// Files added to make the instance's mods complete.
    pub added: Vec<String>,
    /// Mod ids nothing on Modrinth could be found for.
    pub unknown: Vec<String>,
}

/// Needed mods Modrinth doesn't have, and when that was asked.
static NOT_FOUND: std::sync::LazyLock<std::sync::Mutex<HashMap<String, std::time::Instant>>> = std::sync::LazyLock::new(Default::default);

/// Switches on the mod with this id when it's in the mods folder but switched off.
pub(crate) fn switch_on(game: &Path, id: &str) -> bool {
    std::fs::read_dir(game.join("mods")).into_iter().flatten().flatten().map(|d| d.path()).any(|p| {
        let name = p.to_string_lossy().into_owned();
        let Some(on) = name.strip_suffix(".disabled") else { return false };
        crate::installed::mod_id(&p).is_some_and(|m| m == id) && !Path::new(on).exists() && std::fs::rename(&p, on).is_ok()
    })
}

/// Installs what the instance's mods need and don't have. Fabric and Quilt instances only.
pub async fn fix(instance: &str) -> Result<Fixed, String> {
    let inst = load_instance(instance)?;
    let mut out = Fixed::default();
    if inst.loader == "vanilla" {
        return Ok(out);
    }
    let forge = inst.loader.ends_with("forge");
    let game = game_dir(instance)?;
    let mut tried: HashMap<String, bool> = HashMap::new();
    for _ in 0..4 {
        let need: Vec<String> = missing(&game, forge).into_iter().filter(|id| !tried.contains_key(id)).collect();
        if need.is_empty() {
            break;
        }
        for id in need {
            // Here already, only switched off: it's switched on again instead of fetched.
            if switch_on(&game, &id) || id.starts_with("fabric-") && switch_on(&game, "fabric-api") {
                out.added.push(format!("{id} (switched on again)"));
                tried.insert(id, true);
                continue;
            }
            // Looked for a moment ago and not there: Play doesn't ask again each time.
            let key = format!("{id} {} {}", inst.version, inst.loader);
            if NOT_FOUND.lock().unwrap().get(&key).is_some_and(|t| t.elapsed().as_secs() < 1800) {
                out.unknown.push(id.clone());
                tried.insert(id, false);
                continue;
            }
            // Modrinth not answering mustn't hold up Play: then the game starts with what's there.
            let Ok(found) = tokio::time::timeout(std::time::Duration::from_secs(20), project_for(&id, &inst.version, &inst.loader)).await else {
                return Ok(out);
            };
            let ok = match found {
                Some(project) => match install_mod(instance.to_string(), "modrinth".into(), project, "mod".into(), String::new(), String::new(), None).await {
                    Ok(done) => {
                        out.added.extend(done.files);
                        true
                    }
                    Err(_) => false,
                },
                None => {
                    NOT_FOUND.lock().unwrap().insert(key, std::time::Instant::now());
                    false
                }
            };
            if !ok {
                out.unknown.push(id.clone());
            }
            tried.insert(id, ok);
        }
    }
    out.added.sort();
    out.added.dedup();
    Ok(out)
}

#[tauri::command]
pub async fn fix_dependencies(instance: String) -> Result<Fixed, String> {
    fix(&instance).await
}

#[cfg(test)]
mod tests {
    use super::read_mod;
    use std::io::Write;

    fn jar(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut buf);
            for (name, data) in files {
                z.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
                z.write_all(data).unwrap();
            }
            z.finish().unwrap();
        }
        buf.into_inner()
    }

    /// Lists what a real instance would be missing, without installing anything: AH_GAME=<its minecraft folder>.
    #[test]
    #[ignore]
    fn real_instance() {
        let game = std::env::var("AH_GAME").expect("set AH_GAME");
        println!("missing: {:?}", super::missing(std::path::Path::new(&game), false));
    }

    #[test]
    fn reads_ids_needs_and_bundled_mods() {
        let inner = jar(&[("fabric.mod.json", br#"{"id":"fabric-api-base","version":"1"}"#)]);
        let outer = jar(&[
            ("fabric.mod.json", br#"{"id":"fabric-api","provides":["fabric"],"depends":{"fabricloader":"*","minecraft":"1.21.11"}}"#),
            ("META-INF/jars/base.jar", &inner),
        ]);
        let info = read_mod(&outer, 0, false).unwrap();
        assert!(info.provides.contains(&"fabric-api".to_string()));
        assert!(info.provides.contains(&"fabric".to_string()));
        assert!(info.provides.contains(&"fabric-api-base".to_string()));
        assert_eq!(info.depends.len(), 2);
    }
}

#[cfg(test)]
mod toml_tests {
    #[test]
    fn needed_mods_of_forge() {
        let mut info = super::ModInfo { provides: vec![], depends: vec![] };
        super::toml_ids("[[mods]]\nmodId=\"create\" # its name\n[[dependencies.create]]\nmodId=\"flywheel\"\nmandatory=true\n[[dependencies.create]]\nmodId='jei'\ntype=\"optional\"\n[[dependencies.create]]\nmodId=\"ponder\"\ntype=\"required\"\nside=\"BOTH\"\n", &mut info);
        assert_eq!(info.provides, ["create"]);
        assert_eq!(info.depends, ["flywheel", "ponder"]);
    }
}
