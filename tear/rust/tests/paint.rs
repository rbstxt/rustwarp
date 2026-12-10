//! Property tests for `rw-paint`'s non-UI logic: `geometry`, `bitmap`, `vector` and `onion`.
//!
//! The rules checked here are Scratch/TurboWarp invariants (see `reference/scratch-paint`), never a
//! re-implementation of the code: a transform followed by its inverse returns the original points,
//! bounds contain everything that was painted, an SVG export/import keeps the shape count and
//! size, a flood fill changes exactly one 4-connected same-colour region, and so on. Inputs are
//! kept small so boundaries (0, 1, halves, exact pixel centres) collide often.
//!
//! `rw_paint::tear_support` is a `#[doc(hidden)]` wrapper around the internal functions: it speaks
//! only numbers, strings and bytes, so this crate needs no `kurbo` / `image` types.

use rw_paint::tear_support as paint;
use tear_pbt::prelude::*;

/// Bounds that come out of `usvg` are `f32`, so an exact comparison is not meaningful there.
const SVG_EPS: f64 = 2e-2;
/// Geometry that stays in `f64` end to end.
const EPS: f64 = 1e-6;
/// `Vector::export` rounds coordinates to 5 decimals, then the import re-centres on the pivot.
const ROUND_TRIP_EPS: f64 = 1e-2;
/// `geometry::brush` runs Ramer-Douglas-Peucker with `epsilon <= 1.5` before stroking, so the
/// painted outline may deviate from the raw input polyline by up to that much.
const RDP_EPS: f64 = 1.5;

/// A coordinate in board space. Halves hit `floor`/`ceil` and pixel-centre cases.
#[derive(Clone, Copy, Debug)]
struct Coord(f64);

impl Arbitrary for Coord {
    fn arbitrary() -> Gen<Self> {
        r#gen::i32_range(-40..=40).map(|n| Coord(f64::from(n) / 2.0))
    }
}

fn close(a: f64, b: f64, eps: f64) -> bool {
    (a - b).abs() <= eps
}

fn rect_close(a: paint::Bounds, b: paint::Bounds, eps: f64) -> bool {
    close(a.0, b.0, eps) && close(a.1, b.1, eps) && close(a.2, b.2, eps) && close(a.3, b.3, eps)
}

fn contains_point(rect: paint::Bounds, x: f64, y: f64, eps: f64) -> bool {
    rect.0 - eps <= x && x <= rect.2 + eps && rect.1 - eps <= y && y <= rect.3 + eps
}

fn normalise(a: f64, b: f64, c: f64, d: f64) -> paint::Bounds {
    (a.min(c), b.min(d), a.max(c), b.max(d))
}

/// A generated shape: a polyline of line, quadratic or cubic segments, optionally closed, with an
/// optional second subpath, so the path helpers see every segment kind and subpath count.
#[derive(Clone, Debug)]
struct Shape {
    points: Vec<(f64, f64)>,
    command: u8,
    closed: bool,
    second: bool,
}

impl Arbitrary for Shape {
    fn arbitrary() -> Gen<Self> {
        r#gen::tuple((
            r#gen::vec(r#gen::tuple((Coord::arbitrary(), Coord::arbitrary())), 0..=5),
            r#gen::u8_range(0..=2),
            r#gen::bool(),
            r#gen::bool(),
        ))
        .map(|(points, command, closed, second)| Shape {
            points: points.into_iter().map(|(x, y)| (x.0, y.0)).collect(),
            command,
            closed,
            second,
        })
    }
}

impl Shape {
    /// SVG path data for this shape, or `None` when there is nothing to draw.
    fn to_d(&self) -> Option<String> {
        let &(x0, y0) = self.points.first()?;
        let mut d = format!("M{x0},{y0}");
        for &(x, y) in &self.points[1..] {
            let (cx, cy) = ((x + x0) / 2.0, (y + y0) / 2.0);
            match self.command {
                0 => d.push_str(&format!(" L{x},{y}")),
                1 => d.push_str(&format!(" Q{cx},{cy},{x},{y}")),
                _ => d.push_str(&format!(" C{cx},{y0},{cx},{y},{x},{y}")),
            }
        }
        if self.closed {
            d.push_str(" Z");
        }
        if self.second {
            // A second, open subpath: `split_subpaths` and the closure rule get a real test.
            let (sx, sy) = (x0 + 1.0, y0 + 1.0);
            let (tx, ty) = (x0 + 7.0, y0 + 3.0);
            d.push_str(&format!(" M{sx},{sy} L{tx},{ty}"));
        }
        Some(d)
    }

    /// True when the shape is one open subpath, the only case `geometry::reverse_path` supports.
    fn is_single_open_subpath(&self) -> bool {
        !self.closed && !self.second && self.points.len() >= 2
    }
}

// -------------------------------------------------------------------------------------------
// geometry
// -------------------------------------------------------------------------------------------

