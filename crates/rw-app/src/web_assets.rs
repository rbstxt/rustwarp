//! wasm-bindgen exports that share assets between the editor and its web host.

use std::cell::{Cell, RefCell};

use wasm_bindgen::prelude::wasm_bindgen;

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::JsCast as _;

thread_local! {
    static REPAINT_CTX: RefCell<Option<egui::Context>> = const { RefCell::new(None) };
    static LOCALE_INSTALLED: Cell<bool> = const { Cell::new(false) };
    static PAINT_VISIBLE: Cell<bool> = const { Cell::new(false) };
    static STARTUP_PERF: Cell<Option<bool>> = const { Cell::new(None) };
    static STARTUP_FIRST_PASS: Cell<bool> = const { Cell::new(true) };
}

pub(crate) fn register_repaint_ctx(ctx: egui::Context) {
    set_paint_visible(false);
    REPAINT_CTX.with(|slot| {
        *slot.borrow_mut() = Some(ctx);
    });
}

pub(crate) fn set_paint_visible(visible: bool) {
    let was_visible = PAINT_VISIBLE.replace(visible);
    #[cfg(target_arch = "wasm32")]
    if visible && !was_visible {
        // The costume editor is the only consumer of the externally delivered
        // built-in fonts. Ask the host to load them as soon as the tab appears.
        if let Some(window) = web_sys::window()
            && let Ok(callback) = js_sys::Reflect::get(
                &window,
                &wasm_bindgen::JsValue::from_str("rustwarpPaintVisible"),
            )
            && let Some(callback) = callback.dyn_ref::<js_sys::Function>()
        {
            let _ = callback.call0(&window);
        }
    }
}

pub(crate) fn take_locale_installed() -> bool {
    LOCALE_INSTALLED.with(|flag| flag.replace(false))
}

/// True while the page reports startup timing through the `?perf=1` hook.
fn startup_perf() -> bool {
    STARTUP_PERF.with(|slot| {
        if let Some(enabled) = slot.get() {
            return enabled;
        }
        #[cfg(target_arch = "wasm32")]
        let enabled = web_sys::window()
            .and_then(|window| {
                js_sys::Reflect::get(&window, &wasm_bindgen::JsValue::from_str("__rustwarpStartupMark"))
                    .ok()
            })
            .is_some_and(|hook| hook.is_function());
        #[cfg(not(target_arch = "wasm32"))]
        let enabled = false;
        slot.set(Some(enabled));
        enabled
    })
}

/// Returns `true` for the first UI pass of a profiled startup only.
pub(crate) fn take_startup_first_pass() -> bool {
    STARTUP_FIRST_PASS.with(|pending| pending.replace(false)) && startup_perf()
}

pub(crate) fn perf_now() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        web_sys::window()
            .and_then(|window| window.performance())
            .map_or(0.0, |performance| performance.now())
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0.0
    }
}

pub(crate) fn perf_measure(name: &str, start: f64, end: f64) {
    #[cfg(target_arch = "wasm32")]
    {
        let Some(window) = web_sys::window() else {
            return;
        };
        let Some(callback) = js_sys::Reflect::get(
            &window,
            &wasm_bindgen::JsValue::from_str("__rustwarpPerfSpan"),
        )
        .ok()
        .and_then(|callback| callback.dyn_into::<js_sys::Function>().ok()) else {
            return;
        };
        let _ = callback.call3(
            &window,
            &wasm_bindgen::JsValue::from_str(name),
            &wasm_bindgen::JsValue::from_f64(start),
            &wasm_bindgen::JsValue::from_f64(end),
        );
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = (name, start, end);
    }
}

fn request_repaint() {
    REPAINT_CTX.with(|slot| {
        if let Some(ctx) = slot.borrow().as_ref() {
            ctx.request_repaint();
        }
    });
}

/// Installs externally fetched `gui`, `blocks`, and `addons` binary tables for `lang`
/// and schedules an immediate UI repaint.
#[wasm_bindgen]
pub fn install_locale_pack(lang: &str, gui: Vec<u8>, blocks: Vec<u8>, addons: Vec<u8>) {
    rw_i18n::install_locale_pack(lang, gui, blocks, addons);
    LOCALE_INSTALLED.with(|flag| flag.set(true));
    request_repaint();
}

/// Returns `true` when translation tables for `lang` are already loaded in memory.
#[wasm_bindgen]
pub fn has_locale_pack(lang: &str) -> bool {
    rw_i18n::has_locale_pack(lang)
}

/// Returns the embedded library JSON used by a host Surprise action.
#[wasm_bindgen]
pub fn library_catalog_json(kind: &str) -> Option<String> {
    rw_gui::modals::data::library_catalog_json(kind).map(str::to_owned)
}

/// Installs an externally fetched costume font and repaints the costume editor if visible.
#[wasm_bindgen]
pub fn install_paint_font(name: &str, bytes: Vec<u8>) {
    rw_paint::install_paint_font(name, bytes);
    if PAINT_VISIBLE.get() {
        request_repaint();
    }
}

/// Serializes GUI/extension messages for `lang` as JSON for `vm.setLocale`.
#[wasm_bindgen]
pub fn vm_locale_messages_json(lang: &str) -> String {
    rw_i18n::Locale::from_code(lang)
        .map(rw_i18n::vm_locale_messages_json)
        .unwrap_or_else(|| "{}".to_owned())
}

/// Translates a scratch-gui message id for the DOM parts of the host page
/// (`web/monitors.js`, list import, painted costume names).
///
/// `default` is the English source string from the scratch-gui call site, which
/// react-intl would use when the id is missing. Returns it unchanged in English
/// and for unknown ids, so the JS side never has to special-case the locale.
#[wasm_bindgen]
pub fn gui_message(id: &str, default: &str) -> String {
    rw_i18n::t(id, default)
}

/// Substitutes the `args_json` pairs (`[["length","3"]]`) into the translation
/// of a scratch-gui message id, the way `react-intl`'s `formatMessage` does for
/// the simple `{name}` placeholders the DOM parts use.
#[wasm_bindgen]
pub fn gui_message_args(id: &str, default: &str, args_json: &str) -> String {
    let args: Vec<(String, String)> = serde_json::from_str(args_json).unwrap_or_default();
    let borrowed: Vec<(&str, &str)> = args
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    rw_i18n::t_args(id, default, &borrowed)
}

/// Translates a Scratch Addons message id (`remove-sprite-confirm/confirm`) for
/// the JS-side addon shims; falls back to `default` for unknown ids.
#[wasm_bindgen]
pub fn addon_message(id: &str, default: &str) -> String {
    rw_i18n::addon_msg_or(id, default).to_owned()
}
