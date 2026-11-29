//! Embedded V8 isolate hosting TurboWarp's `scratch-vm` and native Rust callbacks.

use std::cell::RefCell;
use std::io::Read;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use flate2::read::GzDecoder;
use rw_core::Event;
use rw_native_audio::{AudioBackend, NativeAudioEngine};
use rw_stage_render::StageRenderer;

use crate::audio_bindings;
use crate::ext_bindings::{self, ExtensionBindings};
use crate::stage_bindings::register_stage_bindings;
use crate::timers::TimerQueue;
use crate::v8_platform::ensure_v8_initialized;

const SHIMS_JS: &str = include_str!("../js/shims.js");
const HOST_JS: &str = include_str!("../js/host.js");
const EXTENSIONS_JS: &str = include_str!("../js/extensions.js");
const SCRATCH_VM_BUNDLE_GZ: &[u8] = include_bytes!("../js/scratch-vm.bundle.js.gz");

#[derive(Debug)]
pub enum NativeError {
    JsException(String),
    BundleDecompress(String),
    InvalidJson(String),
    Timeout(String),
    LoadFailed(String),
}

impl std::fmt::Display for NativeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::JsException(m) => write!(f, "V8 JS exception: {m}"),
            Self::BundleDecompress(m) => write!(f, "scratch-vm bundle decompress failed: {m}"),
            Self::InvalidJson(m) => write!(f, "JSON error: {m}"),
            Self::Timeout(m) => write!(f, "NativeRuntime timeout: {m}"),
            Self::LoadFailed(m) => write!(f, "Project load failed: {m}"),
        }
    }
}

impl std::error::Error for NativeError {}

/// Shared mutable host state stored in the V8 isolate slot so native callbacks can
/// push events, schedule timers, and query monotonic time without raw pointers.
struct HostState {
    started_at: Instant,
    timers: TimerQueue,
    events: Vec<Event>,
    rng_state: u64,
}

impl HostState {
    fn new() -> Self {
        let now = Instant::now();
        // Mix monotonic nanos + stack address for non-deterministic PRNG seed.
        let seed = (now.elapsed().as_nanos() as u64)
            ^ (&now as *const Instant as u64).rotate_left(17)
            ^ 0x9E37_79B9_7F4A_7C15;
        Self {
            started_at: now,
            timers: TimerQueue::default(),
            events: Vec::new(),
            rng_state: if seed == 0 { 0xCAFE_BABE_1234_5678 } else { seed },
        }
    }

    fn now_ms(&self) -> f64 {
        self.started_at.elapsed().as_secs_f64() * 1000.0
    }

