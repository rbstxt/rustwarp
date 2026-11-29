struct View {
    size: vec2<f32>,
    pan: vec2<f32>,
    zoom: f32,
    srgb: u32,
    grid_size: f32,
    ppp: f32,
    grid_color: vec4<f32>,
    grid_pan: vec2<f32>,
    grid_zoom: f32,
    snap_text: f32,
    grid_workspace: vec4<f32>,
    grid_flyout: vec4<f32>,
}

@group(0) @binding(0) var<uniform> view: View;

fn to_target_color(c: vec4<f32>) -> vec4<f32> {
    if (view.srgb & 1u) == 0u {
        return c;
    }
    let rgb = c.rgb / max(c.a, 0.0001);
    let linear = select(
        pow((rgb + 0.055) / 1.055, vec3<f32>(2.4)),
        rgb / 12.92,
        rgb <= vec3<f32>(0.04045)
    );
    return vec4<f32>(linear * c.a, c.a);
}

// ---------------------------------------------------------------------------
// 1. Solid block geometry (world coordinates -> viewport clip space)
// ---------------------------------------------------------------------------

struct VertexOutput {
    @builtin(position) clip: vec4<f32>,
    @location(0) color: vec4<f32>,
    // Block-body edge coverage terms, all in device pixels:
    //   x: signed distance from the block path (positive outwards)
    //   y: stroke half-width (0 for a filled edge)
    //   z: device-pixel extent of the fragment footprint measured along the edge normal
    //   w: 0 = plain solid, 1 = stroked edge, 2 = filled edge
    @location(1) aa: vec4<f32>,
}

@vertex fn vs_main(
    @location(0) position: vec2<f32>,
    @location(1) normal: vec2<f32>,
    @location(2) extrude: vec2<f32>,
    @location(3) color: vec4<f32>,
) -> VertexOutput {
    // Match scratch-blocks SVG `<g transform="translate(...) scale(zoom)">` with
    // `.blocklyPath { stroke-width: 1px; }` (scratch-blocks core/css.js:385,
    // core/workspace_svg.js:878-880): every stroke scales linearly with `zoom * ppp`, so the
    // stroke's device-pixel width is `extrude.x * px_per_wu`.
    //
    // Skia rasterizes that stroked path with analytic area coverage: a device pixel centre
    // `d` px from the path is covered by a band of half-width `h` px for
    // `clamp(h + L/2 - |d|, 0, min(2h, L)) / L` of its area, where `L` is the pixel's extent
    // along the edge normal (1 for an axis-aligned edge, sqrt(2) at 45 degrees). fs_main below
    // evaluates exactly that, so the geometry only has to carry `d`.
    let px_per_wu = max(view.zoom * view.ppp, 0.001);
    var world_pos = position;
    var aa = vec4<f32>(0.0, 0.0, 1.0, 0.0);
    let n_len = length(normal);
    if n_len > 0.0001 {
        // A device pixel spans `|nx| + |ny|` device pixels measured along the (unit) edge normal:
        // 1 for an axis-aligned edge, sqrt(2) at 45 degrees.
        let extent_px = (abs(normal.x) + abs(normal.y)) / n_len;
        if extrude.x > -50.0 {
            // Stroke ring vertex (geometry.rs `AA_FILL_*` sentinels are <= -100): `extrude.x` is
            // the stroke width with its sign selecting the ring side, and `extrude.y` is the signed
            // device-pixel distance from that side's band edge.
            let side = sign(extrude.x);
            let half_wu = abs(extrude.x) * 0.5;
            let half_px = half_wu * px_per_wu;
            let offset_px = side * half_px + extrude.y;
            world_pos = position + normal * (offset_px / px_per_wu);
            aa = vec4<f32>(offset_px * n_len, half_px, extent_px, 1.0);
        } else if extrude.x < -150.0 {
            // Fill fringe vertex (geometry.rs `AA_FILL_FRINGE`) `extrude.y` device pixels from the
            // block path.
            world_pos = position + normal * (extrude.y / px_per_wu);
            aa = vec4<f32>(extrude.y * n_len, 0.0, extent_px, 2.0);
        } else {
            // Filled block boundary (geometry.rs `AA_FILL_INSET`): pull the hard interior edge one
            // device pixel inside so it meets the analytic fill fringe without overlapping it,
            // instead of leaving the rasterizer's pixel-centre snap on the boundary.
            world_pos = position - normal * (1.0 / px_per_wu);
        }
    }
    let xy = (world_pos * view.zoom + view.pan) / view.size;
    return VertexOutput(vec4<f32>(2.0 * xy.x - 1.0, 1.0 - 2.0 * xy.y, 0.0, 1.0), color, aa);
}

