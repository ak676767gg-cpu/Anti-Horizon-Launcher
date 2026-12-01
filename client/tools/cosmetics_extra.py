"""
The newer wings and head pieces for cosmetics-art.py: their textures, their glow layers and their shapes.

Wings keep the jointed three-piece layout of the first ones (WING_PIECES in cosmetics-art.py: one 64x64 atlas, the
right wing drawn, the left mirrored), so the client and the launcher draw them the same way. What's new:

  - a second atlas, <id>-glow.png, laid out the same, drawn on top as light (embers, stars, a glowing rim)
  - feathers coloured by where they are: along the feather (f: 0 at the bone, 1 at the tip) and across the whole
    wing (s: 0 at the shoulder, 1 at the wing tip), so a gradient runs smoothly over all three pieces
  - Drake Wings, a bat-like membrane between finger bones instead of feathers

Head pieces each have a `kind` the client and launcher know how to draw:

  halo, accretion    the first two
  orbit              three little planets going round the head
  stars              a ring of twinkling stars
  singularity        a tiny black hole floating above the head: a black core, its photon ring and a spinning disk
  model              boxes in head space (1 unit = 1 skin pixel, y down, the face at -z, the top of the head at -8),
                     each [x0, y0, z0, x1, y1, z1] with one texture square for all its faces (uv in texels of the
                     32x32 texture), optionally turned (degrees) about a pivot and optionally glowing
"""
import math
import random

from PIL import Image, ImageDraw, ImageFilter

GOLD = (216, 188, 141)

# Where each wing piece's feathers sit across the whole wing, in skin pixels (shoulder 6, forearm 8, hand 11).
SPAN = [(0, 6), (6, 8), (14, 11)]
SPAN_TOTAL = 25


def mix(a, b, t):
    t = max(0.0, min(1.0, t))
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def ramp(stops, t):
    """A colour from a list of (position, colour) stops."""
    t = max(0.0, min(1.0, t))
    for (p0, c0), (p1, c1) in zip(stops, stops[1:]):
        if t <= p1:
            return mix(c0, c1, (t - p0) / max(1e-6, p1 - p0))
    return stops[-1][1]


def scale(c, k):
    return tuple(max(0, min(255, int(round(v * k)))) for v in c)


class Noise:
    """Smooth value noise on a coarse grid, for patches and clouds."""

    def __init__(self, seed, cells=6):
        r = random.Random(seed)
        self.n = cells
        self.v = [[r.random() for _ in range(cells + 1)] for _ in range(cells + 1)]

    def at(self, x, y):
        x = max(0.0, min(0.9999, x)) * self.n
        y = max(0.0, min(0.9999, y)) * self.n
        i, j = int(x), int(y)
        fx, fy = x - i, y - j
        fx, fy = fx * fx * (3 - 2 * fx), fy * fy * (3 - 2 * fy)
        a = self.v[j][i] + (self.v[j][i + 1] - self.v[j][i]) * fx
        b = self.v[j + 1][i] + (self.v[j + 1][i + 1] - self.v[j + 1][i]) * fx
        return a + (b - a) * fy


# ---------------------------------------------------------------- feathered wings

class Style:
    """How one kind of feathered wing looks. f runs down a feather (0 bone, 1 tip), s across the wing (0 to 1)."""
    bone = (255, 255, 255)
    bone_glow = None

    def __init__(self, seed):
        self.rng = random.Random(seed)
        self.noise = Noise(seed * 7 + 1)

    def colour(self, f, s, x, y):
        raise NotImplementedError

    def covert(self, row, s):
        c = self.colour(0.0, s, 0, 0)
        return scale(c, 1.25 if row == 0 else 1.1)

    def glow(self, f, s, x, y):
        """(colour, opacity) of the light on this texel, or None."""
        return None


class Phoenix(Style):
    bone = (255, 204, 120)
    bone_glow = ((255, 170, 70), 0.55)

    def colour(self, f, s, x, y):
        t = min(1.0, f + 0.18 * s)
        return ramp([(0, (122, 18, 26)), (0.35, (196, 46, 30)), (0.62, (236, 104, 30)), (0.85, (255, 172, 62)), (1, (255, 224, 128))], t)

    def covert(self, row, s):
        return (176, 40, 34) if row == 0 else (140, 26, 30)

    def glow(self, f, s, x, y):
        if self.rng.random() < 0.035 and f > 0.25:
            return (255, 210, 110), 1.0
        if f > 0.5:
            k = (f - 0.5) / 0.5
            return mix((255, 96, 24), (255, 232, 150), k), 0.9 * k ** 1.3
        return None


