// The Anti Horizon Installer: one small window that gets the newest launcher, installs it and turns into it.
#![cfg_attr(windows, windows_subsystem = "windows")]
mod draw;
mod fetch;
mod install;
mod system;

use draw::{Button, Rect, View};
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::{ElementState, MouseButton, StartCause, TouchPhase, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, ModifiersState, NamedKey};
use winit::window::{CursorIcon, Icon, Theme, Window, WindowId};

const SITE: &str = "https://anti-horizon.com/";
/// The size the launcher opens with.
const LAUNCHER: (f32, f32) = (1200.0, 760.0);
const FRAME: Duration = Duration::from_millis(15);
const ZOOM: f32 = 1.2;
const LEAVE: f32 = 1.4;
/// The grown window fades away over the launcher.
const FADE: f32 = 0.35;
/// How long the grown window waits for the launcher's own before it closes anyway.
const PATIENCE: f32 = 12.0;

pub enum Phase {
    Looking,
    Downloading { here: u64, total: u64 },
    Installing {},
    Done { app: PathBuf },
    Failed(String),
}

#[derive(Clone, Copy, PartialEq)]
pub enum Scene {
    Logo,
    /// Flying into the logo's ring.
    Zoom,
    Loading,
    /// Flying through the dots while the window grows into the launcher.
    Leaving,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Act {
    Install,
    Continue,
    Retry,
    Website,
    Minimise,
    Close,
}

struct App {
    proxy: EventLoopProxy<Phase>,
    cancel: Arc<AtomicBool>,
    window: Option<Rc<Window>>,
    surface: Option<softbuffer::Surface<Rc<Window>, Rc<Window>>>,
    phase: Phase,
    scene: Scene,
    since: Instant,
    last: Instant,
    turn: f32,
    bar: f32,
    slide: f32,
    settled: f32,
    /// Started by the launcher for an update: nobody has to press anything.
    update: bool,
    /// The system asks for less movement: no flights, and the ring turns slowly.
    calm: bool,
    opened: Option<std::process::Child>,
    growth: Option<system::Growth>,
    /// How far the window has faded, from 0 to 1.
    faded: f32,
    seen: Option<Instant>,
    /// Where the mouse or finger was last.
    point: (f32, f32),
    hover: Option<Act>,
    pressed: Option<Act>,
    focus: Option<Act>,
    mods: ModifiersState,
}

impl App {
    fn start(&mut self) {
        self.cancel = Arc::new(AtomicBool::new(false));
        let (proxy, cancel) = (self.proxy.clone(), self.cancel.clone());
        std::thread::spawn(move || {
            let shown = std::cell::Cell::new(u64::MAX);
            let found = fetch::newest(&cancel, |here, total| {
                // Only when the picture would change.
                let step = if total > 0 { here * 200 / total } else { here >> 18 };
                if shown.replace(step) != step {
                    let _ = proxy.send_event(Phase::Downloading { here, total });
                }
            });
            let end = found.and_then(|bytes| {
                let _ = proxy.send_event(Phase::Installing {});
                install::install(&bytes)
            });
            let _ = match end {
                Ok(app) => proxy.send_event(Phase::Done { app }),
                Err(fetch::Stop::Failed(text)) => proxy.send_event(Phase::Failed(text)),
                Err(fetch::Stop::Cancelled) => Ok(()),
            };
        });
    }

    fn buttons(&self) -> Vec<Button> {
        draw::buttons(self.scene, &self.phase)
    }

    fn go(&mut self, scene: Scene) {
        self.scene = scene;
        self.since = Instant::now();
        self.last = self.since;
        self.tidy();
    }

    fn act(&mut self, act: Act, el: &ActiveEventLoop) {
        match act {
            Act::Install => {
                self.go(if self.calm { Scene::Loading } else { Scene::Zoom });
                self.start();
            }
            Act::Retry => {
                self.bar = 0.0;
                self.set(Phase::Looking);
                self.start();
            }
            Act::Continue => self.go_on(),
            Act::Website => website(),
            Act::Minimise => {
                if let Some(w) = &self.window {
                    w.set_minimized(true);
                }
            }
            Act::Close => self.leave(el),
        }
    }

