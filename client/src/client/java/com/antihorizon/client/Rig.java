package com.antihorizon.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.joml.Matrix4f;

import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * Wings and hats made in Blockbench, brought in by tools/wings-import.py (a hat's id here is "head/<id>"): bones turning about absolute pivots, quads at their
 * rest places (in the player model's body space: skin pixels, y down, +z behind), and the "idle" and "flap"
 * animations. The launcher's preview3d.js plays the same files the same way.
 */
final class Rig {
	/** Per bone: its parent (-1 for none), pivot, rest turn (radians, applied Z then Y then X), whether it glows. */
	final int[] parent;
	final float[] pivot, rest;
	final boolean[] glow;
	final boolean anyGlow;
	/** Per quad, 24 numbers: its bone, four corners (x, y, z, u, v), its normal. */
	final float[] quads;
	/** Per quad, whether its texture is partly see-through (glass): drawn blended, after the solid ones. */
	final boolean[] clear;
	final boolean anyClear;
	final int quadCount, frames, frametime;
	private final Map<String, Anim> anims = new HashMap<>();

	/** One animation: per channel its bone, kind (0 turn, 1 move, 2 scale), whether smooth, keyframes (t, x, y, z...). */
	private record Anim(float length, boolean loop, int[] bone, int[] kind, boolean[] smooth, float[][] keys) {
	}

	private static final Map<String, Rig> LOADED = new HashMap<>();

	/** The rig of these wings, read from the client's resources the first time (null if there isn't one). */
	static Rig of(String id) {
		if (LOADED.containsKey(id)) return LOADED.get(id);
		Rig rig = null;
		try (InputStream in = Rig.class.getResourceAsStream("/assets/antihorizon/cosmetics/rigs/" + id + ".json")) {
			if (in != null) rig = new Rig(JsonParser.parseReader(new InputStreamReader(in, StandardCharsets.UTF_8)).getAsJsonObject());
		} catch (Exception e) {
			AntiHorizonClient.LOG.warn("Couldn't read the {} wings", id, e);
		}
		LOADED.put(id, rig);
		return rig;
	}

	private Rig(JsonObject o) {
		frames = o.has("frames") ? Math.max(1, o.get("frames").getAsInt()) : 1;
		frametime = o.has("frametime") ? Math.max(1, o.get("frametime").getAsInt()) : 1;
		JsonArray bones = o.getAsJsonArray("bones");
		int n = bones.size();
		parent = new int[n];
		pivot = new float[n * 3];
		rest = new float[n * 3];
		glow = new boolean[n];
		boolean any = false;
		for (int i = 0; i < n; i++) {
			JsonArray b = bones.get(i).getAsJsonArray();
			parent[i] = b.get(0).getAsInt();
			for (int k = 0; k < 3; k++) {
				pivot[i * 3 + k] = b.get(1 + k).getAsFloat();
				rest[i * 3 + k] = b.get(4 + k).getAsFloat();
			}
			glow[i] = b.get(7).getAsInt() != 0;
			any |= glow[i];
		}
		anyGlow = any;
		JsonArray qs = o.getAsJsonArray("quads");
		quadCount = qs.size();
		quads = new float[quadCount * 24];
		for (int i = 0; i < quadCount; i++) {
			JsonArray q = qs.get(i).getAsJsonArray();
			for (int k = 0; k < 24; k++) quads[i * 24 + k] = q.get(k).getAsFloat();
		}
		clear = new boolean[quadCount];
		boolean see = false;
		if (o.has("clear")) {
			for (JsonElement e : o.getAsJsonArray("clear")) {
				int i = e.getAsInt();
				if (i >= 0 && i < quadCount) clear[i] = see = true;
			}
		}
		anyClear = see;
		for (Map.Entry<String, JsonElement> e : o.getAsJsonObject("anims").entrySet()) {
			JsonObject a = e.getValue().getAsJsonObject();
			JsonArray ch = a.getAsJsonArray("ch");
			int m = ch.size();
			int[] bone = new int[m], kind = new int[m];
			boolean[] smooth = new boolean[m];
			float[][] keys = new float[m][];
			for (int i = 0; i < m; i++) {
				JsonArray c = ch.get(i).getAsJsonArray();
				bone[i] = c.get(0).getAsInt();
				kind[i] = c.get(1).getAsInt();
				smooth[i] = c.get(2).getAsInt() != 0;
				JsonArray f = c.get(3).getAsJsonArray();
				keys[i] = new float[f.size()];
				for (int k = 0; k < keys[i].length; k++) keys[i][k] = f.get(k).getAsFloat();
			}
			anims.put(e.getKey(), new Anim(a.get("len").getAsFloat(), !a.has("loop") || a.get("loop").getAsBoolean(), bone, kind, smooth, keys));
		}
	}

	/** Every bone's matrix (body space) for an animation ("idle", "flap") at a time in seconds. */
	Matrix4f[] pose(String name, float seconds) {
		int n = parent.length;
		float[] move = new float[n * 3], turn = new float[n * 3], size = new float[n * 3];
		java.util.Arrays.fill(size, 1f);
		Anim a = anims.getOrDefault(name, anims.get("idle"));
		if (a != null) {
			float t = a.loop() ? seconds % a.length() : Math.min(seconds, a.length());
			float[] v = new float[3];
			for (int i = 0; i < a.bone().length; i++) {
				sample(a.keys()[i], t, a.smooth()[i], v);
				float[] into = a.kind()[i] == 0 ? turn : a.kind()[i] == 1 ? move : size;
				int b = a.bone()[i] * 3;
				into[b] = v[0];
				into[b + 1] = v[1];
				into[b + 2] = v[2];
			}
		}
		Matrix4f[] out = new Matrix4f[n];
		for (int i = 0; i < n; i++) {
			int k = i * 3;
			float px = pivot[k], py = pivot[k + 1], pz = pivot[k + 2];
			Matrix4f m = parent[i] >= 0 ? new Matrix4f(out[parent[i]]) : new Matrix4f();
			m.translate(px + move[k], py + move[k + 1], pz + move[k + 2])
					.rotateZ(rest[k + 2] + turn[k + 2]).rotateY(rest[k + 1] + turn[k + 1]).rotateX(rest[k] + turn[k])
					.scale(size[k], size[k + 1], size[k + 2])
					.translate(-px, -py, -pz);
			out[i] = m;
		}
		return out;
	}

	/** A channel's value at time t, straight between keyframes or smoothly (Catmull-Rom), into v. */
	private static void sample(float[] f, float t, boolean smooth, float[] v) {
		int n = f.length / 4;
		if (n == 1 || t <= f[0]) {
			at(f, 0, n, v, 1f, 0);
			return;
		}
		if (t >= f[(n - 1) * 4]) {
			at(f, n - 1, n, v, 1f, 0);
			return;
		}
		int lo = 0, hi = n - 1;
		while (hi - lo > 1) {
			int mid = (lo + hi) >>> 1;
			if (f[mid * 4] <= t) lo = mid;
			else hi = mid;
		}
		float t0 = f[lo * 4], t1 = f[hi * 4], u = t1 > t0 ? (t - t0) / (t1 - t0) : 0f;
		for (int k = 0; k < 3; k++) {
			float a = f[lo * 4 + 1 + k], b = f[hi * 4 + 1 + k];
			if (!smooth) {
				v[k] = a + (b - a) * u;
			} else {
				float p0 = f[Math.max(0, lo - 1) * 4 + 1 + k], p3 = f[Math.min(n - 1, hi + 1) * 4 + 1 + k];
				float u2 = u * u, u3 = u2 * u;
				v[k] = 0.5f * (2 * a + (-p0 + b) * u + (2 * p0 - 5 * a + 4 * b - p3) * u2 + (-p0 + 3 * a - 3 * b + p3) * u3);
			}
		}
	}

	private static void at(float[] f, int i, int n, float[] v, float unused, int unused2) {
		int k = Math.max(0, Math.min(n - 1, i)) * 4;
		v[0] = f[k + 1];
		v[1] = f[k + 2];
		v[2] = f[k + 3];
	}
}