    fn next_u64(&mut self) -> u64 {
        // xorshift64*
        let mut x = self.rng_state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.rng_state = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
}

/// Low-level V8 isolate + context owning TurboWarp's `scratch-vm`.
pub struct V8Host {
    isolate: v8::OwnedIsolate,
    context: v8::Global<v8::Context>,
    state: Rc<RefCell<HostState>>,
    headless_audio_tick: Option<Instant>,
}

/// How long a single `scratch-vm` `loadProject` may run before the watchdog terminates it.
///
/// Real projects are far below this: Paper Minecraft (#10128407, ~4.2 MB, 748 costumes) loads in a
/// few seconds. The ceiling only exists so a pathological project cannot freeze the editor: the
/// old code only checked elapsed time *after* `pump()` returned, which a runaway V8 call never
/// does.
pub const PROJECT_LOAD_TIMEOUT: Duration = Duration::from_secs(30);

/// Watchdog that terminates a runaway V8 execution from a helper thread.
///
/// `IsolateHandle::terminate_execution` can be called from any thread without the V8 lock, which
/// is the only way to break out of a long-running `loadProject`: the UI thread is *inside* V8, so
/// it cannot observe a deadline on its own.
struct ExecutionWatchdog {
    handle: v8::IsolateHandle,
    cancel: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl ExecutionWatchdog {
    fn arm(isolate: &v8::Isolate, timeout: Duration) -> Self {
        let handle = isolate.thread_safe_handle();
        let cancel = Arc::new(AtomicBool::new(false));
        let worker = {
            let cancel = Arc::clone(&cancel);
            let handle = handle.clone();
            std::thread::Builder::new()
                .name("rustwarp-v8-watchdog".into())
                .spawn(move || {
                    // `thread::sleep` in 50 ms slices so `disarm` returns promptly.
                    let deadline = Instant::now() + timeout;
                    while Instant::now() < deadline {
                        if cancel.load(Ordering::Relaxed) {
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    if cancel.load(Ordering::Relaxed) {
                        return;
                    }
                    log::warn!(
                        "[rw-native-runtime] terminating V8 execution after {}s",
                        timeout.as_secs()
                    );
                    handle.terminate_execution();
                })
                .ok()
        };
        Self {
            handle,
            cancel,
            worker,
        }
    }

    /// Disarm the watchdog, returning whether it actually fired.
    fn disarm(mut self) -> bool {
        self.cancel.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        self.handle.is_execution_terminating()
    }
}

impl V8Host {
    pub fn new(audio: NativeAudioEngine, realtime: bool) -> Result<Self, NativeError> {
        ensure_v8_initialized();

        let silent_realtime_audio = realtime && !audio.is_hardware_active();
        let state = Rc::new(RefCell::new(HostState::new()));
        let mut isolate = v8::Isolate::new(v8::CreateParams::default());
        isolate.set_microtasks_policy(v8::MicrotasksPolicy::Explicit);
        isolate.set_slot(Rc::clone(&state));
        isolate.set_slot(audio);
        isolate.set_slot(ExtensionBindings::default());

        let context_global = {
            let scope = std::pin::pin!(v8::HandleScope::new(&mut isolate));
            let scope = &mut scope.init();

            let global_tmpl = v8::ObjectTemplate::new(scope);
            register_native_bindings(scope, global_tmpl);
            register_stage_bindings(scope, global_tmpl);
            crate::asset_bindings::register(scope, global_tmpl);
            audio_bindings::register(scope, global_tmpl);
            ext_bindings::register(scope, global_tmpl);

            let context = v8::Context::new(
                scope,
                v8::ContextOptions {
                    global_template: Some(global_tmpl),
                    ..Default::default()
                },
            );
            let scope = &mut v8::ContextScope::new(scope, context);

            run_script(scope, "rw-native:shims.js", SHIMS_JS)?;
            let bundle_js = decompress_bundle()?;
            run_script(scope, "rw-native:scratch-vm.bundle.js", &bundle_js)?;
            run_script(scope, "rw-native:extensions.js", EXTENSIONS_JS)?;
            run_script(scope, "rw-native:host.js", HOST_JS)?;

            v8::Global::new(scope, context)
        };

        isolate.perform_microtask_checkpoint();

        Ok(Self {
            isolate,
            context: context_global,
            state,
            headless_audio_tick: silent_realtime_audio.then(Instant::now),
        })
    }

    pub fn drain_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.state.borrow_mut().events)
    }

    /// Execute due timers and drain V8 microtasks.
    pub fn pump(&mut self) -> Result<(), NativeError> {
        const MAX_PUMP_ROUNDS: usize = 512;

        self.advance_headless_audio();
        self.audio_engine_mut().drain_completed_voices();
        for _ in 0..MAX_PUMP_ROUNDS {
            self.isolate.perform_microtask_checkpoint();
            let due_ids = {
                let mut st = self.state.borrow_mut();
                let now = st.now_ms();
                st.timers.pop_due(now)
            };
            if due_ids.is_empty() {
                break;
            }
            for id in due_ids {
                self.fire_timer(id)?;
            }
        }
        self.isolate.perform_microtask_checkpoint();
        Ok(())
    }

    fn advance_headless_audio(&mut self) {
        let Some(last_tick) = self.headless_audio_tick else {
            return;
        };
        let now = Instant::now();
        let audio = self.audio_engine_mut();
        let sample_rate = f64::from(audio.sample_rate());
        let mut frames = (now.duration_since(last_tick).as_secs_f64() * sample_rate) as usize;
        let elapsed = Duration::from_secs_f64(frames as f64 / sample_rate);
        let mut stereo = [0.0; 4096];
        while frames > 0 {
            let count = frames.min(stereo.len() / 2);
            audio.render_frames(&mut stereo[..count * 2]);
            frames -= count;
        }
        self.headless_audio_tick = Some(last_tick + elapsed);
    }

    /// Send a serialized `rw_core::Command` JSON payload into the JS host.
    pub fn send_command_json(&mut self, json: &str) -> Result<(), NativeError> {
        self.advance_headless_audio();
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);

        let arg = v8::String::new(scope, json)
            .ok_or_else(|| NativeError::JsException("Failed to allocate command string".into()))?;
        call_host_method(scope, "sendJson", &[arg.into()])?;
        Ok(())
    }

