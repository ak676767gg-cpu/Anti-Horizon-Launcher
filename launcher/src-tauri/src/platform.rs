// What differs between Windows, macOS and Linux: where files live, how folders and links open, the Recycle Bin or
// Trash, this computer's memory, and closing a game.
use std::path::{Path, PathBuf};
use std::process::Command;

/// The user's home folder.
pub fn home() -> PathBuf {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

/// Where apps keep their own files: %APPDATA% on Windows, ~/Library/Application Support on a Mac, and
/// $XDG_DATA_HOME (normally ~/.local/share) on Linux.
pub fn data_dir() -> PathBuf {
    if cfg!(windows) {
        std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
    } else if cfg!(target_os = "macos") {
        home().join("Library").join("Application Support")
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| home().join(".local").join("share"))
    }
}

/// Free room on the drive this folder is on, where the system says so.
pub fn free_space(dir: &Path) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
        let mut free = 0u64;
        // SAFETY: the path ends in a zero; the two counts that aren't wanted may be null.
        let ok = unsafe { windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
        return (ok != 0).then_some(free);
    }
    #[cfg(not(windows))]
    {
        let out = Command::new("df").arg("-Pk").arg(dir).output().ok()?;
        String::from_utf8_lossy(&out.stdout).lines().nth(1)?.split_whitespace().nth(3)?.parse::<u64>().ok().map(|kb| kb * 1024)
    }
}

/// Where Windows has the Downloads folder: people move it to another drive.
#[cfg(windows)]
fn windows_downloads() -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::{System::Com::CoTaskMemFree, UI::Shell::{FOLDERID_Downloads, SHGetKnownFolderPath}};
    let mut text: *mut u16 = std::ptr::null_mut();
    // SAFETY: Windows gives a text that ends in a zero, which is copied and then given back.
    unsafe {
        let ok = SHGetKnownFolderPath(&FOLDERID_Downloads, 0, std::ptr::null_mut(), &mut text) == 0 && !text.is_null();
        let path = ok.then(|| {
            let len = (0..).take_while(|&i| *text.add(i) != 0).count();
            PathBuf::from(std::ffi::OsString::from_wide(std::slice::from_raw_parts(text, len)))
        });
        CoTaskMemFree(text as _);
        path.filter(|p| p.is_absolute())
    }
}

/// The Downloads folder.
pub fn downloads() -> PathBuf {
    #[cfg(windows)]
    if let Some(dir) = windows_downloads() {
        return dir;
    }
    if cfg!(target_os = "linux") {
        // Linux desktops can rename it (Téléchargements, Descargas); xdg-user-dir knows what it is called here.
        if let Ok(out) = Command::new("xdg-user-dir").arg("DOWNLOAD").output() {
            let dir = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
            if out.status.success() && dir.is_absolute() && dir != home() {
                return dir;
            }
        }
    }
    home().join("Downloads")
}

/// The command that opens a file, folder or web link with whatever the system uses for it.
#[cfg(not(windows))]
fn opener() -> Command {
    let mut cmd = Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" });
    plain_env(&mut cmd);
    cmd
}

/// Opens a folder in Explorer, Finder or the Linux file manager.
pub fn open(path: &Path) {
    // Explorer splits what it's given at commas: in quotes the path stays whole.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        opened(Command::new("explorer").raw_arg(format!("\"{}\"", path.display())).spawn());
    }
    #[cfg(not(windows))]
    opened(opener().arg(path).spawn());
}

/// Takes the launcher's own libraries and settings out of what a program it starts gets to see. Run from an AppImage,
/// they point into its folder, and the game or the browser would load the wrong ones.
pub fn plain_env(_cmd: &mut Command) {
    #[cfg(target_os = "linux")]
    if let Some(own) = std::env::var("APPDIR").ok().filter(|d| !d.is_empty()) {
        for (name, value) in std::env::vars_os() {
            let Some(value) = value.to_str().filter(|v| v.contains(&own)) else { continue };
            let rest: Vec<&str> = value.split(':').filter(|p| !p.is_empty() && !p.contains(&own)).collect();
            if rest.is_empty() {
                _cmd.env_remove(&name);
            } else {
                _cmd.env(&name, rest.join(":"));
            }
        }
    }
}

