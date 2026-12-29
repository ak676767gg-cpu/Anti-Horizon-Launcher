// Launcher updates. When it opens, the launcher asks anti-horizon.com whether a newer version exists. If one does, it
// downloads that version for this system, checks its signature against the public key built into the launcher, and
// installs it: on Windows the same NSIS setup people install with, run in passive mode (a progress bar, no
// questions); on a Mac the new app replaces this one; on Linux the new AppImage replaces this one. Then the launcher
// opens again on the new version. Instances, worlds, mods and settings are untouched.
//
// Right when it opens, before anyone has started something, a newer version goes in by itself, once: on Windows the
// Anti Horizon Installer (the small one people download, carried inside) takes over, elsewhere the launcher does it.
// If that one try doesn't end in the new version, the launcher just opens, and Update is there to press.
use crate::store::{e, root};
use serde::Serialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

/// A downloaded, verified update waiting to be installed.
static READY: Mutex<Option<(Update, Vec<u8>)>> = Mutex::new(None);

#[derive(Serialize, Clone)]
pub struct Found {
    version: String,
    notes: String,
}

fn found(u: &Update) -> Found {
    Found { version: u.version.clone(), notes: u.body.clone().unwrap_or_default() }
}

/// Only an installed launcher updates itself. A build run straight from the project, like the one used while
/// developing, never does.
fn installed() -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    if cfg!(windows) {
        // Setup puts uninstall.exe beside it.
        exe.parent().is_some_and(|d| d.join("uninstall.exe").is_file())
    } else if cfg!(target_os = "macos") {
        // Inside an app bundle (…/Anti-Horizon Launcher.app/Contents/MacOS/), and not one opened from the disk image.
        let p = exe.to_string_lossy();
        p.contains(".app/Contents/MacOS/") && !p.starts_with("/Volumes/")
    } else {
        // The AppImage, .deb or .rpm: each build of those knows which one it is. The AppImage replaces itself; the
        // packages are installed with the system's own tools, which ask for the computer's password first.
        tauri::utils::platform::bundle_type().is_some()
    }
}

/// The version that was put in by itself last, or tried.
fn tried() -> PathBuf {
    root().join("launcher.update-tried")
}

fn try_once(note: &Path, version: &str) -> bool {
    std::fs::read_to_string(note).map_or(true, |v| v.trim() != version)
}

/// A .deb or .rpm asks for the computer's password, so that only happens when someone presses Update.
fn by_itself() -> bool {
    use tauri::utils::config::BundleType;
    !matches!(tauri::utils::platform::bundle_type(), Some(BundleType::Deb | BundleType::Rpm))
}

/// Just after opening: a newer version that can go in right away, or nothing. Quick, so nobody waits for a slow answer.
#[tauri::command]
pub async fn update_waiting(app: AppHandle) -> Result<Option<Found>, String> {
    if !installed() || !by_itself() || crate::mc::any_running() {
        return Ok(None);
    }
    let checked = builder(&app)?.timeout(Duration::from_secs(6)).build().map_err(e)?.check().await.map_err(e)?;
    Ok(checked.filter(|u| try_once(&tried(), &u.version)).map(|u| found(&u)))
}

/// Starts putting that version in. True: the Anti Horizon Installer has taken over and this launcher is closing. False:
/// the launcher does it itself (update_check, then update_install).
#[tauri::command]
pub fn update_now(app: AppHandle, version: String) -> Result<bool, String> {
    if crate::mc::any_running() {
        return Err("Minecraft is running.".into());
    }
    // Noted first: without the note, a version that won't go in would be tried at every start.
    std::fs::write(tried(), &version).map_err(e)?;
    #[cfg(windows)]
    {
        let dir = root().join("updater");
        std::fs::create_dir_all(&dir).map_err(e)?;
        let exe = dir.join("Anti-Horizon-Installer.exe");
        std::fs::write(&exe, include_bytes!("../presets/anti-horizon-installer.exe")).map_err(e)?;
        std::process::Command::new(&exe).arg("--update").current_dir(&dir).spawn().map_err(e)?;
        app.exit(0);
        Ok(true)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Ok(false)
    }
}

fn updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    builder(app)?.build().map_err(e)
}

fn builder(app: &AppHandle) -> Result<tauri_plugin_updater::UpdaterBuilder, String> {
    let mut builder = app.updater_builder();
    // Test builds (release.ps1 -AllowHttp) can use a local copy of the update files instead of the live site. An
    // installer still has to carry a valid signature from the launcher's own key.
    if cfg!(debug_assertions) || option_env!("AH_TEST_BUILD").is_some() {
        if let Ok(url) = std::env::var("AH_LAUNCHER_UPDATES") {
            builder = builder.endpoints(vec![url.parse().map_err(e)?]).map_err(e)?;
        }
    }
    Ok(builder)
}

/// Looks for a newer launcher and, if there is one, downloads it. Returns its version once it is ready to install,
/// or nothing when this launcher is already the newest.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Option<Found>, String> {
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    if !installed() {
        return Ok(None);
    }
    // One is waiting already: a newer one than that takes its place, and without an answer it stays what it is.
    let ready = READY.lock().unwrap().as_ref().map(|(u, _)| found(u));
    let checked = match (updater(&app)?.check().await, &ready) {
        (Ok(checked), _) => checked,
        (Err(_), Some(r)) => return Ok(Some(r.clone())),
        (Err(err), None) => return Err(format!("Couldn't check for launcher updates: {err}")),
    };
    let Some(update) = checked else { return Ok(ready) };
    if ready.as_ref().is_some_and(|r| r.version == update.version) {
        return Ok(ready);
    }
    let _ = app.emit("update", json!({ "version": update.version, "done": 0, "total": 0 }));
    let mut done: u64 = 0;
    let mut shown = 0u64;
    let bytes = match update
        .download(
            |chunk, total| {
                done += chunk as u64;
                // A few events per download, not one per chunk.
                let pct = total.map(|t| done * 100 / t.max(1)).unwrap_or(0);
                if pct != shown {
                    shown = pct;
                    let _ = app.emit("update", json!({ "version": update.version, "done": done, "total": total }));
                }
            },
            || {},
        )
        .await
    {
        Ok(bytes) => bytes,
        Err(_) if ready.is_some() => return Ok(ready),
        Err(err) => return Err(format!("The launcher update didn't download: {err}")),
    };
    let f = found(&update);
    *READY.lock().unwrap() = Some((update, bytes));
    Ok(Some(f))
}

/// Installs the downloaded update. On Windows its installer runs in passive mode and opens the launcher again
/// itself; on macOS and Linux the new version is put in place, then the launcher restarts on it.
#[tauri::command]
pub fn update_install(app: AppHandle) -> Result<(), String> {
    let (update, bytes) = READY.lock().unwrap().take().ok_or("No launcher update is ready.")?;
    if let Err(err) = update.install(&bytes) {
        // Still here for another try.
        *READY.lock().unwrap() = Some((update, bytes));
        return Err(format!("The launcher update didn't start: {err}"));
    }
    #[cfg(not(windows))]
    app.restart();
    #[cfg(windows)]
    {
        let _ = app;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_version_goes_in_by_itself_once() {
        let note = std::env::temp_dir().join(format!("ah-update-tried-{}", std::process::id()));
        let _ = std::fs::remove_file(&note);
        assert!(try_once(&note, "0.9.4"));
        std::fs::write(&note, "0.9.4").unwrap();
        assert!(!try_once(&note, "0.9.4"));
        assert!(try_once(&note, "0.9.5"));
        std::fs::remove_file(&note).unwrap();
    }
}
