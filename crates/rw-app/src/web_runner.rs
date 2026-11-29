pub(crate) fn web_options() -> eframe::WebOptions {
    use eframe::{egui_wgpu, wgpu};
    let mut options = eframe::WebOptions::default();
    // egui's default queues two frames. One frame of latency keeps the first
    // paint and the frames after it responsive on software GPU runners.
    options.wgpu_options.surface = egui_wgpu::SurfaceConfig::LOW_LATENCY;
    if let egui_wgpu::WgpuSetup::CreateNew(ref mut create_new) = options.wgpu_options.wgpu_setup {
        create_new.device_descriptor = std::sync::Arc::new(|adapter| {
            let base_limits = if adapter.get_info().backend == wgpu::Backend::Gl {
                wgpu::Limits::downlevel_webgl2_defaults()
            } else {
                wgpu::Limits::default()
            };
            let adapter_limits = adapter.limits();
            wgpu::DeviceDescriptor {
                label: Some("egui wgpu device"),
                required_limits: wgpu::Limits {
                    max_texture_dimension_2d: 8192.min(adapter_limits.max_texture_dimension_2d),
                    ..base_limits
                },
                ..Default::default()
            }
        });
    }
    options
}

/// Kick the browser's GPU stack before the first egui pass.
///
/// `requestDevice` resolves as soon as the adapter hands back a device object, but
/// the GPU process still has to create its real device (on a software runner,
/// SwiftShader's Vulkan device) before any submission can run. That work
/// otherwise lands in the first frame's present, where it is serialized after the
/// whole UI pass. Submitting a one-pixel clear here lets it run concurrently with
/// the ~200 ms first pass, so the first frame only waits for whatever is left.
pub(crate) fn prime_gpu_pipeline(cc: &eframe::CreationContext<'_>) {
    use eframe::egui_wgpu::wgpu;
    let Some(render) = cc.wgpu_render_state.as_ref() else {
        return;
    };
    let device = &render.device;
    let queue = &render.queue;
    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("RustWarp GPU warm-up"),
        size: wgpu::Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
    });
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("RustWarp GPU warm-up"),
    });
    {
        let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("RustWarp GPU warm-up"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            occlusion_query_set: None,
            timestamp_writes: None,
            multiview_mask: None,
        });
    }
    queue.submit(std::iter::once(encoder.finish()));
}

pub(crate) fn register_pagehide_destroy(runner: eframe::WebRunner) {
    use wasm_bindgen::{JsCast, JsValue, closure::Closure};
    let Some(window) = web_sys::window() else {
        return;
    };
    let on_pagehide = Closure::wrap(Box::new(move |event: web_sys::Event| {
        let persisted = js_sys::Reflect::get(&event, &JsValue::from_str("persisted"))
            .ok()
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if !persisted {
            runner.destroy();
        }
    }) as Box<dyn FnMut(web_sys::Event)>);
    let _ =
        window.add_event_listener_with_callback("pagehide", on_pagehide.as_ref().unchecked_ref());
    on_pagehide.forget();
}

pub(crate) fn install_wasm_panic_hook() {
    use wasm_bindgen::{JsCast, JsValue};
    std::panic::set_hook(Box::new(|info| {
        let message = info.to_string();
        web_sys::console::error_1(&JsValue::from_str(&message));
        if let Some(window) = web_sys::window()
            && let Ok(func) = js_sys::Reflect::get(&window, &JsValue::from_str("rustwarpShowCrash"))
            && let Some(func) = func.dyn_ref::<js_sys::Function>()
        {
            let _ = func.call1(&window, &JsValue::from_str(&message));
        }
    }));
}
