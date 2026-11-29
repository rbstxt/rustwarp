//! コスチュームのサムネイル。
//!
//! ランタイム（scratch-vm）に `Command::GetCostumeThumbnail` を送り、
//! `Event::CostumeThumbnail { target, index, png }` で PNG を受け取る。
//! 受け取ったバイト列は `rw_core::AppState::costume_thumbnails` に入り、
//! ここで egui のテクスチャにする。届くまでは呼び出し側がプレースホルダーを描く。

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};

use egui::ImageSource;
use egui::load::Bytes;
use rw_bridge::Runtime;
use rw_core::{AppState, Command, Target};

/// 4 秒経過しても届かなかったリクエストは可視時に再要求できるようにする。
const REQUEST_RETRY_SECS: f64 = 4.0;

struct CachedSource {
    generation: u64,
    hash: u64,
    uri: String,
    source: ImageSource<'static>,
}

thread_local! {
    /// 最後に同期したプロジェクト世代。変化したら全キャッシュを破棄する。
    static PROJECT_GEN: Cell<u64> = const { Cell::new(0) };
    /// 再生中のサムネイル要求スロットリング用最終時刻（秒）。
    static LAST_RUNNING_REQUEST: Cell<f64> = const { Cell::new(-1.0) };
    /// 再生中スロットリングで許可したフレームの pass 番号（同一フレーム内の全可視タイルを通す）。
    static RUNNING_ALLOW_PASS: Cell<u64> = const { Cell::new(u64::MAX) };
    /// 送信済みのリクエスト `(target_id, costume_index) -> (asset_id, requested_at)`。
    static REQUESTED: RefCell<HashMap<(String, usize), (String, f64)>> = RefCell::new(HashMap::new());
    /// テクスチャ URI のキャッシュ（単調増加世代 `gen` で ABA 回避 & 毎フレームハッシュ回避）。
    static SOURCES: RefCell<HashMap<(String, usize), CachedSource>> = RefCell::new(HashMap::new());
    /// ターゲットごとの最後に有効だったカレントコスチュームサムネイル（再生中の灰色チラつき防止）。
    static LAST_TARGET_SOURCE: RefCell<HashMap<String, (String, ImageSource<'static>)>> =
        RefCell::new(HashMap::new());
    /// 置換・削除で不要になったテクスチャ URI。次回の `sync_cache` で `ctx.forget_image` する。
    static STALE_URIS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

fn png_hash(png: &[u8]) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    png.hash(&mut hasher);
    hasher.finish()
}

fn uri_still_referenced(uri: &str) -> bool {
    let in_sources = SOURCES.with(|sources| sources.borrow().values().any(|c| c.uri == uri));
    if in_sources {
        return true;
    }
    LAST_TARGET_SOURCE.with(|last| last.borrow().values().any(|(u, _)| u == uri))
}

/// プロジェクト切替・コスチューム編集／削除で不要になったサムネイルの
/// リクエスト状態と GPU テクスチャを解放する。毎フレーム先頭で呼ぶ。
pub fn sync_cache(ctx: &egui::Context, state: &AppState) {
    let _perf = crate::scroll_span("thumbnail-sync");
    let project_changed = PROJECT_GEN.with(|generation| {
        if generation.get() != state.thumbnail_project_gen {
            generation.set(state.thumbnail_project_gen);
            true
        } else {
            false
        }
    });
    if project_changed {
        LAST_RUNNING_REQUEST.with(|t| t.set(-1.0));
        RUNNING_ALLOW_PASS.with(|p| p.set(u64::MAX));
        REQUESTED.with(|requests| requests.borrow_mut().clear());
        SOURCES.with(|sources| {
            for cached in sources.borrow_mut().drain().map(|(_, v)| v) {
                ctx.forget_image(&cached.uri);
            }
        });
        LAST_TARGET_SOURCE.with(|last| {
            for (uri, _) in last.borrow_mut().drain().map(|(_, v)| v) {
                ctx.forget_image(&uri);
            }
        });
        STALE_URIS.with(|stale| {
            for uri in stale.borrow_mut().drain(..) {
                ctx.forget_image(&uri);
            }
        });
        return;
    }

    REQUESTED.with(|requests| {
        requests.borrow_mut().retain(|(target_id, index), (asset_id, _)| {
            state
                .targets
                .iter()
                .find(|t| t.id == *target_id)
                .and_then(|t| t.costumes.get(*index))
                .is_some_and(|c| c.asset_id == *asset_id)
        });
    });

    let mut candidates = Vec::new();
    LAST_TARGET_SOURCE.with(|last| {
        last.borrow_mut().retain(|target_id, (uri, _)| {
            if state.targets.iter().any(|t| t.id == *target_id) {
                true
            } else {
                candidates.push(uri.clone());
                false
            }
        });
    });
    SOURCES.with(|sources| {
        sources.borrow_mut().retain(|key, cached| {
            if state.costume_thumbnails.contains_key(key) {
                true
            } else {
                candidates.push(cached.uri.clone());
                false
            }
        });
    });
    STALE_URIS.with(|stale| {
        candidates.extend(stale.borrow_mut().drain(..));
    });
    for uri in candidates {
        if !uri_still_referenced(&uri) {
            ctx.forget_image(&uri);
        }
    }
}

/// サムネイルのテクスチャ。まだ届いていなければ `None`
/// （カレントコスチュームの切替直後・再生中は最後に有効だったサムネイルを保持して灰色チラつきを防ぐ）。
pub fn source(state: &AppState, target: &str, index: usize) -> Option<ImageSource<'static>> {
    let key = (target.to_owned(), index);
    let owner = state.targets.iter().find(|t| t.id == target);
    let is_current_costume =
        owner.is_some_and(|t| t.current_costume == index && !t.costumes.is_empty());

    let Some(png) = state.costume_thumbnails.get(&key) else {
        if is_current_costume {
            return LAST_TARGET_SOURCE
                .with(|last| last.borrow().get(target).map(|(_, src)| src.clone()));
        }
        return None;
    };
    let generation = state.costume_thumbnail_gen.get(&key).copied().unwrap_or(0);
    let (uri, src) = SOURCES.with(|sources| {
        let mut sources = sources.borrow_mut();
        if let Some(cached) = sources.get(&key)
            && cached.generation == generation
            && generation != 0
        {
            return (cached.uri.clone(), cached.source.clone());
        }
        let hash = png_hash(png);
        if let Some(cached) = sources.get_mut(&key)
            && cached.hash == hash
        {
            cached.generation = generation;
            return (cached.uri.clone(), cached.source.clone());
        }
        let asset_id = owner.and_then(|t| t.costumes.get(index))
            .map_or("", |costume| costume.asset_id.as_str());
        let uri = format!("bytes://costume-thumb/{asset_id}/{hash:x}.png");
        let source = ImageSource::Bytes {
            uri: Cow::Owned(uri.clone()),
            bytes: Bytes::Shared(png.clone().into()),
        };
        if let Some(old) = sources.insert(
            key,
            CachedSource {
                generation,
                hash,
                uri: uri.clone(),
                source: source.clone(),
            },
        ) {
            STALE_URIS.with(|stale| stale.borrow_mut().push(old.uri));
        }
        (uri, source)
    });
    if is_current_costume {
        LAST_TARGET_SOURCE.with(|last| {
            let mut last = last.borrow_mut();
            let same = last.get(target).is_some_and(|(old_uri, _)| *old_uri == uri);
            if !same
                && let Some((old_uri, _)) = last.insert(target.to_owned(), (uri, src.clone()))
            {
                STALE_URIS.with(|stale| stale.borrow_mut().push(old_uri));
            }
        });
    }
    Some(src)
}