/// The launcher's window, to say something in from anywhere.
pub static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// Without the program that opens things (some small Linux systems), says so instead of doing nothing.
fn opened(got: std::io::Result<std::process::Child>) {
    if let (Err(_), Some(app)) = (got, APP.get()) {
        let missing = if cfg!(target_os = "linux") { "Nothing on this computer opens files and folders. Install xdg-utils, then try again." } else { "That couldn't be opened." };
        let _ = tauri::Emitter::emit(app, "trouble", missing);
    }
}

/// A plain message box, for when there's no window yet.
pub fn say(text: &str) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING};
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
        // SAFETY: both texts end in a zero and outlive the call.
        unsafe { MessageBoxW(std::ptr::null_mut(), wide(text).as_ptr(), wide("Anti Horizon Launcher").as_ptr(), MB_ICONWARNING) };
    }
    #[cfg(not(windows))]
    eprintln!("{text}");
}

/// Opens a web link in the default browser.
#[cfg(not(windows))]
pub fn open_link(url: &str) -> std::io::Result<()> {
    opener().arg(url).spawn().map(|_| ())
}

/// Opens a web link in the default browser. Explorer can misread a link with "=" in it (the store's sign-in link has
/// two), so Windows itself is asked.
#[cfg(windows)]
pub fn open_link(url: &str) -> std::io::Result<()> {
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (verb, url) = (wide("open"), wide(url));
    // SAFETY: both strings end in a zero and outlive the call; the other pointers may be null.
    let got = unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), url.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
    // Anything above 32 means it worked.
    if got as usize > 32 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

/// Text as the system's own programs read it from a file: on Windows in its code page (UTF-8 for anything that code page
/// can't hold, which is the best that's left), elsewhere UTF-8.
pub fn system_text(text: &str) -> Vec<u8> {
    #[cfg(windows)]
    if !text.is_ascii() {
        use windows_sys::Win32::Globalization::{WideCharToMultiByte, CP_ACP, WC_NO_BEST_FIT_CHARS};
        let wide: Vec<u16> = text.encode_utf16().collect();
        let mut lost = 0;
        // SAFETY: the lengths match the buffers; the first call only measures.
        unsafe {
            let n = WideCharToMultiByte(CP_ACP, WC_NO_BEST_FIT_CHARS, wide.as_ptr(), wide.len() as i32, std::ptr::null_mut(), 0, std::ptr::null(), &mut lost);
            if n > 0 && lost == 0 {
                let mut out = vec![0u8; n as usize];
                if WideCharToMultiByte(CP_ACP, WC_NO_BEST_FIT_CHARS, wide.as_ptr(), wide.len() as i32, out.as_mut_ptr(), n, std::ptr::null(), std::ptr::null_mut()) == n {
                    return out;
                }
            }
        }
    }
    text.as_bytes().to_vec()
}

/// Shows a file selected in its folder.
pub fn reveal(file: &Path) {
    // Explorer reads its own command line: the quotes go round the path alone, or a folder with a space isn't found.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("explorer").raw_arg(format!("/select,\"{}\"", file.display())).spawn();
    }
    #[cfg(not(windows))]
    opened(if cfg!(target_os = "macos") {
        Command::new("open").arg("-R").arg(file).spawn()
    } else {
        // Linux file managers have no one way to select a file, so open the folder it is in.
        opener().arg(file.parent().unwrap_or(file)).spawn()
    });
}

/// This computer's memory in MB, or 0 if the system won't say.
pub fn memory_mb() -> u64 {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        // SAFETY: a zeroed MEMORYSTATUSEX with its length set is what GlobalMemoryStatusEx expects to fill.
        let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if unsafe { GlobalMemoryStatusEx(&mut status) } != 0 {
            return status.ullTotalPhys / (1024 * 1024);
        }
        0
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("sysctl")
            .args(["-n", "hw.memsize"])
            .output()
            .ok()
            .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u64>().ok())
            .map_or(0, |bytes| bytes / (1024 * 1024))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        // /proc/meminfo: "MemTotal:       16318412 kB"
        std::fs::read_to_string("/proc/meminfo")
            .ok()
            .and_then(|m| m.lines().find_map(|l| l.strip_prefix("MemTotal:").and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<u64>().ok())))
            .map_or(0, |kb| kb / 1024)
    }
}

/// Into the Recycle Bin (Windows) or the Trash (macOS and Linux) rather than gone for good: an instance holds the
/// player's worlds.
#[cfg(windows)]
pub fn to_bin(path: &Path) -> Result<(), String> {
    let first = bin_once(path);
    if first.is_ok() || !too_long(path) {
        return first;
    }
    // The bin can't take paths over 260 letters: under a shorter name they usually fit.
    let Some(parent) = path.parent() else { return first };
    let short = (0..100).map(|n| parent.join(format!("~{n}"))).find(|p| !p.exists());
    let Some(short) = short.filter(|p| std::fs::rename(path, p).is_ok()) else { return first };
    bin_once(&short).inspect_err(|_| {
        let _ = std::fs::rename(&short, path);
    })
}

