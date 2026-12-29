// Where the launcher keeps things (AntiHorizonLauncher in %APPDATA% on Windows, ~/Library/Application Support on a
// Mac, ~/.local/share on Linux; never the normal .minecraft) and its settings.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub fn e<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

pub fn root() -> PathBuf {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    ROOT.get_or_init(|| {
        let dir = crate::platform::data_dir().join("AntiHorizonLauncher");
        let _ = std::fs::create_dir_all(&dir);
        crate::platform::plain_path(dir)
    })
    .clone()
}

/// A string field of a JSON object, or "" when it is missing.
pub fn text(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

/// Writes JSON through a temporary file, so a crash never leaves half a file behind.
pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(e)?;
    }
    let tmp = PathBuf::from(format!("{}.tmp", path.display()));
    std::fs::write(&tmp, serde_json::to_vec_pretty(value).map_err(e)?).map_err(e)?;
    // The last good copy of the files that hurt to lose; read_json falls back to it.
    if kept_twice(path) && std::fs::read(path).is_ok_and(|b| serde_json::from_slice::<serde_json::Value>(&b).is_ok()) {
        let _ = std::fs::copy(path, last_good(path));
    }
    std::fs::rename(&tmp, path).map_err(e)
}

fn kept_twice(path: &Path) -> bool {
    matches!(path.file_name().and_then(|n| n.to_str()), Some("settings.json" | "instance.json"))
}

fn last_good(path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.last", path.display()))
}

/// Writes a file only this user may open, through a temporary file too. On Windows the user's own folders already keep
/// everyone else out.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(e)?;
    }
    let tmp = PathBuf::from(format!("{}.tmp", path.display()));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut file, 0o600);
    file.open(&tmp).and_then(|mut f| std::io::Write::write_all(&mut f, bytes)).map_err(e)?;
    std::fs::rename(&tmp, path).map_err(e)
}

pub fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok().or_else(|| {
        // Damaged: the copy from before the last save, for the files that have one.
        kept_twice(path).then(|| std::fs::read(last_good(path)).ok())?.and_then(|b| serde_json::from_slice(&b).ok())
    })
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Settings {
    pub memory_mb: u32,
    pub tuned_gc: bool,
    pub minimize_on_launch: bool,
    pub java_path: String,
    pub jvm_args: String,
    /// Turn off JEI's "this server does not provide recipes" chat message before each launch.
    pub quiet_jei: bool,
    /// Put the Anti-Horizon client in every Fabric 1.21.11 instance, not only ones made from a preset.
    pub client_everywhere: bool,
    /// Show what you're playing as your Discord status.
    pub discord_status: bool,
    /// Download a new instance's game files in the background, so the first Play starts sooner.
    pub prefetch: bool,
    /// Friends see that you're playing, and on which server.
    pub friends_presence: bool,
    /// Look over the mods before each Play (clashes, wrong versions, memory) and say what would stop the game.
    pub preflight: bool,
    /// On a PC with two graphics chips, run Java on the faster one (Windows' own per-app setting).
    pub fast_gpu: bool,
    /// While a game runs, the launcher waits in the taskbar corner (the tray) instead of the taskbar. Off unless
    /// switched on: Windows tucks new icons away, so the launcher looks closed. 0.5.0 had this on for everyone and
    /// saved it as "tray", which is left unread.
    pub wait_in_tray: bool,
    /// Keep a copy of the setup in its own folder, to bring back after a reinstall (keep.rs).
    pub keep_setup: bool,
    /// The launcher's look: "" for the starry night, "christmas" for red buttons, snow and the winter picture on Play,
    /// "newyear" for black and gold with fireworks.
    /// The client mod reads it from ~/.anti-horizon/theme.json for its own snow and title screen.
    pub theme: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            memory_mb: 4096,
            tuned_gc: true,
            minimize_on_launch: true,
            java_path: String::new(),
            jvm_args: String::new(),
            quiet_jei: true,
            client_everywhere: true,
            discord_status: true,
            prefetch: true,
            friends_presence: true,
            preflight: true,
            fast_gpu: true,
            wait_in_tray: false,
            keep_setup: true,
            theme: String::new(),
        }
    }
}

pub fn load_settings() -> Settings {
    read_json(&root().join("settings.json")).unwrap_or_default()
}

#[tauri::command]
pub fn get_settings() -> Settings {
    load_settings()
}

#[tauri::command]
pub fn save_settings(settings: Settings) -> Result<(), String> {
    let mut s = settings;
    s.memory_mb = s.memory_mb.clamp(1024, 65536);
    if s.theme != "christmas" && s.theme != "newyear" {
        s.theme = String::new();
    }
    let _ = write_json(&crate::platform::home().join(".anti-horizon").join("theme.json"), &serde_json::json!({ "theme": s.theme }));
    let before = load_settings();
    let shared = before.friends_presence;
    write_json(&root().join("settings.json"), &s)?;
    if s.client_everywhere && !before.client_everywhere {
        crate::presets::back_in();
    }
    if s.discord_status != before.discord_status {
        crate::discord::switched(s.discord_status);
    }
    if s.friends_presence != shared {
        crate::friends::sharing_changed(s.friends_presence);
    }
    Ok(())
}

/// This computer's memory in MB, so Settings can size the memory slider to it. 0 if the system won't say.
#[tauri::command]
pub fn system_memory_mb() -> u64 {
    crate::platform::memory_mb()
}

pub fn open_path(path: &Path) {
    crate::platform::open(path);
}

#[tauri::command]
pub fn open_data_folder() {
    open_path(&root());
}

/// Opens a web page in the default browser (https only).
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") || url.chars().any(|c| c.is_whitespace() || c == '"') {
        return Err("Only https links can be opened.".into());
    }
    // Tests read the link from a file instead of opening a browser.
    #[cfg(debug_assertions)]
    if let Some(file) = std::env::var_os("AH_LINKS") {
        return std::fs::write(file, &url).map_err(e);
    }
    crate::platform::open_link(&url).map_err(e)?;
    Ok(())
}