    /// Pass raw `.sb3` bytes directly into V8 via an `ArrayBuffer` / `Uint8Array`
    /// without JSON-encoding the byte array.
    pub fn load_project_bytes(&mut self, bytes: Vec<u8>) -> Result<(), NativeError> {
        let len = bytes.len();
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);

        let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
        let ab = v8::ArrayBuffer::with_backing_store(scope, &store);
        let u8arr = v8::Uint8Array::new(scope, ab, 0, len)
            .ok_or_else(|| NativeError::JsException("Failed to allocate Uint8Array".into()))?;
        call_host_method(scope, "loadProjectBytes", &[u8arr.into()])?;
        Ok(())
    }

    pub(crate) fn add_recorded_sound(
        &mut self,
        target: &str,
        name: &str,
        sample_rate: u32,
        sample_count: usize,
        wav: Vec<u8>,
    ) -> Result<(), NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);
        let target = v8::String::new(scope, target)
            .ok_or_else(|| NativeError::JsException("Invalid recording target".into()))?;
        let name = v8::String::new(scope, name)
            .ok_or_else(|| NativeError::JsException("Invalid recording name".into()))?;
        let rate = v8::Integer::new_from_unsigned(scope, sample_rate);
        let count = v8::Number::new(scope, sample_count as f64);
        let wav = crate::asset_bindings::byte_array(scope, wav)
            .ok_or_else(|| NativeError::JsException("Could not allocate recording bytes".into()))?;
        call_host_method(scope, "addRecordedSound", &[target.into(), name.into(), rate.into(), count.into(), wav.into()])?;
        Ok(())
    }

    /// Pump microtasks and timers until an in-flight `loadProject` promise settles.
    ///
    /// A helper thread terminates V8 if the load outlives `timeout`, so a runaway `loadProject`
    /// (the shape of #700594743 walked recursively) cannot freeze the UI thread: the old loop only
    /// checked elapsed time *after* `pump()` returned, and a runaway V8 call never returns.
    pub fn wait_project_loaded(&mut self, timeout: Duration) -> Result<(), NativeError> {
        let deadline = Instant::now() + timeout;
        let mut watchdog = Some(ExecutionWatchdog::arm(&self.isolate, timeout));
        loop {
            match self.pump() {
                Ok(()) => {}
                Err(err) => {
                    if let Some(watchdog) = watchdog.take()
                        && watchdog.disarm()
                    {
                        self.cancel_termination();
                        return Err(NativeError::Timeout(format!(
                            "project load exceeded {}s and was terminated",
                            timeout.as_secs()
                        )));
                    }
                    return Err(err);
                }
            }
            if !self.is_load_pending()? {
                let fired = watchdog.take().is_some_and(ExecutionWatchdog::disarm);
                if fired {
                    self.cancel_termination();
                    return Err(NativeError::Timeout(format!(
                        "project load exceeded {}s and was terminated",
                        timeout.as_secs()
                    )));
                }
                if let Some(err) = self.last_load_error()? {
                    return Err(NativeError::LoadFailed(err));
                }
                return Ok(());
            }
            if Instant::now() >= deadline {
                if let Some(watchdog) = watchdog.take() {
                    watchdog.disarm();
                }
                self.cancel_termination();
                return Err(NativeError::Timeout(
                    "Timed out waiting for scratch-vm loadProject".into(),
                ));
            }
            // Sleep briefly if waiting on a delayed timer.
            let sleep_ms = {
                let st = self.state.borrow();
                st.timers
                    .next_due_ms()
                    .map(|due| (due - st.now_ms()).clamp(0.0, 5.0))
                    .unwrap_or(1.0)
            };
            if sleep_ms > 0.0 {
                std::thread::sleep(Duration::from_secs_f64(sleep_ms / 1000.0));
            }
        }
    }

    /// Clear a terminated execution so the isolate can run again (`IsolateHandle::
    /// cancel_terminate_execution`), matching how V8 expects a killed load to recover.
    fn cancel_termination(&mut self) {
        if self.isolate.is_execution_terminating() {
            self.isolate.cancel_terminate_execution();
            // Drain the outstanding termination exception so the next script call is clean.
            self.isolate.perform_microtask_checkpoint();
        }
    }

    /// Execute one `vm.runtime._step()` tick and return active thread count.
    pub fn step(&mut self) -> Result<usize, NativeError> {
        self.advance_headless_audio();
        let threads = {
            let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
            let scope = &mut scope.init();
            let context = v8::Local::new(scope, &self.context);
            let scope = &mut v8::ContextScope::new(scope, context);

            let res = call_host_method(scope, "step", &[])?;
            res.uint32_value(scope).unwrap_or(0) as usize
        };
        self.pump()?;
        Ok(threads)
    }

    /// Execute `count` ticks inside a single V8 call to minimize FFI boundary overhead.
    pub fn step_n(&mut self, count: u32) -> Result<usize, NativeError> {
        self.advance_headless_audio();
        let threads = {
            let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
            let scope = &mut scope.init();
            let context = v8::Local::new(scope, &self.context);
            let scope = &mut v8::ContextScope::new(scope, context);

            let arg = v8::Integer::new_from_unsigned(scope, count);
            let res = call_host_method(scope, "stepN", &[arg.into()])?;
            res.uint32_value(scope).unwrap_or(0) as usize
        };
        self.pump()?;
        Ok(threads)
    }

    pub fn emit_targets_snapshot(&mut self) -> Result<(), NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);
        call_host_method(scope, "emitTargetsSnapshot", &[])?;
        Ok(())
    }

    pub fn active_thread_count(&mut self) -> Result<usize, NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);
        let res = call_host_method(scope, "activeThreadCount", &[])?;
        Ok(res.uint32_value(scope).unwrap_or(0) as usize)
    }

    pub fn compiler_enabled(&mut self) -> Result<bool, NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);
        let res = call_host_method(scope, "compilerEnabled", &[])?;
        Ok(res.boolean_value(scope))
    }

    pub fn get_variable_json(
        &mut self,
        target: Option<&str>,
        var_name: &str,
    ) -> Result<String, NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);

        let target_arg: v8::Local<v8::Value> = match target {
            Some(t) => v8::String::new(scope, t)
                .ok_or_else(|| NativeError::JsException("Failed to allocate target string".into()))?
                .into(),
            None => v8::null(scope).into(),
        };
        let var_arg = v8::String::new(scope, var_name)
            .ok_or_else(|| NativeError::JsException("Failed to allocate var string".into()))?;
        let res = call_host_method(scope, "getVariableJson", &[target_arg, var_arg.into()])?;
        Ok(res.to_rust_string_lossy(scope))
    }

    pub fn get_target_json(&mut self, target: Option<&str>) -> Result<String, NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);

        let target_arg: v8::Local<v8::Value> = match target {
            Some(t) => v8::String::new(scope, t)
                .ok_or_else(|| NativeError::JsException("Failed to allocate target string".into()))?
                .into(),
            None => v8::null(scope).into(),
        };
        let res = call_host_method(scope, "getTargetJson", &[target_arg])?;
        Ok(res.to_rust_string_lossy(scope))
    }

    pub fn eval_json(&mut self, expr: &str) -> Result<String, NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);

        let expr_arg = v8::String::new(scope, expr)
            .ok_or_else(|| NativeError::JsException("Failed to allocate expr string".into()))?;
        let res = call_host_method(scope, "evalJson", &[expr_arg.into()])?;
        Ok(res.to_rust_string_lossy(scope))
    }

    /// Flush any pending batched JS renderer commands into the Rust [`StageRenderer`].
    pub fn flush_stage_commands(&mut self) -> Result<(), NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);
        call_host_method(scope, "flushRendererBatch", &[])?;
        Ok(())
    }

    /// Insert an asset into the VM's `ScratchStorage` cache so `loadCostume` / `loadSound` /
    /// `addSprite` find it without a network round trip.
    ///
    /// This is the desktop equivalent of the Web build's storage web store: the bytes come from
    /// the disk cache in [`crate::native_library`], not from `cdn.assets.scratch.mit.edu` inside
    /// the isolate.
    pub fn cache_asset(&mut self, md5ext: &str, bytes: &[u8]) -> Result<(), NativeError> {
        let len = bytes.len();
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);

        let name = v8::String::new(scope, md5ext)
            .ok_or_else(|| NativeError::JsException("Failed to allocate asset name".into()))?;
        let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes.to_vec()).make_shared();
        let ab = v8::ArrayBuffer::with_backing_store(scope, &store);
        let data = v8::Uint8Array::new(scope, ab, 0, len)
            .ok_or_else(|| NativeError::JsException("Failed to allocate asset bytes".into()))?;
        call_host_method(scope, "cacheAsset", &[name.into(), data.into()])?;
        Ok(())
    }

    /// Pick the topmost sprite drawable under stage CSS coordinates.
    ///
    /// Returns the `scratch-vm` target id for the drawable, matching
    /// `containers/stage.jsx` `renderer.pick` + `vm.getTargetIdForDrawableId`.
    pub fn pick_target(&mut self, x: f64, y: f64) -> Result<Option<String>, NativeError> {
        let json = {
            let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
            let scope = &mut scope.init();
            let context = v8::Local::new(scope, &self.context);
            let scope = &mut v8::ContextScope::new(scope, context);

            let x = v8::Number::new(scope, x);
            let y = v8::Number::new(scope, y);
            let result = call_host_method(scope, "pickTarget", &[x.into(), y.into()])?;
            result.to_rust_string_lossy(scope)
        };
        match json.as_str() {
            "" | "null" => Ok(None),
            other => serde_json::from_str(other)
                .map_err(|error| NativeError::InvalidJson(error.to_string())),
        }
    }

    /// Shared immutable reference to the Rust [`StageRenderer`] bound to this V8 isolate.
    pub fn stage_renderer(&self) -> &StageRenderer {
        &self.extension_bindings().renderer
    }

    /// Mutable reference to the Rust [`StageRenderer`] bound to this V8 isolate.
    /// Automatically flushes any queued JS renderer commands first.
    pub fn stage_renderer_mut(&mut self) -> &mut StageRenderer {
        let _ = self.flush_stage_commands();
        &mut self.extension_bindings_mut().renderer
    }

    pub fn audio_engine(&self) -> &NativeAudioEngine {
        self.isolate
            .get_slot::<NativeAudioEngine>()
            .expect("NativeAudioEngine slot must be installed")
    }

    pub fn audio_engine_mut(&mut self) -> &mut NativeAudioEngine {
        self.isolate
            .get_slot_mut::<NativeAudioEngine>()
            .expect("NativeAudioEngine slot must be installed")
    }

    pub fn extension_bindings(&self) -> &ExtensionBindings {
        self.isolate
            .get_slot::<ExtensionBindings>()
            .expect("ExtensionBindings slot must be installed")
    }

    pub fn extension_bindings_mut(&mut self) -> &mut ExtensionBindings {
        self.isolate
            .get_slot_mut::<ExtensionBindings>()
            .expect("ExtensionBindings slot must be installed")
    }

    /// Flush pending renderer commands and render the current stage at native dimensions into RGBA8.
    pub fn render_stage_rgba(&mut self) -> Vec<u8> {
        let stage = self.stage_renderer_mut();
        let [w, h] = stage.native_size();
        stage.render_to_rgba8(w, h)
    }

    fn is_load_pending(&mut self) -> Result<bool, NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);
        let res = call_host_method(scope, "isLoadPending", &[])?;
        Ok(res.boolean_value(scope))
    }

    fn last_load_error(&mut self) -> Result<Option<String>, NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);
        let res = call_host_method(scope, "lastLoadError", &[])?;
        if res.is_null_or_undefined() {
            Ok(None)
        } else {
            Ok(Some(res.to_rust_string_lossy(scope)))
        }
    }

    fn fire_timer(&mut self, id: u32) -> Result<(), NativeError> {
        let scope = std::pin::pin!(v8::HandleScope::new(&mut self.isolate));
        let scope = &mut scope.init();
        let context = v8::Local::new(scope, &self.context);
        let scope = &mut v8::ContextScope::new(scope, context);

        let tc = std::pin::pin!(v8::TryCatch::new(scope));
        let tc = &mut tc.init();

        let global = context.global(tc);
        let key = v8::String::new(tc, "__rw_fire_timer").unwrap();
        if let Some(val) = global.get(tc, key.into())
            && let Ok(func) = v8::Local::<v8::Function>::try_from(val)
        {
            let id_arg = v8::Integer::new_from_unsigned(tc, id);
            if func.call(tc, global.into(), &[id_arg.into()]).is_none() {
                return Err(format_try_catch(tc, "__rw_fire_timer"));
            }
        }
        Ok(())
    }
}