fn edge_coverage(aa: vec4<f32>) -> f32 {
    let extent = max(aa.z, 0.001);
    if aa.w > 1.5 {
        // Filled half-plane, `aa.x` px from the pixel centre (Skia's non-hairline area coverage).
        return clamp(0.5 - aa.x / extent, 0.0, 1.0);
    }
    if aa.w > 0.5 {
        // Stroke band of half-width `aa.y` centred on the path.
        return clamp(
            (aa.y + 0.5 * extent - abs(aa.x)) / extent,
            0.0,
            min(2.0 * aa.y, extent) / extent,
        );
    }
    return 1.0;
}

@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
    let coverage = edge_coverage(input.aa);
    if coverage <= 0.0009 {
        discard;
    }
    return to_target_color(input.color * coverage);
}

// ---------------------------------------------------------------------------
// 2. Procedural workspace / flyout grid (1 fullscreen triangle, 0 CPU loops)
// ---------------------------------------------------------------------------

struct GridOutput {
    @builtin(position) clip: vec4<f32>,
    @location(0) local: vec2<f32>,
}

@vertex fn vs_grid(@builtin(vertex_index) idx: u32) -> GridOutput {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(3.0, -1.0),
        vec2<f32>(-1.0, 3.0),
    );
    let p = pos[idx];
    let uv = vec2<f32>(0.5 * (p.x + 1.0), 0.5 * (1.0 - p.y));
    return GridOutput(vec4<f32>(p, 0.0, 1.0), uv * view.size);
}

fn overlap1d(d: f32, half_extent: f32, half_px: f32) -> f32 {
    let lo = max(d - half_px, -half_extent);
    let hi = min(d + half_px, half_extent);
    return max(0.0, hi - lo) / (2.0 * half_px);
}

@fragment fn fs_grid(input: GridOutput) -> @location(0) vec4<f32> {
    // Procedural workspace grid matching scratch-blocks `Blockly.Grid.prototype.update`
    // (scratch-blocks core/grid.js:136-175) and scratch-gui `Blocks.defaultOptions.grid`
    // (`{ spacing: 40, length: 2, colour: '#ddd' }`, scratch-gui containers/blocks.jsx:787-791).
    if view.grid_size <= 0.0 || view.grid_color.a <= 0.0 {
        discard;
    }
    let spacing = view.grid_size * view.grid_zoom;
    if spacing < 2.0 {
        discard;
    }
    // scratch-blocks core/grid.js:144: `var half = Math.floor(this.spacing_ / 2) + 0.5;`
    let offset = (floor(view.grid_size * 0.5) + 0.5) * view.grid_zoom;
    let rel = input.local - view.grid_pan - vec2<f32>(offset, offset);
    let wrapped = rel - floor(rel / spacing + 0.5) * spacing;
    let d = abs(wrapped);

    // scratch-gui containers/blocks.jsx:789 (`length: 2`) -> half arm length = 1.0 * scale;
    // scratch-blocks core/grid.js:152-153,169 (`stroke-width = scale`) -> half stroke = 0.5 * scale.
    let half_len = view.grid_zoom;
    let half_w = 0.5 * view.grid_zoom;
    let half_px = 0.5 / max(view.ppp, 1.0);

    // Sequential source-over of two separate SVG `<line>` elements (`line1_` horizontal then
    // `line2_` vertical, scratch-blocks core/grid.js:152-153,216-221). At zoom >= 1 both arms
    // have binary 1.0 coverage on the center square so this matches the union identically; at
    // sub-pixel zoom (< 1, e.g. 0.675 default) it matches Chromium SVG's two-line compositing.
    let hx = overlap1d(d.x, half_len, half_px);
    let hy = overlap1d(d.y, half_w, half_px);
    let vx = overlap1d(d.x, half_w, half_px);
    let vy = overlap1d(d.y, half_len, half_px);
    let a1 = hx * hy;
    let a2 = vx * vy;
    let cov = clamp(a1 + a2 - a1 * a2, 0.0, 1.0);
    if cov <= 0.001 {
        discard;
    }
    let fade = clamp((spacing - 2.0) / 4.0, 0.0, 1.0);
    let coverage = cov * fade;
    if view.grid_flyout.a > 0.0 {
        // Compose the dot onto the workspace before the .8-opacity SVG
        // flyout path (scratch-blocks/core/css.js:748-751).
        let workspace = mix(view.grid_workspace.rgb, view.grid_color.rgb, coverage);
        let flyout = mix(workspace, view.grid_flyout.rgb, view.grid_flyout.a);
        return to_target_color(vec4<f32>(flyout, 1.0));
    }
    let c = view.grid_color * coverage;
    return to_target_color(c);
}

