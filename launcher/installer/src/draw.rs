// The window's picture: the logo on a black sky, a flight into its ring, then the ring of dots that shows how it goes.
// Drawn like the launcher: square blocks with a darker lower edge, Jost for names and buttons, Inter for the small
// print, gold on what is happening or what to press. The dots turn green when it worked and red when it didn't.
use crate::{Act, Phase, Scene};
use ab_glyph::{Font, FontRef, Glyph, PxScale, ScaleFont};
use tiny_skia::{Color, FillRule, LineCap, Paint, Path, PathBuilder, Pixmap, PremultipliedColorU8, Rect as Area, Stroke, Transform};

pub const WIDTH: f32 = 460.0;
pub const HEIGHT: f32 = 400.0;

type Rgb = (u8, u8, u8);
const VOID: Rgb = (5, 6, 9);
const BONE: Rgb = (245, 246, 248);
const SOFT: Rgb = (184, 188, 198);
const BLOCK: Rgb = (35, 37, 47);
const BLOCK_HI: Rgb = (48, 51, 63);
const BLOCK_LIP: Rgb = (22, 24, 30);
const GOLD: Rgb = (242, 197, 114);
const GOLD_HI: Rgb = (255, 217, 143);
const GOLD_LIP: Rgb = (180, 134, 58);
const INK: Rgb = (23, 18, 10);
const GREEN: Rgb = (94, 214, 146);
const RED: Rgb = (240, 92, 92);

/// The logo is drawn in its own 512 units. The ring's middle and radius there, and where the logo sits in the window.
const RING: (f32, f32, f32) = (226.0, 290.0, 106.0);
const LOGO_SCALE: f32 = 0.42;
const LOGO_AT: (f32, f32) = (WIDTH / 2.0, 152.0);
const LOGO_MIDDLE: (f32, f32) = (270.0, 260.0);

const DOTS: usize = 9;
const DOTS_AT: (f32, f32) = (WIDTH / 2.0, 152.0);
const DOTS_R: f32 = 36.0;
/// The Continue button; the finished bar turns into it.
const NEXT: Rect = Rect { x: 150.0, y: 262.0, w: 160.0, h: 44.0 };
const BAR: Rect = Rect { x: 80.0, y: 270.0, w: 300.0, h: 12.0 };

#[derive(Clone, Copy)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

pub struct Button {
    pub act: Act,
    pub words: &'static str,
    pub main: bool,
    pub at: Rect,
}

pub struct View<'a> {
    pub phase: &'a Phase,
    pub scene: Scene,
    /// How far the scene's own movement is, 0 to 1.
    pub along: f32,
    /// Turns of the ring of dots.
    pub turn: f32,
    /// How much of the bar is filled, and where the moving part is while the setup runs (it doesn't say how far it is).
    pub bar: f32,
    pub slide: f32,
    /// 0 while working, 1 once it has worked or failed.
    pub settled: f32,
    pub hover: Option<Act>,
    pub pressed: Option<Act>,
    pub focus: Option<Act>,
    /// Where the middle of the picture is, in pixels, when that isn't the middle of the window.
    pub middle: Option<(f32, f32)>,
}

pub fn icon() -> Option<Pixmap> {
    Pixmap::decode_png(include_bytes!("../assets/icon.png")).ok()
}

fn jost() -> FontRef<'static> {
    FontRef::try_from_slice(include_bytes!("../assets/jost-600.ttf")).expect("Jost")
}

fn inter() -> FontRef<'static> {
    FontRef::try_from_slice(include_bytes!("../assets/inter-400.ttf")).expect("Inter")
}