/// A transform followed by its inverse returns the original point: every drag, resize and rotate
/// in the editor is undone by applying the inverse matrix.
#[tear_pbt::test(runs = 200)]
fn geometry_transform_then_inverse_is_the_identity(
    cx: &mut PropCx,
    x: Coord,
    y: Coord,
    scale: u8,
    angle: u8,
    dx: Coord,
    dy: Coord,
) {
    let (x, y) = (x.0, y.0);
    // 0.5, 1, 2 or 3, positive or negative: never a singular matrix.
    let magnitude = [0.5, 1.0, 2.0, 3.0][usize::from(scale % 4)];
    let scale = if scale >= 4 { -magnitude } else { magnitude };
    let angle = f64::from(angle % 90) * std::f64::consts::PI / 180.0;
    let (sin, cos) = angle.sin_cos();
    let matrix = [scale * cos, scale * sin, -scale * sin, scale * cos, dx.0, dy.0];
    let Some(inverse) = paint::inverse(matrix) else {
        cx.collect("singular");
        return;
    };
    let (mx, my) = paint::transform_point(matrix, x, y);
    let (bx, by) = paint::transform_point(inverse, mx, my);
    let tolerance = (x.abs() + y.abs() + dx.0.abs() + dy.0.abs() + scale.abs() + 1.0) * 1e-9;
    prop_assert!(
        close(bx, x, tolerance) && close(by, y, tolerance),
        "({x}, {y}) came back as ({bx}, {by}) for matrix {matrix:?}"
    );
}

/// Transforming a whole path and then applying the inverse matrix returns the original curve
/// samples, which is what a resize handle and its undo do to item geometry.
#[tear_pbt::test(runs = 200)]
fn geometry_transform_path_then_inverse_restores_the_shape(
    cx: &mut PropCx,
    shape: Shape,
    scale: u8,
    angle: u8,
) {
    let Some(d) = shape.to_d() else {
        return;
    };
    let Some(original) = paint::path_curve_points(&d) else {
        return;
    };
    let magnitude = [0.5, 1.0, 2.0, 3.0][usize::from(scale % 4)];
    let scale = if scale >= 4 { -magnitude } else { magnitude };
    let angle = f64::from(angle % 90) * std::f64::consts::PI / 180.0;
    let (sin, cos) = angle.sin_cos();
    let matrix = [scale * cos, scale * sin, -scale * sin, scale * cos, 12.0, -7.0];
    let Some(inverse) = paint::inverse(matrix) else {
        cx.collect("singular");
        return;
    };
    let Some(transformed) = paint::transform_path(&d, matrix) else {
        return;
    };
    let Some(back) = paint::transform_path(&transformed, inverse) else {
        return;
    };
    let Some(back) = paint::path_curve_points(&back) else {
        return;
    };
    prop_assert_eq!(back.len(), original.len(), "segment count changed for {d}");
    for (index, (got, want)) in back.iter().zip(&original).enumerate() {
        prop_assert!(
            close(got.0, want.0, 1e-6) && close(got.1, want.1, 1e-6),
            "sample {index} came back at {got:?}, expected {want:?} (matrix {matrix:?}, d={d})"
        );
    }
}

/// Bounds contain every anchor and curve sample of the shape.
#[tear_pbt::test(runs = 200)]
fn geometry_bounds_contain_every_point(x: Coord, y: Coord, w: u8, h: u8) {
    let (w, h) = (f64::from(w.max(1)), f64::from(h.max(1)));
    let d = paint::rect_path((x.0, y.0), (x.0 + w, y.0 + h));
    let Some(bounds) = paint::path_bounds(&d) else {
        return;
    };
    let Some(points) = paint::path_curve_points(&d) else {
        return;
    };
    prop_assert!(!points.is_empty(), "a rectangle has no segments: {d}");
    for (index, (px, py)) in points.iter().enumerate() {
        prop_assert!(
            contains_point(bounds, *px, *py, EPS),
            "point {index} ({px}, {py}) is outside {bounds:?} for {d}"
        );
    }
}

/// A filled rectangle reports its centre inside and points outside it as outside.
#[tear_pbt::test(runs = 200)]
fn geometry_contains_agrees_on_a_rectangle(x: Coord, y: Coord, w: u8, h: u8) {
    let (w, h) = (f64::from(w.max(1)), f64::from(h.max(1)));
    let d = paint::rect_path((x.0, y.0), (x.0 + w, y.0 + h));
    prop_assert!(
        paint::path_contains(&d, (x.0 + w / 2.0, y.0 + h / 2.0), false),
        "centre of {d} is not inside it"
    );
    prop_assert!(
        !paint::path_contains(&d, (x.0 + w + 1.0, y.0 + h + 1.0), false),
        "a point outside {d} was reported inside"
    );
}

/// `contains_with_rule` agrees with the closed-path winding reference it replaced (scratch-paint's
/// fill hit test; the closure rule lives in `geometry::closed`).
#[tear_pbt::test(runs = 300)]
fn geometry_contains_with_rule_matches_closed_winding(
    shape: Shape,
    px: Coord,
    py: Coord,
    even_odd: bool,
) {
    let Some(d) = shape.to_d() else {
        return;
    };
    prop_assert_eq!(
        paint::path_contains(&d, (px.0, py.0), even_odd),
        paint::path_contains_closed(&d, (px.0, py.0), even_odd),
        "d={d} point=({},{}) even_odd={even_odd}",
        px.0,
        py.0
    );
}

