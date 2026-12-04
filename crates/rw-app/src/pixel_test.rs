//! Browser-only driver for the committed pixel comparison scenarios.

use std::{cell::RefCell, rc::Rc};

use egui::{Context, Stroke};
use js_sys::{JsString, Object, Promise, Reflect};
use rw_core::{
    AppState, Command, EditorTab, LibraryKind, LoaderTitle, ModalKind, StageSize, StageSizeMode,
};
use rw_theme::{Accent, Mode, preferences::Preferences};
use wasm_bindgen::{JsValue, closure::Closure};
use wasm_bindgen_futures::{JsFuture, future_to_promise};

use super::RustWarpApp;

const SCENARIOS: &str = include_str!("../../../tools/pixeldiff/scenarios.json");

/// Error text the `crash-message` capture shows.
///
/// The Reference build is driven through the same failure (`?project_url=` pointing at a project
/// response that is not a project), so its screen shows
/// `SyntaxError: Unexpected token 'o', "not-a-project" is not valid JSON` followed by the component
/// stack (`containers/error-boundary.jsx:51-69`). Both captures use this string so the pixel diff
/// measures layout, not text content; `format_crash_message` adds the continuation exactly like the
/// reference.
const CRASH_CAPTURE_MESSAGE: &str =
    "SyntaxError: Unexpected token 'o', \"not-a-project\" is not valid JSON";

struct Request {
    name: String,
    locale: String,
    generation: u64,
}

#[derive(Default)]
struct Queue {
    request: Option<Request>,
    submitted: u64,
    rendered: u64,
}

pub(super) struct Driver {
    queue: Rc<RefCell<Queue>>,
    _goto: Closure<dyn FnMut(JsValue, JsValue) -> Promise>,
    _pending: Closure<dyn FnMut() -> f64>,
    active: Option<Request>,
    reloading: bool,
    project_loaded: bool,
    ready_frames: u8,
    /// `finish_frame` を呼んだ回数。待ち条件が満たされないまま固まらないための上限。
    frames_waited: u32,
}

fn is_loopback_location(location: &web_sys::Location) -> bool {
    if location.protocol().ok().as_deref() == Some("file:") {
        return true;
    }
    matches!(
        location.hostname().ok().as_deref(),
        Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
    )
}

impl Driver {
    pub(super) fn register(ctx: &Context) -> Option<Self> {
        let window = web_sys::window()?;
        let location = window.location();
        if !is_loopback_location(&location) {
            return None;
        }
        let search = location.search().ok()?;
        if !search
            .trim_start_matches('?')
            .split('&')
            .any(|value| value == "pixeltest=1")
        {
            return None;
        }
        let catalog: serde_json::Value = serde_json::from_str(SCENARIOS).ok()?;
        let names: Vec<_> = catalog
            .as_array()?
            .iter()
            .filter_map(|scenario| scenario["name"].as_str().map(str::to_owned))
            .collect();

        let queue = Rc::new(RefCell::new(Queue::default()));
        let goto = {
            let queue = Rc::clone(&queue);
            let ctx = ctx.clone();
            Closure::<dyn FnMut(JsValue, JsValue) -> Promise>::new(
                move |name: JsValue, options: JsValue| {
                    let Some(name) = name.as_string().filter(|name| names.contains(name)) else {
                        return Promise::resolve(&JsValue::FALSE);
                    };
                    let Some(locale) = capture_locale(&options) else {
                        return Promise::reject(&JsValue::from_str(
                            "Invalid capture profile or browser viewport",
                        ));
                    };
                    let is_homepage = name.starts_with("homepage");
                    let generation = {
                        let mut queue = queue.borrow_mut();
                        queue.submitted += 1;
                        let generation = queue.submitted;
                        queue.request = Some(Request {
                            name,
                            locale,
                            generation,
                        });
                        generation
                    };
                    ctx.request_repaint();
                    let queue = Rc::clone(&queue);
                    let ctx = ctx.clone();
                    future_to_promise(async move {
                        // ホームページは featured のネットワーク画像 6 枚を待つので、
                        // ほかのシナリオより長めに取る（`capture-rustwarp.mjs` も
                        // ホームページだけ `goto` を 20 秒で待つ）。
                        let budget = if is_homepage {
                            18_000.0
                        } else {
                            9_000.0
                        };
                        let deadline = js_sys::Date::now() + budget;
                        loop {
                            {
                                let queue = queue.borrow();
                                if queue.submitted != generation {
                                    return Ok(JsValue::FALSE);
                                }
                                if queue.rendered == generation {
                                    break;
                                }
                            }
                            if js_sys::Date::now() >= deadline {
                                return Err(JsValue::from_str(
                                    "Timed out waiting for the RustWarp editor or its assets",
                                ));
                            }
                            next_frame().await?;
                            ctx.request_repaint();
                        }
                        // egui records paint commands during the UI pass, then presents them.
                        next_frame().await?;
                        next_frame().await?;
                        Ok(JsValue::from_bool(queue.borrow().submitted == generation))
                    })
                },
            )
        };
        let hook = Object::new();
        Reflect::set(&hook, &JsString::from("goto"), goto.as_ref()).ok()?;
        // `tools/pixeldiff/common.mjs` `settle()` polls this before the screenshot. The wasm
        // thumbnail loader renders `TexturePoll::Pending` from its own frame-budgeted queue, which
        // `Context::has_pending_images()` never reports, so a library scenario used to capture a
        // grid of empty cards (`library-backdrop` measured 18-21 % >16 against a 6.43 % ceiling).
        // `0` means settled; the loader drops a stuck entry after `INFLIGHT_TIMEOUT_MS` so this
        // can never wedge a capture.
        let pending_ctx = ctx.clone();
        let pending = Closure::<dyn FnMut() -> f64>::new(move || {
            rw_gui::pending_thumbnail_count(&pending_ctx) as f64
        });
        Reflect::set(&hook, &JsString::from("thumbnailsPending"), pending.as_ref()).ok()?;
        // `verify_crash_screens.mjs` reads the crash screen's painted layout from here, because the
        // egui canvas has no DOM boxes to measure (`rw_gui::modals::crash_message::Geometry`).
        // Return the object, not its JSON text: the harness reads `.bodyW`, `.iconW` and `.button`
        // directly, and a string answered every one of those with `undefined`.
        let crash_geometry = Closure::<dyn Fn() -> JsValue>::new(|| {
            rw_gui::modals::crash_message::last_geometry()
                .and_then(|geometry| js_sys::JSON::parse(&geometry.to_json()).ok())
                .unwrap_or(JsValue::NULL)
        });
        Reflect::set(&hook, &JsString::from("crashGeometry"), crash_geometry.as_ref()).ok()?;
        Reflect::set(window.as_ref(), &JsString::from("rustwarpTest"), &hook).ok()?;
        // Leak the closure: it lives for the page, exactly like `goto` (which `_goto` keeps alive).
        crash_geometry.forget();
        Some(Self {
            queue,
            _goto: goto,
            _pending: pending,
            active: None,
            reloading: false,
            project_loaded: false,
            ready_frames: 0,
            frames_waited: 0,
        })
    }

