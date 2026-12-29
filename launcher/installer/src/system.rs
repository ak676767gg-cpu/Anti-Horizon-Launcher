// What each system does its own way: growing the window, noticing the launcher's window, and asking about movement.
use winit::window::Window;

type Area = (f32, f32, f32, f32);

/// The window on its way to becoming the launcher. Really resizing it for every picture stutters, so it gets all the room
/// it will need at once, shows only the part it has grown to, and stays on top while the launcher opens underneath.
#[cfg(windows)]
pub struct Growth {
    hwnd: windows_sys::Win32::Foundation::HWND,
    room: Area,
    from: Area,
    to: Area,
    shown: std::cell::Cell<Area>,
}

#[cfg(windows)]
impl Growth {
    /// `to` is the launcher's size. Areas are left, top, right and bottom on the screen.
    pub fn begin(window: &Window, to: (f32, f32)) -> Option<Growth> {
        use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
        use windows_sys::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_HIGHEST};
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
        let Ok(RawWindowHandle::Win32(handle)) = window.window_handle().map(|h| h.as_raw()) else { return None };
        let hwnd = handle.hwnd.get() as windows_sys::Win32::Foundation::HWND;
        let k = window.scale_factor() as f32;
        let (at, size) = (window.outer_position().ok()?, window.outer_size());
        let from = (at.x as f32, at.y as f32, at.x as f32 + size.width as f32, at.y as f32 + size.height as f32);
        let mut screen = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if unsafe { GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut screen) } == 0 {
            return None;
        }
        // The launcher opens in the middle of what the taskbar leaves free.
        let work = screen.rcWork;
        let (x, y) = ((work.left + work.right) as f32 / 2.0, (work.top + work.bottom) as f32 / 2.0);
        let (w, h) = ((to.0 * k).min((work.right - work.left) as f32) / 2.0, (to.1 * k).min((work.bottom - work.top) as f32) / 2.0);
        let to = (x - w, y - h, x + w, y + h);
        // A little spare, for when the launcher turns out to be a few pixels off.
        let spare = 32.0 * k;
        let room = ((from.0.min(to.0) - spare).floor(), (from.1.min(to.1) - spare).floor(), (from.2.max(to.2) + spare).ceil(), (from.3.max(to.3) + spare).ceil());
        let growth = Growth { hwnd, room, from, to, shown: Default::default() };
        unsafe {
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, GetWindowLongPtrW(hwnd, GWL_EXSTYLE) | WS_EX_LAYERED as isize);
            SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA);
            wait_for_screen();
            growth.show(0.0);
            SetWindowPos(hwnd, HWND_TOPMOST, room.0 as i32, room.1 as i32, (room.2 - room.0) as i32, (room.3 - room.1) as i32, SWP_NOACTIVATE | SWP_NOCOPYBITS);
        }
        Some(growth)
    }

    fn now(&self, t: f32) -> Area {
        let m = |a: f32, b: f32| (a + (b - a) * t).round();
        (m(self.from.0, self.to.0), m(self.from.1, self.to.1), m(self.from.2, self.to.2), m(self.from.3, self.to.3))
    }

    /// Shows as much of the window as it has grown to.
    pub fn show(&self, t: f32) {
        use windows_sys::Win32::Graphics::Gdi::{CreateRectRgn, SetWindowRgn};
        let n = self.now(t);
        if self.shown.replace(n) == n {
            return;
        }
        let (x, y) = (self.room.0, self.room.1);
        unsafe { SetWindowRgn(self.hwnd, CreateRectRgn((n.0 - x) as i32, (n.1 - y) as i32, (n.2 - x) as i32, (n.3 - y) as i32), 0) };
    }

    /// Where the middle of the shown part is inside the whole window.
    pub fn middle(&self, t: f32) -> (f32, f32) {
        let m = |a: f32, b: f32| a + (b - a) * t;
        let f = |a: f32, b: f32| (a + b) / 2.0;
        (m(f(self.from.0, self.from.2), f(self.to.0, self.to.2)) - self.room.0, m(f(self.from.1, self.from.3), f(self.to.1, self.to.3)) - self.room.1)
    }

    /// Ends exactly on the launcher's window, moving there gently.
    pub fn aim(&mut self, launcher: Area) {
        let (r, t) = (self.room, self.to);
        let inside = launcher.0 >= r.0 && launcher.1 >= r.1 && launcher.2 <= r.2 && launcher.3 <= r.3;
        // A launcher of quite another size is left alone; this window just fades.
        let alike = ((launcher.2 - launcher.0) - (t.2 - t.0)).abs() < 64.0 && ((launcher.3 - launcher.1) - (t.3 - t.1)).abs() < 64.0;
        if !inside || !alike {
            return;
        }
        let near = |a: f32, b: f32| if (b - a).abs() < 0.6 { b } else { a + (b - a) * 0.08 };
        self.to = (near(self.to.0, launcher.0), near(self.to.1, launcher.1), near(self.to.2, launcher.2), near(self.to.3, launcher.3));
    }

    pub fn fade(&self, left: f32) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetLayeredWindowAttributes, LWA_ALPHA};
        unsafe { SetLayeredWindowAttributes(self.hwnd, 0, (left.clamp(0.0, 1.0) * 255.0) as u8, LWA_ALPHA) };
    }
}