fn running_allows_request(ctx: &egui::Context, state: &AppState) -> bool {
    if !state.running {
        LAST_RUNNING_REQUEST.with(|t| t.set(-1.0));
        RUNNING_ALLOW_PASS.with(|p| p.set(u64::MAX));
        return true;
    }
    let pass = ctx.cumulative_pass_nr();
    if RUNNING_ALLOW_PASS.with(|p| p.get() == pass) {
        return true;
    }
    let now = ctx.input(|i| i.time);
    LAST_RUNNING_REQUEST.with(|last| {
        let prev = last.get();
        if prev < 0.0 || now - prev >= 0.33 {
            last.set(now);
            RUNNING_ALLOW_PASS.with(|p| p.set(pass));
            true
        } else {
            false
        }
    })
}

/// 1 枚分のサムネイルを（まだなら）要求する。
pub fn request(state: &AppState, rt: &mut dyn Runtime, target: &Target, index: usize) {
    request_at(0.0, state, rt, target, index);
}

/// 時刻付きで 1 枚分のサムネイルを要求する（可視中に 4 秒以上未着なら再要求可能）。
pub fn request_at(
    now: f64,
    state: &AppState,
    rt: &mut dyn Runtime,
    target: &Target,
    index: usize,
) {
    if index >= target.costumes.len() {
        return;
    }
    let key = (target.id.clone(), index);
    if state.costume_thumbnails.contains_key(&key) {
        REQUESTED.with(|requests| {
            requests.borrow_mut().remove(&key);
        });
        return;
    }
    let asset_id = &target.costumes[index].asset_id;
    let is_new = REQUESTED.with(|requests| {
        let mut requests = requests.borrow_mut();
        if let Some((old_asset, requested_at)) = requests.get(&key)
            && old_asset == asset_id
            && (now <= 0.0 || now - *requested_at < REQUEST_RETRY_SECS)
        {
            return false;
        }
        requests.insert(key, (asset_id.clone(), now));
        true
    });
    if is_new {
        rt.send(Command::GetCostumeThumbnail {
            target: target.id.clone(),
            index,
        });
    }
}

