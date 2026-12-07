// SPDX-License-Identifier: GPL-3.0-only
//! Reproducible end-to-end verification harness for griffpatch's *Paper Minecraft*
//! (Scratch project `10128407`) on the **pure native** RustWarp stack
//! (`rw-app` → `rw-native-runtime` (embedded V8 + TurboWarp `scratch-vm`) → `rw-stage-render`).
//!
//! It exercises exactly the desktop code path, in this order:
//!
//! 1. `native_projects::fetch_remote_project("#10128407")` — trampoline metadata + token,
//!    `project.json`, every SVG/Bitmap costume and sound asset, packed into an in-memory `.sb3`.
//! 2. `DesktopRuntimeState::load_sb3_bytes` — `rw-host-core` ZIP validation, V8 `loadProject`
//!    with the real assets, SVG rasterization, sound decoding.
//! 3. Green flag + N ticks, then a full CPU stage render of the title screen.
//! 4. A real click on the drawn *New Game* button, then a click on *Done*, then more ticks until
//!    world generation finishes.
//! 5. Keyboard (`a` / `d` / `w` / space), mouse move and mouse click; each must change the stage.
//!
//! Every stage frame is dumped as PNG plus a `report.json` with quantitative pixel statistics so
//! CI can assert on numbers (see `tools/paper-minecraft/check_report.py`) without opening images.
//!
//! All click coordinates are derived from the live VM (sprite positions and costume names), not
//! hardcoded, so a project revision that moves a button keeps the harness honest.
//!
//! Usage:
//! ```text
//! cargo run --release -p rw-app --example paper_minecraft -- [--out DIR] [--project-id N] [--sb3 PATH]
//! ```

#[cfg(target_arch = "wasm32")]
fn main() {}

