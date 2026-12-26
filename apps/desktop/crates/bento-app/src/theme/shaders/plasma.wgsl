// Slow plasma: sine waves folded into each other, painted with the theme's colors.
// uv runs from 0 to 1 across the window, t is seconds. Return a color, each part 0 to 1.
fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {
    let aspect = bento_size().x / max(bento_size().y, 1.0);
    let p = (uv - 0.5) * vec2<f32>(aspect, 1.0) * (2.0 + 4.0 * bento_param(1u));
    let s = t * (0.05 + 0.3 * bento_param(0u));
    var v = sin(p.x + s);
    v = v + sin(p.y * 1.3 - s * 0.7);
    v = v + sin((p.x + p.y) * 0.8 + s * 0.5);
    v = v + sin(length(p + vec2<f32>(sin(s * 0.3), cos(s * 0.4))) * 2.0 - s);
    let at = fract(v * 0.125 + 0.5) * f32(bento_colors());
    let from = bento_color(u32(floor(at)));
    let to = bento_color(u32(floor(at)) + 1u);
    let color = mix(from, to, smoothstep(0.0, 1.0, fract(at)));
    return mix(bento_bg(), color, 0.45);
}
