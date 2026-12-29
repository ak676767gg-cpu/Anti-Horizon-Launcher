// Puts the checked launcher in place and opens it, the way each system does it.
use crate::fetch::{failed, Stop};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};

/// A new folder of its own for the download.
#[cfg(any(windows, target_os = "macos"))]
fn workspace() -> std::io::Result<PathBuf> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("anti-horizon-{}-{now:x}", std::process::id()));
    std::fs::create_dir(&dir)?;
    Ok(dir)
}

/// Runs the launcher's own setup without questions, and says where it put the launcher.
#[cfg(windows)]
pub fn install(bytes: &[u8]) -> Result<PathBuf, Stop> {
    let disk = |_| failed("The launcher couldn't be saved. Check that this PC has free space, then try again.");
    let dir = workspace().map_err(disk)?;
    let setup: PathBuf = dir.join("Anti-Horizon-Launcher-Setup.exe");
    let done = std::fs::write(&setup, bytes).map_err(disk).and_then(|_| run(&setup));
    let _ = std::fs::remove_dir_all(&dir);
    done?;
    place().ok_or_else(|| failed("The launcher's setup finished, but the launcher isn't there. Your antivirus may have stopped it."))
}

#[cfg(all(windows, not(feature = "trial")))]
fn run(setup: &std::path::Path) -> Result<(), Stop> {
    match Command::new(setup).arg("/S").status() {
        Ok(s) if s.success() => Ok(()),
        Ok(_) => Err(failed("The launcher's setup didn't finish. If the launcher is open, close it and try again.")),
        Err(_) => Err(failed("Windows didn't let the launcher's setup start. Your antivirus may have stopped it.")),
    }
}

/// Trying it out: nothing is installed.
#[cfg(all(windows, feature = "trial"))]
fn run(_: &std::path::Path) -> Result<(), Stop> {
    std::thread::sleep(std::time::Duration::from_millis(3000));
    Ok(())
}

/// Where the setup put the launcher: it notes its folder in the list of installed apps.
#[cfg(windows)]
fn place() -> Option<PathBuf> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let key = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Anti-Horizon Launcher");
    let mut text = [0u16; 1024];
    let mut size = std::mem::size_of_val(&text) as u32;
    let read = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), wide("InstallLocation").as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), text.as_mut_ptr() as _, &mut size) };
    if read != 0 {
        return None;
    }
    let folder = String::from_utf16_lossy(&text[..(size as usize / 2).saturating_sub(1)]);
    let app = PathBuf::from(folder.trim_matches('"')).join("Anti-Horizon Launcher.exe");
    app.is_file().then_some(app)
}

#[cfg(windows)]
pub fn open(app: &Path) -> Result<Option<Child>, Stop> {
    #[cfg(feature = "trial")]
    let instead = std::env::var("AH_INSTALLER_APP").map(PathBuf::from).unwrap_or_else(|_| app.into());
    #[cfg(feature = "trial")]
    let app = instead.as_path();
    let started = Command::new(app).current_dir(app.parent().unwrap_or(app)).spawn();
    started.map(Some).map_err(|_| failed("The launcher is installed, but it didn't open. Open it from the Start menu."))
}

/// Unpacks the app and puts it in Applications (or the user's own Applications folder).
#[cfg(target_os = "macos")]
pub fn install(bytes: &[u8]) -> Result<PathBuf, Stop> {
    const APP: &str = "Anti-Horizon Launcher.app";
    let disk = || failed("The launcher couldn't be saved. Check that this Mac has free space, then try again.");
    let mut places = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME") {
        places.push(PathBuf::from(home).join("Applications"));
    }
    let dir = workspace().map_err(|_| disk())?;
    let unpacked = tar::Archive::new(flate2::read::GzDecoder::new(bytes)).unpack(&dir);
    let from = dir.join(APP);
    let mut put = None;
    if unpacked.is_ok() && from.is_dir() {
        for place in places {
            let _ = std::fs::create_dir_all(&place);
            // Copied next to the old app first, so a full disk can't leave someone without a launcher.
            let (to, new, old) = (place.join(APP), place.join(".Anti-Horizon Launcher.new"), place.join(".Anti-Horizon Launcher.old"));
            let _ = std::fs::remove_dir_all(&new);
            let _ = std::fs::remove_dir_all(&old);
            if !Command::new("/usr/bin/ditto").arg(&from).arg(&new).status().is_ok_and(|s| s.success()) {
                let _ = std::fs::remove_dir_all(&new);
                continue;
            }
            let had = to.exists();
            if had && std::fs::rename(&to, &old).is_err() {
                let _ = std::fs::remove_dir_all(&new);
                continue;
            }
            if std::fs::rename(&new, &to).is_ok() {
                let _ = std::fs::remove_dir_all(&old);
                put = Some(to);
                break;
            }
            if had {
                let _ = std::fs::rename(&old, &to);
            }
            let _ = std::fs::remove_dir_all(&new);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    put.ok_or_else(disk)
}

#[cfg(target_os = "macos")]
pub fn open(app: &Path) -> Result<Option<Child>, Stop> {
    let opened = Command::new("/usr/bin/open").arg(app).status().is_ok_and(|s| s.success());
    if opened { Ok(None) } else { Err(failed("The launcher is in your Applications folder, but it didn't open. Open it from there.")) }
}

/// Keeps the AppImage in the user's own folder and adds it to the app menu.
#[cfg(not(any(windows, target_os = "macos")))]
pub fn install(bytes: &[u8]) -> Result<PathBuf, Stop> {
    use std::os::unix::fs::PermissionsExt;
    let disk = |_| failed("The launcher couldn't be saved. Check that there is free space, then try again.");
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| failed("Your home folder couldn't be found."))?;
    let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).filter(|p| p.is_absolute()).unwrap_or_else(|| home.join(".local/share"));
    let dir = data.join("anti-horizon-launcher");
    let (app, new) = (dir.join("Anti-Horizon-Launcher.AppImage"), dir.join("Anti-Horizon-Launcher.new"));
    let (menu, icons) = (data.join("applications"), data.join("icons/hicolor/256x256/apps"));
    for d in [&dir, &menu, &icons] {
        std::fs::create_dir_all(d).map_err(disk)?;
    }
    std::fs::write(&new, bytes).map_err(disk)?;
    std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)).map_err(disk)?;
    std::fs::rename(&new, &app).map_err(disk)?;
    std::fs::write(icons.join("anti-horizon-launcher.png"), include_bytes!("../assets/icon.png")).map_err(disk)?;
    // Inside quotes, a desktop file needs these escaped.
    let mut path = String::new();
    for c in app.to_string_lossy().chars() {
        match c {
            '\\' => path.push_str("\\\\\\\\"),
            '"' | '`' | '$' => { path.push_str("\\\\"); path.push(c) }
            '%' => path.push_str("%%"),
            _ => path.push(c),
        }
    }
    let entry = format!("[Desktop Entry]\nType=Application\nName=Anti Horizon Launcher\nComment=Minecraft: Java Edition launcher\nExec=\"{path}\"\nIcon=anti-horizon-launcher\nCategories=Game;\nTerminal=false\n");
    std::fs::write(menu.join("anti-horizon-launcher.desktop"), entry).map_err(disk)?;
    Ok(app)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn open(app: &Path) -> Result<Option<Child>, Stop> {
    Command::new(app).spawn().map(Some).map_err(|_| failed("The launcher is in your app menu, but it didn't open. Open it from there."))
}
