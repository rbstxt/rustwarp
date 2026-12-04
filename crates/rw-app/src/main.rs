// SPDX-License-Identifier: GPL-3.0-only
//! Pure-native desktop entrypoint for the `rustwarp` binary.
//!
//! Launches `rw_app::RustWarpApp` wired to [`native_host::DesktopNativeRuntime`] (embedded V8 JIT,
//! TurboWarp `scratch-vm`, `rw-stage-render`, `rw-host-core`, and `rfd` file dialogs), with no
//! WebView, Electron, or CEF dependency.

#[cfg(not(target_arch = "wasm32"))]
mod desktop {
    use std::path::PathBuf;
    use std::time::Instant;

    use rw_app::native_host::{
        DesktopNativeRuntime, DesktopRuntimeHandle, DesktopStagePresenter, run_smoke_sb3,
    };
    use rw_app::native_projects;
    use rw_core::PromptRequest;

    #[derive(Clone, Debug, Default)]
    struct CliArgs {
        /// Local `.sb3`, Scratch project id/`#id`, or project URL.
        project: Option<String>,
        smoke_sb3: Option<Option<PathBuf>>,
        null_runtime: bool,
        smoke_audio_output: bool,
        show_help: bool,
    }

    fn parse_cli_args(args: impl IntoIterator<Item = String>) -> Result<CliArgs, String> {
        let mut parsed = CliArgs::default();
        let mut iter = args.into_iter().skip(1).peekable();
        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "-h" | "--help" => parsed.show_help = true,
                "--null-runtime" => parsed.null_runtime = true,
                "--audio-output" => parsed.smoke_audio_output = true,
                "--smoke-sb3" => {
                    let path = match iter.peek().map(String::as_str) {
                        Some("--builtin") => {
                            iter.next();
                            None
                        }
                        Some(path) if !path.starts_with('-') => iter.next().map(PathBuf::from),
                        _ => None,
                    };
                    parsed.smoke_sb3 = Some(path);
                }
                flag if flag.starts_with("--smoke-sb3=") => {
                    let val = &flag["--smoke-sb3=".len()..];
                    if val.is_empty() || val == "--builtin" {
                        parsed.smoke_sb3 = Some(None);
                    } else {
                        parsed.smoke_sb3 = Some(Some(PathBuf::from(val)));
                    }
                }
                other if other.starts_with('-') => {
                    return Err(format!("Unknown CLI option: {other}"));
                }
                path => {
                    parsed.project = Some(path.to_owned());
                }
            }
        }
        if parsed.smoke_audio_output && parsed.smoke_sb3.is_none() {
            return Err("--audio-output requires --smoke-sb3".into());
        }
        Ok(parsed)
    }

    fn print_usage() {
        println!(
            "RustWarp Native Desktop Editor\n\
             \n\
             USAGE:\n\
               rustwarp [OPTIONS] [project.sb3 | project-id | project-url]\n\
             \n\
             OPTIONS:\n\
               --smoke-sb3 [path|--builtin]  Run headless V8 + StageRenderer + .sb3 round-trip smoke test\n\
               --audio-output                Use the desktop audio backend for --smoke-sb3\n\
               --null-runtime                Launch UI with NullRuntime stub instead of embedded V8\n\
               -h, --help                    Print this help message"
        );
    }

    struct NativeDesktopApp {
        inner: rw_app::RustWarpApp,
        runtime: Option<DesktopRuntimeHandle>,
        stage_presenter: Option<DesktopStagePresenter>,
    }

    impl NativeDesktopApp {
        fn new(cc: &eframe::CreationContext<'_>, cli: &CliArgs) -> Self {
            let mut runtime_handle = None;
            let mut stage_presenter = None;

            // Library thumbnails are served from the same disk cache as the runtime assets, so
            // the grid also works offline after a first view (the Web build relies on the
            // browser HTTP cache here).
            cc.egui_ctx.add_bytes_loader(std::sync::Arc::new(
                rw_app::native_library::CachedAssetLoader::new(),
            ));

            if !cli.null_runtime {
                // The native VM loads its first project before RustWarpApp is constructed.
                rw_i18n::init_locale(rw_i18n::detect_locale());
                match DesktopNativeRuntime::new_shared(true) {
                    Ok((rt, handle)) => {
                        if let Some(input) = &cli.project {
                            if native_projects::is_remote_project_input(input) {
                                handle.begin_remote_load(input);
                            } else if let Err(err) =
                                handle.load_sb3_file(std::path::Path::new(input))
                            {
                                log::error!("[rustwarp] failed to load CLI project '{input}': {err}");
                                handle.report_project_load_error(err);
                            }
                        } else if let Err(err) = handle.load_default_project() {
                            log::warn!("[rustwarp] failed to load default project: {err}");
                            handle.report_project_load_error(err);
                        }
                        rw_bridge::install_next_runtime(Box::new(rt));
                        stage_presenter =
                            Some(DesktopStagePresenter::new(cc.wgpu_render_state.as_ref()));
                        runtime_handle = Some(handle);
                    }
                    Err(err) => {
                        log::error!(
                            "[rustwarp] failed to initialize embedded V8 native runtime ({err}); falling back to NullRuntime"
                        );
                    }
                }
            }

            let mut inner = rw_app::RustWarpApp::new(cc);
            if let Some(handle) = runtime_handle.clone() {
                inner.set_native_sound_preview(move |samples, rate| {
                    handle.play_editor_preview(samples, rate)
                });
            }
            Self {
                inner,
                runtime: runtime_handle,
                stage_presenter,
            }
        }
    }

    impl eframe::App for NativeDesktopApp {
        fn persist_egui_memory(&self) -> bool {
            self.inner.persist_egui_memory()
        }

        fn clear_color(&self, visuals: &egui::Visuals) -> [f32; 4] {
            self.inner.clear_color(visuals)
        }

        fn ui(&mut self, ui: &mut egui::Ui, frame: &mut eframe::Frame) {
            let ctx = ui.ctx().clone();

            // Reserve shape slot 0 on the root background layer so the live Scratch stage paints
            // behind RustWarpApp's rounded-corner masks, 1px stage frame, modals, and popups.
            let stage_slot = ui.painter().add(egui::Shape::Noop);

            if let Some(handle) = &self.runtime {
                handle.forward_egui_input(&ctx);
                ctx.request_repaint_after(handle.tick_frame(Instant::now()));
            }

            self.inner.ui(ui, frame);

            // List monitor import asks which CSV column to use (`containers/monitor.jsx`
            // `handleImport`). The prompt belongs to the egui modal stack, so the shell opens it
            // here and answers the pending import once the user picks a column.
            if let Some(handle) = &self.runtime {
                if let Some(columns) = handle.list_import_needs_prompt()
                    && !self.inner.state_mut().modals.any_modal_open()
                {
                    let prompt_id = self.inner.state_mut().modals.request_prompt(
                        PromptRequest::text(
                            0,
                            rw_i18n::t("gui.monitors.importListColumnPrompt", "Import list"),
                            rw_i18n::t_args(
                                "gui.monitors.importListColumnPrompt",
                                "Which column should be used (1-{numberOfColumns})?",
                                &[("numberOfColumns", &columns.to_string())],
                            ),
                            "1",
                        ),
                    );
                    handle.set_list_import_prompt(prompt_id);
                }
                if let Some((prompt_id, columns)) = handle.list_import_prompt() {
                    if let Some(outcome) = self
                        .inner
                        .state_mut()
                        .modals
                        .take_prompt_result_matching(prompt_id)
                    {
                        let column = outcome
                            .value
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .filter(|column| *column >= 1 && *column <= columns);
                        handle.apply_pending_list_import(column);
                        handle.clear_list_import_prompt();
                    } else if !self.inner.state_mut().modals.is_open(rw_core::ModalKind::Prompt) {
                        // The user dismissed the column question: keep the text as one column
                        // instead of leaving the import pending forever (monitor.jsx treats an
                        // unparsable answer the same way).
                        handle.apply_pending_list_import(None);
                        handle.clear_list_import_prompt();
                    }
                }
            }

            if let (Some(handle), Some(presenter)) = (&self.runtime, &mut self.stage_presenter)
                && let Some([x, y, w, h]) = handle.stage_rect()
                && w > 0.0
                && h > 0.0
            {
                let stage_rect = egui::Rect::from_min_size(egui::pos2(x, y), egui::vec2(w, h));
                if let Some(tex_id) = presenter.prepare_stage_texture(&ctx, handle, stage_rect) {
                    let painter = ui.painter().with_clip_rect(stage_rect);
                    let image = egui::Shape::image(
                        tex_id,
                        stage_rect,
                        egui::Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
                        egui::Color32::WHITE,
                    );
                    let mut shapes = vec![image];
                    shapes.extend(handle.show_monitors(ui, stage_rect));
                    painter.set(stage_slot, egui::Shape::Vec(shapes));
                }
            }
        }
    }

    pub fn run() -> eframe::Result {
        let cli = match parse_cli_args(std::env::args()) {
            Ok(args) => args,
            Err(err) => {
                eprintln!("{err}");
                print_usage();
                std::process::exit(2);
            }
        };

        if cli.show_help {
            print_usage();
            return Ok(());
        }

        if let Some(smoke_target) = cli.smoke_sb3 {
            match run_smoke_sb3(smoke_target.as_deref(), cli.smoke_audio_output) {
                Ok(report) => {
                    println!(
                        "smoke-sb3 OK: stage={}x{} rgba={}B non_white_px={} bubble_text_px={} steps={} targets={} saved_sb3={}B monitors={} costume_bytes={} sound_frames={} nonzero_mix_samples={} audio={} stopped={}",
                        report.stage_width,
                        report.stage_height,
                        report.rgba_bytes,
                        report.non_white_pixels,
                        report.bubble_text_pixels,
                        report.steps_executed,
                        report.target_count,
                        report.saved_sb3_bytes,
                        report.monitor_count,
                        report.costume_bytes,
                        report.sound_frames,
                        report.nonzero_mix_samples,
                        report.audio_mode,
                        report.stopped,
                    );
                    return Ok(());
                }
                Err(err) => {
                    eprintln!("smoke-sb3 FAILED: {err}");
                    std::process::exit(1);
                }
            }
        }

        let options = eframe::NativeOptions {
            viewport: egui::ViewportBuilder::default()
                .with_title("RustWarp")
                .with_inner_size([1280.0, 720.0]),
            ..Default::default()
        };
        eframe::run_native(
            "RustWarp",
            options,
            Box::new(move |cc| Ok(Box::new(NativeDesktopApp::new(cc, &cli)))),
        )
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn main() -> eframe::Result {
    desktop::run()
}

#[cfg(target_arch = "wasm32")]
fn main() {}
