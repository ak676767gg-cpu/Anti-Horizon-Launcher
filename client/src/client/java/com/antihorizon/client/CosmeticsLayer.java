package com.antihorizon.client;

import com.mojang.blaze3d.vertex.PoseStack;
import com.mojang.blaze3d.vertex.VertexConsumer;
import com.mojang.math.Axis;
import net.minecraft.client.model.player.PlayerModel;
import net.minecraft.client.renderer.SubmitNodeCollector;
import net.minecraft.client.renderer.entity.RenderLayerParent;
import net.minecraft.client.renderer.entity.layers.RenderLayer;
import net.minecraft.client.renderer.entity.state.AvatarRenderState;
import net.minecraft.client.renderer.rendertype.RenderType;
import net.minecraft.client.renderer.rendertype.RenderTypes;
import net.minecraft.client.renderer.texture.OverlayTexture;
import net.minecraft.core.component.DataComponents;
import net.minecraft.resources.Identifier;

/**
 * Draws a player's Anti-Horizon wings and head piece. Everything is plain textured quads handed to the game's own
 * renderer, in the player model's space (1 unit = 1 texel of the skin), so they move with the body and the head.
 */
public final class CosmeticsLayer extends RenderLayer<AvatarRenderState, PlayerModel> {
	private static final int FULL_BRIGHT = 0xF000F0;
	private static final float DEG = (float) Math.PI / 180f;

	public CosmeticsLayer(RenderLayerParent<AvatarRenderState, PlayerModel> parent) {
		super(parent);
	}

	/** Closer than this (blocks, squared) a cape's disk moves and wings glow; past FAR_SQ capes and head pieces aren't drawn. */
	private static final float NEAR_SQ = 16 * 16, GLOW_SQ = 32 * 32, FAR_SQ = 64 * 64;

	@Override
	public void submit(PoseStack pose, SubmitNodeCollector nodes, int light, AvatarRenderState state, float yRot, float xRot) {
		if (state.isInvisible) return;
		Cosmetics.Look look = Cosmetics.ofEntity(state.id);
		if (look == null) return;
		// Far away the detail can't be seen, so less is drawn there: busy servers stay smooth.
		double d2 = state.distanceToCameraSq;
		// Elytra replace the cape. Wings replace elytra (ElytraMixin hides them) and fly as them.
		boolean elytra = state.chestEquipment.has(DataComponents.GLIDER);
		if (look.cape() != null && state.showCape && !elytra && d2 < FAR_SQ) cape(pose, nodes, light, state, look.cape(), d2 < NEAR_SQ);
		if (look.wings() != null) {
			if (Cosmetics.rigged(look.wings())) rigWings(pose, nodes, light, state, look.wings(), d2 < GLOW_SQ);
			else wings(pose, nodes, light, state, look.wings(), d2 < GLOW_SQ);
		}
		if (look.head() != null && d2 < FAR_SQ) {
			if ("rig".equals(Cosmetics.kind(look.head()))) rigHead(pose, nodes, light, state, look.head(), d2 < GLOW_SQ);
			else head(pose, nodes, light, state, look.head());
		}
	}

	// ---------------------------------------------------------------- cape

	private static final int COLS = 24, ROWS = 38;
	/** Seconds for the disk to turn once around the hole. */
	private static final float TURN_SECONDS = 8f;

	/**
	 * The cape, hung and swung exactly as Minecraft's own (PlayerCapeModel: 2 pixels behind the body, then its lean and
	 * flap). Its outside is the sharp face picture, dimmed where the disk is, with a copy turning around the black hole
	 * added on top as light, over the disk only: the disk goes round and round while the hole, the bright ring right
	 * around it, the jet and the sky stay where they are. Added light can't put dark gaps in the disk, and at any
	 * moment the two add up to the picture's own brightness.
	 */
	private void cape(PoseStack pose, SubmitNodeCollector nodes, int light, AvatarRenderState s, String id, boolean near) {
		Cosmetics.Flow flow = Cosmetics.flow(id);
		Cosmetics.Clip clip = Cosmetics.clip(id);
		Identifier face = Cosmetics.face(id, s.distanceToCameraSq > 36);
		if ((flow == null && clip == null) || face == null) return;
		Identifier sheet = Cosmetics.texture("cape", id);
		pose.pushPose();
		if (!s.chestEquipment.isEmpty()) pose.translate(0f, -0.053125f, 0.06875f); // over a chestplate, like Minecraft's
		getParentModel().body.translateAndRotate(pose);
		pose.translate(0f, 0f, 0.125f);
		pose.mulPose(Axis.XP.rotationDegrees(6f + s.capeLean / 2f + s.capeFlap));
		pose.mulPose(Axis.ZP.rotationDegrees(s.capeLean2 / 2f));
		pose.mulPose(Axis.YP.rotationDegrees(180f - s.capeLean2 / 2f));
		pose.scale(1 / 16f, 1 / 16f, 1 / 16f);
		double now = (System.nanoTime() / 1_000_000L % 3_600_000L) / 1000.0;
		float turn = flow == null ? 0f : (float) (2 * Math.PI * ((now / TURN_SECONDS) % 1.0)) * flow.spin();
		nodes.submitCustomGeometry(pose, RenderTypes.entitySolid(sheet), (p, vc) -> capeShell(p, vc, light));
		if (!near) {
			// Further away: its still picture, one quad (no moving disk, no clip to decode).
			nodes.submitCustomGeometry(pose, RenderTypes.entitySolid(face), (p, vc) -> plainFace(p, vc, light, -1f, -1));
			pose.popPose();
			return;
		}
		if (clip != null) {
			// A live cape: the clip's frame now, and the next one faded in over it; its still until the clip is here.
			ClipCape.Frame fr = ClipCape.frame(id, clip);
			Identifier a = fr != null ? fr.a() : face;
			nodes.submitCustomGeometry(pose, RenderTypes.entitySolid(a), (p, vc) -> plainFace(p, vc, light, -1f, -1));
			if (fr != null && fr.b() != null && fr.t() > 0.01f) {
				int over = (Math.round(fr.t() * 255f) << 24) | 0xFFFFFF;
				nodes.submitCustomGeometry(pose, RenderTypes.entityTranslucent(fr.b()), (p, vc) -> plainFace(p, vc, light, -1.02f, over));
			}
			pose.popPose();
			return;
		}
		nodes.submitCustomGeometry(pose, RenderTypes.entitySolid(face), (p, vc) -> capeFace(p, vc, light, flow, turn, -1f, false));
		nodes.submitCustomGeometry(pose, RenderTypes.eyes(face), (p, vc) -> capeFace(p, vc, FULL_BRIGHT, flow, turn, -1.02f, true));
		pose.popPose();
	}