fn decompress_bundle() -> Result<String, NativeError> {
    let mut decoder = GzDecoder::new(SCRATCH_VM_BUNDLE_GZ);
    let mut out = String::with_capacity(1_800_000);
    decoder
        .read_to_string(&mut out)
        .map_err(|e| NativeError::BundleDecompress(e.to_string()))?;
    Ok(out)
}

fn run_script(
    scope: &mut v8::PinScope<'_, '_>,
    filename: &str,
    source: &str,
) -> Result<(), NativeError> {
    let tc = std::pin::pin!(v8::TryCatch::new(scope));
    let tc = &mut tc.init();

    let code = v8::String::new(tc, source)
        .ok_or_else(|| NativeError::JsException(format!("Failed to allocate script {filename}")))?;
    let name = v8::String::new(tc, filename).unwrap();
    let origin = v8::ScriptOrigin::new(
        tc,
        name.into(),
        0,
        0,
        false,
        0,
        None,
        false,
        false,
        false,
        None,
    );
    let Some(script) = v8::Script::compile(tc, code, Some(&origin)) else {
        return Err(format_try_catch(tc, filename));
    };
    if script.run(tc).is_none() {
        return Err(format_try_catch(tc, filename));
    }
    Ok(())
}

fn call_host_method<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    method: &str,
    args: &[v8::Local<'s, v8::Value>],
) -> Result<v8::Local<'s, v8::Value>, NativeError> {
    let tc = std::pin::pin!(v8::TryCatch::new(scope));
    let tc = &mut tc.init();

    let global = tc.get_current_context().global(tc);
    let host_key = v8::String::new(tc, "__rw_host").unwrap();
    let host_val = global
        .get(tc, host_key.into())
        .ok_or_else(|| NativeError::JsException("Missing global __rw_host".into()))?;
    let host_obj = v8::Local::<v8::Object>::try_from(host_val)
        .map_err(|_| NativeError::JsException("__rw_host is not an object".into()))?;
    let fn_key = v8::String::new(tc, method).unwrap();
    let fn_val = host_obj
        .get(tc, fn_key.into())
        .ok_or_else(|| NativeError::JsException(format!("Missing __rw_host.{method}")))?;
    let func = v8::Local::<v8::Function>::try_from(fn_val)
        .map_err(|_| NativeError::JsException(format!("__rw_host.{method} is not a function")))?;

    match func.call(tc, host_obj.into(), args) {
        Some(result) => Ok(result),
        None => Err(format_try_catch(tc, method)),
    }
}