pub fn ease(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Starts and ends more gently still, for the long growth.
pub fn glide(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
}

fn part(t: f32, from: f32, to: f32) -> f32 {
    ease((t - from) / (to - from))
}

fn mix(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

fn blend(a: Rgb, b: Rgb, t: f32) -> Rgb {
    let m = |a: u8, b: u8| mix(a as f32, b as f32, t).round() as u8;
    (m(a.0, b.0), m(a.1, b.1), m(a.2, b.2))
}

/// What can be pressed, in the order it is read.
pub fn buttons(scene: Scene, phase: &Phase) -> Vec<Button> {
    let middle = |w: f32, y: f32| Rect { x: (WIDTH - w) / 2.0, y, w, h: 44.0 };
    let mut all = match (scene, phase) {
        (Scene::Logo, _) => vec![Button { act: Act::Install, words: "Install", main: true, at: middle(160.0, 298.0) }],
        (Scene::Loading, Phase::Done { .. }) => vec![Button { act: Act::Continue, words: "Continue", main: true, at: NEXT }],
        (Scene::Loading, Phase::Failed(_)) => vec![
            Button { act: Act::Website, words: "Open the website", main: false, at: Rect { x: 73.0, ..middle(168.0, 334.0) } },
            Button { act: Act::Retry, words: "Try again", main: true, at: Rect { x: 253.0, ..middle(134.0, 334.0) } },
        ],
        _ => vec![],
    };
    if scene != Scene::Leaving {
        all.push(Button { act: Act::Minimise, words: "", main: false, at: Rect { x: WIDTH - 88.0, y: 0.0, w: 44.0, h: 44.0 } });
        // The setup can't be stopped halfway, so there is nothing to close until it is over.
        if !matches!(phase, Phase::Installing { .. }) {
            all.push(Button { act: Act::Close, words: "", main: false, at: Rect { x: WIDTH - 44.0, y: 0.0, w: 44.0, h: 44.0 } });
        }
    }
    all
}

/// For the taskbar and screen readers.
pub fn title(scene: Scene, phase: &Phase) -> String {
    match (scene, phase) {
        (Scene::Logo, _) => "Install Anti Horizon Launcher".into(),
        (_, Phase::Looking | Phase::Downloading { .. }) => "Downloading, Anti Horizon Launcher".into(),
        (_, Phase::Installing { .. }) => "Installing, Anti Horizon Launcher".into(),
        (_, Phase::Done { .. }) => "Installed, Anti Horizon Launcher".into(),
        (_, Phase::Failed(text)) => format!("{text} Anti Horizon Launcher"),
    }
}

struct Page {
    map: Pixmap,
    k: f32,
    /// Where the 460 by 400 layout starts in a window that has grown.
    from: (f32, f32),
}

impl Page {
    fn x(&self, x: f32) -> f32 {
        (x + self.from.0) * self.k
    }

    fn y(&self, y: f32) -> f32 {
        (y + self.from.1) * self.k
    }

    fn block(&mut self, r: Rect, c: Rgb, alpha: f32) {
        // On whole pixels, so edges stay sharp at every screen scale.
        let (x, y) = (self.x(r.x).round(), self.y(r.y).round());
        let (w, h) = (self.x(r.x + r.w).round() - x, self.y(r.y + r.h).round() - y);
        let Some(area) = Area::from_xywh(x, y, w, h) else { return };
        self.map.fill_rect(area, &paint(c, alpha), Transform::identity(), None);
    }

    fn dot(&mut self, x: f32, y: f32, r: f32, c: Rgb, alpha: f32) {
        let Some(path) = PathBuilder::from_circle(self.x(x), self.y(y), r * self.k) else { return };
        self.map.fill_path(&path, &paint(c, alpha), FillRule::Winding, Transform::identity(), None);
    }

    fn lines(&mut self, points: &[(f32, f32, f32, f32)], c: Rgb, alpha: f32) {
        let mut b = PathBuilder::new();
        for p in points {
            b.move_to(self.x(p.0), self.y(p.1));
            b.line_to(self.x(p.2), self.y(p.3));
        }
        let Some(path) = b.finish() else { return };
        let stroke = Stroke { width: 1.5 * self.k, line_cap: LineCap::Round, ..Stroke::default() };
        self.map.stroke_path(&path, &paint(c, alpha), &stroke, Transform::identity(), None);
    }

    /// `y` is the line the letters stand on.
    fn text(&mut self, font: &FontRef, size: f32, x: f32, y: f32, c: Rgb, alpha: f32, words: &str) {
        let (glyphs, _) = lay(font, size * self.k, words);
        let (ox, oy) = (self.x(x), self.y(y).round());
        let (w, h) = (self.map.width() as i32, self.map.height() as i32);
        let pixels = self.map.pixels_mut();
        for mut g in glyphs {
            g.position.x += ox;
            g.position.y = oy;
            let Some(shape) = font.outline_glyph(g) else { continue };
            let b = shape.px_bounds();
            shape.draw(|gx, gy, cover| {
                let (px, py) = (b.min.x as i32 + gx as i32, b.min.y as i32 + gy as i32);
                if px < 0 || py < 0 || px >= w || py >= h {
                    return;
                }
                let p = &mut pixels[(py * w + px) as usize];
                let c = blend((p.red(), p.green(), p.blue()), c, cover.clamp(0.0, 1.0) * alpha);
                *p = PremultipliedColorU8::from_rgba(c.0, c.1, c.2, 255).unwrap_or(*p);
            });
        }
    }

    fn middle(&mut self, font: &FontRef, size: f32, y: f32, c: Rgb, alpha: f32, words: &str) {
        let wide = lay(font, size, words).1;
        self.text(font, size, (WIDTH - wide) / 2.0, y, c, alpha, words);
    }

    /// The logo, its ring's middle at `at`. Inside the ring it is plain black.
    fn logo(&mut self, at: (f32, f32), scale: f32) {
        let s = scale * self.k;
        let place = Transform::from_scale(s, s).post_translate(self.x(at.0) - RING.0 * s, self.y(at.1) - RING.1 * s);
        let white = paint(BONE, 1.0);
        if let Some(ring) = PathBuilder::from_circle(RING.0, RING.1, RING.2) {
            self.map.fill_path(&ring, &paint(VOID, 1.0), FillRule::Winding, place, None);
            self.map.stroke_path(&ring, &white, &Stroke { width: 12.0, ..Stroke::default() }, place, None);
        }
        if let Some(trail) = trail() {
            self.map.fill_path(&trail, &white, FillRule::Winding, place, None);
        }
        if let Some(point) = PathBuilder::from_circle(452.0, 72.0, 12.0) {
            self.map.fill_path(&point, &white, FillRule::Winding, place, None);
        }
    }

    fn button(&mut self, b: &Button, view: &View, alpha: f32) {
        let hover = view.hover == Some(b.act);
        let down = hover && view.pressed == Some(b.act);
        if view.focus == Some(b.act) {
            let r = b.at;
            let inset = if b.words.is_empty() { 6.0 } else { -4.0 };
            self.block(Rect { x: r.x + inset, y: r.y + inset, w: r.w - 2.0 * inset, h: r.h - 2.0 * inset }, BONE, alpha);
            self.block(Rect { x: r.x + inset + 2.0, y: r.y + inset + 2.0, w: r.w - 2.0 * inset - 4.0, h: r.h - 2.0 * inset - 4.0 }, VOID, alpha);
        }
        if b.words.is_empty() {
            if hover {
                self.block(b.at, if down { BLOCK } else { BLOCK_HI }, 1.0);
            }
            return;
        }
        let (face, lip, ink) = match (b.main, hover) {
            (true, false) => (GOLD, GOLD_LIP, INK),
            (true, true) => (GOLD_HI, GOLD_LIP, INK),
            (false, false) => (BLOCK, BLOCK_LIP, BONE),
            (false, true) => (BLOCK_HI, BLOCK_LIP, BONE),
        };
        let r = if down { Rect { y: b.at.y + 2.0, h: b.at.h - 2.0, ..b.at } } else { b.at };
        let edge = if down { 2.0 } else { 4.0 };
        self.block(r, face, alpha);
        self.block(Rect { y: r.y + r.h - edge, h: edge, ..r }, lip, alpha);
        let font = jost();
        let wide = lay(&font, 16.5, b.words).1;
        self.text(&font, 16.5, r.x + (r.w - wide) / 2.0, r.y + (r.h - edge) / 2.0 + 6.0, ink, alpha, b.words);
    }
}

fn paint(c: Rgb, alpha: f32) -> Paint<'static> {
    let mut paint = Paint { anti_alias: true, ..Paint::default() };
    paint.set_color_rgba8(c.0, c.1, c.2, (alpha.clamp(0.0, 1.0) * 255.0).round() as u8);
    paint
}

fn trail() -> Option<Path> {
    let mut b = PathBuilder::new();
    b.move_to(96.0, 238.0);
    b.cubic_to(80.0, 432.0, 330.0, 504.0, 404.0, 330.0);
    b.cubic_to(430.0, 256.0, 438.0, 160.0, 452.0, 72.0);
    b.cubic_to(426.0, 156.0, 414.0, 250.0, 388.0, 318.0);
    b.cubic_to(322.0, 452.0, 108.0, 424.0, 96.0, 238.0);
    b.close();
    b.finish()
}

fn lay(font: &FontRef, px: f32, words: &str) -> (Vec<Glyph>, f32) {
    // CSS sizes are the em; ab_glyph's are the font's full height.
    let units = font.units_per_em().unwrap_or(1000.0);
    let scale = PxScale::from(px * font.height_unscaled() / units);
    let f = font.as_scaled(scale);
    let (mut x, mut last, mut out) = (0.0, None, Vec::new());
    for ch in words.chars() {
        let id = font.glyph_id(ch);
        if let Some(l) = last {
            x += f.kern(l, id);
        }
        out.push(id.with_scale_and_position(scale, ab_glyph::point(x, 0.0)));
        x += f.h_advance(id);
        last = Some(id);
    }
    (out, x)
}

fn wrap(font: &FontRef, size: f32, room: f32, words: &str) -> Vec<String> {
    let mut lines = vec![String::new()];
    for word in words.split(' ') {
        let last = lines.last_mut().unwrap();
        let longer = if last.is_empty() { word.to_string() } else { format!("{last} {word}") };
        if last.is_empty() || lay(font, size, &longer).1 <= room {
            *last = longer;
        } else {
            lines.push(word.into());
        }
    }
    lines
}

pub fn picture(w: u32, h: u32, k: f32, view: &View) -> Option<Pixmap> {
    let mut map = Pixmap::new(w, h)?;
    map.fill(Color::from_rgba8(VOID.0, VOID.1, VOID.2, 255));
    let middle = view.middle.unwrap_or((w as f32 / 2.0, h as f32 / 2.0));
    let mut page = Page { map, k, from: (middle.0 / k - WIDTH / 2.0, middle.1 / k - HEIGHT / 2.0) };

    if matches!(view.scene, Scene::Logo | Scene::Zoom) {
        // Always the same stars: a fixed sequence, not chance. They are outside the ring, so the flight leaves them behind.
        let mut seed = 0x2f6e_2b1u32;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            (seed % 10_000) as f32 / 10_000.0
        };
        let away = 1.0 + 1.6 * ease(view.along);
        for _ in 0..70 {
            let (x, y, size, light) = (next() - 0.5, next() - 0.5, next(), next());
            page.dot((0.5 + x * away) * WIDTH, (0.5 + y * away) * HEIGHT, 0.4 + size * size * 0.7, BONE, 0.16 + light * 0.43);
        }
        let start = (LOGO_AT.0 + (RING.0 - LOGO_MIDDLE.0) * LOGO_SCALE, LOGO_AT.1 + (RING.1 - LOGO_MIDDLE.1) * LOGO_SCALE);
        // Far enough that the ring has passed every corner. Growing by a factor, not a length, looks like steady flight.
        let e = ease(view.along);
        let scale = LOGO_SCALE * (3.6 / LOGO_SCALE).powf(e);
        page.logo((mix(start.0, WIDTH / 2.0, e), mix(start.1, HEIGHT / 2.0, e)), scale);
    }

    let shown = match view.scene {
        Scene::Logo => 0.0,
        Scene::Zoom => part(view.along, 0.72, 1.0),
        Scene::Loading => 1.0,
        Scene::Leaving => 1.0 - part(view.along, 0.0, 0.25),
    };
    if view.scene != Scene::Logo {
        ring(&mut page, view, if view.scene == Scene::Leaving { 1.0 } else { shown });
    }
    if shown > 0.0 {
        words(&mut page, view, shown);
    }

    for b in buttons(view.scene, view.phase) {
        let alpha = match (b.act, view.scene) {
            (Act::Continue, _) => part(view.settled, 0.6, 1.0),
            (_, Scene::Loading) if !b.words.is_empty() => view.settled,
            _ => 1.0,
        };
        page.button(&b, view, alpha);
    }
    if view.scene != Scene::Leaving {
        let (m, c) = (WIDTH - 66.0, WIDTH - 22.0);
        // Out of sight while the white ring passes behind them.
        let there = if view.scene == Scene::Zoom { (1.0 - part(view.along, 0.0, 0.2)).max(part(view.along, 0.8, 1.0)) } else { 1.0 };
        page.lines(&[(m - 5.5, 22.0, m + 5.5, 22.0)], BONE, there);
        let ink = if matches!(view.phase, Phase::Installing { .. }) { (92, 95, 106) } else { BONE };
        page.lines(&[(c - 5.0, 17.0, c + 5.0, 27.0), (c + 5.0, 17.0, c - 5.0, 27.0)], ink, there);
        // A thin edge, so the black window doesn't melt into a black desktop.
        let line = 1.0 / k;
        for r in [Rect { x: 0.0, y: 0.0, w: WIDTH, h: line }, Rect { x: 0.0, y: HEIGHT - line, w: WIDTH, h: line }, Rect { x: 0.0, y: 0.0, w: line, h: HEIGHT }, Rect { x: WIDTH - line, y: 0.0, w: line, h: HEIGHT }] {
            page.block(r, BLOCK_HI, 1.0);
        }
    }
    Some(page.map)
}