    pub(super) fn project_loaded(&mut self) {
        self.project_loaded = true;
    }
}

fn capture_locale(options: &JsValue) -> Option<String> {
    let field = |object: &JsValue, name: &str| Reflect::get(object, &JsString::from(name)).ok();
    let profile = field(options, "profile")?.as_string()?;
    let (locale, dpr) = match profile.as_str() {
        "canonical" => ("en", 1.0),
        "dpr2" => ("en", 2.0),
        "ja" => ("ja", 1.0),
        "ar" => ("ar", 1.0),
        _ => return None,
    };
    let window = web_sys::window()?;
    let viewport = field(options, "viewport")?;
    (field(options, "locale")?.as_string()?.as_str() == locale
        && field(options, "devicePixelRatio")?.as_f64()? == dpr
        && (window.device_pixel_ratio() - dpr).abs() < 0.001
        && field(&viewport, "width")?.as_f64()? == window.inner_width().ok()?.as_f64()?
        && field(&viewport, "height")?.as_f64()? == window.inner_height().ok()?.as_f64()?)
    .then(|| locale.to_owned())
}

async fn next_frame() -> Result<(), JsValue> {
    JsFuture::from(Promise::new(&mut |resolve, reject| {
        if let Some(window) = web_sys::window()
            && window.request_animation_frame(&resolve).is_ok()
        {
            return;
        }
        let _ = reject.call1(
            &JsValue::UNDEFINED,
            &JsValue::from_str("Animation frame unavailable"),
        );
    }))
    .await?;
    Ok(())
}