fn format_try_catch(
    tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
    where_: &str,
) -> NativeError {
    let msg = if let Some(stack) = tc.stack_trace() {
        stack.to_rust_string_lossy(tc)
    } else if let Some(exc) = tc.exception() {
        exc.to_rust_string_lossy(tc)
    } else {
        "Unknown JS exception".to_string()
    };
    NativeError::JsException(format!("{where_}: {msg}"))
}

// -----------------------------------------------------------------------------
// Native Rust callbacks exposed on V8 globalThis
// -----------------------------------------------------------------------------

pub(crate) fn bind_fn(
    scope: &mut v8::PinScope<'_, '_, ()>,
    global: v8::Local<v8::ObjectTemplate>,
    name: &str,
    cb: impl v8::MapFnTo<v8::FunctionCallback>,
) {
    if let Some(key) = v8::String::new(scope, name) {
        let tmpl = v8::FunctionTemplate::new(scope, cb);
        global.set(key.into(), tmpl.into());
    }
}

fn register_native_bindings(
    scope: &mut v8::PinScope<'_, '_, ()>,
    global: v8::Local<v8::ObjectTemplate>,
) {
    bind_fn(scope, global, "__rw_now_ms", cb_now_ms);
    bind_fn(scope, global, "__rw_console", cb_console);
    bind_fn(scope, global, "__rw_emit", cb_emit);
    bind_fn(scope, global, "__rw_set_timer", cb_set_timer);
    bind_fn(scope, global, "__rw_clear_timer", cb_clear_timer);
    bind_fn(scope, global, "__rw_utf8_encode", cb_utf8_encode);
    bind_fn(scope, global, "__rw_utf8_decode", cb_utf8_decode);
    bind_fn(scope, global, "__rw_b64_encode", cb_b64_encode);
    bind_fn(scope, global, "__rw_b64_decode", cb_b64_decode);
    bind_fn(scope, global, "__rw_random_bytes", cb_random_bytes);
}

