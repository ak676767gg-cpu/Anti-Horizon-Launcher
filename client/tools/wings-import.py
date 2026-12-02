"""
Imports wings and hats made in Blockbench (.bbmodel, "free" format) into the Anti-Horizon client and launcher.

Each pack is a folder of wings (<set>_wings) or hats (<set>_hats), one folder per piece holding its .bbmodel and
<name>[_wings]_texture.png (and, for an animated texture, its .png.mcmeta). For each piece this writes:

  textures/cosmetics/wings/<id>.png          its texture (an animated one stays a strip of square frames)
  cosmetics/rigs/<id>.json                    its rig: bones, quads and its "idle" (and "flap") animations
  (hats: textures/cosmetics/head/<id>.png and cosmetics/rigs/head/<id>.json)

in the client's resources and the launcher's dist/, and lists of them (cosmetics/wing-rigs.json, head-rigs.json)
that cosmetics-art.py puts in the catalog. Hats are built on Blockbench's player head; wings on its body. Both
share the neck as their origin, so one conversion serves both, drawn with the head's or the body's turn.

The rig is in the space the client draws wings in: the player model's body (1 unit = 1 skin pixel, y down, x to the
player's left, +z behind), with Blockbench's (y up from the feet, x to the player's right) turned into it:
x -> -x, y -> 24 - y, z -> z, and rotations (x, y, z) -> (-x, -y, z). Bones turn about absolute pivots, quads are
absolute rest positions, so a bone's matrix is parent * T(pivot + moved) * R(rest + turned) * S(scaled) * T(-pivot),
applied Z then Y then X like Minecraft's own model parts.

    python tools/wings-import.py <pack folder> [<pack folder> ...]
"""
import json
import os
import re
import shutil
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LAUNCHER = os.path.join(os.path.dirname(ROOT), "anti-horizon")
CLIENT_ASSETS = os.path.join(ROOT, "src", "main", "resources", "assets", "antihorizon")
LISTS = {"wings": os.path.join(LAUNCHER, "cosmetics", "wing-rigs.json"), "head": os.path.join(LAUNCHER, "cosmetics", "head-rigs.json")}

# Which collection each pack is, and how its wings are named.
SETS = {"anti_horizon_wings": "anti-horizon", "end_wings": "end", "sift_wings": "sift", "winter_wings": "winter",
        "winter_hats": "winter"}
NAMES = {
    "horizon": "Event Horizon Wings", "endstone": "End Stone Wings", "singers_meadow": "Singer's Meadow Wings",
    "sift_blossom": "Sift Blossom Wings", "sift_gate": "Sift Gate Wings", "tnt": "TNT Wings",
    "anti_horizon": "Anti-Horizon Wings",
}