/// スプライト一覧の可視行（＋プリフェッチ行）から個別にカレントコスチュームを要求する。
pub fn request_target_current(
    ctx: &egui::Context,
    target: &Target,
    state: &AppState,
    rt: &mut dyn Runtime,
) {
    if !running_allows_request(ctx, state) {
        return;
    }
    let now = ctx.input(|i| i.time);
    request_at(now, state, rt, target, target.current_costume);
}

/// ステージと編集中のターゲットの現在のコスチュームのみを要求する。
/// スプライト一覧の可視タイルは `sprite_list` 側から `request_target_current` で要求する。
/// プロジェクト実行中は 30fps アニメーションでのフラッドを防ぐため最大 3 Hz にスロットリングする。
pub fn request_visible(ctx: &egui::Context, state: &AppState, rt: &mut dyn Runtime) {
    sync_cache(ctx, state);
    if !running_allows_request(ctx, state) {
        return;
    }
    let now = ctx.input(|i| i.time);
    if let Some(stage) = state.targets.iter().find(|t| t.is_stage) {
        request_at(now, state, rt, stage, stage.current_costume);
    }
    if let Some(editing) = state.editing()
        && !editing.is_stage
    {
        request_at(now, state, rt, editing, editing.current_costume);
    }
}

/// Load at the same size and with the same filtering as the regular egui image.
pub(crate) fn load(
    ctx: &egui::Context,
    source: ImageSource<'_>,
    size: egui::Vec2,
) -> egui::load::TextureLoadResult {
    #[cfg(target_arch = "wasm32")]
    {
        return deferred::load(ctx, source, size);
    }
    #[cfg(not(target_arch = "wasm32"))]
    egui::Image::new(source).load_for_size(ctx, size)
}

/// Number of library/target thumbnails the deferred loader still has queued.
///
/// The wasm loader above renders a tile as [`egui::load::TexturePoll::Pending`] while its job is in
/// the frame-budgeted queue, and that queue is invisible to
/// [`egui::Context::has_pending_images`]. `rw-app`'s pixel-test driver has to poll this so it does not
/// screenshot a library grid full of empty cards (`tools/pixeldiff/common.mjs` `settle()` reads the
/// same number through `window.rustwarpTest.thumbnailsPending()`).
///
/// Native builds load through egui's own loader, so they always report `0`.
pub fn pending_count(ctx: &egui::Context) -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        deferred::pending_count(ctx)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = ctx;
        0
    }
}

#[cfg(target_arch = "wasm32")]
mod deferred {
    use std::{
        collections::{HashMap, VecDeque},
        sync::{Arc, Mutex},
    };