	/** The whole outside, once, at depth z and this colour (a live cape's frame). */
	private static void plainFace(PoseStack.Pose p, VertexConsumer vc, int light, float z, int colour) {
		vertex(p, vc, -5, 0, z, 0, 0, light, colour, 0, 0, -1);
		vertex(p, vc, 5, 0, z, 1, 0, light, colour, 0, 0, -1);
		vertex(p, vc, 5, 16, z, 1, 1, light, colour, 0, 0, -1);
		vertex(p, vc, -5, 16, z, 0, 1, light, colour, 0, 0, -1);
		vertex(p, vc, -5, 0, z, 0, 0, light, colour, 0, 0, 1);
		vertex(p, vc, -5, 16, z, 0, 1, light, colour, 0, 0, 1);
		vertex(p, vc, 5, 16, z, 1, 1, light, colour, 0, 0, 1);
		vertex(p, vc, 5, 0, z, 1, 0, light, colour, 0, 0, 1);
	}

	/** The inside and the edges, still, from Minecraft's cape layout (64 x 32). The box is (-5, 0, -1) to (5, 16, 0). */
	private static void capeShell(PoseStack.Pose p, VertexConsumer vc, int light) {
		float u = 1 / 64f, v = 1 / 32f;
		both(p, vc, light, 5, 0, 0, -5, 0, 0, -5, 16, 0, 5, 16, 0, 12 * u, 1 * v, 22 * u, 17 * v, 0, 0, 1);       // inside
		both(p, vc, light, -5, 0, -1, -5, 0, 0, -5, 16, 0, -5, 16, -1, 0, 1 * v, 1 * u, 17 * v, -1, 0, 0);       // sides
		both(p, vc, light, 5, 0, 0, 5, 0, -1, 5, 16, -1, 5, 16, 0, 11 * u, 1 * v, 12 * u, 17 * v, 1, 0, 0);
		both(p, vc, light, -5, 0, 0, 5, 0, 0, 5, 0, -1, -5, 0, -1, 1 * u, 0, 11 * u, 1 * v, 0, -1, 0);           // top
		both(p, vc, light, -5, 16, -1, 5, 16, -1, 5, 16, 0, -5, 16, 0, 11 * u, 0, 21 * u, 1 * v, 0, 1, 0);       // bottom
	}

	/**
	 * The outside at depth z on a grid: the still picture dimmed where the disk is, or (turning) the turned copy, as
	 * light, only where the disk is. Seen from behind, the face's left edge (u = 0) is the player's left: x = -5 here.
	 */
	private static void capeFace(PoseStack.Pose p, VertexConsumer vc, int light, Cosmetics.Flow f, float turn, float z, boolean turning) {
		float[] g = grid(f, turn);
		float mix = f.mix();
		int w = (COLS + 1) * 3;
		for (int j = 0; j < ROWS; j++) {
			float y0 = 16f * j / ROWS, y1 = 16f * (j + 1) / ROWS;
			for (int i = 0; i < COLS; i++) {
				int a = j * w + i * 3, b = a + 3, d = a + w, c = d + 3;
				if (turning && g[a + 2] + g[b + 2] + g[c + 2] + g[d + 2] == 0) continue; // nothing of the disk here
				float x0 = -5 + 10f * i / COLS, x1 = -5 + 10f * (i + 1) / COLS;
				corner(p, vc, g, a, x0, y0, z, light, mix, turning, -1);
				corner(p, vc, g, b, x1, y0, z, light, mix, turning, -1);
				corner(p, vc, g, c, x1, y1, z, light, mix, turning, -1);
				corner(p, vc, g, d, x0, y1, z, light, mix, turning, -1);
				corner(p, vc, g, a, x0, y0, z, light, mix, turning, 1);
				corner(p, vc, g, d, x0, y1, z, light, mix, turning, 1);
				corner(p, vc, g, c, x1, y1, z, light, mix, turning, 1);
				corner(p, vc, g, b, x1, y0, z, light, mix, turning, 1);
			}
		}
	}

