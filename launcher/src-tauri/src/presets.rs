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

/// The Minecraft versions the Anti-Horizon client jar has a build for (one jar holds them all).
fn client_supports(mc: &str) -> bool {
    ["1.21.9", "1.21.10", "1.21.11"].contains(&mc) || ["26.1", "26.2", "26.3"].iter().any(|v| mc == *v || mc.starts_with(&format!("{v}.")))
}

/// A new instance comes with the Anti-Horizon client already in its mods, when it's Fabric on a version the client
/// supports (and "client in every instance" is on). Fabric API, which the client needs, is added at its first Play.
pub fn preinstall(inst: &Instance) {
    if inst.loader == "fabric" && client_supports(&inst.version) && inst.dev.is_empty() && crate::store::load_settings().client_everywhere {
        let _ = put_client(&inst.id, &client_jar());
    }
}

/// Before a Fabric instance of a supported version (1.21.9 to 1.21.11, 26.1 to 26.3) starts: it gets the Anti-Horizon client (and the Fabric API the client needs), and
/// an older client is swapped for the newest one: from the service when it has a newer signed one (asked for here,
/// before each Play), else the one in this launcher, so a launcher update also updates the client. With
/// "client in every instance" off in Settings, only instances made from a preset get it. A client the player switched
/// off is left alone; an old copy put in by hand is switched off and replaced (development runs use dev instances).
pub async fn ensure_client(app: &AppHandle, inst: &Instance, game: &Path, everywhere: bool) {
    if inst.loader != "fabric" || !client_supports(&inst.version) || !inst.dev.is_empty() {
        return;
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