/// A brush stroke stays around its input polyline when the samples are as dense as the tool
/// produces them. scratch-paint sets `tool.maxDistance = brushSize`
/// (`reference/scratch-paint/src/helper/blob-tools/broad-brush-helper.js:39`), so consecutive
/// input points are never further apart than the brush width. The centreline then curves through
/// segment midpoints and is simplified with a tolerance up to 2
/// (`broad-brush-helper.js:158-159`, `simplify(1)`/`simplify(2)`), which is why the allowance
/// below is larger than the plain half-width.
#[tear_pbt::test(runs = 200)]
fn geometry_brush_stays_around_its_polyline(shape: Shape, width: u8) {
    if shape.points.is_empty() {
        return;
    }
    let width = f64::from(width.clamp(1, 20));
    // Only the samples a real pointer produces: no two further apart than the brush width.
    let stray = shape.points.windows(2).any(|pair| {
        let (dx, dy) = (pair[1].0 - pair[0].0, pair[1].1 - pair[0].1);
        (dx * dx + dy * dy).sqrt() > width
    });
    if stray {
        return;
    }
    let d = paint::brush(&shape.points, width);
    let Some(bounds) = paint::path_bounds(&d) else {
        panic!("brush of {:?} at width {width} produced no path", shape.points);
    };
    let mut boxed = normalise(
        shape.points[0].0,
        shape.points[0].1,
        shape.points[0].0,
        shape.points[0].1,
    );
    for &(x, y) in &shape.points {
        boxed = (
            boxed.0.min(x),
            boxed.1.min(y),
            boxed.2.max(x),
            boxed.3.max(y),
        );
        prop_assert!(
            contains_point(bounds, x, y, width + RDP_EPS),
            "stroke point ({x}, {y}) of width {width} is not covered by {bounds:?} for {:?}",
            shape.points
        );
    }
    let slack = width + RDP_EPS + 0.5;
    let roomy = (
        boxed.0 - slack,
        boxed.1 - slack,
        boxed.2 + slack,
        boxed.3 + slack,
    );
    prop_assert!(
        contains_point(roomy, bounds.0, bounds.1, EPS)
            && contains_point(roomy, bounds.2, bounds.3, EPS),
        "brush outline {bounds:?} is much larger than the polyline box {boxed:?} at width {width}"
    );
}

/// Splitting a path into subpaths keeps every element that draws something. A subpath with only
/// a `MoveTo` has no segments (`BezPath::is_empty`, kurbo `bezpath.rs:352-356`), so it is dropped;
/// that is the one case where the piece count is lower than the `MoveTo` count.
#[tear_pbt::test(runs = 300)]
fn geometry_split_subpaths_loses_nothing(shape: Shape) {
    let Some(d) = shape.to_d() else {
        return;
    };
    let Some(path) = paint::parse_path(&d) else {
        return;
    };
    let moves = paint::move_count(&d).unwrap_or(0);
    let Some((count, joined)) = paint::split_subpaths(&d) else {
        return;
    };
    if path.is_empty() {
        // Nothing draws: every subpath is a bare `MoveTo`, so nothing may be emitted.
        prop_assert_eq!(
            count, 0,
            "a segment-free path {d} produced {count} subpaths"
        );
        return;
    }
    prop_assert_eq!(count, moves, "subpath count for {d}");
    let (Some(joined_bounds), Some(original_bounds)) =
        (paint::path_bounds(&joined), paint::path_bounds(&d))
    else {
        return;
    };
    prop_assert!(
        rect_close(joined_bounds, original_bounds, EPS),
        "joined subpaths changed the bounds of {d}: {original_bounds:?} -> {joined_bounds:?}"
    );
}

/// Reversing a single open subpath twice returns the original geometry.
#[tear_pbt::test(runs = 300)]
fn geometry_reverse_twice_is_the_identity(shape: Shape) {
    if !shape.is_single_open_subpath() {
        return;
    }
    let Some(d) = shape.to_d() else {
        return;
    };
    let Some(once) = paint::reverse_path(&d) else {
        return;
    };
    let Some(twice) = paint::reverse_path(&once) else {
        return;
    };
    let (Some(reversed), Some(original)) =
        (paint::path_curve_points(&twice), paint::path_curve_points(&d))
    else {
        return;
    };
    prop_assert_eq!(reversed.len(), original.len(), "sample count for {d}");
    for (index, (got, want)) in reversed.iter().zip(&original).enumerate() {
        prop_assert!(
            close(got.0, want.0, EPS) && close(got.1, want.1, EPS),
            "sample {index} of a double reverse is {got:?}, expected {want:?} (d={d})"
        );
    }
}

/// Moving anchors by a delta and moving them back returns the original points (the reshape tool's
/// drag and its undo), for any subset of anchors.
#[tear_pbt::test(runs = 300)]
fn geometry_move_points_then_back_is_the_identity(shape: Shape, dx: Coord, dy: Coord, pick: u8) {
    let Some(d) = shape.to_d() else {
        return;
    };
    let Some(anchors) = paint::unique_anchors(&d) else {
        return;
    };
    if anchors.is_empty() {
        return;
    }
    let indices: Vec<usize> = anchors
        .iter()
        .enumerate()
        .filter(|(index, _)| (pick >> (index % 8)) & 1 == 1)
        .map(|(_, (element, _, _))| *element)
        .collect();
    let Some(moved) = paint::move_points(&d, &indices, dx.0, dy.0) else {
        return;
    };
    let Some(back) = paint::move_points(&moved, &indices, -dx.0, -dy.0) else {
        return;
    };
    let (Some(restored), Some(original)) =
        (paint::path_curve_points(&back), paint::path_curve_points(&d))
    else {
        return;
    };
    prop_assert_eq!(restored.len(), original.len(), "sample count for {d}");
    for (index, (got, want)) in restored.iter().zip(&original).enumerate() {
        prop_assert!(
            close(got.0, want.0, EPS) && close(got.1, want.1, EPS),
            "moving {indices:?} by ({}, {}) and back moved sample {index} \
             from {want:?} to {got:?} (d={d})",
            dx.0,
            dy.0
        );
    }
}