    use egui::{
        Context, Id, ImageSource, TextureHandle, TextureOptions, Vec2,
        load::{ImagePoll, LoadError, SizeHint, SizedTexture, TextureLoadResult, TexturePoll},
    };
    use wasm_bindgen::{JsCast as _, closure::Closure};
    use wasm_bindgen_futures::{JsFuture, spawn_local};

    // Keep enough textures for a return scroll.
    //
    // This cache used to evict down to a 32 MiB byte budget. One 1280x720 backdrop thumbnail is
    // ~3.7 MiB of RGBA, so the 42 cards a library grid draws do not fit: measured while capturing
    // `library-backdrop` the cache evicted ~4 100 times, sat at 33.4 MB, and the ready count
    // oscillated 13 <-> 17 instead of reaching 42. Evicting a tile that is still on screen makes the
    // next frame re-queue it, so the grid never becomes complete and the capture keeps white cards
    // (PR #125 started routing these through this loader, which is when the canonical
    // `library-backdrop` measurement went from 6.4 % to 18-21 % `>16`).
    //
    // The tile count is the bound that governs texture memory here, so it stays the primary limit
    // and the byte budget only evicts tiles beyond the current screenful. `LOAD_BUDGET_MS` keeps a
    // single frame from doing too much work regardless.
    const MAX_TILES: usize = 512;
    /// Floor for the byte budget: one screenful of full-width 4:3 thumbnails at 1280x720 plus
    /// slack. Nothing inside this many tiles is evicted, so a visible grid always completes.
    const MIN_RESIDENT_TILES: usize = 64;
    const MAX_BYTES: usize = 256 * 1024 * 1024;
    const LOAD_BUDGET_MS: f64 = 4.0;
    /// How long a tile may count as in flight before [`pending_count`] stops reporting it.
    ///
    /// A healthy decode finishes in well under a second; this only exists so a stalled or
    /// never-resolving URI cannot keep the capture driver waiting forever. It is shorter than both
    /// the pixel-test driver's `goto` budget (9 s) and `settle()`'s own thumbnail deadline (15 s),
    /// so the driver always wins the race and takes the shot.
    const INFLIGHT_TIMEOUT_MS: f64 = 6_000.0;

    struct Job {
        key: Id,
        uri: String,
        hint: SizeHint,
    }

    enum Tile {
        Queued,
        Failed(LoadError),
        Ready(TextureHandle, Vec2),
    }

    #[derive(Default)]
    struct Cache {
        entries: HashMap<Id, Tile>,
        jobs: VecDeque<Job>,
        /// Keys the loader has enqueued but not finished, with the `performance.now()` they were
        /// first enqueued at. `pending_count` ignores entries older than its own timeout so a tile
        /// egui's loader never resolves cannot stall a capture forever.
        inflight: HashMap<Id, f64>,
        loaded: VecDeque<(Id, usize)>,
        bytes: usize,
        scheduled: bool,
    }

    type SharedCache = Arc<Mutex<Cache>>;

    /// Every thumbnail key the loader has not finished yet.
    ///
    /// A job that is handed back to egui's own image loader leaves `entries` and is not re-enqueued
    /// (egui retries the URI itself), but it stays in `inflight` until
    /// [`INFLIGHT_TIMEOUT_MS`] expires, so the count is non-zero exactly while library tiles are
    /// still on their way. This is the queue [`egui::Context::has_pending_images`] cannot see, and
    /// what made the canonical `library-backdrop` capture screenshot a grid of empty cards.
    pub(crate) fn pending_count(ctx: &Context) -> usize {
        let cache = ctx.data_mut(|data| {
            data.get_temp_mut_or_default::<SharedCache>(Id::new("rw-thumbnail-textures"))
                .clone()
        });
        // Same accessor shape as `drain` below, so both read one clock.
        let clock = web_sys::window().and_then(|window| window.performance());
        let now = clock.as_ref().map_or(0.0, web_sys::Performance::now);
        let mut cache = cache.lock().unwrap();
        cache.inflight.retain(|_, since| now - *since < INFLIGHT_TIMEOUT_MS);
        cache.inflight.len()
    }