/// The dots run round with a fading tail. When it's over they stop as one full ring in its colour, and on leaving they
/// fly outwards past the window's edges.
fn ring(page: &mut Page, view: &View, alpha: f32) {
    let end = match view.phase {
        Phase::Failed(_) => RED,
        _ => GREEN,
    };
    let colour = blend(BONE, end, view.settled);
    let e = if view.scene == Scene::Leaving { glide(view.along) } else { 0.0 };
    let (reach, size) = (24f32.powf(e), 7f32.powf(e));
    let at = (DOTS_AT.0, mix(DOTS_AT.1, HEIGHT / 2.0, e));
    for i in 0..DOTS {
        let behind = i as f32 / DOTS as f32;
        let angle = (view.turn - behind) * std::f32::consts::TAU;
        let strong = mix(1.0 - 0.8 * behind, 1.0, view.settled);
        let r = mix(5.2 - 2.4 * behind, 5.0, view.settled) * size;
        page.dot(at.0 + angle.sin() * DOTS_R * reach, at.1 - angle.cos() * DOTS_R * reach, r, colour, strong * alpha);
    }
}

fn words(page: &mut Page, view: &View, alpha: f32) {
    let (jost, inter) = (jost(), inter());
    let line = match view.phase {
        Phase::Looking | Phase::Downloading { .. } => "Downloading",
        Phase::Installing { .. } => "Installing",
        Phase::Done { .. } => "Installed",
        Phase::Failed(_) => "It didn't install",
    };
    page.middle(&jost, 22.0, 242.0, BONE, alpha, line);
    if let Phase::Failed(text) = view.phase {
        for (i, l) in wrap(&inter, 14.0, WIDTH - 72.0, text).iter().enumerate() {
            page.middle(&inter, 14.0, 272.0 + i as f32 * 21.0, SOFT, alpha * view.settled, l);
        }
    }
    if let (Phase::Done { .. }, Scene::Loading) = (view.phase, view.scene) {
        let t = part(view.settled, 0.0, 0.7);
        let r = Rect { x: mix(BAR.x, NEXT.x, t), y: mix(BAR.y, NEXT.y, t), w: mix(BAR.w, NEXT.w, t), h: mix(BAR.h, NEXT.h, t) };
        let edge = mix(3.0, 4.0, t);
        page.block(r, GOLD, alpha);
        page.block(Rect { y: r.y + r.h - edge, h: edge, ..r }, GOLD_LIP, alpha);
        return;
    }
    let left = alpha * (1.0 - view.settled);
    if left <= 0.0 {
        return;
    }
    page.block(BAR, BLOCK, left);
    let (from, to) = if matches!(view.phase, Phase::Installing { .. }) {
        let at = mix(-0.3, 1.0, view.slide);
        (at.max(0.0), (at + 0.3).min(1.0))
    } else {
        (0.0, view.bar.clamp(0.0, 1.0))
    };
    let full = Rect { x: BAR.x + BAR.w * from, w: BAR.w * (to - from), ..BAR };
    page.block(full, GOLD, left);
    page.block(Rect { y: BAR.y + 9.0, h: 3.0, ..full }, GOLD_LIP, left);
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONGEST: &str = "The launcher's setup didn't finish. If the launcher is open, close it and try again.";

    fn view(phase: &Phase, scene: Scene) -> View<'_> {
        View { phase, scene, along: 0.0, turn: 0.0, bar: 0.0, slide: 0.5, settled: 1.0, hover: None, pressed: None, focus: None, middle: None }
    }

    #[test]
    fn fits() {
        let (failed, done) = (Phase::Failed(LONGEST.into()), Phase::Done { app: Default::default() });
        for b in buttons(Scene::Loading, &failed).iter().chain(&buttons(Scene::Loading, &done)).chain(&buttons(Scene::Logo, &Phase::Looking)) {
            assert!(lay(&jost(), 16.5, b.words).1 + 24.0 <= b.at.w, "{}", b.words);
        }
        for text in [LONGEST, "Couldn't reach anti-horizon.com. Check your internet connection, then try again.", "The download stopped before it was finished. Check your internet connection, then try again.", "The launcher couldn't be saved. Check that this PC has free space, then try again.", "Windows didn't let the launcher's setup start. Your antivirus may have stopped it.", "The launcher is installed, but it didn't open. Open it from the Start menu."] {
            assert!(wrap(&inter(), 14.0, WIDTH - 72.0, text).len() <= 2, "{text}");
        }
    }

    /// The flight ends with nothing of the logo left in the window, and the dots leave the grown window.
    #[test]
    fn flights_clear_the_window() {
        let looking = Phase::Looking;
        let at = |scene, along, w, h| {
            let done = Phase::Done { app: Default::default() };
            let phase = if scene == Scene::Zoom { &looking } else { &done };
            picture(w, h, 1.0, &View { along, ..view(phase, scene) }).unwrap()
        };
        let lit = |p: &Pixmap, x: u32, y: u32| p.pixel(x, y).unwrap().red() > 60;
        let end = at(Scene::Zoom, 1.0, 460, 400);
        for (x, y) in [(3, 3), (3, 396), (456, 396), (456, 60), (40, 200), (420, 200)] {
            assert!(!lit(&end, x, y), "{x},{y}");
        }
        let gone = at(Scene::Leaving, 1.0, 1200, 760);
        assert!(gone.pixels().iter().all(|p| p.red() < 60 && p.green() < 60));
    }

    /// With AH_PICTURES set to a folder: every frame of the whole thing at 30 a second, for looking at.
    #[test]
    fn film() {
        let Ok(dir) = std::env::var("AH_PICTURES") else { return };
        let k = 1.0;
        let mut n = 0;
        let mut save = |v: &View, w: f32, h: f32| {
            picture((w * k) as u32, (h * k) as u32, k, v).unwrap().save_png(format!("{dir}/{n:04}.png")).unwrap();
            n += 1;
        };
        let (down, inst) = (Phase::Downloading { here: 0, total: 1 }, Phase::Installing {});
        let (done, failed) = (Phase::Done { app: Default::default() }, Phase::Failed("Couldn't reach anti-horizon.com. Check your internet connection, then try again.".into()));
        for good in [true, false] {
            for i in 0..36 {
                let hover = (i > 18).then_some(Act::Install);
                save(&View { hover, pressed: if i > 30 { hover } else { None }, ..view(&down, Scene::Logo) }, WIDTH, HEIGHT);
            }
            for i in 0..=30 {
                save(&View { along: i as f32 / 30.0, turn: i as f32 / 48.0, settled: 0.0, ..view(&down, Scene::Zoom) }, WIDTH, HEIGHT);
            }
            for i in 0..60 {
                let bar = if good { ease(i as f32 / 58.0) } else { ease(i as f32 / 58.0).min(0.42) };
                save(&View { bar, turn: (30 + i) as f32 / 48.0, settled: 0.0, ..view(&down, Scene::Loading) }, WIDTH, HEIGHT);
            }
            if !good {
                for i in 0..75 {
                    save(&View { bar: 0.42, turn: 90.0 / 48.0, settled: ease(i as f32 / 12.0), ..view(&failed, Scene::Loading) }, WIDTH, HEIGHT);
                }
                break;
            }
            for i in 0..50 {
                save(&View { slide: (i as f32 / 36.0) % 1.0, turn: (90 + i) as f32 / 48.0, settled: 0.0, ..view(&inst, Scene::Loading) }, WIDTH, HEIGHT);
            }
            for i in 0..45 {
                let hover = (i > 28).then_some(Act::Continue);
                save(&View { bar: 1.0, turn: 140.0 / 48.0, settled: ease(i as f32 / 12.0), hover, ..view(&done, Scene::Loading) }, WIDTH, HEIGHT);
            }
            for i in 0..=27 {
                let e = glide(i as f32 / 27.0);
                save(&View { along: i as f32 / 27.0, turn: 140.0 / 48.0, ..view(&done, Scene::Leaving) }, mix(WIDTH, 1200.0, e), mix(HEIGHT, 760.0, e));
            }
        }
    }
}