// ---------------------------------------------------------------------------
// 3. World-space GPU Text Atlas quads (1 draw call for all 25,000+ labels)
// ---------------------------------------------------------------------------

@group(1) @binding(0) var atlas_tex: texture_2d<f32>;
@group(1) @binding(1) var atlas_sampler: sampler;

struct TextOutput {
    @builtin(position) clip: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) color: vec4<f32>,
}

@vertex fn vs_text(
    @location(0) position: vec2<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) color: vec4<f32>,
) -> TextOutput {
    var px = (position * view.zoom + view.pan) * view.ppp;
    if view.snap_text > 0.5 {
        px = round(px);
    }
    let xy = px / (view.size * view.ppp);
    return TextOutput(vec4<f32>(2.0 * xy.x - 1.0, 1.0 - 2.0 * xy.y, 0.0, 1.0), uv, color);
}

@fragment fn fs_text(input: TextOutput) -> @location(0) vec4<f32> {
    let tex = textureSample(atlas_tex, atlas_sampler, input.uv);
    if tex.a <= 0.002 {
        discard;
    }
    let unpremul = clamp(tex.rgb / tex.a, vec3<f32>(0.0), vec3<f32>(1.0));
    let is_white_mask = min(unpremul.r, min(unpremul.g, unpremul.b));
    let mono_rgb = input.color.rgb / max(input.color.a, 0.0001);
    let out_rgb = mix(unpremul, mono_rgb, smoothstep(0.95, 0.99, is_white_mask));
    let out_a = tex.a * input.color.a;
    return to_target_color(vec4<f32>(out_rgb * out_a, out_a));
}

// ---------------------------------------------------------------------------
// 4. GPU Mipmap downsample pass (2x2 box filter for crisp zoomed-out text)
// ---------------------------------------------------------------------------

@group(0) @binding(0) var mip_src: texture_2d<f32>;
@group(0) @binding(1) var mip_sampler: sampler;

struct MipOutput {
    @builtin(position) clip: vec4<f32>,
    @location(0) uv: vec2<f32>,
}

@vertex fn vs_mip(@builtin(vertex_index) idx: u32) -> MipOutput {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(3.0, -1.0),
        vec2<f32>(-1.0, 3.0),
    );
    let p = pos[idx];
    let uv = vec2<f32>(0.5 * (p.x + 1.0), 0.5 * (1.0 - p.y));
    return MipOutput(vec4<f32>(p, 0.0, 1.0), uv);
}

@fragment fn fs_mip(input: MipOutput) -> @location(0) vec4<f32> {
    return textureSample(mip_src, mip_sampler, input.uv);
}
