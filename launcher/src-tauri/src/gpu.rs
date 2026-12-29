// Laptops with two graphics chips often start Java on the slow built-in one. Windows has its own per-app choice
// (Settings > System > Display > Graphics); the launcher sets that choice for the Java it starts, so Minecraft runs on
// the fast chip. Nothing else on the computer changes, and switching it off takes the launcher's entries back out.
use serde::Serialize;

#[derive(Serialize, Default)]
pub struct Gpus {
    /// The fast chip and the power-saving one, when this computer has both (otherwise empty).
    fast: String,
    saving: String,
}

#[cfg(windows)]
mod win {
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory6, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_GPU_PREFERENCE, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
        DXGI_GPU_PREFERENCE_MINIMUM_POWER,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegGetValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
        RRF_RT_REG_SZ,
    };

    /// The chip Windows picks first for a preference: its name and its id.
    fn first(f: &IDXGIFactory6, pref: DXGI_GPU_PREFERENCE) -> Option<(String, i64)> {
        let a: IDXGIAdapter1 = unsafe { f.EnumAdapterByGpuPreference(0, pref) }.ok()?;
        let d = unsafe { a.GetDesc1() }.ok()?;
        if d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
            return None;
        }
        let name = String::from_utf16_lossy(&d.Description).trim_end_matches('\0').trim().to_string();
        Some((name, (d.AdapterLuid.HighPart as i64) << 32 | d.AdapterLuid.LowPart as i64))
    }

    /// The fast and the power-saving chip, when they're two different ones.
    pub fn pair() -> Option<(String, String)> {
        let f: IDXGIFactory6 = unsafe { CreateDXGIFactory1() }.ok()?;
        let (fast, a) = first(&f, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE)?;
        let (saving, b) = first(&f, DXGI_GPU_PREFERENCE_MINIMUM_POWER)?;
        (a != b).then_some((fast, saving))
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    const KEY: &str = r"Software\Microsoft\DirectX\UserGpuPreferences";
    const FAST: &str = "GpuPreference=2;";

    pub fn get(exe: &str) -> Option<String> {
        let (key, name) = (wide(KEY), wide(exe));
        let mut buf = [0u16; 128];
        let mut size = (buf.len() * 2) as u32;
        let ok = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size) };
        (ok == 0).then(|| String::from_utf16_lossy(&buf[..(size as usize / 2).saturating_sub(1)]))
    }

    /// Whether a chip was picked: "let Windows decide" (0) and entries about something else don't count.
    pub fn picked(v: &str) -> bool {
        v.contains("GpuPreference=1") || v.contains("GpuPreference=2")
    }

    pub fn set_fast(exe: &str) -> bool {
        let rest = get(exe).unwrap_or_default().replace("GpuPreference=0;", "");
        let (key, name, data) = (wide(KEY), wide(exe), wide(&format!("{rest}{FAST}")));
        let mut h: HKEY = std::ptr::null_mut();
        unsafe {
            let made = RegCreateKeyExW(HKEY_CURRENT_USER, key.as_ptr(), 0, std::ptr::null(), REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, std::ptr::null(), &mut h, std::ptr::null_mut());
            if made != 0 {
                return false;
            }
            let ok = RegSetValueExW(h, name.as_ptr(), 0, REG_SZ, data.as_ptr().cast(), (data.len() * 2) as u32) == 0;
            RegCloseKey(h);
            ok
        }
    }

    pub fn clear(exe: &str) {
        // Only the launcher's own entry: one the player set themselves to something else stays.
        if get(exe).as_deref() == Some(FAST) {
            let (key, name) = (wide(KEY), wide(exe));
            unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) };
        }
    }
}

/// The two chips, for Settings (the switch only shows on a computer that has both).
#[tauri::command(async)]
pub fn gpus() -> Gpus {
    #[cfg(windows)]
    if let Some((fast, saving)) = win::pair() {
        return Gpus { fast, saving };
    }
    Gpus::default()
}

fn ledger() -> std::path::PathBuf {
    crate::store::root().join("gpu-preferences.json")
}

/// Before Java starts: with the switch on (and two chips here), Windows is told to run this Java on the fast one.
/// With it off, the entries the launcher made earlier are taken back out.
pub fn prefer(java: &std::path::Path, on: bool) {
    #[cfg(windows)]
    {
        let exe = java.to_string_lossy().into_owned();
        let mut made: Vec<String> = crate::store::read_json(&ledger()).unwrap_or_default();
        if on {
            if win::pair().is_some() && !win::get(&exe).is_some_and(|v| win::picked(&v)) && win::set_fast(&exe) && !made.contains(&exe) {
                made.push(exe);
                let _ = crate::store::write_json(&ledger(), &made);
            }
        } else if !made.is_empty() {
            for m in &made {
                win::clear(m);
            }
            let _ = std::fs::remove_file(ledger());
        }
    }
    #[cfg(not(windows))]
    let _ = (java, on);
}