/// Elsewhere the window itself is resized.
#[cfg(not(windows))]
pub struct Growth {
    from: (f32, f32),
    to: (f32, f32),
}

#[cfg(not(windows))]
impl Growth {
    pub fn begin(window: &Window, to: (f32, f32)) -> Option<Growth> {
        let k = window.scale_factor() as f32;
        let screen = window.current_monitor().map(|m| (m.size().width as f32, m.size().height as f32)).unwrap_or((f32::MAX, f32::MAX));
        let size = window.inner_size();
        Some(Growth { from: (size.width as f32, size.height as f32), to: ((to.0 * k).min(screen.0), (to.1 * k).min(screen.1)) })
    }

    pub fn resize(&self, window: &Window, t: f32) {
        let (w, h) = ((self.from.0 + (self.to.0 - self.from.0) * t).round(), (self.from.1 + (self.to.1 - self.from.1) * t).round());
        let now = window.inner_size();
        if (now.width as f32, now.height as f32) == (w, h) {
            return;
        }
        if let Ok(at) = window.outer_position() {
            window.set_outer_position(winit::dpi::PhysicalPosition::new(at.x + (now.width as i32 - w as i32) / 2, at.y + (now.height as i32 - h as i32) / 2));
        }
        let _ = window.request_inner_size(winit::dpi::PhysicalSize::new(w as u32, h as u32));
    }
}

/// Returns when the screen has shown its next picture, so every step of a movement is seen once.
pub fn wait_for_screen() {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::Graphics::Dwm::DwmFlush();
    }
}

/// Lets the launcher come to the front; Windows only allows it from the program the person is using.
pub fn let_forward(id: u32) {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(id);
    }
    #[cfg(not(windows))]
    let _ = id;
}

/// Where the launcher's window is, once it is on the screen.
#[cfg(windows)]
pub fn launcher(id: u32) -> Option<Area> {
    use windows_sys::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsWindowVisible};
    struct Look {
        id: u32,
        found: Option<Area>,
    }
    unsafe extern "system" fn each(window: HWND, look: LPARAM) -> i32 {
        let look = &mut *(look as *mut Look);
        let (mut owner, mut r) = (0, RECT::default());
        GetWindowThreadProcessId(window, &mut owner);
        // Without the unseen border Windows adds. Its helper windows are tiny; the real one isn't.
        if owner == look.id && IsWindowVisible(window) != 0 && DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS as u32, &mut r as *mut RECT as _, std::mem::size_of::<RECT>() as u32) == 0 && r.right - r.left > 400 {
            look.found = Some((r.left as f32, r.top as f32, r.right as f32, r.bottom as f32));
        }
        look.found.is_none() as i32
    }
    let mut look = Look { id, found: None };
    unsafe { EnumWindows(Some(each), &mut look as *mut Look as LPARAM) };
    look.found
}

/// Whether the system is set to show fewer animations.
pub fn calm() -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION};
        let mut on = 1i32;
        SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &mut on as *mut i32 as _, 0) != 0 && on == 0
    }
    #[cfg(not(windows))]
    false
}