// -------------------------------------------------------------------------------------------
// vector: SVG export / import
// -------------------------------------------------------------------------------------------

/// A distinct fill per item, so no two shapes can be merged or deduplicated.
fn fill_colour(index: usize) -> String {
    format!(
        "#{:02x}{:02x}{:02x}",
        index % 200 + 20,
        40,
        200 - index % 150
    )
}

/// Exporting a document and importing it again keeps every top-level shape (scratch-paint
/// `hocs/update-image-hoc.jsx:123-159` exports, `containers/paper-canvas.jsx:255-332` imports).
#[tear_pbt::test(runs = 80)]
fn vector_svg_export_import_keeps_the_shape_count(rects: Vec<(Coord, Coord, u8, u8)>) {
    if rects.is_empty() {
        return;
    }
    let mut vector = paint::TestVector::new();
    for (index, (x, y, w, h)) in rects.iter().enumerate() {
        let (w, h) = (f64::from(*w | 1), f64::from(*h | 1));
        vector.push_rect((x.0, y.0, x.0 + w, y.0 + h), &fill_colour(index));
    }
    let before = vector.len();
    let Ok((svg, pivot)) = vector.export() else {
        return;
    };
    let reopened = paint::TestVector::import(&svg, pivot).expect("exported SVG must import");
    prop_assert_eq!(
        reopened.len(),
        before,
        "shape count changed across export/import: {svg}"
    );
}

/// The artwork size survives an export/import round trip, at every drag position.
#[tear_pbt::test(runs = 100)]
fn vector_svg_round_trip_keeps_the_artwork_size(x: Coord, y: Coord, w: u8, h: u8) {
    let (w, h) = (f64::from(w.max(1)), f64::from(h.max(1)));
    let mut vector = paint::TestVector::new();
    vector.push_rect((x.0, y.0, x.0 + w, y.0 + h), "#ff3333");
    let Ok(Some(before)) = vector.bounds() else {
        return;
    };
    let Ok((svg, pivot)) = vector.export() else {
        return;
    };
    let reopened = paint::TestVector::import(&svg, pivot).expect("exported SVG must import");
    let Ok(after) = reopened.bounds() else {
        return;
    };
    let Some(after) = after else {
        panic!("reopened artwork has no bounds; before was {before:?}");
    };
    // Import re-centres the artwork on its pivot, so compare the size, not the position.
    prop_assert!(
        close(after.2 - after.0, before.2 - before.0, ROUND_TRIP_EPS)
            && close(after.3 - after.1, before.3 - before.1, ROUND_TRIP_EPS),
        "artwork size changed across export/import: {before:?} -> {after:?} ({svg})"
    );
}

/// An empty costume exports a well-formed SVG and its pivot is the origin: scratch-paint
/// `hocs/update-image-hoc.jsx:141-147` special-cases empty bounds to `(0, 0)`.
#[tear_pbt::test(runs = 20)]
fn vector_empty_export_is_well_formed_with_a_zero_pivot() {
    let vector = paint::TestVector::new();
    let Ok((svg, pivot)) = vector.export() else {
        panic!("empty export failed");
    };
    prop_assert!(svg.starts_with("<svg"), "empty export is not an SVG: {svg}");
    prop_assert!(svg.ends_with("</svg>"), "empty export is truncated: {svg}");
    prop_assert!(svg.contains("viewBox="), "empty export has no viewBox: {svg}");
    prop_assert_eq!(pivot, (0.0, 0.0), "empty export pivot");
}

/// Grouping then ungrouping the same items keeps the item count and the artwork bounds.
#[tear_pbt::test(runs = 80)]
fn vector_group_then_ungroup_keeps_the_artwork(rects: Vec<(Coord, Coord, u8, u8)>) {
    if rects.len() < 2 {
        return;
    }
    let mut vector = paint::TestVector::new();
    for (index, (x, y, w, h)) in rects.iter().enumerate() {
        let (w, h) = (f64::from(*w | 1), f64::from(*h | 1));
        vector.push_rect((x.0, y.0, x.0 + w, y.0 + h), &fill_colour(index));
    }
    let Ok(Some(before)) = vector.bounds() else {
        return;
    };
    let all: Vec<usize> = (0..vector.len()).collect();
    let grouped = vector.group(&all);
    prop_assert_eq!(vector.len(), 1, "group did not collapse into one item");
    prop_assert!(vector.is_group(grouped[0]), "grouped item is not a <g>");
    let reopened = vector.ungroup(&grouped);
    prop_assert_eq!(reopened.len(), all.len(), "ungroup lost items");
    let Ok(after) = vector.bounds() else {
        return;
    };
    let Some(after) = after else {
        panic!("ungrouped artwork has no bounds; before was {before:?}");
    };
    prop_assert!(
        rect_close(after, before, SVG_EPS),
        "group/ungroup changed the artwork bounds: {before:?} -> {after:?}"
    );
}