pub(super) fn prepare(app: &mut RustWarpApp, ctx: &Context) -> Option<String> {
    let driver = app.pixel_test.as_mut()?;
    if driver.active.is_some() && !driver.reloading && driver.queue.borrow().request.is_some() {
        driver.project_loaded = false;
        driver.reloading = true;
        driver.active = None;
        app.rt.send(Command::StopAll);
        app.rt.send(Command::Raw {
            method: "loadDefaultProject".into(),
            args_json: "[]".into(),
        });
    }
    if !driver.project_loaded {
        return None;
    }
    driver.reloading = false;
    let requested = driver.queue.borrow_mut().request.take();
    let Some(request) = requested else {
        return driver.active.as_ref().map(|request| request.name.clone());
    };
    let name = request.name.as_str();
    let _ = rw_i18n::init_locale_code(&request.locale);
    rw_theme::text::set_rtl(rw_i18n::is_rtl());
    let messages = rw_i18n::vm_locale_messages_json(rw_i18n::locale());
    app.rt.send(Command::Raw {
        method: "tw.setLocale".into(),
        args_json: format!("[{},{}]", serde_json::json!(request.locale), messages),
    });

    let state = &mut app.state;
    // ランタイム設定を保持する（`web/host.js:546-549` は起動時に
    // `setCompilerOptions({enabled: true, warpTimer: !isPlayerOnly})` を呼ぶので、
    // エディタのキャプチャでは Warp Timer が既定でオンになる）。`Default::default()` で
    // 丸ごと戻すとその値まで消えてしまう。
    let runtime_settings = state.modals.settings.clone();
    state.modals = Default::default();
    state.modals.settings = runtime_settings;
    // Every scenario starts from a clean page state; a crash screen from an earlier capture must
    // not leak into the next one.
    rw_core::clear_crash();
    state.stage_size = StageSizeMode::Full;
    let previous_size = state.custom_stage_size;
    state.custom_stage_size = StageSize::default();
    state.fullscreen = name == "stage-fullscreen";
    // `stage-player` はページ本文を省略したキャプチャ専用モード、`homepage` /
    // `homepage-dark` は既定プロジェクトのままプレイヤー画面
    // （render-interface.jsx:216 の `isHomepage`）。
    state.player_only = name == "stage-player" || name.starts_with("homepage");
    state.embedded = false;
    state.has_started = name != "stage-player" && !name.starts_with("homepage");
    state.tab =
        if name.starts_with("costumes-") || matches!(name, "library-costume" | "context-costume") {
            EditorTab::Costumes
        } else if name == "sounds"
            || name.starts_with("sounds-")
            || matches!(name, "library-sound" | "context-sound")
        {
            EditorTab::Sounds
        } else {
            EditorTab::Code
        };
    if name == "stage-large" {
        let size = StageSize {
            width: 640.0,
            height: 360.0,
        };
        state.stage_size = StageSizeMode::Large;
        state.custom_stage_size = size;
    } else if name == "stage-small" {
        state.stage_size = StageSizeMode::Small;
    }
    // リファレンスはトグルをクリックするので、そのボタンが `:focus` を持つ
    // （`components/toggle-buttons/toggle-buttons.css:41-49`）。ここでは `stage_size` を
    // 直接設定するため、同じフォーカス状態を明示的に作る。
    if let Some(mode) = match name {
        "stage-small" => Some(StageSizeMode::Small),
        "stage-large" => Some(StageSizeMode::Large),
        "stage-full" => Some(StageSizeMode::Full),
        _ => None,
    } {
        rw_gui::stage_header::focus_size_toggle_for_capture(ctx, mode);
    }

    if previous_size.width != state.custom_stage_size.width
        || previous_size.height != state.custom_stage_size.height
    {
        app.rt.send(Command::SetStageSize {
            width: state.custom_stage_size.width as u32,
            height: state.custom_stage_size.height as u32,
        });
    }

    let library = match name {
        "library-sprite" => Some(LibraryKind::Sprite),
        "library-backdrop" => Some(LibraryKind::Backdrop),
        "library-costume" => Some(LibraryKind::Costume),
        "library-sound" => Some(LibraryKind::Sound),
        "library-extension" => Some(LibraryKind::Extension),
        _ => None,
    };
    if let Some(library) = library {
        state.modals.open_library(library);
    }
    match name {
        "modal-advanced-settings" => state.modals.open(ModalKind::Settings),
        // TurboWarp's crash screen (`components/crash-message`). The message mirrors what a real
        // project-document failure renders (`formatErrorMessage`), so the monospace paragraph has
        // the same four-line shape as the Reference capture; the scenario fixture fixes the text.
        "crash-message" => {
            rw_core::capture_crash(rw_core::format_crash_message(CRASH_CAPTURE_MESSAGE));
        }
        "stage-running" => {
            app.rt.send(Command::GreenFlag);
            // The default project has no green-flag scripts, so the VM emits
            // PROJECT_RUN_START followed immediately by PROJECT_RUN_STOP; the stopped
            // chrome (no `.green-flag.is-active`, `.stop-all { opacity: 0.5 }`) is what
            // TurboWarp shows in the reference capture. Do not force `state.running`.
        }
        "loading-project" => {
            state
                .modals
                .show_loader(LoaderTitle::LoadingProject, "Loading project …", 0.0)
        }
        "alert-saving" => {
            state.modals.show_standard_alert("saving");
        }
        "alert-saved" => {
            state.modals.show_standard_alert("twSaveToDiskSuccess");
            if let Some(alert) = state.modals.alerts.last_mut() {
                alert.max_display_secs = None;
            }
        }
        "alert-warning" => {
            state.modals.show_standard_alert("savingError");
        }
        "alert-success" => {
            state.modals.show_standard_alert("createSuccess");
            if let Some(alert) = state.modals.alerts.last_mut() {
                alert.max_display_secs = None;
            }
        }
        "alert-importing" => {
            state.modals.show_standard_alert("importingAsset");
        }
        _ => {}
    }

    rw_gui::test_state(ctx, name);
    app.blocks.test_state(name);
    app.paint.test_state(name);
    app.sound.test_state(name, state, app.rt.as_mut());
    app.addons.test_state(name == "addon-pause");
    let preferences = Preferences {
        mode: if matches!(name, "theme-dark" | "homepage-dark") {
            Mode::Dark
        } else {
            Mode::Light
        },
        accent: match name {
            "accent-purple" => Accent::Purple,
            "accent-blue" => Accent::Blue,
            "accent-rainbow" => Accent::Rainbow,
            _ => Accent::Red,
        },
        ..Default::default()
    };
    let name = name.to_owned();
    driver.ready_frames = 0;
    driver.frames_waited = 0;
    driver.active = Some(request);
    app.apply_theme(ctx, preferences);
    ctx.style_mut_of(ctx.theme(), |style| {
        style.animation_time = 0.0;
        style.visuals.text_cursor.stroke = Stroke::NONE;
        style.visuals.text_cursor.blink = false;
    });
    Some(name)
}

