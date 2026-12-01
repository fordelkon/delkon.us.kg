@group(0) @binding(0) var artwork: texture_2d<f32>;
@group(0) @binding(1) var relief: texture_2d<f32>;
@group(0) @binding(2) var imageSampler: sampler;
@group(0) @binding(3) var<uniform> travel: vec2f;

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
	// Invert the forward warp so adjacent depths meet without holes.
	var source = uv;
	// Anchor the tips that meet the texture bounds (notably Grok's axe).
	let margin = min(uv, vec2f(1.0) - uv);
	let reach = smoothstep(vec2f(0.0), vec2f(0.06, 0.04), margin);
	for (var step = 0; step < 3; step++) {
		let depth = textureSampleLevel(relief, imageSampler, source, 0.0).r;
		source = uv - travel * reach * (depth - 0.467);
	}
	if (any(source < vec2f(0.0)) || any(source > vec2f(1.0))) {
		return vec4f(0.0);
	}
	return textureSampleLevel(artwork, imageSampler, source, 0.0);
}