/// Scaling one item and scaling it back with the inverse restores its original bounds, and the
/// scaled bounds are exactly the transform of the original box.
#[tear_pbt::test(runs = 100)]
fn vector_scale_then_undo_restores_the_item(x: Coord, y: Coord, w: u8, h: u8, scale: u8) {
    let (w, h) = (f64::from(w.max(1)), f64::from(h.max(1)));
    // 0.5, 1, 1.5 or 2 (and their mirror images): never singular, never a zero divisor.
    let magnitude = [0.5, 1.0, 1.5, 2.0][usize::from(scale % 4)];
    let scale = if scale >= 4 { -magnitude } else { magnitude };
    let mut vector = paint::TestVector::new();
    let index = vector.push_rect((x.0, y.0, x.0 + w, y.0 + h), "#123456");
    let Ok(Some(before)) = vector.item_bounds(index) else {
        return;
    };
    // Scale about the artboard centre, like a corner handle with Alt held.
    let (cx, cy) = (480.0, 360.0);
    let about = |factor: f64| {
        [
            factor,
            0.0,
            0.0,
            factor,
            cx * (1.0 - factor),
            cy * (1.0 - factor),
        ]
    };
    vector.apply_transform(index, about(scale));
    let Ok(Some(scaled)) = vector.item_bounds(index) else {
        return;
    };
    let expected = normalise(
        cx + (before.0 - cx) * scale,
        cy + (before.1 - cy) * scale,
        cx + (before.2 - cx) * scale,
        cy + (before.3 - cy) * scale,
    );
    prop_assert!(
        rect_close(scaled, expected, SVG_EPS),
        "scaled bounds {scaled:?} != {expected:?} from {before:?} at scale {scale}"
    );
    vector.apply_transform(index, about(1.0 / scale));
    let Ok(Some(after)) = vector.item_bounds(index) else {
        return;
    };
    prop_assert!(
        rect_close(after, before, SVG_EPS),
        "undoing scale {scale} gave {after:?}, expected {before:?}"
    );
}

// -------------------------------------------------------------------------------------------
// bitmap: flood fill
// -------------------------------------------------------------------------------------------

/// Two colours in a reproducible pseudo-random pattern, so both colours form large regions.
fn two_colour_bytes(width: u32, height: u32, salt: u8, first: [u8; 4], second: [u8; 4]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity((width * height * 4) as usize);
    for index in 0..width * height {
        let on = (index.wrapping_mul(2_654_435_761).wrapping_add(u32::from(salt)) >> 7) & 1 == 1;
        bytes.extend_from_slice(if on { &first } else { &second });
    }
    bytes
}

/// The 4-connected component of changed pixels that contains `seed`.
fn changed_region(
    before: &[u8],
    after: &[u8],
    width: u32,
    height: u32,
    seed: (u32, u32),
) -> Vec<bool> {
    let index = |x: u32, y: u32| ((y * width + x) * 4) as usize;
    let mut seen = vec![false; (width * height) as usize];
    let mut stack = vec![seed];
    while let Some((x, y)) = stack.pop() {
        let slot = (y * width + x) as usize;
        if seen[slot] {
            continue;
        }
        let i = index(x, y);
        if before[i..i + 4] == after[i..i + 4] {
            continue;
        }
        seen[slot] = true;
        if x > 0 {
            stack.push((x - 1, y));
        }
        if y > 0 {
            stack.push((x, y - 1));
        }
        if x + 1 < width {
            stack.push((x + 1, y));
        }
        if y + 1 < height {
            stack.push((x, y + 1));
        }
    }
    seen
}

/// A flood fill changes exactly one 4-connected region of the colour it started on: every changed
/// pixel was that colour, all of them connect to the seed, and no remaining pixel of that colour
/// touches the region (scratch-paint `src/helper/bitmap.js:616-648`).
#[tear_pbt::test(runs = 120)]
fn bitmap_flood_fill_changes_one_connected_region(width: u8, height: u8, salt: u8) {
    let (w, h) = (u32::from(width).max(1), u32::from(height).max(1));
    let (w, h) = (w.min(20), h.min(20));
    let before = two_colour_bytes(w, h, salt, [255, 0, 0, 255], [0, 0, 255, 255]);
    let mut bitmap = paint::TestBitmap::from_raw(w, h, &before).expect("valid RGBA");
    let seed = (w / 2, h / 2);
    let old = bitmap.pixel(seed.0, seed.1).expect("seed pixel");
    let new = [0u8, 255, 0, 255];
    prop_assert!(
        bitmap
            .fill(f64::from(seed.0), f64::from(seed.1), new, false)
            .is_some(),
        "fill of an in-board pixel reported nothing"
    );
    prop_assert_eq!(
        bitmap.pixel(seed.0, seed.1),
        Some(new),
        "the seed pixel was not repainted (it was {old:?})"
    );

    let after = bitmap.raw().to_vec();
    let region = changed_region(&before, &after, w, h, seed);
    prop_assert!(
        region[(seed.1 * w + seed.0) as usize],
        "the seed pixel is not part of the changed region"
    );

    for y in 0..h {
        for x in 0..w {
            let i = ((y * w + x) * 4) as usize;
            let was = [before[i], before[i + 1], before[i + 2], before[i + 3]];
            let now = [after[i], after[i + 1], after[i + 2], after[i + 3]];
            if now != was {
                prop_assert_eq!(
                    was, old,
                    "fill changed ({x}, {y}) from {was:?}, which is not the seed colour {old:?}"
                );
                prop_assert_eq!(
                    region[(y * w + x) as usize],
                    true,
                    "({x}, {y}) was filled but does not connect to the seed"
                );
                continue;
            }
            if was != old {
                continue;
            }
            let neighbours = [
                (x.wrapping_sub(1), y),
                (x + 1, y),
                (x, y.wrapping_sub(1)),
                (x, y + 1),
            ];
            let touches = neighbours
                .into_iter()
                .any(|(nx, ny)| nx < w && ny < h && region[(ny * w + nx) as usize]);
            prop_assert!(
                !touches,
                "fill left ({x}, {y}) as {old:?} although it touches the filled region"
            );
        }
    }
}