pub(super) fn finish_frame(app: &mut RustWarpApp, ctx: &Context) {
    let Some(driver) = &mut app.pixel_test else {
        return;
    };
    let Some(request) = &driver.active else {
        return;
    };
    if driver.queue.borrow().rendered == request.generation {
        return;
    }
    let name = request.name.as_str();
    // The library covers the editor, so it skips painting the costume editor and requesting
    // project thumbnails from the target pane. Library tiles have their own wait in settle().
    let library_open = app.state.modals.library_kind.is_some();
    let needs_costume = !library_open && app.state.tab == EditorTab::Costumes;
    // ホームページは featured 一覧（スタジオ 27205657）を自動で開くので、フィードが
    // 届くまでキャプチャしない（`featuredProjectsLoaded`; rw-core lib.rs:660-676）。
    let needs_featured = name.starts_with("homepage");
    // プレイヤー画面にはスプライトのサムネイルが無い（`targets` はステージだけ）。
    // それなのに `thumbnails_ready` を待つと、存在しないサムネイルを永遠に待って
    // `homepage` のキャプチャがタイムアウトする（2 回目のパスで実際に起きた）。
    let needs_thumbnails = !library_open
        && !needs_featured
        && !matches!(
            name,
            "stage-fullscreen" | "stage-player" | "addon-settings" | "loading-project" | "crash-message"
        );
    // ホームページの featured サムネイルは egui のテクスチャローダーが読み込む
    // ネットワーク画像で、`has_pending_images` が 9 秒の JS 期限まで落ち着かないこと
    // があった（キャプチャ欠落の原因）。撮影側の `settle()` は
    // `window.rustwarpTest.thumbnailsPending()` でローダーの queue を待つので、ここでは
    // フィードの到着だけを見て、あとは `ready_frames` で安定を判断する。
    let featured_ready = app.state.featured_projects_loaded
        && (!app.state.featured_projects.is_empty() || app.state.featured_projects_done);
    let images_settled = !needs_featured && !ctx.has_pending_images();
    let ready = (!needs_featured || featured_ready) && images_settled
        && (!needs_costume || app.paint.test_ready())
        && app.sound.test_ready()
        && (!needs_thumbnails || thumbnails_ready(&app.state, needs_costume));
    driver.ready_frames = if ready {
        driver.ready_frames.saturating_add(1)
    } else {
        0
    };
    // 待ち条件が永久に満たされない場合でも、シナリオ 1 つでスイート全体を止めない
    // （`web/tests` 側は 9 秒でタイムアウトする）。十分に描画したら撮る。
    driver.frames_waited = driver.frames_waited.saturating_add(1);
    let gave_up = driver.frames_waited >= 120;
    if driver.ready_frames >= 3 || gave_up {
        driver.queue.borrow_mut().rendered = request.generation;
    }
}

fn thumbnails_ready(state: &AppState, all_costumes: bool) -> bool {
    state.targets.iter().all(|target| {
        let ready = |index| {
            state
                .costume_thumbnails
                .contains_key(&(target.id.clone(), index))
        };
        if all_costumes && Some(&target.id) == state.editing_target.as_ref() {
            (0..target.costumes.len()).all(ready)
        } else {
            target.costumes.is_empty() || ready(target.current_costume)
        }
    })
}