    /// The launcher takes a moment to open, so it starts first and the window grows meanwhile.
    fn go_on(&mut self) {
        let Phase::Done { app } = &self.phase else { return };
        match install::open(app) {
            Ok(child) => {
                if let Some(c) = &child {
                    system::let_forward(c.id());
                }
                self.opened = child;
                self.go(Scene::Leaving);
                self.growth = self.window.as_ref().and_then(|w| system::Growth::begin(w, LAUNCHER));
                self.since = Instant::now();
                self.paint();
            }
            Err(fetch::Stop::Failed(text)) => self.set(Phase::Failed(text)),
            Err(fetch::Stop::Cancelled) => {}
        }
    }

    fn under(&self) -> Option<Act> {
        self.buttons().iter().find(|b| b.at.holds(self.point.0, self.point.1)).map(|b| b.act)
    }

    fn move_to(&mut self, x: f64, y: f64) {
        let Some(w) = &self.window else { return };
        let k = w.scale_factor();
        self.point = ((x / k) as f32, (y / k) as f32);
        let over = self.under();
        if over != self.hover {
            self.hover = over;
            w.set_cursor(if over.is_some() { CursorIcon::Pointer } else { CursorIcon::Default });
            w.request_redraw();
        }
    }

    fn press(&mut self) {
        self.hover = self.under();
        self.pressed = self.hover;
        self.focus = None;
        // There is no title bar, so the window moves by any empty place in it.
        if self.pressed.is_none() && self.scene != Scene::Leaving {
            if let Some(w) = &self.window {
                let _ = w.drag_window();
            }
        }
        self.redraw();
    }

    fn release(&mut self, el: &ActiveEventLoop) {
        if let Some(act) = self.pressed.take().filter(|a| Some(*a) == self.under()) {
            self.act(act, el);
        }
        self.redraw();
    }

    /// Closing stops the download. While the launcher is being put in place the window stays until that is over.
    fn leave(&mut self, el: &ActiveEventLoop) {
        if !matches!(self.phase, Phase::Installing { .. }) {
            self.cancel.store(true, Ordering::Relaxed);
            el.exit();
        }
    }

    fn set(&mut self, phase: Phase) {
        self.phase = phase;
        self.tidy();
    }

    /// After a change: nothing stays marked that isn't there any more, and the name says what is happening.
    fn tidy(&mut self) {
        let acts: Vec<Act> = self.buttons().iter().map(|b| b.act).collect();
        self.hover = self.under();
        for a in [&mut self.pressed, &mut self.focus] {
            if a.is_some_and(|a| !acts.contains(&a)) {
                *a = None;
            }
        }
        if let Some(w) = &self.window {
            w.set_title(&draw::title(self.scene, &self.phase));
            w.set_cursor(if self.hover.is_some() { CursorIcon::Pointer } else { CursorIcon::Default });
            w.request_redraw();
        }
    }

    fn over(&self) -> bool {
        matches!(self.phase, Phase::Done { .. } | Phase::Failed(_))
    }

    fn along(&self) -> f32 {
        let gone = self.since.elapsed().as_secs_f32();
        match self.scene {
            Scene::Zoom => (gone / ZOOM).min(1.0),
            Scene::Leaving if self.calm => 1.0,
            Scene::Leaving => (gone / LEAVE).min(1.0),
            _ => 0.0,
        }
    }

    /// Moves everything on by the time that has passed. False: nothing moves, so nothing has to be drawn again.
    fn step(&mut self, el: &ActiveEventLoop) -> bool {
        let now = Instant::now();
        let dt = (now - self.last).as_secs_f32().min(0.1);
        self.last = now;
        let moving = match self.scene {
            Scene::Logo => return false,
            Scene::Leaving => true,
            _ => !(self.over() && self.settled >= 1.0),
        };
        if self.over() {
            self.settled = (self.settled + dt / 0.4).min(1.0);
        } else {
            self.settled = 0.0;
        }
        // The ring slows to a stop with its colour.
        self.turn = (self.turn + dt * (1.0 - self.settled) * if self.calm { 0.2 } else { 0.65 }).fract();
        self.slide = (self.slide + dt * if self.calm { 0.3 } else { 0.8 }).fract();
        if let Phase::Downloading { here, total } = self.phase {
            if total > 0 {
                self.bar += (here as f32 / total as f32 - self.bar) * (dt * 12.0).min(1.0);
            }
        }
        match self.scene {
            Scene::Zoom if self.along() >= 1.0 => self.go(Scene::Loading),
            Scene::Loading if self.update && self.settled >= 1.0 && matches!(self.phase, Phase::Done { .. }) => {
                self.update = false;
                self.go_on();
            }
            Scene::Leaving => {
                let gone = self.since.elapsed().as_secs_f32();
                if self.along() >= 1.0 && self.seen.is_none() && self.there(gone) {
                    self.seen = Some(now);
                }
                // A moment more, so the launcher has drawn itself before this window fades.
                if self.seen.is_some_and(|t| t.elapsed() > Duration::from_millis(300)) || gone > PATIENCE {
                    // In small steps, so it stays a fade even when the starting launcher keeps the computer busy.
                    self.faded += dt.min(0.034) / FADE;
                    #[cfg(windows)]
                    if let Some(g) = &self.growth {
                        g.fade(1.0 - self.faded);
                    }
                    if self.faded >= 1.0 {
                        el.exit();
                    }
                    return false;
                }
            }
            _ => {}
        }
        moving
    }

