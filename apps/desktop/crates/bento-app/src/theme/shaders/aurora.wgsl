// Curtains of light that drift across the window.
// uv runs from 0 to 1 across the window, t is seconds. Return a color, each part 0 to 1.
fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {
    let aspect = bento_size().x / max(bento_size().y, 1.0);
    let p = vec2<f32>(uv.x * aspect, uv.y);
    let speed = 0.05 + 0.2 * bento_param(0u);
    var color = bento_bg();
    for (var i = 0u; i < 3u; i = i + 1u) {
        let k = f32(i);
        let sway = bento_fbm(vec2<f32>(p.x * 1.4 + k * 3.1, t * speed + k));
        let height = 0.25 + 0.2 * k + 0.25 * sway;
        let band = smoothstep(0.35, 0.0, abs(p.y - height)) * (0.35 + 0.65 * bento_fbm(vec2<f32>(p.x * 6.0 - t * speed * 2.0, k)));
        color = mix(color, bento_color(i), band * 0.7);
    }
    return color;
}