def tint(img, frames):
    """The colour a piece's card glows: its first frame's opaque pixels, the vivid ones counting most."""
    first = img.crop((0, 0, img.width, img.height // max(1, frames))).convert("RGB")
    alpha = img.crop((0, 0, img.width, img.height // max(1, frames))).getchannel("A")
    total, acc = 0.0, [0.0, 0.0, 0.0]
    for (r, g, b), a in zip(first.getdata(), alpha.getdata()):
        if a < 200:
            continue
        hi, lo = max(r, g, b), min(r, g, b)
        w = 0.15 + (hi - lo) / 255 * (hi / 255)  # saturation x brightness, with a floor so greys still count
        total += w
        for k, c in enumerate((r, g, b)):
            acc[k] += c * w
    if not total:
        return [216, 188, 141]
    c = [v / total for v in acc]
    # Lifted toward its brightest channel so a glow never reads as mud.
    top = max(c) or 1
    return [round(min(255, v * (230 / top))) for v in c]


def num(v):
    return float(v) if not isinstance(v, (int, float)) else float(v)


def r3(v):
    return round(v, 3) + 0.0


# ---------------------------------------------------------------- geometry

import math


def rot_zyx(p, origin, rot_deg):
    """p turned about origin by rotation (degrees, Blockbench space) applied X, then Y, then Z."""
    x, y, z = p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]
    rx, ry, rz = (math.radians(a) for a in rot_deg)
    # X
    y, z = y * math.cos(rx) - z * math.sin(rx), y * math.sin(rx) + z * math.cos(rx)
    # Y
    x, z = x * math.cos(ry) + z * math.sin(ry), -x * math.sin(ry) + z * math.cos(ry)
    # Z
    x, y = x * math.cos(rz) - y * math.sin(rz), x * math.sin(rz) + y * math.cos(rz)
    return [x + origin[0], y + origin[1], z + origin[2]]


def to_model(p):
    return [-p[0], 24.0 - p[1], p[2]]


# Each face's corners, top-left, top-right, bottom-right, bottom-left as seen from outside (Minecraft's own
# convention for block and Blockbench models), and its outward normal (Blockbench space).
def face_corners(face, a, b):
    x1, y1, z1 = a
    x2, y2, z2 = b
    return {
        "north": ([(x2, y2, z1), (x1, y2, z1), (x1, y1, z1), (x2, y1, z1)], (0, 0, -1)),
        "south": ([(x1, y2, z2), (x2, y2, z2), (x2, y1, z2), (x1, y1, z2)], (0, 0, 1)),
        "east": ([(x2, y2, z2), (x2, y2, z1), (x2, y1, z1), (x2, y1, z2)], (1, 0, 0)),
        "west": ([(x1, y2, z1), (x1, y2, z2), (x1, y1, z2), (x1, y1, z1)], (-1, 0, 0)),
        "up": ([(x1, y2, z1), (x2, y2, z1), (x2, y2, z2), (x1, y2, z2)], (0, 1, 0)),
        "down": ([(x1, y1, z2), (x2, y1, z2), (x2, y1, z1), (x1, y1, z1)], (0, -1, 0)),
    }[face]


# ---------------------------------------------------------------- animations

def simplify(times, values, tol):
    """Drops keyframes that the straight line between their neighbours already gives (within tol)."""
    if len(times) <= 2:
        return times, values
    keep = [0]
    for i in range(1, len(times) - 1):
        a, b = keep[-1], i + 1
        t0, t1 = times[a], times[b]
        f = (times[i] - t0) / (t1 - t0) if t1 > t0 else 0
        if any(abs(values[i][k] - (values[a][k] + (values[b][k] - values[a][k]) * f)) > tol for k in range(3)):
            keep.append(i)
    keep.append(len(times) - 1)
    return [times[i] for i in keep], [values[i] for i in keep]


def interpolate(img, frames, frametime, limit=8192):
    """Minecraft fades between an animated texture's frames when its .mcmeta says "interpolate"; the client and the
    launcher step from frame to frame, so the fades are baked in: k blends per frame (k divides frametime, and the
    strip stays within limit pixels, which every graphics card takes), each shown frametime / k ticks."""
    h = img.height // frames
    k = max((d for d in range(1, frametime + 1) if frametime % d == 0 and frames * d * h <= limit), default=1)
    if k == 1:
        return img, frames, frametime
    src = [img.crop((0, i * h, img.width, (i + 1) * h)) for i in range(frames)]
    out = Image.new("RGBA", (img.width, h * frames * k))
    for i in range(frames):
        a, b = src[i], src[(i + 1) % frames]
        for j in range(k):
            out.paste(Image.blend(a, b, j / k), (0, (i * k + j) * h))
    return out, frames * k, frametime // k


def first(folder, names):
    for n in names:
        if os.path.exists(os.path.join(folder, n)):
            return os.path.join(folder, n)
    sys.exit(f"{folder}: none of {names}")


def convert(folder, set_id):
    base = os.path.basename(folder)
    model = json.load(open(first(folder, [f"{base}_wings.bbmodel", f"{base}_hat.bbmodel", f"{base}.bbmodel"]), encoding="utf-8"))
    tex_path = first(folder, [f"{base}_wings_texture.png", f"{base}_hat_texture.png", f"{base}_texture.png"])
    res_w, res_h = model["resolution"]["width"], model["resolution"]["height"]
    img = Image.open(tex_path).convert("RGBA")
    frames, frametime = 1, 0
    meta = tex_path + ".mcmeta"
    if os.path.exists(meta):
        anim = json.load(open(meta, encoding="utf-8")).get("animation", {})
        frames = max(1, img.height // (img.width * res_h // res_w))
        frametime = int(anim.get("frametime", 1))
        if anim.get("interpolate") and frames > 1:
            img, frames, frametime = interpolate(img, frames, frametime)

    # Bones from the outliner (groups), in order, each knowing its parent.
    bones, by_uuid, element_bone = [], {}, {}

    def walk(node, parent, glowing):
        if isinstance(node, str):
            element_bone[node] = parent
            return
        if node.get("visibility") is False:
            return
        glow = glowing or node.get("name", "").startswith("particle")
        o = [num(v) for v in node.get("origin", [0, 0, 0])]
        r = [num(v) for v in node.get("rotation", [0, 0, 0])]
        p = to_model(o)
        idx = len(bones)
        bones.append([parent, r3(p[0]), r3(p[1]), r3(p[2]), r3(math.radians(-r[0])), r3(math.radians(-r[1])), r3(math.radians(r[2])), 1 if glow else 0, node.get("name", "")])
        by_uuid[node["uuid"]] = idx
        for c in node.get("children", []):
            walk(c, idx, glow)

    for n in model.get("outliner", []):
        walk(n, -1, False)

    quads = []
    for el in model["elements"]:
        if el.get("type", "cube") != "cube" or el.get("visibility") is False:
            continue
        bone = element_bone.get(el["uuid"], -1)
        if bone == -1 and el["uuid"] not in element_bone:
            continue
        a = [num(v) for v in el["from"]]
        b = [num(v) for v in el["to"]]
        a, b = [min(a[i], b[i]) for i in range(3)], [max(a[i], b[i]) for i in range(3)]
        origin = [num(v) for v in el.get("origin", [0, 0, 0])]
        rot = [num(v) for v in el.get("rotation", [0, 0, 0])]
        for face, f in el["faces"].items():
            if f.get("texture") is None:
                continue
            u1, v1, u2, v2 = (num(v) for v in f["uv"])
            if u1 == u2 or v1 == v2:
                continue
            corners, normal = face_corners(face, a, b)
            uvs = [(u1, v1), (u2, v1), (u2, v2), (u1, v2)]
            k = int(f.get("rotation", 0)) // 90 % 4
            uvs = uvs[-k:] + uvs[:-k] if k else uvs
            pts = [to_model(rot_zyx(c, origin, rot)) for c in corners]
            n = to_model(rot_zyx(normal, (0, 0, 0), rot))
            n = [n[0], n[1] - 24.0, n[2]]  # a direction: only the axis flips
            q = [bone]
            for (x, y, z), (u, v) in zip(pts, uvs):
                q += [r3(x), r3(y), r3(z), round(u / res_w, 5), round(v / res_h, 5)]
            q += [r3(n[0]), r3(n[1]), r3(n[2])]
            quads.append(q)

    anims = {}
    for an in model.get("animations", []):
        length = num(an.get("length", 1))
        channels = []
        for uuid, animator in an.get("animators", {}).items():
            if uuid not in by_uuid:
                continue
            bone = by_uuid[uuid]
            for ch_name, kind in (("rotation", 0), ("position", 1), ("scale", 2)):
                kfs = sorted((k for k in animator["keyframes"] if k["channel"] == ch_name), key=lambda k: num(k["time"]))
                if not kfs:
                    continue
                times, values, smooth = [], [], False
                for k in kfs:
                    dp = k["data_points"][0]
                    x, y, z = num(dp.get("x", 0)), num(dp.get("y", 0)), num(dp.get("z", 0))
                    if kind == 0:
                        x, y, z = math.radians(-x), math.radians(-y), math.radians(z)
                    elif kind == 1:
                        x, y = -x, -y
                    times.append(num(k["time"]))
                    values.append([x, y, z])
                    smooth = smooth or k.get("interpolation") == "catmullrom"
                if kind != 0:
                    times, values = simplify(times, values, 0.01)
                flat = []
                for t, v in zip(times, values):
                    flat += [round(t, 4), r3(v[0]) if kind != 0 else round(v[0], 4), r3(v[1]) if kind != 0 else round(v[1], 4), r3(v[2]) if kind != 0 else round(v[2], 4)]
                channels.append([bone, kind, 1 if smooth else 0, flat])
        anims[an["name"]] = {"len": length, "loop": an.get("loop", "loop") == "loop", "ch": channels}

    fh = img.height / frames
    px = img.load()

    def see_through(q):
        us = [q[1 + c * 5 + 3] for c in range(4)]
        vs = [q[1 + c * 5 + 4] for c in range(4)]
        x0, x1 = int(min(us) * img.width), max(int(min(us) * img.width) + 1, int(round(max(us) * img.width)))
        y0, y1 = int(min(vs) * fh), max(int(min(vs) * fh) + 1, int(round(max(vs) * fh)))
        for f in range(frames):
            for y in range(int(f * fh) + y0, min(int(f * fh) + y1, img.height)):
                for x in range(x0, min(x1, img.width)):
                    if 0 < px[x, y][3] < 255:
                        return True
        return False

    clear = [i for i, q in enumerate(quads) if not bones[q[0]][7] and see_through(q)]
    rig = {"tex": [img.width, img.height], "frames": frames, "frametime": frametime,
           "bones": [b[:8] for b in bones], "quads": quads, "anims": anims}
    if clear:
        rig["clear"] = clear
    return rig, img


def main():
    packs = sys.argv[1:]
    if not packs:
        sys.exit(__doc__)
    listed = {}
    for pack in packs:
        pack_name = os.path.basename(pack.rstrip("/\\"))
        kind = "head" if pack_name.endswith("_hats") else "wings"
        set_id = SETS.get(pack_name, pack_name.rsplit("_", 1)[0].replace("_", "-"))
        for name in sorted(os.listdir(pack)):
            folder = os.path.join(pack, name)
            if not os.path.isdir(folder):
                continue
            wid = name.replace("_", "-")
            rig, img = convert(folder, set_id)
            text = json.dumps(rig, separators=(",", ":"))
            for base in (CLIENT_ASSETS, os.path.join(LAUNCHER, "dist")):
                tex_dir = os.path.join(base, "textures", "cosmetics", kind) if base == CLIENT_ASSETS else os.path.join(base, "cosmetics", kind)
                rig_dir = os.path.join(base, "cosmetics", "rigs", *(["head"] if kind == "head" else []))
                os.makedirs(tex_dir, exist_ok=True)
                os.makedirs(rig_dir, exist_ok=True)
                img.save(os.path.join(tex_dir, f"{wid}.png"), optimize=True)
                open(os.path.join(rig_dir, f"{wid}.json"), "w", encoding="utf-8", newline="\n").write(text)
            title = name.replace("_", " ").title() + (" Wings" if kind == "wings" else "")
            listed.setdefault(kind, []).append({"id": wid, "name": NAMES.get(name, title), "set": set_id, "rig": True, "tint": tint(img, rig["frames"])})
            print(f"  {kind:5} {wid:16} {len(rig['bones']):3} bones {len(rig['quads']):4} quads  anims {sorted(rig['anims'])}  {len(text) // 1024} KB"
                  + (f"  {rig['frames']} frames" if rig["frames"] > 1 else "") + (f"  {len(rig['clear'])} see-through" if rig.get("clear") else ""))
    # Only the lists of the kinds given are rewritten (give every pack of a kind at once).
    for kind, items in listed.items():
        os.makedirs(os.path.dirname(LISTS[kind]), exist_ok=True)
        open(LISTS[kind], "w", encoding="utf-8", newline="\n").write(json.dumps(items, indent=2) + "\n")
        print(f"{len(items)} {kind} imported")
    print("run cosmetics-art.py next")


if __name__ == "__main__":
    main()