class Nebula(Style):
    bone = (196, 170, 255)
    bone_glow = ((170, 140, 255), 0.4)

    def colour(self, f, s, x, y):
        base = ramp([(0, (26, 16, 60)), (0.45, (78, 32, 132)), (0.8, (168, 58, 168)), (1, (226, 112, 196))], f)
        cloud = self.noise.at(s, f * 0.8)
        teal = (44, 156, 196)
        return mix(base, teal, max(0.0, cloud - 0.55) * 1.4)

    def covert(self, row, s):
        return (66, 42, 128) if row == 0 else (44, 28, 92)

    def glow(self, f, s, x, y):
        r = self.rng.random()
        if r < 0.05:
            return self.rng.choice([(255, 255, 255), (190, 220, 255), (255, 190, 240)]), 1.0
        if f > 0.78:
            k = (f - 0.78) / 0.22
            return (232, 96, 210), 0.38 * k
        cloud = self.noise.at(s, f * 0.8)
        if cloud > 0.7:
            return (70, 190, 230), 0.25 * (cloud - 0.7) / 0.3
        return None


class Horizon(Style):
    bone = GOLD
    bone_glow = (GOLD, 0.85)

    def colour(self, f, s, x, y):
        if f < 0.8:
            return mix((8, 8, 14), (18, 18, 32), f / 0.8)
        return ramp([(0, (18, 18, 32)), (0.35, (138, 106, 58)), (0.75, GOLD), (1, (255, 246, 226))], (f - 0.8) / 0.2)

    def covert(self, row, s):
        return (26, 26, 42) if row == 0 else (14, 14, 24)

    def glow(self, f, s, x, y):
        if f > 0.76:
            k = (f - 0.76) / 0.24
            return mix(GOLD, (255, 250, 236), k), k ** 1.2
        if self.rng.random() < 0.012:
            return GOLD, 0.7
        return None


class Aurora(Style):
    bone = (190, 255, 228)
    bone_glow = ((120, 255, 200), 0.45)

    def curtain(self, x, s):
        return max(0.0, math.sin(x * 0.55 + s * 7.0)) ** 1.6

    def colour(self, f, s, x, y):
        base = ramp([(0, (8, 38, 52)), (0.35, (16, 112, 106)), (0.68, (64, 214, 146)), (1, (172, 106, 228))], f)
        return scale(base, 0.82 + 0.3 * self.curtain(x, s))

    def covert(self, row, s):
        return (22, 86, 94) if row == 0 else (12, 56, 66)

    def glow(self, f, s, x, y):
        c = self.curtain(x, s)
        if 0.3 < f and c > 0.05:
            band = min(1.0, (f - 0.3) / 0.25) * (1 - max(0.0, f - 0.92) / 0.08)
            return mix((96, 255, 186), (196, 146, 255), (f - 0.3) / 0.7), 0.6 * c * band
        return None


class Frost(Style):
    bone = (255, 255, 255)
    bone_glow = ((210, 240, 255), 0.35)

    def colour(self, f, s, x, y):
        base = ramp([(0, (238, 247, 255)), (0.5, (176, 216, 246)), (1, (98, 152, 212))], f)
        if (x + y) % 7 == 0:
            return mix(base, (255, 255, 255), 0.6)
        if (x - y) % 9 == 0:
            return scale(base, 0.86)
        return base

    def covert(self, row, s):
        return (250, 253, 255) if row == 0 else (226, 240, 252)

    def glow(self, f, s, x, y):
        if self.rng.random() < 0.045:
            return (255, 255, 255), 0.95
        if f > 0.84:
            return (170, 232, 255), 0.42 * (f - 0.84) / 0.16
        return None


