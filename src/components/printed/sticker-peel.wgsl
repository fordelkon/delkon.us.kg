@group(0) @binding(0) var artwork: texture_2d<f32>;
@group(0) @binding(1) var imageSampler: sampler;
@group(0) @binding(2) var<uniform> sheet: vec4f;
@group(0) @binding(3) var<uniform> viewport: vec4f;
@group(0) @binding(4) var<uniform> fold: vec4f;

const pi = 3.14159265;

fn printAt(point: vec2f) -> vec4f {
	let uv = point / sheet.xy;
	if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) {
		return vec4f(0.0);
	}
	return textureSampleLevel(artwork, imageSampler, uv, 0.0);
}

fn over(front: vec4f, back: vec4f) -> vec4f {
	return front + back * (1.0 - front.a);
}

fn backing(ink: vec4f, light: f32) -> vec4f {
	let paper = vec3f(0.98, 0.95, 0.88);
	let color = mix(paper * ink.a, ink.rgb, 0.16) * light;
	return vec4f(min(color, vec3f(ink.a)), ink.a);
}

// Project the turned-over sheet onto the desk and the still-attached ink.
// A wider curl lifts the paper further from both receivers.
fn raisedShadow(point: vec2f, q: f32) -> f32 {
	let lift = min(1.0, fold.w / 14.0);
	let offset = vec2f(3.0, 5.0) * lift;
	let distance = q + dot(offset, fold.xy);
	if (distance >= 2.0) {
		return 0.0;
	}
	let source = point - offset + fold.xy * (2.0 * distance - pi * fold.w);
	let blur = vec2f(0.8, 1.2) * lift;
	let alpha = 0.5 * printAt(source).a
		+ 0.25 * (printAt(source + blur).a + printAt(source - blur).a);
	return alpha * (0.24 - 0.09 * lift) * (1.0 - smoothstep(0.0, 2.0, distance));
}

// The sheet leaves the table on a half circle, then extends along the
// tangent. Invert both projections so the front edge, backing and attached
// art share one continuous length of material and one render pass.
fn curlAt(point: vec2f, q: f32) -> vec4f {
	let direction = fold.xy;
	let radius = fold.w;
	if (q <= 0.0) {
		let tail = printAt(point - direction * (pi * radius - 2.0 * q));
		if (tail.a == 1.0) {
			return backing(tail, 0.98);
		}
		let ink = printAt(point);
		let contact = 1.0 - 0.15 * exp(q / max(1.0, radius * 0.35));
		let shadow = raisedShadow(point, q);
		let shaded = over(vec4f(0.0, 0.0, 0.0, shadow), vec4f(ink.rgb * contact, ink.a));
		return over(backing(tail, 0.98), shaded);
	}
	if (q > radius) {
		return vec4f(0.0);
	}

	let sine = clamp(q / radius, 0.0, 1.0);
	let angle = asin(sine);
	let cosine = sqrt((1.0 - sine) * (1.0 + sine));
	let back = printAt(point + direction * (q - (pi - angle) * radius));
	let facing = dot(direction, vec2f(-0.32, -0.48)) * sine;
	let frontLight = 0.73 + 0.27 * cosine + 0.18 * facing;
	let glint = pow(max(0.0, 1.0 - abs(sine - 0.72 + 0.16 * facing)), 9.0);
	let backLight = 0.70 + 0.28 * cosine - 0.2 * facing + 0.14 * glint;
	let underside = backing(back, backLight);
	if (back.a == 1.0) {
		return underside;
	}
	let front = printAt(point + direction * (q - angle * radius));
	let lit = front.rgb * frontLight + vec3f(0.16 * glint * front.a);
	return over(underside, vec4f(min(lit, vec3f(front.a)), front.a));
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
	let point = viewport.xy + uv * viewport.zw;
	let q = fold.z - dot(point, fold.xy);
	let ink = curlAt(point, q);
	if (ink.a >= 0.999) {
		return ink;
	}

	let shadowOffset = vec2f(1.5, 3.0);
	let shadowDistance = q + dot(shadowOffset, fold.xy);
	// The contact shadow is zero past the ramp; skip sampling the texture there.
	if (shadowDistance >= 3.0) {
		return ink;
	}

	let contact = 1.0 - smoothstep(0.0, 3.0, shadowDistance);
	let shadow = 0.23 * contact * printAt(point - shadowOffset).a;
	return over(ink, vec4f(0.0, 0.0, 0.0, shadow));
}