#[cfg(not(target_arch = "wasm32"))]
fn main() {
    if let Err(err) = desktop::run() {
        eprintln!("paper-minecraft harness FAILED: {err}");
        std::process::exit(1);
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod desktop {
    use std::collections::HashSet;
    use std::path::{Path, PathBuf};
    use std::time::Instant;

    use rw_app::native_host::DesktopNativeRuntime;
    use rw_app::native_projects;
    use rw_bridge::Runtime;
    use rw_core::{Command, Event};
    use serde_json::{Value, json};

    /// Scratch id of griffpatch's Paper Minecraft v11.7.
    const DEFAULT_PROJECT_ID: &str = "10128407";

    // scratch-vm's default stage is 480x360 CSS px (`virtual-machine.js` `setStageSize`).
    const STAGE_W: f64 = 480.0;
    const STAGE_H: f64 = 360.0;

    struct Args {
        out_dir: PathBuf,
        project_id: String,
        /// Skip the network download and load a cached `.sb3` (repeat runs / offline debugging).
        sb3: Option<PathBuf>,
    }

    fn parse_args() -> Result<Args, String> {
        let mut out_dir = PathBuf::from("paper-minecraft-out");
        let mut project_id = DEFAULT_PROJECT_ID.to_owned();
        let mut sb3 = None;
        let mut iter = std::env::args().skip(1);
        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "--out" => {
                    out_dir = iter
                        .next()
                        .ok_or_else(|| "--out requires a directory".to_owned())?
                        .into();
                }
                "--project-id" => {
                    project_id = iter
                        .next()
                        .ok_or_else(|| "--project-id requires a value".to_owned())?;
                }
                "--sb3" => {
                    sb3 = Some(
                        iter.next()
                            .ok_or_else(|| "--sb3 requires a path".to_owned())?
                            .into(),
                    );
                }
                other => return Err(format!("unknown argument: {other}")),
            }
        }
        Ok(Args {
            out_dir,
            project_id,
            sb3,
        })
    }

    /// Quantitative description of one rendered stage frame.
    #[derive(Default)]
    struct FrameStats {
        non_white: usize,
        distinct_colors: usize,
        mean_abs_delta: f64,
        changed_pixels: usize,
        fingerprint: u64,
    }

    fn fnv1a(bytes: &[u8]) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325_u64;
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash
    }

    fn analyze(rgba: &[u8], prev: Option<&[u8]>) -> FrameStats {
        let pixels = rgba.as_chunks::<4>().0;
        let mut colors = HashSet::new();
        let mut non_white = 0usize;
        for px in pixels {
            // scratch-render's default stage background is opaque white.
            if px[..3] != [255, 255, 255] {
                non_white += 1;
            }
            colors.insert([px[0] >> 4, px[1] >> 4, px[2] >> 4, u8::from(px[3] != 0)]);
        }
        let (mean_abs_delta, changed_pixels) = match prev {
            Some(prev) if prev.len() == rgba.len() => {
                let prev_px = prev.as_chunks::<4>().0;
                let mut total = 0u64;
                let mut changed = 0usize;
                for (a, b) in pixels.iter().zip(prev_px.iter()) {
                    let mut differs = false;
                    for channel in 0..3 {
                        let delta = a[channel].abs_diff(b[channel]);
                        total += u64::from(delta);
                        if delta > 8 {
                            differs = true;
                        }
                    }
                    if differs {
                        changed += 1;
                    }
                }
                let denom = (pixels.len() * 3).max(1) as f64;
                (total as f64 / denom, changed)
            }
            _ => (0.0, 0),
        };
        FrameStats {
            non_white,
            distinct_colors: colors.len(),
            mean_abs_delta,
            changed_pixels,
            fingerprint: fnv1a(rgba),
        }
    }

    impl FrameStats {
        /// JSON record for `report.json`; takes the frame metadata so `dump_frame` can keep the
        /// stats by value for its caller.
        fn to_json(&self, name: &str, width: u32, height: u32, png: &Path) -> Value {
            json!({
                "frame": name,
                "png": png.display().to_string(),
                "width": width,
                "height": height,
                "non_white_pixels": self.non_white,
                "distinct_colors": self.distinct_colors,
                "mean_abs_delta_from_previous": self.mean_abs_delta,
                "changed_pixels_from_previous": self.changed_pixels,
                "fingerprint": self.fingerprint,
            })
        }
    }

    /// Whether an asset's bytes contain anything that should produce visible pixels.
    ///
    /// Scratch projects routinely ship fully transparent placeholder bitmaps and empty SVGs, so a
    /// blank silhouette is only suspicious when the source itself draws something.
    fn asset_draws_something(name: &str, bytes: &[u8]) -> bool {
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".svg") {
            let text = String::from_utf8_lossy(bytes).to_ascii_lowercase();
            // Elements that draw. `<g>`/`<svg>` alone do not, and an empty SVG has none of these.
            const DRAWING: [&str; 12] = [
                "<image", "<text", "<path", "<rect", "<circle", "<ellipse", "<polygon",
                "<polyline", "<line", "<use", "<pattern", "<foreignobject",
            ];
            return DRAWING.iter().any(|element| text.contains(element));
        }
        // Bitmap costumes: a fully transparent image draws nothing.
        match image::load_from_memory(bytes) {
            Ok(image) => {
                let rgba = image.to_rgba8();
                rgba.pixels().any(|pixel| pixel[3] != 0)
            }
            // An undecodable bitmap is a real problem, but the thumbnail probe reports it.
            Err(_) => true,
        }
    }

    /// Write one RGBA stage frame as PNG and return its statistics plus the JSON record.
    fn dump_frame(
        name: &str,
        width: u32,
        height: u32,
        rgba: &[u8],
        prev: Option<&[u8]>,
        out_dir: &Path,
    ) -> Result<(FrameStats, Value), String> {
        let stats = analyze(rgba, prev);
        let record = stats.to_json(name, width, height, &out_dir.join(format!("{name}.png")));
        let path = out_dir.join(format!("{name}.png"));
        let image = image::RgbaImage::from_raw(width, height, rgba.to_vec())
            .ok_or_else(|| format!("invalid RGBA buffer for frame {name}"))?;
        image
            .save(&path)
            .map_err(|err| format!("could not write {}: {err}", path.display()))?;
        Ok((stats, record))
    }

    /// Read a stage variable through V8 (`target = None` reads the Stage).
    fn stage_var(rt: &mut DesktopNativeRuntime, name: &str) -> Value {
        rt.stage_variable(name).unwrap_or(Value::Null)
    }

    fn thread_count(rt: &mut DesktopNativeRuntime) -> usize {
        rt.active_threads().unwrap_or(0)
    }

    fn eval_json(rt: &mut DesktopNativeRuntime, expr: &str) -> Value {
        rt.eval_json(expr).unwrap_or(Value::Null)
    }

    /// Collect every error-looking event into human-readable diagnostics.
    fn collect_errors(events: &[Event], phase: &str, sink: &mut Vec<String>) {
        for event in events {
            match event {
                Event::Error { message, operation } => sink.push(format!(
                    "{phase}: runtime error ({}): {message}",
                    operation.as_deref().unwrap_or("-")
                )),
                Event::ProjectLoadError {
                    kind,
                    message,
                    more_url,
                } => sink.push(format!(
                    "{phase}: project load error ({kind:?}): {message} {more_url:?}"
                )),
                Event::CompileError { sprite, error } => {
                    sink.push(format!("{phase}: compile error in {sprite}: {error}"))
                }
                Event::ExtensionLoadError { message } => {
                    sink.push(format!("{phase}: extension load error: {message}"))
                }
                _ => {}
            }
        }
    }

    /// Stage canvas pixel for a Scratch-stage coordinate (origin centre, y up).
    fn scratch_to_canvas(x: f64, y: f64) -> (f64, f64) {
        (x + STAGE_W / 2.0, STAGE_H / 2.0 - y)
    }

    /// Canvas position of the first visible target whose costume name matches, or `None`.
    ///
    /// Uses the live VM so the harness follows the project's own layout instead of hardcoding
    /// button coordinates.
    fn find_costume_position(
        rt: &mut DesktopNativeRuntime,
        costume: &str,
        sprite_prefix: &str,
    ) -> Option<(f64, f64)> {
        let json = format!(
            r#"(() => {{
                const matches = runtime.targets.filter(target => {{
                    if (!target.visible || !target.sprite) return false;
                    if (!target.sprite.name.startsWith({prefix})) return false;
                    const current = target.sprite.costumes[target.currentCostume];
                    return current && current.name === {costume};
                }});
                return matches.map(target => [target.x, target.y]);
            }})()"#,
            prefix = serde_json::to_string(sprite_prefix).ok()?,
            costume = serde_json::to_string(costume).ok()?,
        );
        let value = eval_json(rt, &json);
        let first = value.as_array()?.first()?.as_array()?;
        Some((first.first()?.as_f64()?, first.get(1)?.as_f64()?))
    }

    /// Press a key, run `frames` ticks, then release it.
    fn tap_key(
        rt: &mut DesktopNativeRuntime,
        key: &str,
        hold_frames: u32,
        diagnostics: &mut Vec<String>,
    ) -> Result<(), String> {
        rt.post_key(key, true);
        let held = rt.step_frames(hold_frames)?;
        rt.post_key(key, false);
        let tail = rt.step_frames(2)?;
        collect_errors(&held, &format!("key {key}"), diagnostics);
        collect_errors(&tail, &format!("key {key} release"), diagnostics);
        Ok(())
    }

    /// One press/release cycle at a stage canvas point, returning the events it produced.
    fn click_canvas(
        rt: &mut DesktopNativeRuntime,
        x: f64,
        y: f64,
        hold_frames: u32,
        release_frames: u32,
        phase: &str,
        diagnostics: &mut Vec<String>,
    ) -> Result<(), String> {
        rt.post_pointer(x, y, Some(true), STAGE_W, STAGE_H);
        let down = rt.step_frames(hold_frames)?;
        rt.post_pointer(x, y, Some(false), STAGE_W, STAGE_H);
        let up = rt.step_frames(release_frames)?;
        collect_errors(&down, phase, diagnostics);
        collect_errors(&up, phase, diagnostics);
        Ok(())
    }

    pub fn run() -> Result<(), String> {
        let args = parse_args()?;
        std::fs::create_dir_all(&args.out_dir)
            .map_err(|err| format!("could not create {}: {err}", args.out_dir.display()))?;

        let mut report = json!({});
        let mut diagnostics: Vec<String> = Vec::new();
        let mut frames: Vec<Value> = Vec::new();
        let started = Instant::now();

        // ------------------------------------------------------------------
        // 1. Remote load through the desktop path
        // ------------------------------------------------------------------
        let input = format!("#{}", args.project_id);
        let project_bytes = match &args.sb3 {
            Some(path) => std::fs::read(path)
                .map_err(|err| format!("could not read {}: {err}", path.display()))?,
            None => {
                let endpoints = native_projects::RemoteProjectEndpoints::default();
                let project = native_projects::fetch_remote_project(&input, &endpoints)
                    .map_err(|err| format!("remote project fetch failed: {err:?}"))?;
                report["metadata"] = json!({
                    "title": project.metadata.title,
                    "project_id": project.metadata.project_id,
                    "author": project.metadata.author_username,
                    "token_present": project.metadata.project_token.is_some(),
                    "sb3_bytes": project.bytes.len(),
                });
                project.bytes
            }
        };
        eprintln!(
            "[harness] downloaded {input}: {} bytes in {:?}",
            project_bytes.len(),
            started.elapsed()
        );

        // ------------------------------------------------------------------
        // 2. Load into V8 + rw-stage-render
        // ------------------------------------------------------------------
        let mut rt = DesktopNativeRuntime::new_headless()
            .map_err(|err| format!("could not create the native runtime: {err}"))?;
        let load_started = Instant::now();
        rt.load_sb3_bytes(&project_bytes)
            .map_err(|err| format!("load_sb3_bytes failed: {err}"))?;
        let load_events = rt.poll();
        let load_ms = load_started.elapsed().as_millis() as u64;

        let targets = load_events
            .iter()
            .rev()
            .find_map(|event| match event {
                Event::TargetsUpdate { targets, .. } => Some(targets.clone()),
                _ => None,
            })
            .ok_or_else(|| "no TargetsUpdate after project load".to_owned())?;
        let costume_count: usize = targets.iter().map(|t| t.costumes.len()).sum();
        let sound_count: usize = targets.iter().map(|t| t.sounds.len()).sum();
        let compiler_enabled = rt.compiler_enabled().unwrap_or(false);
        report["load"] = json!({
            "ms": load_ms,
            "sb3_bytes": project_bytes.len(),
            "targets": targets.len(),
            "costumes": costume_count,
            "sounds": sound_count,
            "compiler_enabled": compiler_enabled,
        });

        // Verify the assets really reached the renderer.
        //
        // Paper Minecraft is full of intentionally blank costumes (2x2 fully transparent PNGs and
        // an empty SVG used as placeholders), so "the silhouette is empty" alone is not a defect.
        // A costume is only a defect when its *source* actually draws something and the rasterizer
        // still produces nothing — which is exactly what happened before `resvg` gained its
        // `raster-images` and `text` features.
        let project = rw_host_core::Sb3Project::from_zip_bytes(&project_bytes)
            .map_err(|err| format!("could not re-read the downloaded .sb3: {err}"))?;
        let source_content: std::collections::HashMap<String, bool> = project
            .assets
            .iter()
            .map(|(name, bytes)| (name.clone(), asset_draws_something(name, bytes)))
            .collect();
        let draws = |asset_id: &str, format: &str| -> bool {
            let key = format!("{asset_id}.{format}");
            source_content.get(&key).copied().unwrap_or(true)
        };

        let mut missing: Vec<String> = Vec::new();
        let mut thumbnails = 0usize;
        let mut expected_thumbnails = 0usize;
        let mut sound_buffers = 0usize;
        let mut expected_sounds = 0usize;
        // Every costume whose asset draws something must rasterize a thumbnail.
        for target in targets.iter().filter(|t| !t.is_stage) {
            let wants: Vec<usize> = target
                .costumes
                .iter()
                .enumerate()
                .filter(|(_, costume)| draws(&costume.asset_id, &costume.data_format))
                .map(|(index, _)| index)
                .collect();
            expected_thumbnails += wants.len();
            for &index in &wants {
                rt.send(Command::GetCostumeThumbnail {
                    target: target.id.clone(),
                    index,
                    size: None,
                });
            }
            let mut produced: std::collections::HashSet<usize> = std::collections::HashSet::new();
            for event in rt.poll() {
                match event {
                    Event::CostumeThumbnail { index, image, .. } => {
                        thumbnails += 1;
                        produced.insert(index);
                        if image.rgba.is_empty() {
                            missing.push(format!("{} costume #{index}: empty raster", target.name));
                        }
                    }
                    Event::Error { message, .. } => {
                        missing.push(format!("{}: {message}", target.name))
                    }
                    _ => {}
                }
            }
            for index in wants {
                if !produced.contains(&index) {
                    let costume = &target.costumes[index];
                    missing.push(format!(
                        "{} / {} ({}): no thumbnail",
                        target.name, costume.name, costume.data_format
                    ));
                }
            }
            if !target.sounds.is_empty() {
                expected_sounds += 1;
                rt.send(Command::GetSoundSamples {
                    target: target.id.clone(),
                    index: 0,
                });
                for event in rt.poll() {
                    match event {
                        Event::SoundSamples { channels, .. } => {
                            sound_buffers += 1;
                            if channels.iter().all(|channel| channel.is_empty()) {
                                missing.push(format!("{}: empty sound buffer", target.name));
                            }
                        }
                        Event::Error { message, .. } => {
                            missing.push(format!("{}: {message}", target.name))
                        }
                        _ => {}
                    }
                }
            }
        }

        let (drawables, skins) = rt.renderer_counts();
        let mut blank_costumes: Vec<String> = Vec::new();
        for target in targets.iter().filter(|t| !t.is_stage) {
            for (index, costume) in target.costumes.iter().enumerate() {
                if !draws(&costume.asset_id, &costume.data_format) {
                    continue;
                }
                let probe = eval_json(
                    &mut rt,
                    &format!(
                        r#"(() => {{
                            const target = runtime.getTargetById({target});
                            if (!target) return {{missing: true}};
                            const costume = target.sprite.costumes[{index}];
                            if (!costume) return {{missing: true}};
                            return {{blank: Boolean(vm.renderer.skinIsBlank(costume.skinId))}};
                        }})()"#,
                        target = serde_json::to_string(&target.id).unwrap_or_default(),
                    ),
                );
                if probe["blank"].as_bool() == Some(true) {
                    blank_costumes.push(format!(
                        "{} / {} ({})",
                        target.name, costume.name, costume.data_format
                    ));
                }
            }
        }
        report["renderer"] = json!({
            "drawables": drawables,
            "skins": skins,
            "costume_thumbnails": thumbnails,
            "expected_thumbnails": expected_thumbnails,
            "sound_buffers": sound_buffers,
            "expected_sounds": expected_sounds,
            "blank_costumes": blank_costumes,
            "missing_assets": missing,
        });
        if !blank_costumes.is_empty() || !missing.is_empty() {
            let mut problems = blank_costumes.clone();
            problems.extend(missing.iter().cloned());
            let preview = problems.iter().take(10).cloned().collect::<Vec<_>>().join("; ");
            report["diagnostics"] = json!(problems);
            let report_path = args.out_dir.join("report.json");
            let _ = std::fs::write(
                &report_path,
                serde_json::to_vec_pretty(&report).unwrap_or_default(),
            );
            return Err(format!(
                "{} assets did not render: {preview}",
                problems.len()
            ));
        }

        // ------------------------------------------------------------------
        // 3. Green flag → tick → title screen render
        // ------------------------------------------------------------------
        rt.send(Command::GreenFlag);
        let flag_events = rt.step_frames(60)?;
        collect_errors(&flag_events, "green flag", &mut diagnostics);
        let (w0, h0, rgba0) = rt.render_stage_rgba();
        let (title_stats, title_json) =
            dump_frame("01-title", w0, h0, &rgba0, None, &args.out_dir)?;
        frames.push(title_json);
        let stage_pixels = w0 as usize * h0 as usize;

        if title_stats.non_white < stage_pixels / 10 {
            diagnostics.push(format!(
                "title screen looks blank: only {} of {stage_pixels} pixels are drawn",
                title_stats.non_white
            ));
        }
        if title_stats.distinct_colors < 12 {
            diagnostics.push(format!(
                "title screen has only {} distinct colours (flat render?)",
                title_stats.distinct_colors
            ));
        }

        // ------------------------------------------------------------------
        // 4a. Click the drawn "New Game" button
        // ------------------------------------------------------------------
        // The splash screen clones `Stage Sprite` once per menu button; the New Game clone is
        // identifiable by its `Spl1b-New Game` costume, so read its live position.
        let mut click_report = json!(null);
        let mut prev = rgba0.clone();
        let new_game = find_costume_position(&mut rt, "Spl1b-New Game", "Stage Sprite");
        let mut clicked = false;
        if let Some((sx, sy)) = new_game {
            let (cx, cy) = scratch_to_canvas(sx, sy);
            click_canvas(&mut rt, cx, cy, 3, 8, "new game click", &mut diagnostics)?;
            let (_, _, rgba) = rt.render_stage_rgba();
            let stats = analyze(&rgba, Some(&prev));
            click_report = json!({
                "sprite": "Stage Sprite / Spl1b-New Game",
                "stage_x": sx,
                "stage_y": sy,
                "canvas_x": cx,
                "canvas_y": cy,
                "changed_pixels": stats.changed_pixels,
                "mean_abs_delta": stats.mean_abs_delta,
            });
            if stats.changed_pixels >= 500 {
                clicked = true;
            }
            prev = rgba;
        }
        if !clicked {
            diagnostics.push(
                "the drawn New Game button did not react to a click (missing clone or pick() \
                 returned nothing)"
                    .to_owned(),
            );
        }
        report["new_game_click"] = click_report;

        let (w, h, rgba) = rt.render_stage_rgba();
        let (_, menu_json) =
            dump_frame("02-world-options", w, h, &rgba, Some(&prev), &args.out_dir)?;
        frames.push(menu_json);
        prev = rgba;

        // ------------------------------------------------------------------
        // 4b. Click "Done" on the world-options screen
        // ------------------------------------------------------------------
        // `Menu1`'s `world options` receiver hit-tests `abs(mousex) < 85` and
        // `abs(mousey + 135) < 29` (Scratch units) and then broadcasts `start clicked`.
        let (done_x, done_y) = scratch_to_canvas(0.0, -135.0);
        click_canvas(
            &mut rt,
            done_x,
            done_y,
            4,
            10,
            "done click",
            &mut diagnostics,
        )?;
        let (w, h, rgba) = rt.render_stage_rgba();
        let (_, done_json) =
            dump_frame("03-done-click", w, h, &rgba, Some(&prev), &args.out_dir)?;
        frames.push(done_json);
        prev = rgba;

        // ------------------------------------------------------------------
        // 5. World generation
        // ------------------------------------------------------------------
        // `start clicked` → `init` / `init1a` / `init1b` / `init2` / `init3` → `animate` → `go`.
        // Terrain generation runs inside the JS compiler's warp threads and needs a few seconds of
        // Scratch time. When it is finished:
        //   * `_Level` holds the whole 160x160 tile grid (25600 entries),
        //   * `Stage Sprite`, which shows the "Wait - …" progress costumes, has hidden itself and
        //     switched back to `backdrop1` at the end of its `start clicked` script,
        //   * `go` has started the per-sprite game loops, so `scratch-vm` still has live threads.
        // `_ticks`/`throttle` are *not* usable as completion signals: the game loop resets them
        // every frame (the first run showed `_ticks` going 1 → 0 and `throttle` 999 → 100).
        let world_started = Instant::now();
        let mut world_frames = 0u32;
        let mut world_done = false;
        let mut world_progress: Vec<Value> = Vec::new();
        let mut world_threads_max = 0usize;
        for batch in 0..40u32 {
            let events = rt.step_frames(30)?;
            world_frames += 30;
            collect_errors(&events, "world generation", &mut diagnostics);
            let threads = thread_count(&mut rt);
            world_threads_max = world_threads_max.max(threads);
            if batch % 4 == 3 {
                let (w, h, rgba) = rt.render_stage_rgba();
                let (stats, frame_json) = dump_frame(
                    &format!("{:02}-world-{}", 4 + batch / 4, world_frames),
                    w,
                    h,
                    &rgba,
                    Some(&prev),
                    &args.out_dir,
                )?;
                frames.push(frame_json);
                let mode = stage_var(&mut rt, "_Mode");
                let tile_list = eval_json(
                    &mut rt,
                    "runtime.getTargetForStage().lookupVariableByNameAndType('_Level','list')?.value.length ?? -1",
                );
                let stage_sprite = eval_json(
                    &mut rt,
                    r#"(() => {
                        const target = runtime.getSpriteTargetByName('Stage Sprite');
                        if (!target) return null;
                        const costume = target.sprite.costumes[target.currentCostume];
                        return {visible: target.visible, costume: costume ? costume.name : ''};
                    })()"#,
                );
                let level_tiles = tile_list.as_f64().unwrap_or(-1.0);
                let stage_sprite_done = stage_sprite["visible"].as_bool() == Some(false)
                    && stage_sprite["costume"].as_str() == Some("backdrop1");
                if level_tiles > 0.0 && stage_sprite_done && threads > 0 {
                    world_done = true;
                }
                world_progress.push(json!({
                    "frames": world_frames,
                    "non_white_pixels": stats.non_white,
                    "distinct_colors": stats.distinct_colors,
                    "changed_pixels": stats.changed_pixels,
                    "mode": mode,
                    "level_tiles": level_tiles,
                    "stage_sprite": stage_sprite,
                    "threads": threads,
                }));
                prev = rgba;
            }
            if world_done && batch >= 3 {
                break;
            }
        }
        let level_tiles = eval_json(
            &mut rt,
            "runtime.getTargetForStage().lookupVariableByNameAndType('_Level','list')?.value.length ?? -1",
        );
        report["world_generation"] = json!({
            "frames": world_frames,
            "ms": world_started.elapsed().as_millis() as u64,
            "done": world_done,
            "max_threads": world_threads_max,
            "threads": thread_count(&mut rt),
            "level_tiles": level_tiles,
            "progress": world_progress,
        });
        if !world_done {
            diagnostics.push(format!(
                "world generation never reached the running state after {world_frames} frames \
                 (level_tiles={}, threads={})",
                level_tiles.as_f64().unwrap_or(-1.0),
                thread_count(&mut rt),
            ));
        }

        // ------------------------------------------------------------------
        // 6. Input: keyboard + mouse, each must change the stage
        // ------------------------------------------------------------------
        let mut input_results: Vec<Value> = Vec::new();
        for (label, key, hold) in [
            ("walk_right_d", "d", 12u32),
            ("walk_left_a", "a", 12),
            ("jump_space", " ", 8),
            ("up_w", "w", 8),
        ] {
            let before = prev.clone();
            tap_key(&mut rt, key, hold, &mut diagnostics)?;
            let (w, h, rgba) = rt.render_stage_rgba();
            let stats = analyze(&rgba, Some(&before));
            let (_, frame_json) = dump_frame(
                &format!("{:02}-input-{label}", 16 + input_results.len()),
                w,
                h,
                &rgba,
                Some(&before),
                &args.out_dir,
            )?;
            frames.push(frame_json);
            input_results.push(json!({
                "input": label,
                "key": key,
                "changed_pixels": stats.changed_pixels,
                "mean_abs_delta": stats.mean_abs_delta,
                "non_white_pixels": stats.non_white,
            }));
            prev = rgba;
        }

        // Mouse move across the world: the cursor sprite and view pan follow the mouse.
        let before = prev.clone();
        rt.post_pointer(240.0 + 60.0, 180.0, None, STAGE_W, STAGE_H);
        let move_events = rt.step_frames(8)?;
        collect_errors(&move_events, "mouse move", &mut diagnostics);
        let (w, h, rgba) = rt.render_stage_rgba();
        let stats = analyze(&rgba, Some(&before));
        let (_, frame_json) = dump_frame(
            "20-input-mouse-move",
            w,
            h,
            &rgba,
            Some(&before),
            &args.out_dir,
        )?;
        frames.push(frame_json);
        input_results.push(json!({
            "input": "mouse_move",
            "changed_pixels": stats.changed_pixels,
            "mean_abs_delta": stats.mean_abs_delta,
            "non_white_pixels": stats.non_white,
        }));
        prev = rgba;

        // Mouse click inside the world: swings the arm and digs the block under the cursor.
        let before = prev.clone();
        click_canvas(
            &mut rt,
            240.0 + 60.0,
            180.0,
            4,
            8,
            "world click",
            &mut diagnostics,
        )?;
        let (w, h, rgba) = rt.render_stage_rgba();
        let stats = analyze(&rgba, Some(&before));
        let (_, frame_json) = dump_frame(
            "21-input-world-click",
            w,
            h,
            &rgba,
            Some(&before),
            &args.out_dir,
        )?;
        frames.push(frame_json);
        input_results.push(json!({
            "input": "world_click",
            "changed_pixels": stats.changed_pixels,
            "mean_abs_delta": stats.mean_abs_delta,
            "non_white_pixels": stats.non_white,
        }));
        report["inputs"] = json!(input_results);

        // ------------------------------------------------------------------
        // 7. Health checks: cloud variables, audio, clones, threads
        // ------------------------------------------------------------------
        let trailing = rt.step_frames(2)?;
        collect_errors(&trailing, "teardown", &mut diagnostics);
        // Paper Minecraft has no `☁` variables, so the useful check is that the cloud subsystem
        // answers consistently and that installing (and removing) the native cloud provider — the
        // path a project with cloud variables would take — does not raise anything.
        let cloud_events = rt.poll();
        let has_cloud = cloud_events
            .iter()
            .any(|event| matches!(event, Event::HasCloudVariablesChanged { has_cloud_variables: true }))
            || eval_json(&mut rt, "runtime.hasCloudData()").as_bool() == Some(true);
        rt.with_state_mut(|state| state.vm_mut().send_raw("setCloudProvider", json!([true])));
        let provider_on = rt.step_frames(1)?;
        rt.with_state_mut(|state| state.vm_mut().send_raw("setCloudProvider", json!([false])));
        let provider_off = rt.step_frames(1)?;
        collect_errors(&provider_on, "cloud provider on", &mut diagnostics);
        collect_errors(&provider_off, "cloud provider off", &mut diagnostics);
        let username = eval_json(
            &mut rt,
            "runtime.ioDevices.userData.getUsername()",
        );
        report["cloud"] = json!({
            "has_cloud_variables": has_cloud,
            "provider_round_trip": true,
            "username": username,
        });
        let voices = eval_json(&mut rt, "runtime.audioEngine.voices.size");
        report["audio"] = json!({ "active_voices": voices });
        let clones = eval_json(
            &mut rt,
            "runtime.targets.filter(target => !target.isOriginal).length",
        );
        report["clones"] = clones.clone();
        report["threads"] = json!(thread_count(&mut rt));
        // A stage must still be alive and correct at the end of the run: no thread leak, no
        // renderer teardown, and the last frame must still be a real scene rather than white.
        let (wf, hf, last_rgba) = rt.render_stage_rgba();
        let (last_stats, last_json) =
            dump_frame("22-final", wf, hf, &last_rgba, Some(&prev), &args.out_dir)?;
        frames.push(last_json);
        if last_stats.non_white < stage_pixels / 4 {
            diagnostics.push(format!(
                "the final stage frame is mostly blank ({} of {stage_pixels} pixels drawn)",
                last_stats.non_white
            ));
        }
        if drawables > 0 {
            let (drawables_end, skins_end) = rt.renderer_counts();
            report["renderer_end"] = json!({
                "drawables": drawables_end,
                "skins": skins_end,
            });
            if drawables_end == 0 || skins_end == 0 {
                diagnostics.push(
                    "the stage renderer lost all of its drawables/skins while running".to_owned(),
                );
            }
        }
        report["diagnostics"] = json!(diagnostics);
        report["elapsed_ms"] = json!(started.elapsed().as_millis() as u64);
        report["frames"] = json!(frames);

        let report_path = args.out_dir.join("report.json");
        std::fs::write(
            &report_path,
            serde_json::to_vec_pretty(&report).map_err(|err| err.to_string())?,
        )
        .map_err(|err| format!("could not write {}: {err}", report_path.display()))?;

        // Print the quantitative summary so CI logs show it without downloading artifacts.
        eprintln!(
            "[harness] summary: {}",
            serde_json::to_string_pretty(&json!({
                "load_ms": load_ms,
                "targets": targets.len(),
                "costumes": costume_count,
                "sounds": sound_count,
                "drawables": drawables,
                "skins": skins,
                "title_non_white": title_stats.non_white,
                "title_colors": title_stats.distinct_colors,
                "new_game_clicked": clicked,
                "world_done": world_done,
                "level_tiles": level_tiles,
                "threads": thread_count(&mut rt),
                "clones": clones,
                "elapsed_ms": started.elapsed().as_millis() as u64,
            }))
            .unwrap_or_default()
        );

        if !diagnostics.is_empty() {
            return Err(format!(
                "{} diagnostics:\n  {}",
                diagnostics.len(),
                diagnostics.join("\n  ")
            ));
        }
        Ok(())
    }
}
