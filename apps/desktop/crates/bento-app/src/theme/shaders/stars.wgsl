// A field of stars that twinkle and drift, over the theme's background.
// uv runs from 0 to 1 across the window, t is seconds. Return a color, each part 0 to 1.
fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {
    let size = bento_size();
    var color = mix(bento_bg(), bento_color(0u), 0.35 * uv.y);
    for (var layer = 0u; layer < 3u; layer = layer + 1u) {
        let depth = 1.0 + f32(layer);
        let cell = 46.0 / depth;
        let drift = vec2<f32>(t * (2.0 + 10.0 * bento_param(0u)) / depth, 0.0);
        let p = (uv * size + drift) / cell;
        let id = floor(p);
        let seed = bento_hash(id + f32(layer) * 17.0);
        let center = vec2<f32>(bento_hash(id + 3.7), bento_hash(id + 9.2)) * 0.8 + 0.1;
        let d = length(fract(p) - center) * cell;
        let twinkle = 0.6 + 0.4 * sin(t * (0.5 + seed * 2.0) + seed * 40.0);
        let star = smoothstep(1.6 / depth + 0.4, 0.0, d) * step(0.72, seed) * twinkle;
        color = color + bento_color(1u + layer) * star / depth;
    }
    return clamp(color, vec3<f32>(0.0), vec3<f32>(1.0));
}