    /// The launcher's window is up, or it handed over to one that was already open and ended.
    fn there(&mut self, gone: f32) -> bool {
        match &mut self.opened {
            #[cfg(windows)]
            Some(c) => matches!(c.try_wait(), Ok(Some(_))) || system::launcher(c.id()).is_some(),
            _ => gone > 2.5,
        }
    }

    fn paint(&mut self) {
        let along = self.along();
        let (Some(window), Some(surface)) = (&self.window, &mut self.surface) else { return };
        let mut middle = None;
        if let Some(g) = &mut self.growth {
            let t = draw::glide(along);
            #[cfg(windows)]
            {
                if let Some(at) = self.opened.as_ref().and_then(|c| system::launcher(c.id())) {
                    g.aim(at);
                }
                middle = Some(g.middle(t));
            }
            #[cfg(not(windows))]
            g.resize(window, t);
        }
        let size = window.inner_size();
        let (Some(w), Some(h)) = (NonZeroU32::new(size.width), NonZeroU32::new(size.height)) else { return };
        let view = View {
            phase: &self.phase,
            scene: self.scene,
            along,
            turn: self.turn,
            bar: self.bar,
            slide: self.slide,
            settled: draw::ease(self.settled),
            hover: self.hover,
            pressed: self.pressed,
            focus: self.focus,
            middle,
        };
        let Some(picture) = draw::picture(size.width, size.height, window.scale_factor() as f32, &view) else { return };
        if surface.resize(w, h).is_err() {
            return;
        }
        let Ok(mut buffer) = surface.buffer_mut() else { return };
        for (to, p) in buffer.iter_mut().zip(picture.pixels()) {
            *to = (p.red() as u32) << 16 | (p.green() as u32) << 8 | p.blue() as u32;
        }
        window.pre_present_notify();
        let _ = buffer.present();
        #[cfg(windows)]
        if let Some(g) = &self.growth {
            g.show(draw::glide(along));
        }
    }

    fn redraw(&self) {
        if let Some(w) = &self.window {
            w.request_redraw();
        }
    }
}

impl ApplicationHandler<Phase> for App {
    fn resumed(&mut self, el: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        let icon = draw::icon().and_then(|p| Icon::from_rgba(p.pixels().iter().flat_map(|p| {
            let c = p.demultiply();
            [c.red(), c.green(), c.blue(), c.alpha()]
        }).collect(), p.width(), p.height()).ok());
        let mut attrs = Window::default_attributes()
            .with_title(draw::title(self.scene, &self.phase))
            .with_inner_size(LogicalSize::new(draw::WIDTH, draw::HEIGHT))
            .with_resizable(false)
            .with_decorations(false)
            .with_theme(Some(Theme::Dark))
            .with_window_icon(icon);
        if let Some(m) = el.primary_monitor().or_else(|| el.available_monitors().next()) {
            let (s, at, k) = (m.size(), m.position(), m.scale_factor());
            let (w, h) = ((draw::WIDTH as f64 * k) as i32, (draw::HEIGHT as f64 * k) as i32);
            attrs = attrs.with_position(winit::dpi::PhysicalPosition::new(at.x + (s.width as i32 - w) / 2, at.y + (s.height as i32 - h) / 2));
        }
        let Ok(window) = el.create_window(attrs).map(Rc::new) else { return el.exit() };
        self.surface = softbuffer::Context::new(window.clone()).and_then(|c| softbuffer::Surface::new(&c, window.clone())).ok();
        window.request_redraw();
        self.window = Some(window);
        if self.update {
            self.go(Scene::Loading);
            self.start();
        }
    }

