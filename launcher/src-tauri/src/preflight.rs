// The check before Play: reads every switched-on mod the way the loader will, and says what would stop the game (two
// copies of a mod, mods that say they break each other, a mod made for another Minecraft version, two renderers) or
// make it run badly (a mod for another loader, memory that's too much or too little), each with a fix. The window
// shows it before starting and lets the player fix it, play anyway, or not play.
use crate::mc::{game_dir, load_instance};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

#[derive(Serialize, Clone)]
pub struct ModRef {
    file: String,
    name: String,
}

#[derive(Serialize)]
pub struct Problem {
    /// "stop": Minecraft won't start like this. "warn": it starts, but something won't work or will run badly.
    level: &'static str,
    title: String,
    detail: String,
    /// Mods that could be switched off to fix it, the likeliest first.
    off: Vec<ModRef>,
    /// A mod that needs a different version of itself (the version picker can find one).
    pick: Option<ModRef>,
    /// The memory to set instead, in MB, when that's the fix.
    memory_mb: u64,
    /// The fix is in Settings (the Java path).
    settings: bool,
}

#[derive(Serialize)]
pub struct Report {
    problems: Vec<Problem>,
}

/// What one mod file says about itself, as far as the check needs.
#[derive(Default, Clone)]
struct Jar {
    file: String,
    id: String,
    name: String,
    version: String,
    /// The loaders it describes itself for ("fabric", "quilt", "forge", "neoforge"); some files carry several.
    kinds: Vec<&'static str>,
    breaks: Vec<(String, Vec<String>)>,
    minecraft: Vec<String>,
}

fn entry(zip: &mut zip::ZipArchive<std::fs::File>, name: &str) -> Option<String> {
    let mut f = zip.by_name(name).ok()?;
    if f.size() > 1 << 20 {
        return None;
    }
    let mut s = String::new();
    f.read_to_string(&mut s).ok()?;
    Some(s)
}

/// JSON as mods write it: some have raw control characters in their descriptions.
fn lenient(text: &str) -> Option<Value> {
    let clean: String = text.chars().filter(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t')).collect();
    serde_json::from_str(&clean).ok()
}

/// A version range as Fabric writes it: a string, or a list of strings any of which may match.
fn ranges(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(a)) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
        _ => Vec::new(),
    }
}

fn read_jar(path: &Path) -> Option<Jar> {
    let file = path.file_name()?.to_string_lossy().into_owned();
    let mut zip = zip::ZipArchive::new(std::fs::File::open(path).ok()?).ok()?;
    let mut jar = Jar { file: file.clone(), ..Default::default() };
    let neo = entry(&mut zip, "META-INF/neoforge.mods.toml");
    let forge = entry(&mut zip, "META-INF/mods.toml");
    let quilt = entry(&mut zip, "quilt.mod.json").and_then(|t| lenient(&t));
    if let Some(v) = entry(&mut zip, "fabric.mod.json").and_then(|t| lenient(&t)) {
        jar.id = v.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        jar.name = v.get("name").and_then(Value::as_str).unwrap_or(&jar.id).to_string();
        jar.version = v.get("version").and_then(Value::as_str).unwrap_or_default().to_string();
        for (id, r) in v.get("breaks").and_then(Value::as_object).into_iter().flatten() {
            jar.breaks.push((id.clone(), ranges(Some(r))));
        }
        jar.minecraft = ranges(v.pointer("/depends/minecraft"));
    } else if let Some(q) = quilt.as_ref().and_then(|v| v.get("quilt_loader")) {
        jar.id = q.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        jar.name = q.pointer("/metadata/name").and_then(Value::as_str).unwrap_or(&jar.id).to_string();
        jar.version = q.get("version").and_then(Value::as_str).unwrap_or_default().to_string();
        let versions = |d: &Value| match d.get("versions") {
            Some(x) => ranges(Some(x)),
            None => vec!["*".to_string()],
        };
        for b in q.get("breaks").and_then(Value::as_array).into_iter().flatten() {
            match b {
                Value::String(id) => jar.breaks.push((id.clone(), vec!["*".into()])),
                d => {
                    if let Some(id) = d.get("id").and_then(Value::as_str) {
                        jar.breaks.push((id.to_string(), versions(d)));
                    }
                }
            }
        }
        for d in q.get("depends").and_then(Value::as_array).into_iter().flatten() {
            if d.get("id").and_then(Value::as_str) == Some("minecraft") {
                jar.minecraft = versions(d);
            }
        }
    } else if let Some(t) = neo.as_ref().or(forge.as_ref()) {
        jar.id = toml_value(t, "modId").unwrap_or_default();
        jar.name = toml_value(t, "displayName").unwrap_or_else(|| jar.id.clone());
    }
    let fabric = zip.by_name("fabric.mod.json").is_ok();
    for (has, kind) in [(fabric, "fabric"), (quilt.is_some(), "quilt"), (forge.is_some(), "forge"), (neo.is_some(), "neoforge")] {
        if has {
            jar.kinds.push(kind);
        }
    }
    // OptiFine has no mod description; its file name gives it away.
    if file.to_ascii_lowercase().contains("optifine") && jar.id.is_empty() {
        jar.id = "optifine".into();
        jar.name = "OptiFine".into();
    }
    if jar.name.is_empty() {
        jar.name = file.trim_end_matches(".jar").to_string();
    }
    Some(jar)
}