#[cfg(windows)]
fn too_long(path: &Path) -> bool {
    path.as_os_str().len() > 250 || std::fs::read_dir(path).into_iter().flatten().flatten().any(|d| match d.file_type() {
        Ok(t) if t.is_dir() => too_long(&d.path()),
        _ => d.path().as_os_str().len() > 250,
    })
}

/// The major version of a Java, from the file that comes with it: 8, 17, 21.
pub fn java_version(java: &Path) -> Option<u64> {
    let text = std::fs::read_to_string(java.parent()?.parent()?.join("release")).ok()?;
    let v = text.lines().find_map(|l| l.strip_prefix("JAVA_VERSION="))?.trim().trim_matches('"').to_string();
    v.strip_prefix("1.").unwrap_or(&v).split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()
}

/// Java reads its start arguments in Windows' own code page, so a folder with other letters in its name can't be found.
/// Windows keeps a second, plain name for such folders; that one is used where the real one can't be written.
pub fn plain_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let text = path.to_string_lossy();
        if !text.is_ascii() && system_text(&text) == text.as_bytes() {
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
            let mut out = vec![0u16; 1024];
            // SAFETY: the name ends in a zero and the length is the buffer's.
            let n = unsafe { windows_sys::Win32::Storage::FileSystem::GetShortPathNameW(wide.as_ptr(), out.as_mut_ptr(), out.len() as u32) } as usize;
            if n > 0 && n < out.len() {
                return std::ffi::OsString::from_wide(&out[..n]).into();
            }
        }
    }
    path
}

#[cfg(windows)]
fn bin_once(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW,
    };
    let mut from: Vec<u16> = path.as_os_str().encode_wide().collect();
    from.extend([0, 0]);
    // SAFETY: an all-zero SHFILEOPSTRUCTW is valid; `from` is double-null terminated and outlives the call.
    let code = unsafe {
        let mut op: SHFILEOPSTRUCTW = std::mem::zeroed();
        op.wFunc = FO_DELETE as _;
        op.pFrom = from.as_ptr();
        // Too big for the bin (or a drive without one): Windows asks before anything is gone for good.
        op.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOF_WANTNUKEWARNING) as _;
        let code = SHFileOperationW(&mut op);
        if op.fAnyOperationsAborted != 0 { -1 } else { code }
    };
    if code == 0 {
        Ok(())
    } else if code == -1 {
        Err("It wasn't deleted: it doesn't fit in the Recycle Bin, so it would have been gone for good.".into())
    } else {
        Err(format!("Windows couldn't move it to the Recycle Bin (code {code})."))
    }
}

#[cfg(not(windows))]
pub fn to_bin(path: &Path) -> Result<(), String> {
    #[allow(unused_mut)]
    let mut bin = trash::TrashContext::default();
    // Straight through the system, not by asking Finder, which would make macOS ask the player for permission first.
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        bin.set_delete_method(DeleteMethod::NsFileManager);
    }
    bin.delete(path).map_err(|err| format!("Couldn't move it to the Trash ({err})."))
}

/// Which process this number is right now, or None when there's none: numbers are used again, so the time it started
/// says whether it's still the same one.
#[cfg(windows)]
pub fn process_mark(pid: u32) -> Option<String> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE};
    // SAFETY: the handle is checked before use and closed after; the times are plain numbers Windows fills in.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid);
        if process.is_null() {
            return None;
        }
        let mut t: [FILETIME; 4] = std::mem::zeroed();
        let [made, gone, kernel, user] = &mut t;
        let ok = GetProcessTimes(process, made, gone, kernel, user) != 0;
        // One that ended stays known for as long as anything holds on to it; waiting on it returns at once.
        let open = WaitForSingleObject(process, 0) != 0;
        CloseHandle(process);
        (ok && open).then(|| format!("{}.{}", t[0].dwHighDateTime, t[0].dwLowDateTime))
    }
}

#[cfg(not(windows))]
pub fn process_mark(pid: u32) -> Option<String> {
    let out = Command::new("ps").env("LC_ALL", "C").args(["-o", "lstart=", "-p", &pid.to_string()]).output().ok()?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string()).filter(|s| !s.is_empty())
}

