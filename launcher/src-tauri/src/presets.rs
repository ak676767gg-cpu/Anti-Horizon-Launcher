// The Anti-Horizon client in every instance it can run in: it ships inside the launcher, goes into new Fabric instances
// of the versions it supports, and is added or brought up to date before each Play.
use crate::mc::{game_dir, progress, Instance};
use crate::mods::{install_mod, ledger_path, load_ledger, Entry};
use crate::store::{e, write_json};
use std::path::Path;
use tauri::AppHandle;

/// The Anti-Horizon client mod, built into the launcher, so a preset always gets the client this launcher came with.
/// release.ps1 copies the newest build of the client project here before each release.
const CLIENT_JAR: &[u8] = include_bytes!("../presets/anti-horizon-client.jar");
const CLIENT_FILE: &str = "anti-horizon-client.jar";
const CLIENT_VERSION: &str = "0.1.0";

/// The client this launcher puts in instances: a newer signed one from the service (clientupdate.rs), else its own.
fn client_jar() -> std::borrow::Cow<'static, [u8]> {
    crate::clientupdate::best(CLIENT_JAR)
}

fn put_client(id: &str, jar: &[u8]) -> Result<(), String> {
    let dir = game_dir(id)?.join("mods");
    std::fs::create_dir_all(&dir).map_err(e)?;
    std::fs::write(dir.join(CLIENT_FILE), jar).map_err(e)?;
    let mut ledger = load_ledger(id);
    ledger.insert(
        CLIENT_FILE.to_string(),
        Entry {
            source: "anti-horizon".into(),
            project: "client".into(),
            title: "Anti Horizon Client".into(),
            icon: String::new(),
            version: CLIENT_VERSION.into(),
        },
    );
    write_json(&ledger_path(id)?, &ledger)
}

/// Whether the client this launcher would put in has a build for this Minecraft version. The jar says so itself: the
/// "minecraft" ranges in its fabric.mod.json (">=1.21.7 <1.22" and the like), so a client from the service that adds a
/// version brings it here with no launcher release. Releases only: snapshots and pre-releases never get the client.
fn client_supports(mc: &str) -> bool {
    supported_by(&client_jar(), mc)
}

fn supported_by(jar: &[u8], mc: &str) -> bool {
    let Some(v) = release(mc) else { return false };
    let ranges = minecraft_ranges(jar);
    if ranges.is_empty() {
        // A jar that doesn't say (it always does): the versions the client had when this launcher was made.
        return ["1.21.7", "1.21.8", "1.21.9", "1.21.10", "1.21.11"].contains(&mc)
            || ["26.1", "26.2", "26.3", "26.4"].iter().any(|r| mc == *r || mc.starts_with(&format!("{r}.")));
    }
    ranges.iter().any(|r| r.split_whitespace().all(|p| satisfies(&v, p)))
}

/// "26.4.1" as [26, 4, 1]; None for anything that isn't a plain release number.
fn release(v: &str) -> Option<Vec<u32>> {
    v.split('.').map(|p| p.parse().ok()).collect()
}

fn minecraft_ranges(jar: &[u8]) -> Vec<String> {
    let read = || -> Option<Vec<String>> {
        let mut z = zip::ZipArchive::new(std::io::Cursor::new(jar)).ok()?;
        let mut text = String::new();
        std::io::Read::read_to_string(&mut z.by_name("fabric.mod.json").ok()?, &mut text).ok()?;
        let meta: serde_json::Value = serde_json::from_str(&text).ok()?;
        match &meta["depends"]["minecraft"] {
            serde_json::Value::String(r) => Some(vec![r.clone()]),
            serde_json::Value::Array(rs) => Some(rs.iter().filter_map(|r| r.as_str().map(String::from)).collect()),
            _ => None,
        }
    };
    read().unwrap_or_default()
}

/// One condition of a range: ">=1.21.7", "<1.22", or a bare version that must match exactly.
fn satisfies(v: &[u32], cond: &str) -> bool {
    let (op, rest) = ["<=", ">=", "<", ">", "="].iter().find_map(|op| cond.strip_prefix(op).map(|r| (*op, r))).unwrap_or(("=", cond));
    let Some(w) = release(rest.trim()) else { return false };
    let n = v.len().max(w.len());
    let ord = (0..n).map(|i| v.get(i).unwrap_or(&0).cmp(w.get(i).unwrap_or(&0))).find(|o| o.is_ne()).unwrap_or(std::cmp::Ordering::Equal);
    match op {
        "<=" => ord.is_le(),
        ">=" => ord.is_ge(),
        "<" => ord.is_lt(),
        ">" => ord.is_gt(),
        _ => ord.is_eq(),
    }
}