def feather_piece(w, h, piece, style):
    """One wing piece: rounded coverts along the bone, then feathers 3 texels wide; its texture and its light."""
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    lit = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    px, gx = img.load(), lit.load()
    rng = style.rng
    start, width = SPAN[piece]
    fw = 3
    n = w // fw
    covert = 6 if piece < 2 else 7
    for i in range(n):
        x0 = i * fw
        t = (i + 0.5) / n
        if piece == 0:
            length = int(h * (0.72 + 0.22 * t))
        elif piece == 1:
            length = int(h * (0.80 + 0.18 * t))
        else:
            length = int(h * (0.98 - 0.5 * max(0.0, t - 0.55) ** 1.6 * 2.2))
        length = max(covert + 3, min(h, length - rng.choice((0, 0, 1, 2))))
        for y in range(covert - 1, length):
            f = (y - covert + 1) / max(1, length - covert)
            for dx in range(fw):
                x = x0 + dx
                if x >= w:
                    continue
                s = (start + (x + 0.5) / w * width) / SPAN_TOTAL
                c = style.colour(f, s, x, y)
                # Each feather darker on its left edge, its shaft lighter, a dither where the shade steps.
                if dx == 0:
                    c = scale(c, 0.8)
                elif dx == 1 and f < 0.9:
                    c = scale(c, 1.1)
                if (x + y) % 2 and 0.3 < f < 0.95:
                    c = scale(c, 0.95)
                px[x, y] = c + (255,)
                g = style.glow(f, s, x, y)
                if g:
                    gx[x, y] = g[0] + (int(255 * max(0.0, min(1.0, g[1]))),)
        if 0 <= length - 1 < h:
            for xx in (x0, x0 + 2):
                if xx < w:
                    px[xx, length - 1] = (0, 0, 0, 0)
                    gx[xx, length - 1] = (0, 0, 0, 0)
    # Coverts: rounded little feathers over the tops of the long ones.
    for row in range(2):
        yb = row * 3
        for x in range(w):
            s = (start + (x + 0.5) / w * width) / SPAN_TOTAL
            k = (x + row * 2) % 4
            for y in range(yb, yb + 3 + (1 if k in (1, 2) else 0)):
                if y >= h:
                    continue
                c = style.covert(row, s)
                if row == 0 and y == yb:
                    c = scale(c, 1.15)
                if k == 0:
                    c = scale(c, 0.82)
                px[x, y] = c + (255,)
    for x in range(w):
        px[x, 0] = style.bone + (255,)
        if style.bone_glow:
            gx[x, 0] = style.bone_glow[0] + (int(255 * style.bone_glow[1]),)
    return img, lit


# ---------------------------------------------------------------- the drake's membrane wings

def drake_piece(w, h, piece, rng):
    """A bat-like piece: a thick bone along the top, finger bones fanning down, membrane between them with a
    scalloped edge, darker veins, and a faint ember glow in the veins."""
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    lit = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    px, gx = img.load(), lit.load()
    bone, bone_hi = (58, 22, 24), (104, 46, 40)
    # Finger bones: from the top, angled out toward the tip; the edge between them hangs in a curve.
    if piece == 0:
        fingers = [(1.0, 0.70)]
    elif piece == 1:
        fingers = [(0.55, 0.92), (1.0, 0.78)]
    else:
        fingers = [(0.30, 0.98), (0.62, 0.86), (0.95, 0.55)]
    ends = [(0.0, 0.62 if piece == 0 else (0.72 if piece == 1 else 0.80))] + [(fx, fy) for fx, fy in fingers]
    for x in range(w):
        u = (x + 0.5) / w
        # Which two finger tips is this column between, and how far down the scallop hangs here.
        for (ax, ay), (bx, by) in zip(ends, ends[1:]):
            if ax <= u <= bx:
                k = (u - ax) / max(1e-6, bx - ax)
                straight = ay + (by - ay) * k
                sag = 0.16 * math.sin(math.pi * k)  # the membrane curves up between the tips
                bottom = (straight - sag) * h
                break
        else:
            bottom = 0.5 * h
        for y in range(0, int(bottom)):
            v = y / max(1.0, bottom)
            c = ramp([(0, (150, 26, 36)), (0.55, (112, 16, 30)), (1, (70, 8, 20))], v)
            if (x * 2 + y) % 9 == 0 and y > 3:
                c = scale(c, 0.76)  # veins, running down and out like the finger bones
            if (x + y) % 2 and v > 0.4:
                c = scale(c, 0.94)
            px[x, y] = c + (255,)
            # Embers: the membrane glows faintly toward its edge, as if lit from below.
            if v > 0.72:
                gx[x, y] = (255, 84, 32, int(150 * (v - 0.72) / 0.28))
        if 2 <= int(bottom) < h:
            px[x, int(bottom) - 1] = (54, 6, 16, 255)  # the dark rim along the edge
            gx[x, int(bottom) - 1] = (255, 120, 50, 200)
    # The finger bones, drawn over the membrane, from the top down to each tip.
    for fx, fy in fingers:
        x1, y1 = fx * (w - 1), fy * h - 1
        x0 = max(0.0, x1 - 0.35 * w)
        steps = int(h * 1.6)
        for i in range(steps + 1):
            t = i / steps
            x, y = int(round(x0 + (x1 - x0) * t)), int(round(y1 * t))
            for dx in (0, 1):
                if 0 <= x + dx < w and 0 <= y < h:
                    px[x + dx, y] = (bone_hi if dx == 0 else bone) + (255,)
    # The arm bone along the top, two texels thick, with a little claw at the hand's joint.
    for x in range(w):
        px[x, 0] = bone_hi + (255,)
        px[x, 1] = bone + (255,)
    if piece == 2:
        for y, xs in ((2, (0, 1)), (3, (1, 2)), (4, (2,))):
            for x in xs:
                px[x, y] = (236, 222, 196, 255)
    return img, lit