/// Waits (when called) until a process that isn't the launcher's own ends, and gives its exit code where the system says.
#[cfg(windows)]
pub fn process_end(pid: u32, _mark: &str) -> Option<Box<dyn FnOnce() -> Option<i32> + Send>> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE};
    // SAFETY: the handle is checked here, used only in the closure below, and closed there.
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid) };
    if process.is_null() {
        return None;
    }
    let process = process as usize;
    Some(Box::new(move || unsafe {
        let process = process as windows_sys::Win32::Foundation::HANDLE;
        WaitForSingleObject(process, INFINITE);
        let mut code = 0u32;
        let ok = GetExitCodeProcess(process, &mut code) != 0;
        CloseHandle(process);
        ok.then_some(code as i32)
    }))
}

#[cfg(not(windows))]
pub fn process_end(pid: u32, mark: &str) -> Option<Box<dyn FnOnce() -> Option<i32> + Send>> {
    let mark = mark.to_string();
    Some(Box::new(move || {
        while process_mark(pid).as_deref() == Some(mark.as_str()) {
            std::thread::sleep(std::time::Duration::from_secs(2));
        }
        None
    }))
}

/// Ends a game process and whatever it started.
pub fn kill(pid: u32) -> bool {
    // Windows ends what it started along with it; elsewhere those are looked up first.
    #[cfg(not(windows))]
    if let Ok(out) = Command::new("pgrep").args(["-P", &pid.to_string()]).output() {
        for child in String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse::<u32>().ok()) {
            kill(child);
        }
    }
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T", "/F"]);
        c
    } else {
        let mut c = Command::new("kill");
        c.args(["-KILL", &pid.to_string()]);
        c
    };
    crate::mc::no_window(&mut cmd);
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

/// The local time of day as (hours, minutes, seconds).
pub fn local_time() -> (u32, u32, u32) {
    #[cfg(windows)]
    {
        // SAFETY: GetLocalTime only writes the SYSTEMTIME it is given.
        let t = unsafe {
            let mut t: windows_sys::Win32::Foundation::SYSTEMTIME = std::mem::zeroed();
            windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut t);
            t
        };
        (t.wHour as u32, t.wMinute as u32, t.wSecond as u32)
    }
    #[cfg(unix)]
    {
        // SAFETY: localtime_r only writes the tm it is given; time(NULL) just returns the time.
        let t = unsafe {
            let now = libc::time(std::ptr::null_mut());
            let mut t: libc::tm = std::mem::zeroed();
            libc::localtime_r(&now, &mut t);
            t
        };
        (t.tm_hour as u32, t.tm_min as u32, t.tm_sec as u32)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        ((s / 3600 % 24) as u32, (s / 60 % 60) as u32, (s % 60) as u32)
    }
}

/// The taskbar draws a window's big icon, but Tauri only sets the small one, so a pinned launcher could show a
/// blank square. Give the window the exe's own icon (all its sizes are in the .ico) at the size this screen uses.
#[cfg(windows)]
pub fn taskbar_icon(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, LoadImageW, SendMessageW, ICON_BIG, IMAGE_ICON, LR_DEFAULTCOLOR, SM_CXICON, SM_CYICON, WM_SETICON,
    };
    let Ok(hwnd) = window.hwnd() else { return };
    unsafe {
        let module = GetModuleHandleW(std::ptr::null());
        // 32512 is the id tauri-build gives the app icon inside the exe (WINDOWS_APP_ICON_RESOURCE_ID).
        let icon = LoadImageW(module, 32512usize as *const u16, IMAGE_ICON, GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON), LR_DEFAULTCOLOR);
        if !icon.is_null() {
            SendMessageW(hwnd.0 as _, WM_SETICON, ICON_BIG as usize, icon as isize);
        }
    }
}

#[cfg(not(windows))]
pub fn taskbar_icon(_window: &tauri::WebviewWindow) {}

#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn accents_in_the_system_code_page() {
        assert_eq!(super::system_text("plain"), b"plain");
        // Only checked where the code page is the Western one.
        if unsafe { windows_sys::Win32::Globalization::GetACP() } == 1252 {
            assert_eq!(super::system_text("Zo\u{eb}"), b"Zo\xeb");
        }
        // Not in that code page: left as UTF-8 instead of turned into question marks.
        assert_eq!(super::system_text("\u{65e5}\u{672c}"), "\u{65e5}\u{672c}".as_bytes());
    }
}