	private static void corner(PoseStack.Pose p, VertexConsumer vc, float[] g, int k, float x, float y, float z, int light, float mix, boolean turning, int nz) {
		float m = g[k + 2] * mix;
		int v = Math.round((turning ? m : 1f - m) * 255f);
		int colour = 0xFF000000 | v << 16 | v << 8 | v;
		vertex(p, vc, x, y, z, turning ? g[k] : (x + 5) / 10f, turning ? g[k + 1] : y / 16f, light, colour, 0, 0, nz);
	}

	private static final java.util.Map<Cosmetics.Flow, float[]> GRIDS = new java.util.HashMap<>();
	private static final java.util.Map<Cosmetics.Flow, Float> GRID_TURNS = new java.util.HashMap<>();

	/**
	 * Where the disk shows at every grid point (u, v, amount), worked out once per frame for each cape and shared by
	 * both passes and everyone wearing it.
	 */
	private static float[] grid(Cosmetics.Flow f, float turn) {
		float[] g = GRIDS.computeIfAbsent(f, k -> new float[(COLS + 1) * (ROWS + 1) * 3]);
		Float was = GRID_TURNS.get(f);
		if (was == null || was != turn) {
			for (int j = 0; j <= ROWS; j++)
				for (int i = 0; i <= COLS; i++) disk(f, i / (float) COLS, j / (float) ROWS, turn, g, (j * (COLS + 1) + i) * 3);
			GRID_TURNS.put(f, turn);
		}
		return g;
	}