    pub(super) fn load(ctx: &Context, source: ImageSource<'_>, size: Vec2) -> TextureLoadResult {
        let (uri, bytes) = match source {
            ImageSource::Texture(texture) => return Ok(TexturePoll::Ready { texture }),
            ImageSource::Uri(uri) => (uri, None),
            ImageSource::Bytes { uri, bytes } => (uri, Some(bytes)),
        };
        // Animated images keep egui's per-frame loader.
        if ["gif", "webp"].iter().any(|ext| egui::load::has_extension(&uri, ext)) {
            if let Some(bytes) = bytes {
                ctx.include_bytes(uri.to_string(), bytes);
            }
            return egui::Image::new(ImageSource::Uri(uri)).load_for_size(ctx, size);
        }
        let hint = egui::widgets::ImageSize::default().hint(size, ctx.pixels_per_point());
        let svg = egui::load::has_extension(&uri, "svg");
        let key = Id::new((&uri, svg.then_some(hint)));
        let cache = ctx.data_mut(|data| {
            data.get_temp_mut_or_default::<SharedCache>(Id::new("rw-thumbnail-textures")).clone()
        });
        {
            let mut cache = cache.lock().unwrap();
            if let Some(tile) = cache.entries.get(&key) {
                return match tile {
                    Tile::Queued => Ok(TexturePoll::Pending { size: None }),
                    Tile::Failed(error) => Err(error.clone()),
                    Tile::Ready(handle, size) => Ok(TexturePoll::Ready {
                        texture: SizedTexture::new(handle.id(), *size),
                    }),
                };
            }
            // Remote loaders repaint when the fetch finishes. Check for bytes before enqueuing
            // so a stalled request never drives a retry/repaint loop.
            if let Some(bytes) = bytes {
                ctx.include_bytes(uri.to_string(), bytes);
            } else {
                match ctx.try_load_bytes(&uri)? {
                    egui::load::BytesPoll::Pending { size } => {
                        return Ok(TexturePoll::Pending { size });
                    }
                    egui::load::BytesPoll::Ready { .. } => {}
                }
            }
            cache.entries.insert(key, Tile::Queued);
            let clock = web_sys::window().and_then(|window| window.performance());
            let now = clock.as_ref().map_or(0.0, web_sys::Performance::now);
            // Keep the first enqueue time: a tile handed back to egui's loader is re-enqueued on
            // every frame, and refreshing the stamp would make `INFLIGHT_TIMEOUT_MS` never expire.
            cache.inflight.entry(key).or_insert(now);
            cache.jobs.push_back(Job { key, uri: uri.into_owned(), hint });
            if cache.scheduled {
                return Ok(TexturePoll::Pending { size: None });
            }
            cache.scheduled = true;
        }
        schedule(ctx.clone(), cache);
        Ok(TexturePoll::Pending { size: None })
    }

    fn schedule(ctx: Context, cache: SharedCache) {
        let Some(window) = web_sys::window() else { return };
        // A browser task yields to input and presentation between batches.
        let callback = Closure::once_into_js(move || drain(ctx, cache));
        let _ = window.set_timeout_with_callback_and_timeout_and_arguments_0(
            callback.unchecked_ref(),
            0,
        );
    }