# ---------------------------------------------------------------- the wings, put together

STYLES = {"phoenix": Phoenix, "nebula": Nebula, "horizon": Horizon, "aurora": Aurora, "frost": Frost}
SEEDS = {"phoenix": 21, "nebula": 23, "horizon": 29, "aurora": 31, "frost": 37, "drake": 41}


def fancy_wing(wid, pieces):
    """The atlas and its glow atlas for one of the newer wings. `pieces` is WING_PIECES: (atlas x, width, height)."""
    atlas = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    glow = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    rng = random.Random(SEEDS[wid])
    style = STYLES[wid](SEEDS[wid]) if wid in STYLES else None
    for piece, (ax, w, h) in enumerate(pieces):
        img, lit = drake_piece(w, h, piece, rng) if wid == "drake" else feather_piece(w, h, piece, style)
        atlas.paste(img, (ax, 0))
        glow.paste(lit, (ax, 0))
    return atlas, glow


# ---------------------------------------------------------------- head pieces

def orbit_texture():
    """Three little worlds side by side, 8x8 each: a banded gas giant, a blue and green planet, a grey moon."""
    img = Image.new("RGBA", (32, 8), (0, 0, 0, 0))
    px = img.load()
    rng = random.Random(51)
    bands = [(214, 128, 70), (238, 178, 104), (186, 92, 56), (226, 150, 88)]
    for y in range(8):
        for x in range(8):
            c = bands[(y + (1 if x % 5 == 0 else 0)) // 2 % 4]
            px[x, y] = scale(c, 0.92 + 0.12 * rng.random()) + (255,)
    land = Noise(53, 4)
    for y in range(8):
        for x in range(8):
            c = (70, 158, 92) if land.at(x / 8, y / 8) > 0.55 else (40, 96, 186)
            if y in (0, 7):
                c = (236, 244, 250)
            px[8 + x, y] = c + (255,)
    for y in range(8):
        for x in range(8):
            c = (184, 184, 194)
            if rng.random() < 0.18:
                c = (136, 136, 150)
            px[16 + x, y] = c + (255,)
    return img


def star_sprite():
    """A four-pointed star, white in the middle and warm gold at the ends of its rays, as light."""
    N = 32
    img = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    px = img.load()
    for y in range(N):
        for x in range(N):
            dx, dy = (x + 0.5 - N / 2) / (N / 2), (y + 0.5 - N / 2) / (N / 2)
            r = math.hypot(dx, dy)
            ray = max(0.0, 1 - abs(dx) * 7 - abs(dy) * 0.9) + max(0.0, 1 - abs(dy) * 7 - abs(dx) * 0.9)
            core = max(0.0, 1 - r * 3.2)
            a = min(1.0, ray * 0.9 + core * 1.2)
            if a <= 0:
                continue
            c = mix((255, 222, 150), (255, 255, 255), min(1.0, core * 2 + 0.3))
            px[x, y] = c + (int(255 * a),)
    return img


def singularity_textures(accretion_fn):
    """The black core, the photon ring (as a halo is: across its tube) and a hotter, tighter disk."""
    core = Image.new("RGBA", (4, 4), (0, 0, 0, 255))
    ring = Image.new("RGBA", (64, 16), (0, 0, 0, 0))
    d = ImageDraw.Draw(ring)
    for y in range(16):
        t = abs(y - 7.5) / 7.5
        d.line([(0, y), (63, y)], fill=mix((255, 252, 240), GOLD, t ** 1.2) + (255,))
    disk = accretion_fn(inner=0.42, hot=(255, 236, 200), warm=(255, 150, 60))
    return core, ring, disk


def swatches(cells, size=32, cell=8, seed=61):
    """A 32x32 texture of 8x8 squares: cells is {(col, row): fill(x, y, rng) -> rgb}."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    px = img.load()
    rng = random.Random(seed)
    for (cx, cy), fill in cells.items():
        for y in range(cell):
            for x in range(cell):
                c = fill(x, y, rng)
                if c is not None:
                    px[cx * cell + x, cy * cell + y] = c + (255,)
    return img


def uv(col, row):
    return [col * 8, row * 8, col * 8 + 8, row * 8 + 8]


def horns():
    obsidian = lambda x, y, r: mix((22, 14, 34), (58, 36, 86), (y / 7) * 0.6 + (0.4 if x in (0, 7) else 0) * 0.5)
    mid = lambda x, y, r: mix((40, 24, 64), (86, 52, 128), y / 7)
    tip = lambda x, y, r: mix((214, 150, 255), (255, 236, 255), 1 - abs(y - 3.5) / 3.5)
    tex = swatches({(0, 0): obsidian, (1, 0): mid, (2, 0): tip})
    boxes = []
    n = 7
    for side in (-1, 1):
        # Up from the top of the head, sweeping out and then back, each step overlapping the last and a little
        # thinner, so the horn reads as one curve; the tip glows.
        for i in range(n):
            t = i / (n - 1)
            x = 2.9 + 1.7 * math.sin(t * 1.4)
            y = -8.9 - 5.4 * t
            z = -1.2 + 4.2 * t ** 1.6
            h = (2.1 - 1.45 * t) / 2
            boxes.append({"b": [round(side * x - h, 3), round(y - h, 3), round(z - h, 3), round(side * x + h, 3), round(y + h, 3), round(z + h, 3)],
                          "uv": uv(0 if t < 0.5 else 1, 0)})
        boxes.append({"b": [round(side * 4.55 - 0.3, 3), -15.0, 3.0, round(side * 4.55 + 0.3, 3), -14.3, 3.7], "uv": uv(2, 0), "glow": True})
    return tex, boxes


def ears():
    fur = lambda x, y, r: scale((222, 112, 44), 0.92 + 0.12 * r.random())
    inner = lambda x, y, r: (246, 226, 206) if y > 1 else (232, 206, 186)
    tip = lambda x, y, r: (40, 28, 26)
    tex = swatches({(0, 0): fur, (1, 0): inner, (2, 0): tip})
    boxes = []
    for side in (-1, 1):
        x = side * 2.6
        pivot = [x, -8.4, -0.5]
        r = [0, 0, side * 14]
        # A pointed ear from three narrowing boxes, cream inside at the front, a dark tip.
        for y0, y1, half in ((-10.0, -8.4, 1.6), (-11.4, -10.0, 1.15), (-12.5, -11.4, 0.65)):
            boxes.append({"b": [x - half, y0, -1.0, x + half, y1, 0.2], "uv": uv(0, 0), "p": pivot, "r": r})
        boxes.append({"b": [x - 1.0, -10.6, -1.12, x + 1.0, -8.5, -0.9], "uv": uv(1, 0), "p": pivot, "r": r})
        boxes.append({"b": [x - 0.55, -12.9, -1.05, x + 0.55, -12.0, 0.25], "uv": uv(2, 0), "p": pivot, "r": r})
    return tex, boxes


def wizard():
    dots = {(2, 2), (6, 5)}
    navy_stars = lambda x, y, r: (222, 200, 150) if (x, y) in dots else mix((26, 30, 74), (40, 46, 104), y / 7)
    navy = lambda x, y, r: mix((22, 26, 66), (34, 40, 92), y / 7)
    band = lambda x, y, r: (255, 232, 170) if y == 2 else mix((196, 160, 96), GOLD, y / 7)
    star = lambda x, y, r: (255, 248, 214)
    tex = swatches({(0, 0): navy_stars, (1, 0): navy, (2, 0): band, (3, 0): star})
    boxes = [
        {"b": [-5.6, -8.95, -5.6, 5.6, -8.45, 5.6], "uv": uv(1, 0)},                       # brim
        {"b": [-3.9, -11.6, -3.9, 3.9, -8.95, 3.9], "uv": uv(0, 0)},                       # the cone, in steps
        {"b": [-4.0, -9.9, -4.0, 4.0, -8.95, 4.0], "uv": uv(2, 0)},                        # gold band
        {"b": [-2.9, -13.8, -2.9, 2.9, -11.6, 2.9], "uv": uv(0, 0), "p": [0, -11.6, 0], "r": [-6, 0, 0]},
        {"b": [-2.0, -15.6, -2.0, 2.0, -13.6, 2.0], "uv": uv(0, 0), "p": [0, -13.6, 0.4], "r": [-14, 0, 0]},
        {"b": [-1.1, -17.0, -1.1, 1.1, -15.4, 1.1], "uv": uv(1, 0), "p": [0, -15.4, 1.0], "r": [-26, 0, 0]},
        {"b": [-0.7, -18.0, -0.7, 0.7, -16.9, 0.7], "uv": uv(3, 0), "glow": True, "p": [0, -16.9, 1.6], "r": [-34, 0, 0]},
    ]
    return tex, boxes