fn host_state(scope: &v8::PinScope<'_, '_>) -> Rc<RefCell<HostState>> {
    Rc::clone(
        scope
            .get_slot::<Rc<RefCell<HostState>>>()
            .expect("HostState slot must be installed"),
    )
}

pub(crate) fn emit_event(scope: &v8::PinScope<'_, '_>, event: Event) {
    host_state(scope).borrow_mut().events.push(event);
}

fn cb_now_ms(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let ms = host_state(scope).borrow().now_ms();
    rv.set(v8::Number::new(scope, ms).into());
}

fn cb_console(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let level = args.get(0).int32_value(scope).unwrap_or(1);
    let msg = args.get(1).to_rust_string_lossy(scope);
    match level {
        0 => log::debug!("[V8] {msg}"),
        1 => log::info!("[V8] {msg}"),
        2 => log::warn!("[V8] {msg}"),
        _ => log::error!("[V8] {msg}"),
    }
}

fn cb_emit(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let json = args.get(0).to_rust_string_lossy(scope);
    match serde_json::from_str::<Event>(&json) {
        Ok(event) => {
            emit_event(scope, event);
        }
        Err(err) => {
            log::warn!("[rw-native-runtime] Failed to deserialize Event JSON: {err} ({json})");
        }
    }
}