/// Filling twice with the same colour changes nothing the second time, and the second call reports
/// the no-op `None` like `floodFill`'s early return.
#[tear_pbt::test(runs = 100)]
fn bitmap_flood_fill_is_idempotent(width: u8, height: u8, salt: u8) {
    let (w, h) = (u32::from(width).max(1).min(20), u32::from(height).max(1).min(20));
    let bytes = two_colour_bytes(w, h, salt, [10, 20, 30, 255], [0, 0, 0, 0]);
    let mut bitmap = paint::TestBitmap::from_raw(w, h, &bytes).expect("valid RGBA");
    let green = [0u8, 255, 0, 255];
    bitmap.fill(0.0, 0.0, green, false);
    let snapshot = bitmap.raw().to_vec();
    prop_assert_eq!(
        bitmap.fill(0.0, 0.0, green, false),
        None,
        "the second identical fill was not a no-op"
    );
    prop_assert_eq!(
        bitmap.raw().to_vec(),
        snapshot,
        "the second identical fill changed pixels"
    );
}

/// A fill seed outside the board does nothing and never panics.
#[tear_pbt::test(runs = 50)]
fn bitmap_fill_outside_the_board_is_a_no_op(x: Coord, y: Coord) {
    let mut bitmap = paint::TestBitmap::new(8, 8);
    let before = bitmap.raw().to_vec();
    let result = bitmap.fill(x.0.abs() + 9.0, y.0.abs() + 9.0, [1, 2, 3, 255], false);
    prop_assert_eq!(result, None, "out-of-board fill returned a rect");
    prop_assert_eq!(
        bitmap.raw().to_vec(),
        before,
        "out-of-board fill changed pixels"
    );
}

/// A global fill replaces every matching pixel, including disconnected ones (`floodFillAll`).
#[tear_pbt::test(runs = 100)]
fn bitmap_global_fill_replaces_every_matching_pixel(width: u8, height: u8, salt: u8) {
    let (w, h) = (u32::from(width).max(1).min(20), u32::from(height).max(1).min(20));
    let bytes = two_colour_bytes(w, h, salt, [7, 8, 9, 255], [1, 2, 3, 255]);
    let mut bitmap = paint::TestBitmap::from_raw(w, h, &bytes).expect("valid RGBA");
    let target = bitmap.pixel(0, 0).expect("in-board pixel");
    let replacement = [200u8, 100, 50, 255];
    prop_assert_ne!(target, replacement, "the test needs two distinct colours");
    bitmap.fill(0.0, 0.0, replacement, true);
    for sy in 0..h {
        for sx in 0..w {
            let i = ((sy * w + sx) * 4) as usize;
            let before = [bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]];
            let want = if before == target {
                replacement
            } else {
                before
            };
            prop_assert_eq!(bitmap.pixel(sx, sy), Some(want), "({sx}, {sy})");
        }
    }
}

// -------------------------------------------------------------------------------------------
// bitmap: crop / restore / flip / place / bounds
// -------------------------------------------------------------------------------------------

/// A crop returns exactly `width * height * 4` bytes and never more than the board, at every
/// rectangle including inverted, zero-size and off-board ones.
#[tear_pbt::test(runs = 200)]
fn bitmap_copy_returns_a_well_sized_buffer(x0: Coord, y0: Coord, x1: Coord, y1: Coord) {
    let mut bytes = Vec::with_capacity(12 * 9 * 4);
    for index in 0..12 * 9 {
        bytes.extend_from_slice(&[(index & 0xff) as u8, 0, 0, 255]);
    }
    let bitmap = paint::TestBitmap::from_raw(12, 9, &bytes).expect("valid RGBA");
    let (w, h, pixels) = bitmap.copy((x0.0, y0.0, x1.0, y1.0));
    prop_assert_eq!(
        pixels.len(),
        (w as usize) * (h as usize) * 4,
        "crop ({}, {}, {}, {}) returned {} bytes for {w}x{h}",
        x0.0,
        y0.0,
        x1.0,
        y1.0,
        pixels.len()
    );
    prop_assert!(
        w <= 12 && h <= 9,
        "crop ({}, {}, {}, {}) returned {w}x{h}, larger than the 12x9 board",
        x0.0,
        y0.0,
        x1.0,
        y1.0
    );
}

/// Clearing a rectangle and restoring it from the pre-clear copy returns the exact original
/// pixels (the bitmap undo path, `Bitmap::restore_rect`).
#[tear_pbt::test(runs = 150)]
fn bitmap_clear_then_restore_returns_the_original(x0: Coord, y0: Coord, x1: Coord, y1: Coord) {
    let mut bytes = Vec::with_capacity(10 * 10 * 4);
    for index in 0..10 * 10 {
        bytes.extend_from_slice(&[
            ((index * 7) & 0xff) as u8,
            ((index * 13) & 0xff) as u8,
            ((index * 29) & 0xff) as u8,
            255,
        ]);
    }
    let base = paint::TestBitmap::from_raw(10, 10, &bytes).expect("valid RGBA");
    let mut bitmap = paint::TestBitmap::from_raw(10, 10, &bytes).expect("valid RGBA");
    bitmap.clear((x0.0, y0.0, x1.0, y1.0));
    bitmap.restore_rect(&base, (x0.0, y0.0, x1.0, y1.0));
    prop_assert_eq!(
        bitmap.raw().to_vec(),
        bytes,
        "clear + restore of ({}, {}, {}, {}) changed pixels",
        x0.0,
        y0.0,
        x1.0,
        y1.0
    );
}