/// A new instance comes with the Anti-Horizon client already in its mods, when it's Fabric on a version the client
/// supports (and "client in every instance" is on). Fabric API, which the client needs, is added at its first Play.
pub fn preinstall(inst: &Instance) {
    if inst.loader == "fabric" && client_supports(&inst.version) && inst.dev.is_empty() && crate::store::load_settings().client_everywhere {
        let _ = put_client(&inst.id, &client_jar());
    }
}

/// Before a Fabric instance of a version the client supports starts: it gets the Anti-Horizon client (and the Fabric API the client needs), and
/// an older client is swapped for the newest one: from the service when it has a newer signed one (asked for here,
/// before each Play), else the one in this launcher, so a launcher update also updates the client. With
/// "client in every instance" off in Settings, only instances made from a preset get it. A client the player switched
/// off is left alone; an old copy put in by hand is switched off and replaced (development runs use dev instances).
pub async fn ensure_client(app: &AppHandle, inst: &Instance, game: &Path, everywhere: bool) {
    if inst.loader != "fabric" || !inst.dev.is_empty() || release(&inst.version).is_none() {
        return;
    }
    if !client_supports(&inst.version) {
        // A version newer than this launcher's client may be in a newer one on the service: ask (quietly), then look again.
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), crate::clientupdate::refresh(CLIENT_JAR, || {})).await;
        if !client_supports(&inst.version) {
            return;
        }
    }
    if inst.preset.is_empty() && !everywhere {
        return;
    }
    let mods = game.join("mods");
    let files: Vec<String> = std::fs::read_dir(&mods)
        .into_iter()
        .flatten()
        .flatten()
        .map(|x| x.file_name().to_string_lossy().to_string())
        .collect();
    let names: Vec<String> = files.iter().map(|n| n.to_ascii_lowercase()).collect();
    if names.iter().any(|n| n == &format!("{CLIENT_FILE}.disabled")) {
        return;
    }
    // A copy put in by hand (anti-horizon-client-0.1.0.jar and the like) would load instead of this launcher's and never
    // update, so nobody would see new cosmetics or fixes: it's switched off (renamed .disabled) and replaced.
    for (file, name) in files.iter().zip(&names) {
        if name.starts_with("anti-horizon-client") && name.as_str() != CLIENT_FILE && name.ends_with(".jar") {
            let _ = std::fs::rename(mods.join(file), mods.join(format!("{file}.disabled")));
        }
    }
    if !names.iter().any(|n| n.starts_with("fabric-api") && n.ends_with(".jar")) {
        progress(app, &inst.id, "Adding Fabric API", 0, 0);
        if install_mod(inst.id.clone(), "modrinth".into(), "P7dR8mSH".into(), "mod".into(), String::new(), String::new(), None).await.is_err() {
            return; // offline: the game still starts, just without the client this time
        }
    }
    let id = inst.id.clone();
    let check = crate::clientupdate::refresh(CLIENT_JAR, || progress(app, &id, "Updating the Anti Horizon client", 0, 0));
    let _ = tokio::time::timeout(std::time::Duration::from_secs(40), check).await;
    let jar = client_jar();
    match std::fs::read(mods.join(CLIENT_FILE)) {
        Ok(have) if have[..] == jar[..] => {}
        _ => {
            let _ = put_client(&inst.id, &jar);
        }
    }
}

#[cfg(test)]
mod tests {
    /// The client built into this launcher says which versions it runs on, and releases inside its ranges pass while
    /// snapshots and versions outside them don't.
    #[test]
    fn versions_come_from_the_jar() {
        let jar = super::CLIENT_JAR;
        assert!(!super::minecraft_ranges(jar).is_empty());
        for v in ["1.21.7", "1.21.8", "1.21.10", "1.21.11", "26.1", "26.3", "26.4", "26.4.1"] {
            assert!(super::supported_by(jar, v), "{v}");
        }
        for v in ["1.21.6", "1.20.1", "26.5", "26.4-pre-1", "26.5-snapshot-1", "1.21"] {
            assert!(!super::supported_by(jar, v), "{v}");
        }
    }
}

