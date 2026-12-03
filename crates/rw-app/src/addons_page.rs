use rw_theme::{Theme, preferences::Preferences};

use crate::web_runner::{
    install_wasm_panic_hook, prime_gpu_pipeline, register_pagehide_destroy, web_options,
};

thread_local! {
    static ACTIVE_ADDONS_RUNNER: std::cell::RefCell<Option<eframe::WebRunner>> = const { std::cell::RefCell::new(None) };
}

struct AddonsPageApp {
    theme: Theme,
    addons: rw_addons::Addons,
    pending_system_prefs: std::rc::Rc<std::cell::Cell<Option<Preferences>>>,
    _system_pref_listener: Option<rw_theme::preferences::SystemPreferenceListener>,
}

impl AddonsPageApp {
    fn new(cc: &eframe::CreationContext<'_>) -> Self {
        egui_extras::install_image_loaders(&cc.egui_ctx);
        prime_gpu_pipeline(cc);
        let locale = rw_i18n::detect_locale();
        rw_i18n::init_locale(locale);
        rw_theme::text::set_rtl(rw_i18n::is_rtl());
        let theme = Theme::detect(&cc.egui_ctx);
        theme.install(&cc.egui_ctx);
        cc.egui_ctx
            .data_mut(|data| data.insert_temp(egui::Id::unique("rw_block_theme"), theme.blocks));
        if let Some(document) = web_sys::window().and_then(|w| w.document()) {
            // scratch-gui addons/settings/settings.jsx:47-62 uses the addon settings catalog.
            let title = rw_addons::settings_title(rw_i18n::locale_code());
            let title = format!("{title} - RustWarp");
            document.set_title(&title);
        }
        let pending_system_prefs = std::rc::Rc::new(std::cell::Cell::new(None));
        let slot = std::rc::Rc::clone(&pending_system_prefs);
        let ctx = cc.egui_ctx.clone();
        let system_pref_listener =
            rw_theme::preferences::SystemPreferenceListener::new(move |prefs| {
                slot.set(Some(prefs));
                ctx.request_repaint();
            });
        Self {
            theme,
            addons: rw_addons::Addons::default(),
            pending_system_prefs,
            _system_pref_listener: system_pref_listener,
        }
    }
}

impl eframe::App for AddonsPageApp {
    fn persist_egui_memory(&self) -> bool {
        false
    }

    fn clear_color(&self, _visuals: &egui::Visuals) -> [f32; 4] {
        self.theme.page_background.to_normalized_gamma_f32()
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        if let Some(prefs) = self.pending_system_prefs.take()
            && Preferences::from(&self.theme) != prefs
        {
            self.theme = prefs.theme();
            self.theme.apply(&ctx);
            ctx.request_repaint();
        }
        self.addons.before_frame_settings(&ctx);
        self.addons
            .show_settings(ui, &self.theme, rw_i18n::locale_code());
    }
}

/// アドオン設定ページ (`addons.html`) 向けの軽量エントリポイント。
/// VM やステージレンダラーを起動せず、`egui_memory_ron` も永続化しない。
/// タブ終了時は `pagehide` で即座に `WebRunner::destroy()` を呼び WebGL/WebGPU コンテキストを解放する。
#[wasm_bindgen::prelude::wasm_bindgen]
pub async fn start_addons(canvas_id: String) -> Result<(), wasm_bindgen::JsValue> {
    use wasm_bindgen::JsCast;
    install_wasm_panic_hook();
    let canvas = web_sys::window()
        .and_then(|w| w.document())
        .and_then(|d| d.get_element_by_id(&canvas_id))
        .ok_or("canvas not found")?
        .dyn_into::<web_sys::HtmlCanvasElement>()?;
    let runner = eframe::WebRunner::new();
    ACTIVE_ADDONS_RUNNER.with(|slot| {
        if let Some(prev) = slot.borrow_mut().replace(runner.clone()) {
            prev.destroy();
        }
    });
    register_pagehide_destroy(runner.clone());
    runner
        .start(
            canvas,
            web_options(),
            Box::new(|cc| {
                let app = AddonsPageApp::new(cc);
                cc.egui_ctx.request_repaint();
                Ok(Box::new(app))
            }),
        )
        .await
}

#[wasm_bindgen::prelude::wasm_bindgen]
pub async fn restart_addons(canvas_id: String) -> Result<(), wasm_bindgen::JsValue> {
    ACTIVE_ADDONS_RUNNER.with(|slot| {
        if let Some(prev) = slot.borrow_mut().take() {
            prev.destroy();
        }
    });
    start_addons(canvas_id).await
}
