package com.antihorizon.client.mixin;

import com.antihorizon.client.Cosmetics;
import com.mojang.blaze3d.vertex.PoseStack;
import net.minecraft.client.renderer.SubmitNodeCollector;
import net.minecraft.client.renderer.entity.layers.WingsLayer;
import net.minecraft.client.renderer.entity.state.AvatarRenderState;
import net.minecraft.client.renderer.entity.state.HumanoidRenderState;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Anti-Horizon wings stand in for elytra: a player wearing them doesn't show the elytra model, and CosmeticsLayer
 * spreads and beats the wings while they fly. Elytra still work exactly the same; only how they look changes.
 */
@Mixin(WingsLayer.class)
public abstract class ElytraMixin {
	@Inject(method = "submit(Lcom/mojang/blaze3d/vertex/PoseStack;Lnet/minecraft/client/renderer/SubmitNodeCollector;ILnet/minecraft/client/renderer/entity/state/HumanoidRenderState;FF)V",
			at = @At("HEAD"), cancellable = true)
	private void antihorizon$wingsInstead(PoseStack pose, SubmitNodeCollector nodes, int light, HumanoidRenderState state, float yRot, float xRot, CallbackInfo ci) {
		if (state instanceof AvatarRenderState s && Cosmetics.wearsWings(s.id)) ci.cancel();
	}
}
