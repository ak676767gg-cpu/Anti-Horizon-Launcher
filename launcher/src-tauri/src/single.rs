// One launcher at a time: two would write the same files over each other. The first holds a lock on launcher.lock for
// as long as it runs (the system lets go of it even after a crash). Opening the launcher again leaves a note,
// launcher.show, for the first one, which takes the note away and brings its window to the front.
use crate::store::root;
use std::fs::{File, TryLockError};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;
use tauri::AppHandle;

static HELD: OnceLock<File> = OnceLock::new();

fn note() -> PathBuf {
    root().join("launcher.show")
}

/// Whether this is the only launcher. False: another one is open and shows itself, so this one should close.
pub fn first() -> bool {
    let Ok(file) = File::options().create(true).truncate(false).write(true).open(root().join("launcher.lock")) else {
        return true; // no lock to be had here (a read-only folder, say): opening twice beats not opening
    };
    let mut asked = false;
    for _ in 0..50 {
        match file.try_lock() {
            Err(TryLockError::WouldBlock) => {}
            _ => {
                let _ = std::fs::remove_file(note());
                let _ = HELD.set(file);
                return true;
            }
        }
        if !asked {
            asked = std::fs::write(note(), b"").is_ok();
            // SAFETY: a plain call. It lets the open launcher come to the front, which Windows only allows this one.
            #[cfg(windows)]
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(u32::MAX);
            }
        } else if !note().exists() {
            return false; // the open launcher has seen it
        }
        // One that is closing (a restart after an update) lets go in a moment, and then this one goes on.
        std::thread::sleep(Duration::from_millis(100));
    }
    crate::platform::say("The launcher is open already, but it isn't answering. Close it in the Task Manager, or restart your computer, then open it again.");
    false
}

/// Comes to the front when the launcher is opened again.
pub fn watch(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(400)).await;
            if note().exists() && std::fs::remove_file(note()).is_ok() {
                crate::tray::show(&app);
            }
        }
    });
}
