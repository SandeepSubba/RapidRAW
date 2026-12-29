// Moiré (false colour) reduction. Fine repeating detail that beats against the
// sensor's colour filter pattern (fabric weaves on X-Trans/Bayer cameras without
// an AA filter) demosaics into blotches of fake colour tens of pixels wide. Those
// blotches are too large for colour noise reduction, so this pass smooths chroma
// only, over a wide radius, on a downsampled copy, and leaves luminance untouched.
// Weights stop at brightness edges and at real colour changes, so a dark lining
// never bleeds into a grey jacket and saturated detail keeps its colour.
//
// mo_smooth: coarse (area-averaged) RGB in t0 -> rg = chroma (R-G, B-G) divided
//            by luminance, b = log luminance of the centre texel.
// mo_apply:  full-res source in t0, mo_smooth output in t1, mask layers bound.

struct Params {
    grid: Grid,
    // x = coarse radius in texels, y = sample step, z = 1 / (2 sigma_spatial^2),
    // w = coarse texels per full-res texel (1 / factor).
    shape: vec4<f32>,
    // x = 1 / (2 sigma_luma^2) (log luminance), y = 1 / (2 sigma_chroma^2),
    // z = upsampling luma weight, w = unused.
    range: vec4<f32>,
    // x = global amount 0..1, y = mask count.
    amount: vec4<f32>,
    masks: array<vec4<f32>, 8>,
}

@group(0) @binding(7) var<uniform> params: Params;

const MIN_LUMA: f32 = 1e-5;

fn luma3(c: vec3<f32>) -> f32 {
    return (c.r + c.g + c.b) * (1.0 / 3.0);
}

fn chroma(c: vec3<f32>) -> vec2<f32> {
    return vec2<f32>(c.r - c.g, c.b - c.g);
}

@compute @workgroup_size(8, 8, 1)
fn mo_smooth(@builtin(global_invocation_id) id: vec3<u32>) {
    if (outside(id)) { return; }
    let size = vec2<i32>(params.grid.dst);
    let p = vec2<i32>(id.xy);
    let centre = textureLoad(t0, p, 0).rgb;
    let y0 = max(luma3(centre), MIN_LUMA);
    let l0 = log(y0);
    let n0 = chroma(centre) / y0;

    let radius = i32(params.shape.x);
    let stride = max(i32(params.shape.y), 1);
    var sum_chroma = vec2<f32>(0.0);
    var sum_luma = 0.0;
    for (var dy = -radius; dy <= radius; dy = dy + stride) {
        for (var dx = -radius; dx <= radius; dx = dx + stride) {
            let q = clamp(p + vec2<i32>(dx, dy), vec2<i32>(0), size - vec2<i32>(1));
            let c = textureLoad(t0, q, 0).rgb;
            let y = luma3(c);
            if (y <= MIN_LUMA) { continue; }
            let dl = log(y) - l0;
            let dn = chroma(c) / y - n0;
            let d2 = f32(dx * dx + dy * dy);
            let w = exp(-d2 * params.shape.z - dl * dl * params.range.x - dot(dn, dn) * params.range.y);
            // Luminance-weighted: dark samples carry little reliable chroma.
            sum_chroma = sum_chroma + w * chroma(c);
            sum_luma = sum_luma + w * y;
        }
    }
    var n = n0;
    if (sum_luma > MIN_LUMA) {
        n = sum_chroma / sum_luma;
    }
    textureStore(out_f32, id.xy, vec4<f32>(n, l0, 1.0));
}

fn mask_amount(index: u32) -> f32 {
    let group = params.masks[index / 4u];
    switch index % 4u {
        case 0u: { return group.x; }
        case 1u: { return group.y; }
        case 2u: { return group.z; }
        default: { return group.w; }
    }
}

@compute @workgroup_size(8, 8, 1)
fn mo_apply(@builtin(global_invocation_id) id: vec3<u32>) {
    if (outside(id)) { return; }
    let source = textureLoad(t0, id.xy, 0);

    var amount = params.amount.x;
    for (var index = 0u; index < u32(params.amount.y); index = index + 1u) {
        let strength = mask_amount(index);
        if (strength != 0.0) {
            amount = amount + strength * textureLoad(layers, id.xy, i32(index), 0).r;
        }
    }
    amount = clamp(amount, 0.0, 1.0);
    let y = luma3(source.rgb);
    if (amount <= 0.0 || y <= MIN_LUMA) {
        textureStore(out_f16, id.xy, source);
        return;
    }

    // Joint-bilateral upsample of the coarse chroma: of the four nearest coarse
    // texels, favour the ones whose brightness matches this pixel so chroma does
    // not leak across edges.
    let coarse = vec2<i32>(textureDimensions(t1));
    let f = (vec2<f32>(id.xy) + 0.5) * params.shape.w - 0.5;
    let base = vec2<i32>(floor(f));
    let t = f - vec2<f32>(base);
    let l = log(y);
    var sum = vec2<f32>(0.0);
    var total = 0.0;
    for (var j = 0; j < 2; j = j + 1) {
        for (var i = 0; i < 2; i = i + 1) {
            let q = clamp(base + vec2<i32>(i, j), vec2<i32>(0), coarse - vec2<i32>(1));
            let s = textureLoad(t1, q, 0);
            let wx = select(1.0 - t.x, t.x, i == 1);
            let wy = select(1.0 - t.y, t.y, j == 1);
            let dl = s.b - l;
            let w = max(wx * wy, 1e-4) * exp(-dl * dl * params.range.z);
            sum = sum + w * s.rg;
            total = total + w;
        }
    }
    let n = sum / max(total, 1e-6);
    let g = y * (1.0 - (n.x + n.y) * (1.0 / 3.0));
    let smoothed = vec3<f32>(g + n.x * y, g, g + n.y * y);
    textureStore(out_f16, id.xy, vec4<f32>(mix(source.rgb, smoothed, amount), source.a));
}