    fn drain(ctx: Context, cache: SharedCache) {
        let clock = web_sys::window().and_then(|window| window.performance());
        let start = clock.as_ref().map_or(0.0, web_sys::Performance::now);
        let mut repaint = false;
        loop {
            let job = cache.lock().unwrap().jobs.pop_front();
            let Some(Job { key, uri, hint }) = job else {
                cache.lock().unwrap().scheduled = false;
                if repaint {
                    ctx.request_repaint();
                }
                return;
            };
            let _perf = crate::scroll_span("thumbnail-decode-upload");
            if uri.starts_with("bytes://costume-thumb/")
                && let Ok(egui::load::BytesPoll::Ready { bytes, .. }) = ctx.try_load_bytes(&uri)
            {
                let ctx = ctx.clone();
                let cache = cache.clone();
                spawn_local(async move {
                    let image = decode_png(&bytes).await;
                    let _perf = crate::scroll_span("thumbnail-decode-upload");
                    let image = image.or_else(|| match ctx.try_load_image(&uri, hint) {
                        Ok(ImagePoll::Ready { image }) => Some(image),
                        _ => None,
                    });
                    let result = image.ok_or_else(|| LoadError::Loading("costume thumbnail decode failed".into()));
                    store(&ctx, &cache, key, uri, result);
                    ctx.request_repaint();
                });
            } else {
                let image = match ctx.try_load_image(&uri, hint) {
                    Ok(ImagePoll::Ready { image }) => Ok(image),
                    Ok(ImagePoll::Pending { .. }) => {
                        // egui's own loader will request a repaint when this URI resolves. Drop the
                        // cache entry (so a later frame retries through the same code path as
                        // before) but leave the key in `inflight`, which is what keeps the capture
                        // driver waiting for this tile.
                        cache.lock().unwrap().entries.remove(&key);
                        repaint = true;
                        if clock.as_ref().is_none_or(|clock| clock.now() - start >= LOAD_BUDGET_MS) {
                            break;
                        }
                        continue;
                    }
                    Err(error) => Err(error),
                };
                store(&ctx, &cache, key, uri, image);
                repaint = true;
            }
            if clock.as_ref().is_none_or(|clock| clock.now() - start >= LOAD_BUDGET_MS) {
                break;
            }
        }
        if repaint {
            ctx.request_repaint();
        }
        schedule(ctx, cache);
    }

    fn store(
        ctx: &Context,
        cache: &SharedCache,
        key: Id,
        uri: String,
        image: Result<Arc<egui::ColorImage>, LoadError>,
    ) {
        let (tile, bytes) = match image {
            Ok(image) => {
                let source_size = image.source_size;
                let bytes = image.pixels.len() * size_of::<egui::Color32>();
                let handle = ctx.load_texture(uri, image, TextureOptions::LINEAR);
                (Tile::Ready(handle, source_size), bytes)
            }
            Err(error) => (Tile::Failed(error), 0),
        };
        let mut cache = cache.lock().unwrap();
        cache.entries.insert(key, tile);
        cache.inflight.remove(&key);
        cache.loaded.push_back((key, bytes));
        cache.bytes += bytes;
        while cache.loaded.len() > MAX_TILES
            || (cache.bytes > MAX_BYTES && cache.loaded.len() > MIN_RESIDENT_TILES)
        {
            let Some((old, bytes)) = cache.loaded.pop_front() else {
                break;
            };
            cache.entries.remove(&old);
            cache.bytes -= bytes;
        }
    }

    async fn decode_png(bytes: &[u8]) -> Option<Arc<egui::ColorImage>> {
        let window = web_sys::window()?;
        let parts = js_sys::Array::of1(js_sys::Uint8Array::from(bytes).as_ref());
        let blob = web_sys::Blob::new_with_u8_array_sequence(&parts).ok()?;
        let bitmap: web_sys::ImageBitmap = JsFuture::from(window.create_image_bitmap_with_blob(&blob).ok()?)
            .await.ok()?.dyn_into().ok()?;
        let image = read_bitmap(&window, &bitmap);
        bitmap.close();
        image
    }

    fn read_bitmap(window: &web_sys::Window, bitmap: &web_sys::ImageBitmap) -> Option<Arc<egui::ColorImage>> {
        let canvas: web_sys::HtmlCanvasElement =
            window.document()?.create_element("canvas").ok()?.dyn_into().ok()?;
        let width = bitmap.width();
        let height = bitmap.height();
        canvas.set_width(width);
        canvas.set_height(height);
        let options = web_sys::ContextAttributes2d::new();
        options.set_will_read_frequently(true);
        let context: web_sys::CanvasRenderingContext2d =
            canvas.get_context_with_context_options("2d", &options).ok()??.dyn_into().ok()?;
        context.draw_image_with_image_bitmap(bitmap, 0.0, 0.0).ok()?;
        let data = context.get_image_data(0.0, 0.0, f64::from(width), f64::from(height)).ok()?.data();
        Some(Arc::new(egui::ColorImage::from_rgba_unmultiplied(
            [width as usize, height as usize], &data.0,
        )))
    }

}