fn cb_set_timer(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let delay = args.get(0).number_value(scope).unwrap_or(0.0);
    let repeat = args.get(1).boolean_value(scope);
    let st = host_state(scope);
    let mut st = st.borrow_mut();
    let now = st.now_ms();
    let id = st.timers.schedule(now, delay, repeat);
    rv.set(v8::Integer::new_from_unsigned(scope, id).into());
}

fn cb_clear_timer(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Some(id) = args.get(0).uint32_value(scope) {
        host_state(scope).borrow_mut().timers.cancel(id);
    }
}

fn cb_utf8_encode(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let bytes = args.get(0).to_rust_string_lossy(scope).into_bytes();
    let len = bytes.len();
    let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
    let ab = v8::ArrayBuffer::with_backing_store(scope, &store);
    if let Some(u8arr) = v8::Uint8Array::new(scope, ab, 0, len) {
        rv.set(u8arr.into());
    }
}

fn cb_utf8_decode(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(args.get(0)) else {
        rv.set(v8::String::empty(scope).into());
        return;
    };
    let len = view.byte_length();
    let mut buf = vec![0u8; len];
    view.copy_contents(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    if let Some(s) = v8::String::new(scope, &text) {
        rv.set(s.into());
    }
}

fn cb_b64_encode(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    // Web btoa encodes Latin-1 code points (each char <= 0xFF becomes one byte).
    let input = args.get(0).to_rust_string_lossy(scope);
    let bytes: Vec<u8> = input.chars().map(|c| (c as u32 & 0xFF) as u8).collect();
    let encoded = BASE64.encode(bytes);
    if let Some(s) = v8::String::new(scope, &encoded) {
        rv.set(s.into());
    }
}

fn cb_b64_decode(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let input: String = args
        .get(0)
        .to_rust_string_lossy(scope)
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    match BASE64.decode(input.as_bytes()) {
        Ok(bytes) => {
            // Web atob produces a Latin-1 binary string.
            let decoded: String = bytes.into_iter().map(char::from).collect();
            if let Some(s) = v8::String::new(scope, &decoded) {
                rv.set(s.into());
            }
        }
        Err(err) => {
            let msg = v8::String::new(scope, &format!("Invalid base64: {err}")).unwrap();
            let exc = v8::Exception::error(scope, msg);
            scope.throw_exception(exc);
        }
    }
}

fn cb_random_bytes(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Ok(u8arr) = v8::Local::<v8::Uint8Array>::try_from(args.get(0)) else {
        return;
    };
    let len = u8arr.byte_length();
    let offset = u8arr.byte_offset();
    let Some(ab) = u8arr.buffer(scope) else {
        return;
    };
    let backing = ab.get_backing_store();
    let st = host_state(scope);
    let mut st = st.borrow_mut();

    let mut i = 0;
    while i < len {
        let chunk = st.next_u64().to_le_bytes();
        for &b in &chunk {
            if i >= len {
                break;
            }
            backing[offset + i].set(b);
            i += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_native_audio::DecodedSound;

    #[test]
    fn realtime_audio_without_a_device_completes_voices_on_pump() {
        let audio = NativeAudioEngine::new_headless(8_000);
        let mut host = V8Host::new(audio, true).unwrap();
        let audio = host.audio_engine_mut();
        audio.register_decoded_sound("short", DecodedSound::from_mono(8_000, vec![0.5; 80]));
        let voice = audio.play_sound("short", "target").unwrap();
        assert!(audio.is_voice_playing(voice));

        std::thread::sleep(Duration::from_millis(20));
        host.pump().unwrap();
        assert!(!host.audio_engine().is_voice_playing(voice));
    }
}