/// Flipping twice returns the original pixels.
#[tear_pbt::test(runs = 100)]
fn bitmap_flip_twice_is_the_identity(width: u8, height: u8, horizontal: bool) {
    let (w, h) = (u32::from(width).max(1).min(12), u32::from(height).max(1).min(12));
    let mut bytes = Vec::with_capacity((w * h * 4) as usize);
    for index in 0..w * h {
        bytes.extend_from_slice(&[
            ((index * 3) & 0xff) as u8,
            ((index * 5) & 0xff) as u8,
            ((index * 11) & 0xff) as u8,
            255,
        ]);
    }
    let mut bitmap = paint::TestBitmap::from_raw(w, h, &bytes).expect("valid RGBA");
    bitmap.flip(horizontal);
    bitmap.flip(horizontal);
    prop_assert_eq!(
        bitmap.raw().to_vec(),
        bytes,
        "double flip horizontal={horizontal} changed a {w}x{h} bitmap"
    );
}

/// Placing an opaque image at an integer offset reproduces it exactly and paints nothing else.
#[tear_pbt::test(runs = 150)]
fn bitmap_integer_place_copies_pixels_exactly(dx: u8, dy: u8, w: u8, h: u8) {
    let (sw, sh) = (u32::from(w.max(1).min(6)), u32::from(h.max(1).min(6)));
    let (dx, dy) = (u32::from(dx.min(30)), u32::from(dy.min(30)));
    let mut source_bytes = Vec::with_capacity((sw * sh * 4) as usize);
    for _ in 0..sw * sh {
        source_bytes.extend_from_slice(&[1, 2, 3, 255]);
    }
    let source = paint::TestBitmap::from_raw(sw, sh, &source_bytes).expect("valid RGBA");
    let mut bitmap = paint::TestBitmap::new(48, 48);
    bitmap.place_translated(&source, i64::from(dx), i64::from(dy));
    for sy in 0..sh {
        for sx in 0..sw {
            prop_assert_eq!(
                bitmap.pixel(dx + sx, dy + sy),
                Some([1, 2, 3, 255]),
                "placed pixel ({sx}, {sy}) at ({}, {})",
                dx + sx,
                dy + sy
            );
        }
    }
    prop_assert_eq!(
        bitmap.pixel(47, 47),
        Some([0, 0, 0, 0]),
        "place painted outside the source image"
    );
}

/// `bounds` is the tight box around the painted pixels.
#[tear_pbt::test(runs = 150)]
fn bitmap_bounds_are_tight(x: u8, y: u8, w: u8, h: u8) {
    let (x, y) = (i64::from(x.min(30)), i64::from(y.min(30)));
    let (w, h) = (u32::from(w.max(1).min(6)), u32::from(h.max(1).min(6)));
    let mut bytes = vec![0u8; 48 * 48 * 4];
    for sy in y..(y + i64::from(h)) {
        for sx in x..(x + i64::from(w)) {
            let index = ((sy as u32 * 48 + sx as u32) * 4) as usize;
            bytes[index..index + 4].copy_from_slice(&[9, 9, 9, 255]);
        }
    }
    let bitmap = paint::TestBitmap::from_raw(48, 48, &bytes).expect("valid RGBA");
    let Some(bounds) = bitmap.bounds() else {
        panic!("a painted bitmap reported no bounds");
    };
    let want = (
        x as f64,
        y as f64,
        (x + i64::from(w)) as f64,
        (y + i64::from(h)) as f64,
    );
    prop_assert!(
        rect_close(bounds, want, EPS),
        "bounds {bounds:?} != {want:?} for a {w}x{h} patch at ({x}, {y})"
    );
}

// -------------------------------------------------------------------------------------------
// bitmap: canvas sizes and the PNG round trip
// -------------------------------------------------------------------------------------------

/// A bitmap at any tiny or odd size (0, 1, prime) always owns exactly `w * h * 4` bytes, and an
/// empty one reports no bounds instead of panicking.
#[tear_pbt::test(runs = 100)]
fn bitmap_any_small_size_keeps_a_well_sized_buffer(width: u8, height: u8) {
    let (w, h) = (u32::from(width % 5), u32::from(height % 5));
    let mut bitmap = paint::TestBitmap::new(w, h);
    prop_assert_eq!(bitmap.width(), w, "width for {w}x{h}");
    prop_assert_eq!(bitmap.height(), h, "height for {w}x{h}");
    prop_assert_eq!(
        bitmap.raw().len(),
        (w as usize) * (h as usize) * 4,
        "buffer length for {w}x{h}"
    );
    prop_assert_eq!(
        bitmap.bounds(),
        None,
        "an empty {w}x{h} bitmap reported bounds"
    );
    // Cropping and clearing an empty board must not panic either.
    bitmap.copy((0.0, 0.0, 4.0, 4.0));
    bitmap.clear((0.0, 0.0, 4.0, 4.0));
    prop_assert_eq!(
        bitmap.raw().len(),
        (w as usize) * (h as usize) * 4,
        "clear changed the {w}x{h} buffer length"
    );
}

