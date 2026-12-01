"""
Imports wings made in Blockbench (.bbmodel, "free" format) into the Anti-Horizon client and launcher.

Each pack is a folder of wings, one folder per wing holding <name>_wings.bbmodel and <name>_wings_texture.png (and,
for an animated texture, its .png.mcmeta). For each wing this writes:

  textures/cosmetics/wings/<id>.png          its texture (an animated one stays a strip of square frames)
  cosmetics/rigs/<id>.json                    its rig: bones, quads and its "idle" and "flap" animations

in the client's resources and the launcher's dist/, and a list of them (cosmetics/wing-rigs.json) that
cosmetics-art.py puts in the catalog.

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
LIST = os.path.join(LAUNCHER, "cosmetics", "wing-rigs.json")

# Which collection each pack is, and how its wings are named.
SETS = {"anti_horizon_wings": "anti-horizon", "end_wings": "end", "sift_wings": "sift"}
NAMES = {
    "horizon": "Event Horizon Wings", "endstone": "End Stone Wings", "singers_meadow": "Singer's Meadow Wings",
    "sift_blossom": "Sift Blossom Wings", "sift_gate": "Sift Gate Wings",
}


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


def convert(folder, set_id):
    base = os.path.basename(folder)
    model = json.load(open(os.path.join(folder, f"{base}_wings.bbmodel"), encoding="utf-8"))
    tex_path = os.path.join(folder, f"{base}_wings_texture.png")
    res_w, res_h = model["resolution"]["width"], model["resolution"]["height"]
    img = Image.open(tex_path).convert("RGBA")
    frames, frametime = 1, 0
    meta = tex_path + ".mcmeta"
    if os.path.exists(meta):
        anim = json.load(open(meta, encoding="utf-8")).get("animation", {})
        frames = max(1, img.height // (img.width * res_h // res_w))
        frametime = int(anim.get("frametime", 1))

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

    rig = {"tex": [img.width, img.height], "frames": frames, "frametime": frametime,
           "bones": [b[:8] for b in bones], "quads": quads, "anims": anims}
    return rig, img


def main():
    packs = sys.argv[1:]
    if not packs:
        sys.exit(__doc__)
    listed = []
    for pack in packs:
        set_id = SETS.get(os.path.basename(pack.rstrip("/\\")), os.path.basename(pack))
        for name in sorted(os.listdir(pack)):
            folder = os.path.join(pack, name)
            if not os.path.isdir(folder):
                continue
            wid = name.replace("_", "-")
            rig, img = convert(folder, set_id)
            text = json.dumps(rig, separators=(",", ":"))
            for base in (CLIENT_ASSETS, os.path.join(LAUNCHER, "dist")):
                tex_dir = os.path.join(base, "textures", "cosmetics", "wings") if base == CLIENT_ASSETS else os.path.join(base, "cosmetics", "wings")
                rig_dir = os.path.join(base, "cosmetics", "rigs") if base == CLIENT_ASSETS else os.path.join(base, "cosmetics", "rigs")
                os.makedirs(tex_dir, exist_ok=True)
                os.makedirs(rig_dir, exist_ok=True)
                img.save(os.path.join(tex_dir, f"{wid}.png"), optimize=True)
                open(os.path.join(rig_dir, f"{wid}.json"), "w", encoding="utf-8", newline="\n").write(text)
            listed.append({"id": wid, "name": NAMES.get(name, name.replace("_", " ").title() + " Wings"), "set": set_id, "rig": True})
            print(f"  {wid:16} {len(rig['bones']):3} bones {len(rig['quads']):4} quads  anims {sorted(rig['anims'])}  {len(text) // 1024} KB" + (f"  {rig['frames']} frames" if rig["frames"] > 1 else ""))
    os.makedirs(os.path.dirname(LIST), exist_ok=True)
    open(LIST, "w", encoding="utf-8", newline="\n").write(json.dumps(listed, indent=2) + "\n")
    print(f"{len(listed)} wings imported; run cosmetics-art.py next")


if __name__ == "__main__":
    main()
