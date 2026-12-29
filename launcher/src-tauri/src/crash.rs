// After a crash: what went wrong, in plain words, read from the game's output, its crash report and Java's own
// crash file, with the mod to blame when there is one, so the window can offer to switch it off and play again.
use crate::mc::{game_dir, load_instance};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Default)]
pub struct Culprit {
    /// The jar in the mods folder.
    file: String,
    name: String,
}

#[derive(Serialize, Default)]
pub struct Diagnosis {
    title: String,
    detail: String,
    /// The mods to switch off to get going again (at most two).
    culprits: Vec<Culprit>,
    /// The setting that would help instead: "memory", "java", "driver", or "".
    fix: String,
}

/// The end of a text file (the part a crash is in), at most this many bytes.
fn tail(path: &Path, max: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = f.seek(SeekFrom::Start(len.saturating_sub(max)));
    let mut buf = Vec::new();
    let _ = f.take(max).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

/// The start of a text file: Java's own crash report says what went wrong right at the top.
fn head(path: &Path, max: u64) -> String {
    use std::io::Read;
    let mut buf = Vec::new();
    if let Ok(f) = std::fs::File::open(path) {
        let _ = f.take(max).read_to_end(&mut buf);
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// The newest file in a folder whose name starts and ends like this, if it was written after `since` (seconds).
fn newest(dir: &Path, start: &str, end: &str, since: u64) -> Option<PathBuf> {
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|f| {
            let n = f.file_name().to_string_lossy().into_owned();
            n.starts_with(start) && n.ends_with(end)
        })
        .filter_map(|f| {
            let t = f.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs();
            (t + 5 >= since).then_some((t, f.path()))
        })
        .max_by_key(|(t, _)| *t)
        .map(|(_, p)| p)
}

/// "Mod 'Sodium Extra' (sodium-extra) 0.5.4 requires ..." → ("Sodium Extra", "sodium-extra"), from `from` on.
fn mod_named(line: &str) -> Option<(String, String)> {
    let at = line.find("Mod '")?;
    let (name, rest) = line[at + 5..].split_once("' (")?;
    let (id, _) = rest.split_once(')')?;
    Some((name.to_string(), id.to_string()))
}

/// The second mod a Fabric line names ("... of mod 'B' (b)" or "... of fabric-api,").
fn second_named(line: &str) -> Option<String> {
    let after = line.find(" of ").map(|i| &line[i + 4..])?;
    let after = after.trim_start_matches("mod ");
    if let Some(rest) = after.strip_prefix('\'') {
        return rest.split_once('\'').map(|(n, _)| n.to_string());
    }
    Some(after.split([',', ' ', '!']).next().unwrap_or_default().to_string()).filter(|s| !s.is_empty())
}

/// A mod ID right after a marker such as "from mod ".
fn id_after(line: &str, marker: &str) -> Option<String> {
    let at = line.find(marker)?;
    let id: String = line[at + marker.len()..].chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    (!id.is_empty()).then_some(id)
}

/// Which jar in the mods folder each mod ID belongs to.
fn mod_files(game: &Path) -> Vec<(String, String, String)> {
    std::fs::read_dir(game.join("mods"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|f| f.file_name().to_string_lossy().to_ascii_lowercase().ends_with(".jar"))
        .filter_map(|f| {
            let id = crate::installed::mod_id(&f.path())?;
            let name = crate::installed::meta(&f.path(), "mod").name;
            Some((id, f.file_name().to_string_lossy().into_owned(), name))
        })
        .collect()
}

fn culprit(files: &[(String, String, String)], id: &str, fallback_name: &str) -> Option<Culprit> {
    let (_, file, name) = files.iter().find(|(x, ..)| x == id)?;
    Some(Culprit { file: file.clone(), name: if name.is_empty() { fallback_name.to_string() } else { name.clone() } })
}

const DRIVERS: [&str; 9] =
    ["atio6axx", "atioglxx", "amdxc64", "nvoglv64", "nvoglv32", "ig9icd64", "ig75icd64", "ig8icd64", "igxelpicd64"];
const NOT_MODS: [&str; 5] = ["minecraft", "java", "fabricloader", "forge", "neoforge"];

/// The mod whose mixin failed, if this line is that error. Mods also log harmless warnings about mixins (a target that
/// isn't there, say) in games that run fine, so a warning never counts.
fn broken_mixin(l: &str) -> Option<String> {
    if ["/WARN]", "/INFO]", "/DEBUG]"].iter().any(|level| l.contains(level)) {
        return None;
    }
    if l.contains("Mixin apply for mod ") {
        return id_after(l, "Mixin apply for mod ");
    }
    ["InjectionError", "InvalidInjectionException", "InvalidMixinException", "MixinApplyError", "MixinTransformerError", "injection failure"]
        .iter()
        .any(|x| l.contains(x))
        .then(|| id_after(l, "from mod "))
        .flatten()
}

/// What went wrong in the last game of this instance, or nothing when the logs don't say.
#[tauri::command(async)]
pub fn crash_report(id: String) -> Result<Option<Diagnosis>, String> {
    let inst = load_instance(&id)?;
    let game = game_dir(&id)?;
    let since = inst.last_played;
    let output = tail(&game.join("logs").join("launcher-output.log"), 2 << 20);
    let report = newest(&game.join("crash-reports"), "crash-", ".txt", since).map(|p| tail(&p, 1 << 20)).unwrap_or_default();
    let jvm = newest(&game, "hs_err_pid", ".log", since).map(|p| head(&p, 256 << 10)).unwrap_or_default();
    let all = format!("{output}\n{report}");
    let files = mod_files(&game);
    let d = |title: String, detail: String, culprits: Vec<Culprit>, fix: &str| Some(Diagnosis { title, detail, culprits, fix: fix.into() });

    // Fabric and Quilt name the problem mods before the game even starts.
    // What a mod only recommends or suggests never stops the game.
    for line in all.lines().filter(|l| l.contains("Mod '") && !l.contains(" recommends ") && !l.contains(" suggests ")) {
        let Some((name, mid)) = mod_named(line) else { continue };
        if NOT_MODS.contains(&mid.as_str()) {
            continue;
        }
        let other = second_named(line).unwrap_or_default();
        if line.contains("which is missing") {
            if other.eq_ignore_ascii_case("minecraft") || line.contains("(minecraft)") {
                continue;
            }
            return Ok(d(
                format!("{name} needs {other}"),
                format!("{name} won't run without {other}, which isn't installed. Switch {name} off, or add {other} from Mods."),
                culprit(&files, &mid, &name).into_iter().collect(),
                "",
            ));
        }
        if line.contains("(minecraft)") || line.to_lowercase().contains("of 'minecraft'") || line.contains("of minecraft") {
            return Ok(d(
                format!("{name} is made for another Minecraft version"),
                format!("{name} doesn't fit Minecraft {}. Switch it off, or check Mods for an update made for {}.", inst.version, inst.version),
                culprit(&files, &mid, &name).into_iter().collect(),
                "",
            ));
        }
        if line.contains("is incompatible with") || line.contains("breaks") {
            let mut both: Vec<Culprit> = culprit(&files, &mid, &name).into_iter().collect();
            let other_id = line.rsplit_once("' (").and_then(|(_, r)| r.split_once(')')).map(|(id, _)| id.to_string()).unwrap_or_default();
            if let Some(c) = culprit(&files, &other_id, &other) {
                if c.file != both.first().map(|x| x.file.clone()).unwrap_or_default() {
                    both.push(c);
                }
            }
            return Ok(d(
                format!("{name} and {other} can't run together"),
                "These two mods clash. Switch one of them off and play again.".into(),
                both,
                "",
            ));
        }
    }

    // Two copies of one mod.
    let lines: Vec<&str> = all.lines().collect();
    if let Some(i) = lines.iter().position(|l| l.contains("uplicate mod") || l.contains("uplicated mod") || l.contains("provided by multiple")) {
        let named = lines[i..lines.len().min(i + 6)].iter().find_map(|l| mod_named(l).or_else(|| id_after(l, "Mod ID ").map(|x| (x.clone(), x))));
        let (name, mid) = named.unwrap_or_default();
        // The one that was put there first is the older one.
        let mut twice: Vec<_> = files.iter().filter(|(x, ..)| !mid.is_empty() && *x == mid).collect();
        twice.sort_by_key(|(_, f, _)| std::fs::metadata(game.join("mods").join(f)).and_then(|m| m.modified()).ok());
        if twice.len() < 2 {
            twice.clear();
        }
        let copies: Vec<Culprit> = twice.into_iter().map(|(_, f, n)| Culprit { file: f.clone(), name: n.clone() }).take(1).collect();
        return Ok(d(
            format!("{} is installed twice", if name.is_empty() { "A mod".to_string() } else { name.clone() }),
            "Two copies of the same mod are in the mods folder. Switch one off and play again.".into(),
            copies,
            "",
        ));
    }

    // The computer's side comes before any mod: these say for certain what stopped the game.
    if all.contains("java.lang.OutOfMemoryError") || jvm.contains("Out of Memory Error") {
        let own = inst.memory_mb > 0;
        let gb = if own { inst.memory_mb } else { crate::store::load_settings().memory_mb } as f64 / 1024.0;
        let place = if own { "this version's Options" } else { "Settings, under Memory" };
        return Ok(d("Minecraft ran out of memory".into(), format!("It had {gb:.1} GB. Give it more in {place}, and play again."), Vec::new(), "memory"));
    }

    if let Some(l) = all.lines().find(|l| l.contains("UnsupportedClassVersionError") || l.contains("compiled by a more recent version of the Java Runtime")) {
        let wants = l.split("class file version ").nth(1).and_then(|r| r.split('.').next()).and_then(|n| n.parse::<u32>().ok()).map(|n| n.saturating_sub(44));
        let wants = wants.map(|n| format!("Java {n}")).unwrap_or_else(|| "a newer Java".into());
        return Ok(d(
            format!("Something here needs {wants}"),
            format!("A mod in this version was built for {wants}, newer than the Java the game started with. If Settings names a Java of its own, clear it so the launcher uses Mojang's, or remove the mod."),
            Vec::new(),
            "java",
        ));
    }

    let frame = jvm.lines().skip_while(|l| !l.contains("Problematic frame:")).nth(1).unwrap_or_default().to_lowercase();
    let gl_failed = ["GLFW error 65542", "GLFW error 65543", "does not appear to support OpenGL", "Pixel format not accelerated"].iter().any(|s| all.contains(s));
    if gl_failed || DRIVERS.iter().any(|d| frame.contains(d)) {
        return Ok(d(
            "The graphics driver stopped the game".into(),
            "This crash happened in the graphics driver, not in Minecraft or a mod. Updating the graphics driver (from AMD, NVIDIA or Intel) usually fixes it.".into(),
            Vec::new(),
            "driver",
        ));
    }

    // A mod's mixin (its change to Minecraft's code) failed.
    // The crash report first: it holds the error that stopped the game.
    let mixin = report.lines().chain(output.lines()).find_map(broken_mixin);
    if let Some(mid) = mixin.filter(|m| !NOT_MODS.contains(&m.as_str())) {
        let c = culprit(&files, &mid, &mid);
        let name = c.as_ref().map(|c| c.name.clone()).unwrap_or(mid);
        return Ok(d(
            format!("{name} crashed the game"),
            format!("{name} tried to change part of Minecraft and failed. It usually means it doesn't fit Minecraft {} or clashes with another mod. Switch it off and play again, or look for an update in Mods.", inst.version),
            c.into_iter().collect(),
            "",
        ));
    }

    // Forge and NeoForge crash reports say which mod they suspect, or which mod file a crash came from.
    for l in report.lines() {
        let t = l.trim();
        if let Some(path) = t.strip_prefix("Mod File: ") {
            let file = path.rsplit(['/', '\\']).next().unwrap_or_default().trim();
            if let Some((_, f, n)) = files.iter().find(|(_, f, _)| f == file) {
                return Ok(d(format!("{n} crashed the game"), format!("The crash came from {n}. Switch it off and play again, or look for an update in Mods."), vec![Culprit { file: f.clone(), name: n.clone() }], ""));
            }
        }
        if t.starts_with("Suspected Mod") {
            let id = t.rsplit_once('(').and_then(|(_, r)| r.split_once(')')).map(|(x, _)| x.to_string()).unwrap_or_default();
            if let Some(c) = culprit(&files, &id, &id) {
                return Ok(d(format!("{} crashed the game", c.name), format!("Minecraft suspects {}. Switch it off and play again, or look for an update in Mods.", c.name), vec![c], ""));
            }
        }
    }

    // Nothing recognised: the error itself, shortened.
    let error = all
        .lines()
        .rev()
        .find(|l| l.starts_with("Caused by: ") || l.starts_with("Exception in thread") || l.contains("Description: "))
        .map(|l| l.trim().trim_start_matches("Caused by: ").trim_start_matches("Description: ").chars().take(220).collect::<String>());
    Ok(error.map(|e| Diagnosis {
        title: "Minecraft stopped with an error".into(),
        detail: format!("The last error was: {e}. The console has everything it printed."),
        ..Default::default()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_fabric_lines() {
        let l = "\t - Mod 'Sodium Extra' (sodium-extra) 0.5.4+mc1.20.4 requires any version of fabric-api, which is missing!";
        assert_eq!(mod_named(l), Some(("Sodium Extra".into(), "sodium-extra".into())));
        assert_eq!(second_named(l).as_deref(), Some("fabric-api"));
        let m = "Caused by: org.spongepowered.asm.mixin.injection.throwables.InjectionError: Critical injection failure in sodium.mixins.json:core.MixinFoo from mod sodium -> x";
        assert_eq!(id_after(m, "from mod ").as_deref(), Some("sodium"));
        assert_eq!(broken_mixin(m).as_deref(), Some("sodium"));
        let harmless = "[12:00:00] [main/WARN]: @Mixin target net.minecraft.Foo was not found foo.mixins.json:FooMixin from mod foo";
        assert_eq!(broken_mixin(harmless), None);
    }
}