	/**
	 * For the point (s, t) of the cape's face: where on the picture the turning disk shows there, and how much of it
	 * (0 at the hole and its ring, and out where the disk ends). The point is taken into the disk's own plane (untilted
	 * and unflattened), turned around the hole and brought back. The same sums are in the launcher's preview3d.js.
	 */
	static void disk(Cosmetics.Flow f, float s, float t, float turn, float[] out, int o) {
		float aspect = 1.6f;
		float dx = s - f.x(), dy = (t - f.y()) * aspect;
		float tilt = f.tilt() * DEG, ca = (float) Math.cos(tilt), sa = (float) Math.sin(tilt);
		float ex = dx * ca + dy * sa, ey = (-dx * sa + dy * ca) / f.ratio();
		float r = (float) Math.sqrt(ex * ex + ey * ey);
		// The hole and its bright ring stay still: measured on the picture, so that part is round.
		float inner = smooth(((float) Math.sqrt(dx * dx + dy * dy) - f.hole() * 1.15f) / (f.hole() * 0.45f));
		float outer = 1f - smooth((r - f.outer() * 0.6f) / (f.outer() * 0.4f));
		float c = (float) Math.cos(turn), sn = (float) Math.sin(turn);
		float rx = ex * c - ey * sn, ry = (ex * sn + ey * c) * f.ratio();
		float u = f.x() + rx * ca - ry * sa, v = f.y() + (rx * sa + ry * ca) / aspect;
		// Fade out where the turned copy would show something from off the edge of the picture.
		float edge = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v));
		out[o] = u;
		out[o + 1] = v;
		out[o + 2] = inner * outer * smooth(edge / 0.22f);
	}

	private static float smooth(float x) {
		x = Math.max(0f, Math.min(1f, x));
		return x * x * (3 - 2 * x);
	}

	// ---------------------------------------------------------------- wings

	/**
	 * Jointed wings in Minecraft's pixel style (after Fantastic Wings): three pieces per wing, shoulder, forearm and
	 * hand, each a sheet of feathers hanging from its bone. Per piece: width and height in skin pixels, then its place
	 * in the 64x64 atlas (x, width, height in texels). Same numbers in the art script and the launcher's preview3d.js.
	 */
	/** How much wider than the art the wings are drawn. */
	private static final float WIDE = 1.25f;
	private static final float[][] PIECES = {{6 * WIDE, 12, 0, 12, 24}, {8 * WIDE, 15, 12, 16, 30}, {11 * WIDE, 18, 28, 22, 36}};
	/**
	 * Each piece's turn back and lift up (degrees) from the one before: standing (on the back, out to the sides, the
	 * tips about level with the shoulders), open (moving, and spread wide when flying, as elytra), crouching (folded).
	 */
	private static final float[][] REST = {{26, 16}, {14, -6}, {12, -12}};
	private static final float[][] SPREAD = {{4, 10}, {2, 2}, {2, -4}};
	private static final float[][] TUCK = {{64, 6}, {34, -14}, {26, -24}};

	private void wings(PoseStack pose, SubmitNodeCollector nodes, int light, AvatarRenderState s, String id, boolean near) {
		float t = s.ageInTicks;
		float moving = Math.min(1f, s.walkAnimationSpeed * 1.5f);
		boolean flying = s.fallFlyingTimeInTicks > 0;
		// On the back at rest, a little more open on the move; flying (as elytra) they spread wide and beat; folded in
		// when crouching.
		float open = flying ? 1f : 0.3f * moving;
		float rate = flying ? 0.32f : 0.07f + 0.14f * moving;
		float beat = flying ? 14f : 3f + 7f * moving;
		RenderType type = RenderTypes.entityCutout(Cosmetics.texture("wings", id));
		// The glow layer: drawn again on top as light, pulsing gently (close by only).
		RenderType glow = near && Cosmetics.glows(id) ? RenderTypes.eyes(Cosmetics.texture("wings", id + "-glow")) : null;
		int pulse = grey(0.78f + 0.22f * (float) Math.sin(t * 0.12f));

		pose.pushPose();
		getParentModel().body.translateAndRotate(pose);
		pose.scale(1 / 16f, 1 / 16f, 1 / 16f);
		for (int side = -1; side <= 1; side += 2) {
			pose.pushPose();
			// The shoulder blades, just off the back (+z is behind), further out over a chestplate.
			pose.translate(side * 1.5f, 2.0f, s.chestEquipment.isEmpty() ? 2.4f : 3.3f);
			for (int k = 0; k < 3; k++) {
				float yaw = s.isCrouching ? TUCK[k][0] : REST[k][0] + (SPREAD[k][0] - REST[k][0]) * open;
				float roll = s.isCrouching ? TUCK[k][1] : REST[k][1] + (SPREAD[k][1] - REST[k][1]) * open;
				// The beat runs out from the shoulder to the tip, each piece a little behind the last.
				roll += (float) Math.sin(t * rate - k * 0.7f) * beat * (k == 0 ? 1f : 0.7f);
				if (k > 0) pose.translate(side * PIECES[k - 1][0], 0, 0);
				pose.mulPose(Axis.YP.rotationDegrees(-side * yaw)); // back
				pose.mulPose(Axis.ZP.rotationDegrees(-side * roll)); // up (-y is up)
				float[] pc = PIECES[k];
				float x = side * pc[0], top = -0.5f, bottom = pc[1];
				float u0 = pc[2] / 64f, u1 = (pc[2] + pc[3]) / 64f, v1 = pc[4] / 64f;
				nodes.submitCustomGeometry(pose, type, (p, vc) -> both(p, vc, light, 0, top, 0, x, top, 0, x, bottom, 0, 0, bottom, 0, u0, 0, u1, v1, 0, 0, 1));
				if (glow != null) {
					nodes.submitCustomGeometry(pose, glow, (p, vc) -> bothLit(p, vc, pulse, 0, top, 0, x, top, 0, x, bottom, 0, 0, bottom, 0, u0, 0, u1, v1, 0, 0, 1));
				}
			}
			pose.popPose();
		}
		pose.popPose();
	}

	// ---------------------------------------------------------------- rigged wings

	/**
	 * Wings made in Blockbench (Rig.java): their "idle" animation, or "flap" while flying (they stand in for elytra).
	 * Sparkle particles glow, close by only. Every face is drawn from both sides.
	 */
	private void rigWings(PoseStack pose, SubmitNodeCollector nodes, int light, AvatarRenderState s, String id, boolean near) {
		Rig rig = Rig.of(id);
		if (rig == null) return;
		boolean flying = s.fallFlyingTimeInTicks > 0;
		org.joml.Matrix4f[] bones = rig.pose(flying ? "flap" : "idle", s.ageInTicks / 20f);
		int frame = rig.frames > 1 ? (int) (s.ageInTicks / rig.frametime) % rig.frames : 0;
		Identifier tex = Cosmetics.texture("wings", id);
		pose.pushPose();
		getParentModel().body.translateAndRotate(pose);
		pose.scale(1 / 16f, 1 / 16f, 1 / 16f);
		if (!s.chestEquipment.isEmpty()) pose.translate(0f, 0f, 1f); // out over a chestplate
		rigPasses(pose, nodes, rig, bones, frame, tex, light, near);
		pose.popPose();
	}

	/** A hat made in Blockbench, on the head, playing its idle animation. */
	private void rigHead(PoseStack pose, SubmitNodeCollector nodes, int light, AvatarRenderState s, String id, boolean near) {
		Rig rig = Rig.of("head/" + id);
		if (rig == null) return;
		org.joml.Matrix4f[] bones = rig.pose("idle", s.ageInTicks / 20f);
		int frame = rig.frames > 1 ? (int) (s.ageInTicks / rig.frametime) % rig.frames : 0;
		pose.pushPose();
		getParentModel().head.translateAndRotate(pose);
		pose.scale(1 / 16f, 1 / 16f, 1 / 16f);
		rigPasses(pose, nodes, rig, bones, frame, Cosmetics.texture("head", id), light, near);
		pose.popPose();
	}

	/** Solid faces, then see-through ones blended over them, then (close by) the glowing sparkles. */
	private static void rigPasses(PoseStack pose, SubmitNodeCollector nodes, Rig rig, org.joml.Matrix4f[] bones, int frame, Identifier tex, int light, boolean near) {
		nodes.submitCustomGeometry(pose, RenderTypes.entityCutout(tex), (p, vc) -> rigQuads(p, vc, rig, bones, frame, light, PASS_SOLID));
		if (rig.anyClear) nodes.submitCustomGeometry(pose, RenderTypes.entityTranslucent(tex), (p, vc) -> rigQuads(p, vc, rig, bones, frame, light, PASS_CLEAR));
		if (near && rig.anyGlow) nodes.submitCustomGeometry(pose, RenderTypes.eyes(tex), (p, vc) -> rigQuads(p, vc, rig, bones, frame, FULL_BRIGHT, PASS_GLOW));
	}

	private static final int PASS_SOLID = 0, PASS_CLEAR = 1, PASS_GLOW = 2;

	private static void rigQuads(PoseStack.Pose p, VertexConsumer vc, Rig rig, org.joml.Matrix4f[] bones, int frame, int light, int pass) {
		float[] q = rig.quads;
		org.joml.Vector3f a = new org.joml.Vector3f(), n = new org.joml.Vector3f();
		float[] xyz = new float[12];
		float fr = rig.frames;
		for (int i = 0; i < rig.quadCount; i++) {
			int o = i * 24, b = (int) q[o];
			boolean glow = rig.glow[b];
			if (pass == PASS_GLOW ? !glow : glow || rig.clear[i] != (pass == PASS_CLEAR)) continue;
			org.joml.Matrix4f m = bones[b];
			for (int c = 0; c < 4; c++) {
				int k = o + 1 + c * 5;
				m.transformPosition(q[k], q[k + 1], q[k + 2], a);
				xyz[c * 3] = a.x;
				xyz[c * 3 + 1] = a.y;
				xyz[c * 3 + 2] = a.z;
			}
			m.transformDirection(q[o + 21], q[o + 22], q[o + 23], n);
			n.normalize();
			// Both windings, as the cutout and glow passes cull back faces; the blended pass doesn't cull, and one
			// winding there keeps glass from being drawn twice over (twice as dark).
			for (int side = 0; side < (pass == PASS_CLEAR ? 1 : 2); side++) {
				for (int c = 0; c < 4; c++) {
					int cc = side == 0 ? c : 3 - c, k = o + 1 + cc * 5;
					float v = rig.frames > 1 ? (frame + q[k + 4]) / fr : q[k + 4];
					float sgn = side == 0 ? 1f : -1f;
					vertex(p, vc, xyz[cc * 3], xyz[cc * 3 + 1], xyz[cc * 3 + 2], q[k + 3], v, light, -1, n.x * sgn, n.y * sgn, n.z * sgn);
				}
			}
		}
	}

	// ---------------------------------------------------------------- head

	// The three little worlds of Orbit: size, distance, the tilt of its path (x, z), speed (degrees a tick), start.
	private static final float[][] PLANETS = {{1.3f, 7.6f, 14, 8, 2.2f, 0}, {1.0f, 6.4f, -22, -12, 3.1f, 120}, {0.7f, 8.8f, 30, 20, 1.6f, 240}};
	private static final int STARS = 10;

	/** Same shapes and motion as the launcher's preview3d.js; the kinds are described in cosmetics_extra.py. */
	private void head(PoseStack pose, SubmitNodeCollector nodes, int light, AvatarRenderState s, String id) {
		float t = s.ageInTicks;
		Identifier tex = Cosmetics.texture("head", id);
		pose.pushPose();
		getParentModel().head.translateAndRotate(pose);
		pose.scale(1 / 16f, 1 / 16f, 1 / 16f);
		switch (Cosmetics.kind(id)) {
			case "halo" -> {
				// A glowing white ring floating above the head, bobbing gently.
				pose.translate(0, -11.6f + (float) Math.sin(t * 0.08f) * 0.35f, 0);
				nodes.submitCustomGeometry(pose, RenderTypes.eyes(tex), (p, vc) -> torus(p, vc, 4.4f, 0.55f, -1, 40, 8));
			}
			case "accretion" -> {
				// A black hole's disk around the head: tilted, turning slowly, glowing.
				pose.translate(0, -4.5f, 0);
				pose.mulPose(Axis.XP.rotationDegrees(18f));
				pose.mulPose(Axis.ZP.rotationDegrees(-9f));
				pose.mulPose(Axis.YP.rotationDegrees(t * 1.8f));
				nodes.submitCustomGeometry(pose, RenderTypes.eyes(tex), (p, vc) -> disk(p, vc, 11f, 0.6f, -1));
			}
			case "orbit" -> {
				// Three little worlds going round the head on tilted paths, each turning as it goes.
				RenderType type = RenderTypes.entityCutout(tex);
				for (int i = 0; i < PLANETS.length; i++) {
					float[] pl = PLANETS[i];
					float h = pl[0], u0 = i * 8 / 32f, u1 = (i * 8 + 8) / 32f;
					pose.pushPose();
					pose.translate(0, -5, 0);
					pose.mulPose(Axis.XP.rotationDegrees(pl[2]));
					pose.mulPose(Axis.ZP.rotationDegrees(pl[3]));
					pose.mulPose(Axis.YP.rotationDegrees(pl[5] + t * pl[4]));
					pose.translate(pl[1], 0, 0);
					pose.mulPose(Axis.YP.rotationDegrees(t * 4));
					pose.mulPose(Axis.XP.rotationDegrees(t * 2.5f));
					nodes.submitCustomGeometry(pose, type, (p, vc) -> box(p, vc, light, -h, -h, -h, h, h, h, new float[] {u0, 0, u1, 1}));
					pose.popPose();
				}
			}
			case "stars" -> {
				// A ring of four-pointed stars turning around the top of the head, each twinkling.
				RenderType type = RenderTypes.eyes(tex);
				for (int i = 0; i < STARS; i++) {
					float size = 1.9f * (0.75f + 0.3f * (float) Math.sin(t * 0.22f + i * 1.9f));
					int tw = grey(0.7f + 0.3f * (float) Math.sin(t * 0.3f + i * 2.3f));
					float a = t * 1.2f + i * 360f / STARS;
					pose.pushPose();
					pose.translate(0, -9.8f + (float) Math.sin(t * 0.07f + i) * 0.35f, 0);
					pose.mulPose(Axis.YP.rotationDegrees(a));
					pose.translate(5.4f, 0, 0);
					pose.mulPose(Axis.YP.rotationDegrees(-a));
					nodes.submitCustomGeometry(pose, type, (p, vc) -> {
						bothLit(p, vc, tw, -size, -size, 0, size, -size, 0, size, size, 0, -size, size, 0, 0, 0, 1, 1, 0, 0, -1);
						bothLit(p, vc, tw, 0, -size, -size, 0, -size, size, 0, size, size, 0, size, -size, 0, 0, 1, 1, 1, 0, 0);
					});
					pose.popPose();
				}
			}
			case "singularity" -> {
				// A tiny black hole above the head: a black core, its photon ring (two, so it reads from any side)
				// and a hot disk turning around it.
				pose.translate(0, -14.2f + (float) Math.sin(t * 0.06f) * 0.4f, 0);
				nodes.submitCustomGeometry(pose, RenderTypes.entitySolid(Cosmetics.texture("head", id + "-core")), (p, vc) -> sphere(p, vc, 1.7f, FULL_BRIGHT));
				RenderType ring = RenderTypes.eyes(Cosmetics.texture("head", id + "-ring"));
				pose.pushPose();
				pose.mulPose(Axis.XP.rotationDegrees(90));
				nodes.submitCustomGeometry(pose, ring, (p, vc) -> torus(p, vc, 2.0f, 0.16f, -1, 32, 6));
				pose.mulPose(Axis.ZP.rotationDegrees(90));
				nodes.submitCustomGeometry(pose, ring, (p, vc) -> torus(p, vc, 2.0f, 0.16f, grey(0.55f), 32, 6));
				pose.popPose();
				pose.mulPose(Axis.XP.rotationDegrees(24f));
				pose.mulPose(Axis.ZP.rotationDegrees(-8f));
				pose.mulPose(Axis.YP.rotationDegrees(t * 3f));
				RenderType disk = RenderTypes.eyes(tex);
				// Drawn twice: the disk is brighter than the accretion ring's.
				nodes.submitCustomGeometry(pose, disk, (p, vc) -> disk(p, vc, 6.0f, 2.2f / 6.0f, -1));
				nodes.submitCustomGeometry(pose, disk, (p, vc) -> disk(p, vc, 6.0f, 2.2f / 6.0f, grey(0.7f)));
			}
			case "model" -> {
				// Boxes from the catalog: horns, ears, a hat. Some glow.
				RenderType solid = RenderTypes.entityCutout(tex), lit = RenderTypes.eyes(tex);
				int shine = grey(0.85f + 0.15f * (float) Math.sin(t * 0.15f));
				for (Cosmetics.Box bx : Cosmetics.boxes(id)) {
					float[] b = bx.b(), pv = bx.pivot(), r = bx.turn();
					pose.pushPose();
					pose.translate(pv[0], pv[1], pv[2]);
					pose.mulPose(Axis.ZP.rotationDegrees(r[2]));
					pose.mulPose(Axis.YP.rotationDegrees(r[1]));
					pose.mulPose(Axis.XP.rotationDegrees(r[0]));
					pose.translate(-pv[0], -pv[1], -pv[2]);
					if (bx.glow()) {
						nodes.submitCustomGeometry(pose, lit, (p, vc) -> litBox(p, vc, shine, b[0], b[1], b[2], b[3], b[4], b[5], bx.uv()));
					} else {
						nodes.submitCustomGeometry(pose, solid, (p, vc) -> box(p, vc, light, b[0], b[1], b[2], b[3], b[4], b[5], bx.uv()));
					}
					pose.popPose();
				}
			}
			default -> {
			}
		}
		pose.popPose();
	}

	/** An opaque grey (all channels k): as a vertex colour on light, it dims it. */
	private static int grey(float k) {
		int v = Math.max(0, Math.min(255, Math.round(k * 255)));
		return 0xFF000000 | v << 16 | v << 8 | v;
	}

	/** A ring lying flat (in x-z), radius r around the middle, tube radius a, textured across the tube. */
	private static void torus(PoseStack.Pose p, VertexConsumer vc, float r, float a, int colour, int n, int m) {
		for (int i = 0; i < n; i++) {
			for (int j = 0; j < m; j++) {
				float[] q0 = ring(r, a, i, j, n, m), q1 = ring(r, a, i + 1, j, n, m), q2 = ring(r, a, i + 1, j + 1, n, m), q3 = ring(r, a, i, j + 1, n, m);
				float u0 = i / (float) n, u1 = (i + 1) / (float) n, v0 = j / (float) m, v1 = (j + 1) / (float) m;
				vertex(p, vc, q0[0], q0[1], q0[2], u0, v0, FULL_BRIGHT, colour, q0[3], q0[4], q0[5]);
				vertex(p, vc, q1[0], q1[1], q1[2], u1, v0, FULL_BRIGHT, colour, q1[3], q1[4], q1[5]);
				vertex(p, vc, q2[0], q2[1], q2[2], u1, v1, FULL_BRIGHT, colour, q2[3], q2[4], q2[5]);
				vertex(p, vc, q3[0], q3[1], q3[2], u0, v1, FULL_BRIGHT, colour, q3[3], q3[4], q3[5]);
			}
		}
	}

	private static float[] ring(float r, float a, int i, int j, int n, int m) {
		double u = 2 * Math.PI * i / n, v = 2 * Math.PI * j / m;
		float cu = (float) Math.cos(u), su = (float) Math.sin(u), cv = (float) Math.cos(v), sv = (float) Math.sin(v);
		return new float[] {(r + a * cv) * cu, a * sv, (r + a * cv) * su, cv * cu, sv, cv * su};
	}

	/** A flat ring in x-z from inner * r to r, the texture mapped from its middle (a disk seen from above). */
	private static void disk(PoseStack.Pose p, VertexConsumer vc, float r, float innerFrac, int colour) {
		int n = 48;
		float inner = innerFrac * r;
		for (int i = 0; i < n; i++) {
			double a0 = 2 * Math.PI * i / n, a1 = 2 * Math.PI * (i + 1) / n;
			float c0 = (float) Math.cos(a0), s0 = (float) Math.sin(a0), c1 = (float) Math.cos(a1), s1 = (float) Math.sin(a1);
			float k = inner / r;
			// Outer and inner edge of this slice, with the texture mapped from its centre.
			float[][] pts = {
				{c0 * r, s0 * r, 0.5f + c0 * 0.5f, 0.5f + s0 * 0.5f},
				{c1 * r, s1 * r, 0.5f + c1 * 0.5f, 0.5f + s1 * 0.5f},
				{c1 * inner, s1 * inner, 0.5f + c1 * 0.5f * k, 0.5f + s1 * 0.5f * k},
				{c0 * inner, s0 * inner, 0.5f + c0 * 0.5f * k, 0.5f + s0 * 0.5f * k},
			};
			for (int face = 0; face < 2; face++) {
				for (int v = 0; v < 4; v++) {
					float[] q = pts[face == 0 ? v : 3 - v];
					vertex(p, vc, q[0], 0, q[1], q[2], q[3], FULL_BRIGHT, colour, 0, face == 0 ? -1 : 1, 0);
				}
			}
		}
	}

	/** A ball of radius r (for the black core: its texture is plain black). */
	private static void sphere(PoseStack.Pose p, VertexConsumer vc, float r, int light) {
		int n = 14, m = 9;
		for (int i = 0; i < n; i++) {
			for (int j = 0; j < m; j++) {
				float[][] q = {ball(r, i, j, n, m), ball(r, i + 1, j, n, m), ball(r, i + 1, j + 1, n, m), ball(r, i, j + 1, n, m)};
				for (float[] v : q) vertex(p, vc, v[0], v[1], v[2], 0.5f, 0.5f, light, v[0] / r, v[1] / r, v[2] / r);
			}
		}
	}

	private static float[] ball(float r, int i, int j, int n, int m) {
		double u = 2 * Math.PI * i / n, v = Math.PI * j / m - Math.PI / 2;
		return new float[] {(float) (r * Math.cos(v) * Math.cos(u)), (float) (r * Math.sin(v)), (float) (r * Math.cos(v) * Math.sin(u))};
	}

	/** A box drawn as light (for glowing parts): every face at full brightness, dimmed by `colour`. */
	private static void litBox(PoseStack.Pose p, VertexConsumer vc, int colour, float x0, float y0, float z0, float x1, float y1, float z1, float[] uv) {
		float u0 = uv[0], v0 = uv[1], u1 = uv[2], v1 = uv[3];
		float[][][] faces = {
			{{x0, y0, z0}, {x1, y0, z0}, {x1, y1, z0}, {x0, y1, z0}}, {{x1, y0, z1}, {x0, y0, z1}, {x0, y1, z1}, {x1, y1, z1}},
			{{x0, y0, z1}, {x0, y0, z0}, {x0, y1, z0}, {x0, y1, z1}}, {{x1, y0, z0}, {x1, y0, z1}, {x1, y1, z1}, {x1, y1, z0}},
			{{x0, y0, z1}, {x1, y0, z1}, {x1, y0, z0}, {x0, y0, z0}}, {{x0, y1, z0}, {x1, y1, z0}, {x1, y1, z1}, {x0, y1, z1}},
		};
		float[][] uvs = {{u0, v0}, {u1, v0}, {u1, v1}, {u0, v1}};
		for (float[][] f : faces) {
			for (int k = 0; k < 4; k++) vertex(p, vc, f[k][0], f[k][1], f[k][2], uvs[k][0], uvs[k][1], FULL_BRIGHT, colour, 0, -1, 0);
		}
	}

	/** A quad seen from both sides, drawn as light at a brightness (`colour`). */
	private static void bothLit(PoseStack.Pose p, VertexConsumer vc, int colour,
			float ax, float ay, float az, float bx, float by, float bz, float cx, float cy, float cz, float dx, float dy, float dz,
			float u0, float v0, float u1, float v1, float nx, float ny, float nz) {
		vertex(p, vc, ax, ay, az, u0, v0, FULL_BRIGHT, colour, nx, ny, nz);
		vertex(p, vc, bx, by, bz, u1, v0, FULL_BRIGHT, colour, nx, ny, nz);
		vertex(p, vc, cx, cy, cz, u1, v1, FULL_BRIGHT, colour, nx, ny, nz);
		vertex(p, vc, dx, dy, dz, u0, v1, FULL_BRIGHT, colour, nx, ny, nz);
		vertex(p, vc, ax, ay, az, u0, v0, FULL_BRIGHT, colour, -nx, -ny, -nz);
		vertex(p, vc, dx, dy, dz, u0, v1, FULL_BRIGHT, colour, -nx, -ny, -nz);
		vertex(p, vc, cx, cy, cz, u1, v1, FULL_BRIGHT, colour, -nx, -ny, -nz);
		vertex(p, vc, bx, by, bz, u1, v0, FULL_BRIGHT, colour, -nx, -ny, -nz);
	}

	// ---------------------------------------------------------------- drawing

	private static void box(PoseStack.Pose p, VertexConsumer vc, int light, float x0, float y0, float z0, float x1, float y1, float z1, float[] uv) {
		float u0 = uv[0], v0 = uv[1], u1 = uv[2], v1 = uv[3];
		quad(p, vc, light, x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, u0, v0, u1, v1, 0, 0, -1);
		quad(p, vc, light, x1, y0, z1, x0, y0, z1, x0, y1, z1, x1, y1, z1, u0, v0, u1, v1, 0, 0, 1);
		quad(p, vc, light, x0, y0, z1, x0, y0, z0, x0, y1, z0, x0, y1, z1, u0, v0, u1, v1, -1, 0, 0);
		quad(p, vc, light, x1, y0, z0, x1, y0, z1, x1, y1, z1, x1, y1, z0, u0, v0, u1, v1, 1, 0, 0);
		quad(p, vc, light, x0, y0, z1, x1, y0, z1, x1, y0, z0, x0, y0, z0, u0, v0, u1, v1, 0, -1, 0);
		quad(p, vc, light, x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1, u0, v0, u1, v1, 0, 1, 0);
	}

	/** Four corners in order (a, b, c, d), textured from (u0, v0) at a to (u1, v1) at c. */
	private static void quad(PoseStack.Pose p, VertexConsumer vc, int light,
			float ax, float ay, float az, float bx, float by, float bz, float cx, float cy, float cz, float dx, float dy, float dz,
			float u0, float v0, float u1, float v1, float nx, float ny, float nz) {
		vertex(p, vc, ax, ay, az, u0, v0, light, nx, ny, nz);
		vertex(p, vc, bx, by, bz, u1, v0, light, nx, ny, nz);
		vertex(p, vc, cx, cy, cz, u1, v1, light, nx, ny, nz);
		vertex(p, vc, dx, dy, dz, u0, v1, light, nx, ny, nz);
	}

	private static void vertex(PoseStack.Pose p, VertexConsumer vc, float x, float y, float z, float u, float v, int light, float nx, float ny, float nz) {
		vertex(p, vc, x, y, z, u, v, light, -1, nx, ny, nz);
	}

	private static void vertex(PoseStack.Pose p, VertexConsumer vc, float x, float y, float z, float u, float v, int light, int colour, float nx, float ny, float nz) {
		vc.addVertex(p, x, y, z).setColor(colour).setUv(u, v).setOverlay(OverlayTexture.NO_OVERLAY).setLight(light).setNormal(p, nx, ny, nz);
	}

	/** A quad seen from both sides. */
	private static void both(PoseStack.Pose p, VertexConsumer vc, int light,
			float ax, float ay, float az, float bx, float by, float bz, float cx, float cy, float cz, float dx, float dy, float dz,
			float u0, float v0, float u1, float v1, float nx, float ny, float nz) {
		quad(p, vc, light, ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, u0, v0, u1, v1, nx, ny, nz);
		vertex(p, vc, ax, ay, az, u0, v0, light, -nx, -ny, -nz);
		vertex(p, vc, dx, dy, dz, u0, v1, light, -nx, -ny, -nz);
		vertex(p, vc, cx, cy, cz, u1, v1, light, -nx, -ny, -nz);
		vertex(p, vc, bx, by, bz, u1, v0, light, -nx, -ny, -nz);
	}
}