/// The first `key = "value"` in a mods.toml.
fn toml_value(src: &str, key: &str) -> Option<String> {
    for line in src.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix(key) {
            let rest = rest.trim_start();
            if let Some(v) = rest.strip_prefix('=') {
                // Up to its closing quote: a note can follow it on the line.
                let v = v.trim();
                let v = match v.chars().next() {
                    Some(q @ ('"' | '\'')) => v[1..].split(q).next().unwrap_or_default(),
                    _ => v.split('#').next().unwrap_or_default().trim(),
                };
                if !v.is_empty() && !v.starts_with("${") {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------- versions and ranges

/// A version's numbers, and what comes after them when it's a pre-release.
type Version = (Vec<u64>, Option<String>);

/// A version as numbers ("1.21.11" -> 1,21,11) and which pre-release it is ("2.0.0-beta.1" -> beta.1), if it's one. None
/// for names that aren't numbered versions (snapshots like 25w14a), which are never judged.
fn parse(v: &str) -> Option<Version> {
    let v = v.trim().trim_start_matches('v');
    let v = v.split('+').next().unwrap_or(v); // what's after a + says how it was built, not which version it is
    let (core, pre) = match v.split_once('-') {
        Some((c, rest)) => (c, Some(rest.to_string()).filter(|r| !r.is_empty())),
        None => (v, None),
    };
    let nums: Option<Vec<u64>> = core.split('.').map(|p| p.parse().ok()).collect();
    nums.filter(|n| !n.is_empty()).map(|n| (n, pre))
}

fn cmp(a: &Version, b: &Version) -> std::cmp::Ordering {
    let len = a.0.len().max(b.0.len());
    for i in 0..len {
        let (x, y) = (a.0.get(i).copied().unwrap_or(0), b.0.get(i).copied().unwrap_or(0));
        if x != y {
            return x.cmp(&y);
        }
    }
    // 2.0.0-beta.1 comes before 2.0.0-beta.2, and both before 2.0.0.
    let (x, y) = match (&a.1, &b.1) {
        (None, None) => return std::cmp::Ordering::Equal,
        (None, Some(_)) => return std::cmp::Ordering::Greater,
        (Some(_), None) => return std::cmp::Ordering::Less,
        (Some(x), Some(y)) => (x, y),
    };
    let part = |s: &str| match s.parse::<u64>() {
        Ok(n) => (0, n, String::new()), // numbers come before words
        Err(_) => (1, 0, s.to_string()),
    };
    x.split('.').map(part).cmp(y.split('.').map(part))
}

/// One comparison: ">=1.2", "<2", "~1.21", "^1.2.3", "1.21.x", "1.21.11" or "*".
fn term(version: &Version, t: &str) -> Option<bool> {
    let t = t.trim();
    if t.is_empty() || t == "*" {
        return Some(true);
    }
    for op in [">=", "<=", ">", "<", "=", "~", "^"] {
        let Some(rest) = t.strip_prefix(op) else { continue };
        let other = parse(rest)?;
        let o = cmp(version, &other);
        use std::cmp::Ordering::*;
        return Some(match op {
            ">=" => o != Less,
            "<=" => o != Greater,
            ">" => o == Greater,
            "<" => o == Less,
            "=" => o == Equal,
            "~" => {
                // Same major and minor, at least this patch.
                let upper = (vec![other.0[0], other.0.get(1).copied().unwrap_or(0) + 1], None);
                let upper = if other.0.len() == 1 { (vec![other.0[0] + 1], None) } else { upper };
                o != Less && cmp(version, &upper) == Less
            }
            _ => {
                // ^: same major (or same minor while the major is 0), at least this version.
                let upper = if other.0[0] == 0 { (vec![0, other.0.get(1).copied().unwrap_or(0) + 1], None) } else { (vec![other.0[0] + 1], None) };
                o != Less && cmp(version, &upper) == Less
            }
        });
    }
    // 1.21.x: the numbers given must match.
    if t.contains(['x', 'X', '*']) {
        let want: Vec<&str> = t.split('.').take_while(|p| !matches!(*p, "x" | "X" | "*")).collect();
        let nums: Option<Vec<u64>> = want.iter().map(|p| p.parse().ok()).collect();
        let nums = nums?;
        return Some(nums.iter().enumerate().all(|(i, n)| version.0.get(i).copied().unwrap_or(0) == *n));
    }
    let other = parse(t)?;
    Some(cmp(version, &other) == std::cmp::Ordering::Equal)
}

/// Whether a version is in any of the ranges (each range is space-separated comparisons that must all hold, and may use
/// "||"). None when the version or a range can't be read, so nothing is claimed about it.
fn in_ranges(version: &str, list: &[String]) -> Option<bool> {
    if list.is_empty() {
        return Some(true);
    }
    let v = parse(version)?;
    let mut any = false;
    for r in list {
        for alt in r.split("||") {
            let mut all = true;
            for t in alt.split_whitespace() {
                all &= term(&v, t)?;
            }
            if alt.split_whitespace().next().is_none() {
                all = true;
            }
            any |= all;
        }
    }
    Some(any)
}

// ---------------------------------------------------------------- the check

/// Mods that replace the same part of the game: Minecraft won't start with both.
const CLASHES: [(&str, &str, &str); 7] = [
    ("optifabric", "sodium", "OptiFine and Sodium both replace Minecraft's renderer"),
    ("optifabric", "iris", "OptiFine and Iris both replace Minecraft's renderer and shaders"),
    ("optifine", "embeddium", "OptiFine and Embeddium both replace Minecraft's renderer"),
    ("optifine", "rubidium", "OptiFine and Rubidium both replace Minecraft's renderer"),
    ("optifine", "oculus", "OptiFine and Oculus both run shaders their own way"),
    ("rubidium", "embeddium", "Rubidium and Embeddium are two versions of the same mod"),
    ("canvas", "sodium", "Canvas and Sodium both replace Minecraft's renderer"),
];

fn mref(j: &Jar) -> ModRef {
    ModRef { file: j.file.clone(), name: j.name.clone() }
}

#[tauri::command(async)]
pub fn preflight(instance: String) -> Result<Report, String> {
    let inst = load_instance(&instance)?;
    let game = game_dir(&instance)?;
    let settings = crate::store::load_settings();
    let mut problems: Vec<Problem> = Vec::new();
    let problem = |level, title: String, detail: String| Problem { level, title, detail, off: Vec::new(), pick: None, memory_mb: 0, settings: false };

    // The Anti Horizon dev client runs its own project; nothing here applies to it.
    if !inst.dev.is_empty() {
        return Ok(Report { problems });
    }
    let mut jars: Vec<Jar> = Vec::new();
    for e in std::fs::read_dir(game.join("mods")).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().to_ascii_lowercase();
        // Plain Minecraft loads no mods, so what lies in the folder can't stop it.
        if name.ends_with(".jar") && inst.loader != "vanilla" {
            if let Some(j) = read_jar(&e.path()) {
                jars.push(j);
            }
        }
    }
    let fabricish = inst.loader == "fabric" || inst.loader == "quilt";

    // Which files this loader will load at all. A file for another loader does nothing (or stops the game).
    let connector = jars.iter().any(|j| j.id == "connector");
    // NeoForge read Forge's mods.toml until Minecraft 1.20.5, so before that the two can't be told apart.
    let neo_own_file = parse(&inst.version).map(|v| cmp(&v, &(vec![1, 20, 5], None)) != std::cmp::Ordering::Less).unwrap_or(true);
    let fits = |kind: &str| match (inst.loader.as_str(), kind) {
        (l, k) if l == k => true,
        ("quilt", "fabric") => true,
        ("forge" | "neoforge", "fabric" | "quilt") => connector,
        ("neoforge", "forge") => !neo_own_file,
        _ => false,
    };
    let loads = |j: &Jar| inst.loader == "vanilla" || j.kinds.is_empty() || j.kinds.iter().any(|k| fits(k));
    for j in jars.iter().filter(|j| !loads(j)) {
        let label = crate::mods::loader_label(j.kinds[0]);
        let mine = crate::mods::loader_label(&inst.loader);
        let mut p = problem("warn", format!("{} is a {label} mod", j.name), format!(
            "This is a {mine} version, which can't load {label} mods, so it does nothing here. Look for its {mine} version on the Mods page."));
        p.off = vec![mref(j)];
        problems.push(p);
    }
    let live: Vec<&Jar> = jars.iter().filter(|j| loads(j)).collect();

    // Two copies of one mod.
    let mut by_id: HashMap<&str, Vec<&Jar>> = HashMap::new();
    for j in live.iter().copied().filter(|j| !j.id.is_empty()) {
        by_id.entry(j.id.as_str()).or_default().push(j);
    }
    let mut dupes: Vec<&Vec<&Jar>> = by_id.values().filter(|v| v.len() > 1).collect();
    dupes.sort_by_key(|v| v[0].name.to_lowercase());
    for list in dupes {
        let mut list = list.clone();
        // The oldest version first: that's the one to switch off.
        // Names that aren't plain versions ("mc1.21-3.2") are compared by the numbers in them.
        let odd = list.iter().any(|j| parse(&j.version).is_none());
        let numbers = |j: &Jar| -> Vec<u64> { format!("{} {}", j.version, j.file).split(|c: char| !c.is_ascii_digit()).filter_map(|n| n.parse().ok()).collect() };
        list.sort_by(|a, b| match (parse(&a.version), parse(&b.version)) {
            (Some(x), Some(y)) if !odd => cmp(&x, &y),
            _ => numbers(a).cmp(&numbers(b)),
        });
        let files: Vec<&str> = list.iter().map(|j| j.file.as_str()).collect();
        let (count, together) = match files.len() {
            2 => ("Two".to_string(), format!("{} and {} are both", files[0], files[1])),
            n => (n.to_string(), format!("{} and {} are all", files[..n - 1].join(", "), files[n - 1])),
        };
        let mut p = problem("stop", format!("{count} copies of {}", list[0].name), format!(
            "{together} in the mods folder. Minecraft won't start with more than one copy of a mod."));
        p.off = list[..list.len() - 1].iter().map(|j| mref(j)).collect();
        problems.push(p);
    }

    // Renderers that can't run together.
    for (a, b, why) in CLASHES {
        if let (Some(x), Some(y)) = (by_id.get(a).and_then(|v| v.first()), by_id.get(b).and_then(|v| v.first())) {
            let mut p = problem("stop", format!("{} and {} can't run together", x.name, y.name), format!("{why}, so the game won't start with both. Switch one off."));
            p.off = vec![mref(x), mref(y)];
            problems.push(p);
        }
    }

    if fabricish {
        // A mod that says it breaks another one that's here (Fabric stops at "Incompatible mods found").
        let mut told: Vec<[&str; 2]> = Vec::new();
        for j in &live {
            for (id, list) in &j.breaks {
                let Some(other) = by_id.get(id.as_str()).and_then(|v| v.first()) else { continue };
                if other.file == j.file || in_ranges(&other.version, list) != Some(true) {
                    continue;
                }
                // Each can say it of the other: that's one problem.
                if told.contains(&[other.file.as_str(), j.file.as_str()]) {
                    continue;
                }
                told.push([j.file.as_str(), other.file.as_str()]);
                let mut p = problem("stop", format!("{} doesn't work with {}", j.name, other.name), format!(
                    "{} says it breaks {} {}. Minecraft stops at \"Incompatible mods found\" while both are on.", j.name, other.name, other.version));
                p.off = vec![mref(other), mref(j)];
                problems.push(p);
            }
        }
        // A mod made for another Minecraft version.
        for j in &live {
            if j.minecraft.is_empty() || in_ranges(&inst.version, &j.minecraft) != Some(false) {
                continue;
            }
            let needs = j.minecraft.join(" or ");
            let mut p = problem("stop", format!("{} is for another Minecraft version", j.name), format!(
                "This copy needs Minecraft {needs}, and this is {}. Pick a version made for {}, or switch it off.", inst.version, inst.version));
            p.off = vec![mref(j)];
            p.pick = Some(mref(j));
            problems.push(p);
        }
    }

    // Memory: more than the PC can spare, or clearly too little for the mods.
    let mem = if inst.memory_mb > 0 { inst.memory_mb as u64 } else { settings.memory_mb as u64 };
    if let Ok((want, mods, shaders, system)) = crate::mc::suggested_memory(&instance) {
        let gb = |mb: u64| format!("{:.1} GB", mb as f64 / 1024.0).replace(".0 GB", " GB");
        if system > 0 && mem + 2048 > system {
            let mut p = problem("warn", "More memory than this PC can spare".into(), format!(
                "{} may use {} of this {}'s {}. The system then swaps to the disk and the game stutters.", inst.name, gb(mem), if cfg!(target_os = "macos") { "Mac" } else { "PC" }, gb(system)));
            p.memory_mb = want.min(system.saturating_sub(2048).max(1024));
            problems.push(p);
        } else if mods >= 40 && mem * 3 < want * 2 {
            let what = if shaders > 0 { format!("{mods} mods and shader packs") } else { format!("{mods} mods") };
            let mut p = problem("warn", format!("Probably too little memory for {what}"), format!(
                "It has {}; {} is suggested. Too little makes the game freeze, or close with an out-of-memory error.", gb(mem), gb(want)));
            p.memory_mb = want;
            problems.push(p);
        }
    }

    // A Java in Settings that isn't there any more.
    let own = settings.java_path.trim();
    let mut java = |level, title: String, detail: String| {
        let mut p = problem(level, title, detail);
        p.settings = true;
        problems.push(p);
    };
    if own.is_empty() {
    } else if Path::new(own).is_dir() {
        java("stop", "The Java in Settings is a folder".into(), format!("{own} is a folder. Pick the java program in its bin folder, or clear the Java path to use Mojang's Java."));
    } else if !Path::new(own).is_file() {
        java("stop", "The Java in Settings isn't there".into(), format!("{own} doesn't exist. Clear the Java path to use Mojang's Java."));
    } else if let (Some(have), Some(want)) = (crate::platform::java_version(Path::new(own)), crate::mc::wanted_java(&inst.version)) {
        if have < want {
            java("stop", format!("The Java in Settings is too old for Minecraft {}", inst.version), format!("It's Java {have}; this version needs Java {want}. Clear the Java path to use Mojang's Java."));
        } else if want == 8 && have > 8 && inst.loader == "forge" {
            java("stop", format!("The Java in Settings is too new for Minecraft {}", inst.version), format!("It's Java {have}; Forge for this version only starts on Java 8. Clear the Java path to use Mojang's Java."));
        } else if crate::presets::needs_newer_java(&inst) {
            java("warn", "The Anti Horizon client is left out".into(), format!("On Minecraft {} it needs Java 21, and the Java in Settings is {have}. Clear the Java path to play with it.", inst.version));
        }
    }

    problems.sort_by_key(|p| p.level != "stop");
    Ok(Report { problems })
}

#[cfg(test)]
mod tests {
    use super::in_ranges;

    fn r(s: &[&str]) -> Vec<String> {
        s.iter().map(|x| x.to_string()).collect()
    }

    /// Reads (never changes) a real mods folder: cargo test reads_a_real_folder -- --ignored --nocapture
    #[test]
    #[ignore]
    fn reads_a_real_folder() {
        let dir = std::path::PathBuf::from(std::env::var("AH_MODS").unwrap_or_default());
        let mc = std::env::var("AH_MC").unwrap_or_default();
        let mut n = 0;
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            if !e.file_name().to_string_lossy().ends_with(".jar") {
                continue;
            }
            let Some(j) = super::read_jar(&e.path()) else { println!("UNREADABLE {:?}", e.file_name()); continue };
            n += 1;
            let fits = super::in_ranges(&mc, &j.minecraft);
            if j.kinds.is_empty() || fits == Some(false) || !j.breaks.is_empty() {
                println!("{} | id {} | kinds {:?} | mc {:?} -> {:?} | breaks {:?}", j.file, j.id, j.kinds, j.minecraft, fits, j.breaks);
            }
        }
        println!("{n} jars read");
    }

    #[test]
    fn fabric_ranges() {
        assert_eq!(in_ranges("1.21.11", &r(&["~1.21.11"])), Some(true));
        assert_eq!(in_ranges("1.21.11", &r(&["~1.21.4"])), Some(true));
        assert_eq!(in_ranges("1.21.11", &r(&["1.21.4"])), Some(false));
        assert_eq!(in_ranges("1.21.11", &r(&[">=1.21.9 <1.22"])), Some(true));
        assert_eq!(in_ranges("1.20.1", &r(&[">=1.21.9 <1.22"])), Some(false));
        assert_eq!(in_ranges("1.21.11", &r(&["1.21.x"])), Some(true));
        assert_eq!(in_ranges("1.21.11", &r(&["1.20.x", "1.21.x"])), Some(true));
        assert_eq!(in_ranges("1.21.11", &r(&[">=1.21.11-"])), Some(true));
        assert_eq!(in_ranges("1.21.11", &r(&["*"])), Some(true));
        assert_eq!(in_ranges("0.6.3", &r(&["<0.6.0"])), Some(false));
        assert_eq!(in_ranges("0.5.11", &r(&["<0.6.0"])), Some(true));
        assert_eq!(in_ranges("2.0.0-beta.1", &r(&["<2.0.0"])), Some(true));
        assert_eq!(in_ranges("1.2.3", &r(&["^1.2"])), Some(true));
        assert_eq!(in_ranges("2.0.0", &r(&["^1.2"])), Some(false));
        assert_eq!(in_ranges("26.1", &r(&["~26.1"])), Some(true));
        // Betas of one version in their order, and a build note after a + says nothing about it.
        assert_eq!(in_ranges("0.6.0-beta.5+mc1.21", &r(&["<=0.6.0-beta.1"])), Some(false));
        assert_eq!(in_ranges("0.6.0-beta.1", &r(&["<=0.6.0-beta.2"])), Some(true));
        assert_eq!(in_ranges("0.6.0-beta.10", &r(&[">0.6.0-beta.9"])), Some(true));
        assert_eq!(in_ranges("0.6.0+mc1.21-x", &r(&["=0.6.0"])), Some(true));
        // Snapshots aren't judged.
        assert_eq!(in_ranges("25w14a", &r(&["1.21.x"])), None);
    }
}