    fn user_event(&mut self, _: &ActiveEventLoop, phase: Phase) {
        self.set(phase);
    }

    fn new_events(&mut self, el: &ActiveEventLoop, cause: StartCause) {
        if matches!(cause, StartCause::ResumeTimeReached { .. } | StartCause::Poll) && self.step(el) {
            self.redraw();
        }
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        let still = self.scene == Scene::Logo || (self.scene == Scene::Loading && self.over() && self.settled >= 1.0 && !self.update);
        if still {
            self.last = Instant::now();
            el.set_control_flow(ControlFlow::Wait);
        } else if cfg!(windows) && matches!(self.scene, Scene::Zoom | Scene::Leaving) {
            // The big movements go at the screen's own pace.
            system::wait_for_screen();
            el.set_control_flow(ControlFlow::Poll);
        } else if !matches!(el.control_flow(), ControlFlow::WaitUntil(t) if t > Instant::now()) {
            el.set_control_flow(ControlFlow::WaitUntil(Instant::now() + FRAME));
        }
    }

    fn window_event(&mut self, el: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        match event {
            WindowEvent::CloseRequested => self.leave(el),
            WindowEvent::RedrawRequested => self.paint(),
            WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => self.redraw(),
            WindowEvent::ModifiersChanged(m) => self.mods = m.state(),
            WindowEvent::CursorMoved { position, .. } => {
                self.move_to(position.x, position.y);
            }
            WindowEvent::CursorLeft { .. } => {
                self.point = (-1.0, -1.0);
                self.hover = None;
                self.redraw();
            }
            WindowEvent::MouseInput { state, button: MouseButton::Left, .. } => {
                if state == ElementState::Pressed { self.press() } else { self.release(el) }
            }
            WindowEvent::Touch(t) => {
                self.move_to(t.location.x, t.location.y);
                match t.phase {
                    TouchPhase::Started => self.press(),
                    TouchPhase::Ended => {
                        self.release(el);
                        self.hover = None;
                    }
                    TouchPhase::Cancelled => {
                        self.pressed = None;
                        self.hover = None;
                        self.redraw();
                    }
                    TouchPhase::Moved => {}
                }
            }
            WindowEvent::KeyboardInput { event, .. } if event.state == ElementState::Pressed && !event.repeat => {
                let buttons = self.buttons();
                match event.logical_key {
                    Key::Named(NamedKey::Tab) if !buttons.is_empty() => {
                        let now = self.focus.and_then(|f| buttons.iter().position(|b| b.act == f));
                        let n = buttons.len();
                        let next = match (now, self.mods.shift_key()) {
                            (None, false) => 0,
                            (None, true) => n - 1,
                            (Some(i), false) => (i + 1) % n,
                            (Some(i), true) => (i + n - 1) % n,
                        };
                        self.focus = Some(buttons[next].act);
                        self.redraw();
                    }
                    Key::Named(NamedKey::Enter | NamedKey::Space) => {
                        let main = buttons.iter().find(|b| b.main).map(|b| b.act);
                        if let Some(act) = self.focus.or(main) {
                            self.act(act, el);
                        }
                    }
                    Key::Named(NamedKey::Escape) => self.leave(el),
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

fn website() {
    #[cfg(windows)]
    let open = "explorer.exe";
    #[cfg(target_os = "macos")]
    let open = "/usr/bin/open";
    #[cfg(not(any(windows, target_os = "macos")))]
    let open = "xdg-open";
    let _ = std::process::Command::new(open).arg(SITE).spawn();
}

fn main() {
    let Ok(events) = EventLoop::<Phase>::with_user_event().build() else { return };
    let mut app = App {
        proxy: events.create_proxy(),
        cancel: Arc::new(AtomicBool::new(false)),
        window: None,
        surface: None,
        phase: Phase::Looking,
        scene: Scene::Logo,
        since: Instant::now(),
        last: Instant::now(),
        turn: 0.0,
        bar: 0.0,
        slide: 0.0,
        settled: 0.0,
        update: std::env::args().any(|a| a == "--update"),
        calm: system::calm(),
        opened: None,
        growth: None,
        faded: 0.0,
        seen: None,
        point: (-1.0, -1.0),
        hover: None,
        pressed: None,
        focus: None,
        mods: ModifiersState::empty(),
    };
    let _ = events.run_app(&mut app);
}

impl Rect {
    pub fn holds(&self, x: f32, y: f32) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
}