/// A painted bitmap survives save/reopen: `Bitmap::export` crops to the painted bounds and
/// `Bitmap::import` blits the PNG back onto the board at exactly the same place
/// (scratch-paint `hocs/update-image-hoc.jsx:86-118`, `containers/paper-canvas.jsx:150-176`).
///
/// Opaque pixels are compared exactly, because the whole buffer has to come back bit for bit —
/// the editor's next save derives the new bounds from those pixels. Semi-transparent pixels are
/// compared within one step: re-blending a colour over transparent black un-premultiplies through
/// `f32` (`image`'s `blend`), which can round a channel down by one.
#[tear_pbt::test(runs = 60)]
fn bitmap_png_export_import_round_trips_the_painted_pixels(
    x: u8,
    y: u8,
    w: u8,
    h: u8,
    semi_transparent: bool,
) {
    let (x, y) = (u32::from(x % 20), u32::from(y % 20));
    let (w, h) = (u32::from(w % 6) + 1, u32::from(h % 6) + 1);
    let mut original = paint::TestBitmap::new(960, 720);
    let mut patch = Vec::with_capacity((w * h * 4) as usize);
    for index in 0..w * h {
        patch.extend_from_slice(&[
            ((index * 7) & 0xff) as u8,
            ((index * 13) & 0xff) as u8,
            ((index * 29) & 0xff) as u8,
            if semi_transparent { 128 } else { 255 },
        ]);
    }
    let patch = paint::TestBitmap::from_raw(w, h, &patch).expect("valid RGBA");
    original.place_translated(&patch, i64::from(x), i64::from(y));

    let (data_url, pivot_x, pivot_y, bounds) = match original.export() {
        Ok(exported) => exported,
        Err(error) => panic!("export failed: {error}"),
    };
    prop_assert_eq!(
        bounds,
        (f64::from(x), f64::from(y), f64::from(x + w), f64::from(y + h)),
        "export bounds for a {w}x{h} patch at ({x}, {y})"
    );

    let bytes = data_url
        .split_once(',')
        .map(|(_, data)| data)
        .expect("a data URL with a comma");
    let decoded = paint::base64_decode(bytes).expect("base64 payload");
    let reopened = paint::TestBitmap::import_image(&decoded, (pivot_x, pivot_y), 2.0, 960, 720)
        .expect("the exported PNG must import");

    let (was, now) = (original.raw(), reopened.raw());
    prop_assert_eq!(
        now.len(),
        was.len(),
        "reopened board size changed for a {w}x{h} patch at ({x}, {y})"
    );
    for (index, (was, now)) in was.chunks_exact(4).zip(now.chunks_exact(4)).enumerate() {
        let slack = if was[3] == 255 { 0 } else { 1 };
        for channel in 0..4 {
            prop_assert!(
                (i16::from(was[channel]) - i16::from(now[channel])).abs() <= slack,
                "pixel {index} channel {channel} was {was:?} and is now {now:?} \
                 (slack {slack}, patch {w}x{h} at ({x}, {y}))"
            );
        }
    }
}

/// The onion-skin raster scale is always finite and positive, and the raster size never exceeds
/// the 3000 px cap on either axis (the addon's browser workaround,
/// `reference/scratch-gui/src/addons/addons/onion-skinning/userscript.js:389-396`).
#[tear_pbt::test(runs = 200)]
fn onion_raster_scale_is_positive_and_capped(width: u8, height: u8, zoom: u8, dpr: u8) {
    let width = f64::from(width.max(1)) * 3.0;
    let height = f64::from(height.max(1)) * 2.0;
    let zoom = f64::from(zoom) / 8.0;
    let dpr = f64::from(dpr) / 32.0;
    let scale = paint::onion_scale(width, height, zoom, dpr);
    prop_assert!(
        scale.is_finite() && scale > 0.0,
        "scale {scale} for {width}x{height} at zoom {zoom} dpr {dpr}"
    );
    let (w, h) = paint::onion_size((0.0, 0.0, width, height), scale);
    prop_assert!(
        w <= 3000 && h <= 3000,
        "raster {w}x{h} exceeds the 3000 px cap for {width}x{height} at scale {scale}"
    );
}

// -------------------------------------------------------------------------------------------
// pinned regressions
// -------------------------------------------------------------------------------------------

#[test]
fn geometry_contains_with_rule_pins_open_and_compound_paths() {
    // An open subpath's implicit closing line counts, and a compound path's second subpath is
    // closed at the end of the path rather than at the next `MoveTo`.
    let open = "M0,0 L100,0 L50,80";
    assert!(paint::path_contains(open, (45.0, 10.0), false));
    assert!(!paint::path_contains(open, (200.0, 200.0), false));
    let compound = "M0,0 L40,0 L40,40 L0,40 Z M60,60 L100,60 L100,100";
    assert!(paint::path_contains(compound, (20.0, 20.0), false));
    assert!(paint::path_contains(compound, (70.0, 70.0), false));
    assert!(!paint::path_contains(compound, (45.0, 55.0), false));
}

#[test]
fn geometry_brush_pins_a_single_point_stroke_as_a_dot() {
    // A click with the vector brush draws a dot: a circle of the brush diameter.
    let dot = paint::brush(&[(10.0, 10.0)], 8.0);
    let bounds = paint::path_bounds(&dot).expect("a single-point brush must draw");
    assert!(
        rect_close(bounds, (6.0, 6.0, 14.0, 14.0), 1e-6),
        "a single-point brush of width 8 drew {bounds:?}"
    );
}
