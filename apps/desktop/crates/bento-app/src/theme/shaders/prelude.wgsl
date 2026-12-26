fn bento_dark() -> bool { return rune_param(1u) > 0.5; }
fn bento_size() -> vec2<f32> { return u_rune.size; }
fn bento_rgb(at: u32) -> vec3<f32> { return vec3<f32>(rune_param(at), rune_param(at + 1u), rune_param(at + 2u)); }
fn bento_bg() -> vec3<f32> { return bento_rgb(4u); }
fn bento_accent() -> vec3<f32> { return bento_rgb(8u); }
fn bento_colors() -> u32 { return max(u32(rune_param(2u)), 1u); }
fn bento_color(i: u32) -> vec3<f32> { return bento_rgb(12u + 4u * (i % bento_colors())); }
fn bento_param(i: u32) -> f32 { return rune_param(36u + min(i, 15u)); }
fn bento_hash(p: vec2<f32>) -> f32 {
    var q = fract(vec3<f32>(p.xyx) * 0.1031);
    q = q + dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}
fn bento_noise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    let a = bento_hash(i);
    let b = bento_hash(i + vec2<f32>(1.0, 0.0));
    let c = bento_hash(i + vec2<f32>(0.0, 1.0));
    let d = bento_hash(i + vec2<f32>(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
fn bento_fbm(p: vec2<f32>) -> f32 {
    var sum = 0.0;
    var amp = 0.5;
    var q = p;
    for (var i = 0; i < 5; i = i + 1) {
        sum = sum + amp * bento_noise(q);
        q = q * 2.02 + vec2<f32>(17.3, 9.1);
        amp = amp * 0.5;
    }
    return sum;
}
