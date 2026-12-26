@fragment
fn fs_main(in: RuneShaderIn) -> @location(0) vec4<f32> {
    let t = select(40.0, u_rune.time, rune_param(0u) > 0.5);
    return rune_from_srgb(vec4<f32>(scene(in.uv, t), 1.0));
}
