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
///
/// `rect` is the CSS-pixel box the image is painted into. SVGs are rasterized once, at exactly
/// the device-pixel size and sub-pixel origin they are painted at, so that the GPU samples the
/// texture 1:1 (see `deferred::decode_svg`).
pub(crate) fn load(
    ctx: &egui::Context,
    source: ImageSource<'_>,
    rect: egui::Rect,
) -> egui::load::TextureLoadResult {
    #[cfg(target_arch = "wasm32")]
    {
        return deferred::load(ctx, source, rect, false);
    }
    #[cfg(not(target_arch = "wasm32"))]
    egui::Image::new(source).load_for_size(ctx, rect.size())
}

/// Load a library tile at the exact device-pixel geometry the browser gives the `<img>`.
///
/// scratch-gui `components/library-item/library-item.css:51-59,80-83` gives the image a *fractional*
/// CSS box (`max-width: 100%; max-height: 100%` inside the 124px-wide content box), e.g. a 350×326
/// costume is laid out at 107.36×100 at x=8.32 of the container. Rendering the raster at the
/// rounded 107×100 and then letting the GPU stretch those 107 texels over 107.36 CSS px blurs every
/// anti-aliased edge a second time, which is what put the costume tiles 0.5pt above the backdrop
/// ones: the backdrops all happen to fit their box integrally (480×360 → 124×93 at x=0), so they
/// had no second resample and matched the capture exactly.
///
/// Instead the raster is drawn into a canvas covering the whole destination box at the exact
/// fractional offset, so the texture is already the device-pixel raster the browser would have
/// painted, and `paint_sized_texture` gets `scale == 1` and paints it 1:1.
///
/// Vectors (and animated images) never take the canvas path: they go through `load`, which
/// rasterizes an SVG once at the same device-pixel span from `rect` itself (`decode_svg`).
pub(crate) fn load_boxed(
    ctx: &egui::Context,
    source: ImageSource<'_>,
    rect: egui::Rect,
) -> egui::load::TextureLoadResult {
    if source.uri().is_some_and(|uri| {
        ["svg", "gif", "webp"]
            .iter()
            .any(|ext| egui::load::has_extension(uri, ext))
    }) {
        return load(ctx, source, rect);
    }
    #[cfg(target_arch = "wasm32")]
    {
        return deferred::load(ctx, source, rect, true);
    }
    #[cfg(not(target_arch = "wasm32"))]
    egui::Image::new(source).load_for_size(ctx, rect.size())
}

/// Temporary debug: geometry of the last SVG tiles.
pub(crate) fn debug_svg() -> Vec<String> {
    #[cfg(target_arch = "wasm32")]
    {
        deferred::debug_svg()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        Vec::new()
    }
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
pub fn pending_count(ctx: &egui::Context) -> usize {    #[cfg(target_arch = "wasm32")]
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
        load::{BytesPoll, ImagePoll, LoadError, SizeHint, SizedTexture, TextureLoadResult, TexturePoll},
    };
    use wasm_bindgen::{JsCast as _, closure::Closure};
    use wasm_bindgen_futures::{JsFuture, spawn_local};

    /// Library grid tiles visible at once in the canonical 1280×720 viewport.
    ///
    /// scratch-gui `components/library/library.css:13` (`.library-scroll-grid` padding: `.5rem` = 8px)
    /// and `components/library-item/library-item.css:4-10` (160px item + `margin: $space` 8px each
    /// side = 176px column pitch): `floor((1280 - 2*8) / 176) = 7` columns, which is what the
    /// reference captures show. Rows: the grid viewport is
    /// `720 - header 50px (units.css:12 $library-header-height: 3.125rem) - filter bar 72px
    /// (library.css:27)` = 598px, i.e. `ceil(598 / 176) = 4` rows including the partly visible one.
    const VISIBLE_TILES: usize = 7 * 4;

    /// One screenful plus three screens of scroll-back, so a return scroll never re-decodes.
    /// The previous 512/32MiB pair was smaller than the *decoded* size of one screenful of
    /// full-resolution backdrops (a 960×720 costume is 2.64MiB of `Color32`, so 32MiB held only 12
    /// tiles against ~28 visible ones) and evicted tiles that were still on screen.
    const MAX_TILES: usize = VISIBLE_TILES * 4;

    /// Worst retained tile after `fitted_target`: the widest library image is a featured extension
    /// card (`library-item.css:107-108` 300px minus the 2px border = 296px, `aspect-ratio: 2` →
    /// 296×148 CSS px). At the highest capture profile (DPR 2) that is 592×296 = 175,232 texels,
    /// i.e. 700KiB of `Color32`; a regular 160px tile is 248×200 = 194KiB. Budget with headroom.
    const TILE_BUDGET_BYTES: usize = 768 * 1024;
    const MAX_BYTES: usize = MAX_TILES * TILE_BUDGET_BYTES;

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
        /// The CSS-pixel box the image is painted into, for `decode_svg`.
        box_rect: egui::Rect,
        /// Device-pixel box for [`load_boxed`] rasters: the bitmap is rendered into a canvas of
        /// this size at the exact fractional position, so it can be painted 1:1.
        box_px: Option<Vec2>,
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
        /// Pass number in which a tile was last handed to the UI, for second-chance eviction.
        used: HashMap<Id, u64>,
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

    pub(super) fn load(
        ctx: &Context,
        source: ImageSource<'_>,
        box_rect: egui::Rect,
        boxed: bool,
    ) -> TextureLoadResult {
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
            return egui::Image::new(ImageSource::Uri(uri)).load_for_size(ctx, box_rect.size());
        }
        let hint =
            egui::widgets::ImageSize::default().hint(box_rect.size(), ctx.pixels_per_point());
        let svg = egui::load::has_extension(&uri, "svg");
        // A boxed raster is rendered into a canvas covering the whole destination box, so the
        // device-pixel box is fixed at load time.
        let box_px = (boxed && !svg).then(|| {
            let scale = ctx.pixels_per_point();
            Vec2::new(
                (box_rect.width() * scale).ceil().max(1.0),
                (box_rect.height() * scale).ceil().max(1.0),
            )
        });
        // An SVG's texture is rasterized for one exact device-pixel rect, so the box's position is
        // part of its identity; two cards showing the same vector at different sub-pixel offsets
        // need different textures.
        let key = Id::new((
            &uri,
            svg.then_some((
                hint,
                box_rect.min.x.to_bits(),
                box_rect.min.y.to_bits(),
                box_rect.width().to_bits(),
                box_rect.height().to_bits(),
            )),
            box_px.map(|box_px| (box_px.x.to_bits(), box_px.y.to_bits())),
        ));
        let cache = ctx.data_mut(|data| {
            data.get_temp_mut_or_default::<SharedCache>(Id::new("rw-thumbnail-textures")).clone()
        });
        {
            let mut cache = cache.lock().unwrap();
            let pass = ctx.cumulative_pass_nr();
            let hit = match cache.entries.get(&key) {
                Some(Tile::Queued) => Some(Err(TexturePoll::Pending { size: None })),
                Some(Tile::Failed(error)) => Some(Ok(Err(error.clone()))),
                Some(Tile::Ready(handle, size)) => {
                    Some(Ok(Ok(SizedTexture::new(handle.id(), *size))))
                }
                None => None,
            };
            if let Some(hit) = hit {
                cache.used.insert(key, pass);
                match hit {
                    Err(poll) => return Ok(poll),
                    Ok(Err(error)) => return Err(error),
                    Ok(Ok(texture)) => {
                        // Move the tile to the back of the LRU order so `evict` keeps everything
                        // that is currently on screen.
                        if let Some(index) = cache.loaded.iter().position(|(id, _)| *id == key) {
                            let entry = cache.loaded.remove(index).unwrap_or((key, 0));
                            cache.loaded.push_back(entry);
                        }
                        return Ok(TexturePoll::Ready { texture });
                    }
                }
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
            cache.jobs.push_back(Job {
                key,
                uri: uri.into_owned(),
                hint,
                box_rect,
                box_px,
            });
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
            let Some(Job {
                key,
                uri,
                hint,
                box_rect,
                box_px,
            }) = job
            else {
                cache.lock().unwrap().scheduled = false;
                if repaint {
                    ctx.request_repaint();
                }
                return;
            };
            let _perf = crate::scroll_span("thumbnail-decode-upload");
            // Raster thumbnails are decoded by us so the canvas can resize them to the tile in
            // one step; `ctx.try_load_image` decodes at the source resolution, which for a 2x
            // 960×720 backdrop is 2.64MiB of `Color32` for a 128×96 box.
            let raster = !["svg", "gif", "webp"]
                .iter()
                .any(|ext| egui::load::has_extension(&uri, ext));
            let svg = egui::load::has_extension(&uri, "svg");
            if svg
                && let Ok(BytesPoll::Ready { bytes, .. }) = ctx.try_load_bytes(&uri)
            {
                // The browser's own SVG rasterizer is what the reference paints with (an `<img>`
                // of the vector), so the tile has to go through it asynchronously and be
                // `drawImage`d back at the fitted device-pixel rect. resvg is only the fallback.
                let ctx = ctx.clone();
                let cache = cache.clone();
                let ppp = ctx.pixels_per_point();
                spawn_local(async move {
                    let image = decode_svg_browser(&bytes, box_rect, ppp, &uri)
                        .await
                        .or_else(|| decode_svg(&bytes, box_rect, ppp))
                        .or_else(|| match ctx.try_load_image(&uri, hint) {
                            Ok(ImagePoll::Ready { image }) => Some(image),
                            _ => None,
                        });
                    let result =
                        image.ok_or_else(|| LoadError::Loading("thumbnail decode failed".into()));
                    store(&ctx, &cache, key, uri, result);
                    ctx.request_repaint();
                });
                repaint = true;
            } else if raster
                && let Ok(BytesPoll::Ready { bytes, .. }) = ctx.try_load_bytes(&uri)
            {
                let ctx = ctx.clone();
                let cache = cache.clone();
                spawn_local(async move {
                    let image = decode_raster(&bytes, hint, box_px).await;
                    let _perf = crate::scroll_span("thumbnail-decode-upload");
                    let image = image.or_else(|| match ctx.try_load_image(&uri, hint) {
                        Ok(ImagePoll::Ready { image }) => Some(image),
                        _ => None,
                    });
                    let result = image.ok_or_else(|| LoadError::Loading("thumbnail decode failed".into()));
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
        // A retried decode replaces the same key; count its bytes once.
        if let Some(index) = cache.loaded.iter().position(|(id, _)| *id == key) {
            if let Some((_, old_bytes)) = cache.loaded.remove(index) {
                cache.bytes -= old_bytes;
            }
        }
        // Dropping the previous handle frees that texture after this pass.
        cache.entries.insert(key, tile);
        cache.inflight.remove(&key);
        cache.loaded.push_back((key, bytes));
        cache.bytes += bytes;
        evict(&mut cache, ctx.cumulative_pass_nr());
    }

    /// Evict least-recently-used tiles, but never one the UI asked for in the current pass: a tile
    /// on screen is re-requested every frame, so dropping it paints the frame blank and re-enqueues
    /// the same decode forever.
    ///
    /// The previous loop was FIFO and could empty the whole cache on the byte bound — `a || b && c`
    /// binds as `a || (b && c)` — which is how a visible backdrop tile ended up white while the
    /// sprite library (SVG tiles, cheap path) did not.
    fn evict(cache: &mut Cache, pass: u64) {
        while cache.loaded.len() > MAX_TILES || cache.bytes > MAX_BYTES {
            // `loaded` is in least-recently-used-first order (`load` moves a hit to the back).
            let Some(index) = cache
                .loaded
                .iter()
                .position(|(id, _)| cache.used.get(id) != Some(&pass))
            else {
                // Every resident tile is on screen this frame; the next frame will evict.
                break;
            };
            let Some((old, bytes)) = cache.loaded.remove(index) else {
                break;
            };
            cache.bytes -= bytes;
            cache.entries.remove(&old);
            cache.used.remove(&old);
        }
    }

    /// Decode an already-fetched raster at the tile's size instead of its source resolution.
    async fn decode_raster(
        bytes: &[u8],
        hint: SizeHint,
        box_px: Option<Vec2>,
    ) -> Option<Arc<egui::ColorImage>> {
        let window = web_sys::window()?;
        let parts = js_sys::Array::of1(js_sys::Uint8Array::from(bytes).as_ref());
        let blob = web_sys::Blob::new_with_u8_array_sequence(&parts).ok()?;
        let bitmap: web_sys::ImageBitmap = JsFuture::from(window.create_image_bitmap_with_blob(&blob).ok()?)
            .await.ok()?.dyn_into().ok()?;
        let image = paint_bitmap(&window, &bitmap, hint, box_px);
        bitmap.close();
        image
    }

    /// The exact (fractional) size the CSS layout gives the image, never larger than the source.
    ///
    /// scratch-gui `components/library-item/library-item.css:80-83` `.library-item-image
    /// max-width/max-height` only shrinks, so the fitted box keeps the source aspect ratio and is
    /// clipped to the source size.
    fn fitted_target(natural: Vec2, hint: SizeHint) -> Vec2 {
        let target = match hint {
            SizeHint::Scale(scale) => natural * scale.into_inner(),
            SizeHint::Width(width) => natural * (width as f32 / natural.x),
            SizeHint::Height(height) => natural * (height as f32 / natural.y),
            SizeHint::Size {
                width,
                height,
                maintain_aspect_ratio: true,
            } => natural * (width as f32 / natural.x).min(height as f32 / natural.y),
            SizeHint::Size {
                width,
                height,
                maintain_aspect_ratio: false,
            } => Vec2::new(width as f32, height as f32),
        };
        // `paint_sized_texture` and `paint_thumbnail` clamp the paint scale to 1, so decoding
        // above the intrinsic size would only waste memory.
        target.min(natural).max(Vec2::splat(1.0))
    }

    /// Rasterize an SVG tile at the device-pixel rect it is actually painted into.
    ///
    /// The reference paints every library tile as an `<img>`
    /// (scratch-gui `components/library-item/library-item.jsx:224-232`) whose
    /// `.library-item-image { max-width: 100%; max-height: 100% }`
    /// (`library-item.css:80-83`) lays it out at `min(natural, box)` and lets Chromium rasterize
    /// the vector *once*, at that layout size, on the device pixel grid — with the layout box's
    /// sub-pixel origin baked into the rasterization.
    ///
    /// egui's `SvgLoader` instead fills the hint box (upscaling a 46px sprite to 100×100) and the
    /// GPU then minifies it onto the card, and painting at a fractional origin resamples it a
    /// second time; both blur the vector's edges. Rasterizing into the exact device-pixel span
    /// (`svg_target`) leaves a 1:1 texture, so the tile is a single analytic rasterization like
    /// the reference's `<img>`.
    fn decode_svg(bytes: &[u8], box_rect: egui::Rect, ppp: f32) -> Option<Arc<egui::ColorImage>> {
        let options = resvg::usvg::Options::default();
        let tree = resvg::usvg::Tree::from_data(bytes, &options).ok()?;
        let natural = Vec2::new(tree.size().width(), tree.size().height());
        if natural.x <= 0.0 || natural.y <= 0.0 {
            return None;
        }
        let target = svg_target(box_rect, natural, ppp);
        let mut pixmap = resvg::tiny_skia::Pixmap::new(target.width, target.height)?;
        resvg::render(
            &tree,
            resvg::tiny_skia::Transform::from_row(
                target.scale.x,
                0.0,
                0.0,
                target.scale.y,
                target.offset.x,
                target.offset.y,
            ),
            &mut pixmap.as_mut(),
        );
        // `source_size` is the texture's size in points: the caller paints it into exactly this
        // rect (`paint_sized_texture` fits it into the same box), so texels land on device pixels.
        let size = Vec2::new(target.width as f32, target.height as f32) / ppp;
        Some(Arc::new(
            egui::ColorImage::from_rgba_premultiplied(
                [target.width as usize, target.height as usize],
                pixmap.data(),
            )
            .with_source_size(size),
        ))
    }

    /// Rasterize an SVG tile with the browser's own SVG rasterizer.
    ///
    /// The reference paints every vector tile as an `<img>` of the vector
    /// (scratch-gui `components/library-item/library-item.jsx:224-232`) laid out by CSS to
    /// `min(natural, box)` — `library-item.css:80-83` `.library-item-image
    /// { max-width: 100%; max-height: 100% }` — so the edge coverage comes from Chromium's Skia
    /// SVG rasterizer on the device grid. resvg/tiny-skia (`decode_svg`) draws the exact same
    /// geometry with different anti-aliasing on every edge; that was the whole residual of the
    /// library scenarios.
    ///
    /// This mirrors the reference literally: blob-decode the SVG into an `<img>`, `drawImage` it
    /// at the fitted device-pixel rect from [`svg_target`] (same span, same sub-pixel origin, so
    /// the geometry is unchanged), and read the raster back. `None` when the browser cannot
    /// decode the vector; the caller then falls back to resvg.
    async fn decode_svg_browser(
        bytes: &[u8],
        box_rect: egui::Rect,
        ppp: f32,
        uri: &str,
    ) -> Option<Arc<egui::ColorImage>> {
        let window = web_sys::window()?;
        let document = window.document()?;
        let parts = js_sys::Array::of1(js_sys::Uint8Array::from(bytes).as_ref());
        let options = web_sys::BlobPropertyBag::new();
        // An `<img>` only decodes an SVG blob URL when the blob carries the SVG MIME type.
        options.set_type("image/svg+xml");
        let blob =
            web_sys::Blob::new_with_u8_array_sequence_and_options(&parts, &options).ok()?;
        // `components/library-item/library-item.jsx:224-232` uses `src={iconURL}`; a blob URL is
        // the same decode path without a base64 round trip.
        let url = web_sys::Url::create_object_url_with_blob(&blob).ok()?;
        let img: web_sys::HtmlImageElement = document
            .create_element("img")
            .ok()?
            .dyn_into()
            .ok()?;
        img.set_src(&url);
        let decoded = JsFuture::from(img.decode()).await.is_ok();
        let image = if decoded {
            // The intrinsic size the CSS lays the `<img>` out at.
            let natural = Vec2::new(img.natural_width() as f32, img.natural_height() as f32);
            if natural.x > 0.0 && natural.y > 0.0 {
                rasterize_svg_image(&window, &img, natural, box_rect, ppp, uri)
            } else {
                None
            }
        } else {
            None
        };
        let _ = web_sys::Url::revoke_object_url(&url);
        image
    }

    /// `drawImage` a decoded SVG `<img>` into the device-pixel span [`svg_target`] computed and
    /// read the pixels back.
    ///
    /// Chromium replays the vector at the destination scale (the canvas CTM), so this is the same
    /// analytic rasterization the layout would produce, including the fractional origin; the
    /// texture stays a 1:1 device-pixel raster for the paint in `paint_sized_texture`.
    fn rasterize_svg_image(
        window: &web_sys::Window,
        img: &web_sys::HtmlImageElement,
        natural: Vec2,
        box_rect: egui::Rect,
        ppp: f32,
        uri: &str,
    ) -> Option<Arc<egui::ColorImage>> {
        let target = svg_target(box_rect, natural, ppp);
        let (_canvas, context) = canvas_2d(window, target.width, target.height)?;
        let draw = natural * target.scale;
        DEBUG_SVG.with(|d| {
            let mut d = d.borrow_mut();
            if d.len() < 20 {
                d.push(format!(
                    "{} box {:?} {}x{} nat {:?} t {}x{} off {:?} draw {:?}",
                    uri.rsplit('/').next().unwrap_or("?"),
                    box_rect.min,
                    box_rect.width(),
                    box_rect.height(),
                    natural,
                    target.width,
                    target.height,
                    target.offset,
                    draw
                ));
            }
        });
        let _ = context.draw_image_with_html_image_element_and_dw_and_dh(
            img,
            f64::from(target.offset.x),
            f64::from(target.offset.y),
            f64::from(draw.x),
            f64::from(draw.y),
        );
        let data = context
            .get_image_data(0.0, 0.0, f64::from(target.width), f64::from(target.height))
            .ok()?
            .data();
        // Temporary: opaque bounding box of the rasterized canvas.
        {
            let w = target.width as usize;
            let mut min_x = usize::MAX;
            let mut max_x = 0;
            let mut min_y = usize::MAX;
            let mut max_y = 0;
            for (i, px) in data.0.chunks_exact(4).enumerate() {
                if px[3] > 0 {
                    let (x, y) = (i % w, i / w);
                    min_x = min_x.min(x);
                    max_x = max_x.max(x);
                    min_y = min_y.min(y);
                    max_y = max_y.max(y);
                }
            }
            DEBUG_SVG.with(|d| {
                let mut d = d.borrow_mut();
                if let Some(last) = d.last_mut() {
                    last.push_str(&format!(
                        " -> canvas {}x{} ppp {} bbox {}..{} {}..{} img {}x{}",
                        target.width, target.height, ppp, min_x, max_x, min_y, max_y, img.width(), img.height()
                    ));
                }
            });
        }
        // Same `source_size` convention as `decode_svg`: the texture's size in points, so layout
        // is identical and only the texel count changes.
        let size = Vec2::new(target.width as f32, target.height as f32) / ppp;
        Some(Arc::new(
            egui::ColorImage::from_rgba_unmultiplied(
                [target.width as usize, target.height as usize],
                &data.0,
            )
            .with_source_size(size),
        ))
    }

    thread_local! {
        pub(crate) static DEBUG_SVG: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    /// Temporary: expose the rasterization geometry of the last SVG tiles.
    pub(crate) fn debug_svg() -> Vec<String> {
        DEBUG_SVG.with(|d| d.borrow().clone())
    }

    /// A 2D canvas backed by a CPU-friendly context, for readback after `drawImage`.
    ///
    /// `imageSmoothingEnabled`/`Quality` default to `true`/`"low"`; "high" is the area-average
    /// filter the browser uses for a `<img>` scaled by CSS, which is what these tiles replace
    /// (`library-item.css:80-83` `.library-item-image max-width/max-height`).
    fn canvas_2d(
        window: &web_sys::Window,
        width: u32,
        height: u32,
    ) -> Option<(web_sys::HtmlCanvasElement, web_sys::CanvasRenderingContext2d)> {
        let canvas: web_sys::HtmlCanvasElement = window
            .document()?
            .create_element("canvas")
            .ok()?
            .dyn_into()
            .ok()?;
        canvas.set_width(width);
        canvas.set_height(height);
        let options = web_sys::ContextAttributes2d::new();
        options.set_will_read_frequently(true);
        let context: web_sys::CanvasRenderingContext2d = canvas
            .get_context_with_context_options("2d", &options)
            .ok()??
            .dyn_into()
            .ok()?;
        context.set_image_smoothing_enabled(true);
        let _ = js_sys::Reflect::set(
            &context,
            &wasm_bindgen::JsValue::from_str("imageSmoothingQuality"),
            &wasm_bindgen::JsValue::from_str("high"),
        );
        Some((canvas, context))
    }

    /// The device-pixel span a library `<img>` occupies inside `box_rect`, and the transform that
    /// maps the SVG's user coordinates into it.
    ///
    /// CSS `max-width`/`max-height` never upscale, so a 84.94×75.56 Beetle stays that size inside
    /// the 124×100 box (`library-item.css:80-83`). Horizontally the box centres the image
    /// (`text-align: center` inherited from `.library-item`, `library-item.css:17`), vertically
    /// the inline `<img>` sits on the first line box's top (`library-item.jsx:224-232` inside
    /// `.library-item-image-container`, `library-item.css:35-39`).
    ///
    /// The span is grown symmetrically around the box's centre to whole device pixels, so the
    /// caller's centred paint rect lands exactly on the texture's pixel grid; the fractional part
    /// moves into `offset` and is applied during rasterization.
    fn svg_target(box_rect: egui::Rect, natural: Vec2, ppp: f32) -> SvgTarget {
        let scale = (box_rect.width() / natural.x)
            .min(box_rect.height() / natural.y)
            .min(1.0);
        let size = natural * scale * ppp;
        // The layout position snapped to the device grid, exactly like `paint_sized_texture`'s
        // `round_to_pixels`, so the caller's rect and this texture describe the same pixels.
        let left_px = (box_rect.center().x * ppp).round();
        let top_px = (box_rect.top() * ppp).round();
        let half = (size.x / 2.0).ceil();
        SvgTarget {
            width: (2.0 * half).max(1.0) as u32,
            height: (box_rect.top() * ppp - top_px + size.y).ceil().max(1.0) as u32,
            scale: Vec2::new(size.x / natural.x, size.y / natural.y),
            offset: Vec2::new(
                half - size.x / 2.0 + (box_rect.center().x * ppp - left_px),
                box_rect.top() * ppp - top_px,
            ),
        }
    }

    /// One SVG rasterization target: texture size in device pixels, user-space scale and the
    /// fractional origin inside the first texel.
    struct SvgTarget {
        width: u32,
        height: u32,
        scale: Vec2,
        offset: Vec2,
    }


    fn paint_bitmap(
        window: &web_sys::Window,
        bitmap: &web_sys::ImageBitmap,
        hint: SizeHint,
        box_px: Option<Vec2>,
    ) -> Option<Arc<egui::ColorImage>> {
        let natural = Vec2::new(bitmap.width() as f32, bitmap.height() as f32);
        let target = fitted_target(natural, hint);
        // Boxed tiles: the canvas covers the whole destination box and the raster is drawn at the
        // exact fractional offset the CSS layout gives the `<img>`, so the result is the device
        // pixel raster the browser paints and can be blitted 1:1 (`source_size` is the box, so
        // `paint_sized_texture` resolves `scale == 1`).
        let (canvas_size, offset, draw_size, source_size) = match box_px {
            Some(box_px) => {
                let canvas = Vec2::new(box_px.x.ceil().max(1.0), box_px.y.ceil().max(1.0));
                (
                    canvas,
                    Vec2::new(((canvas.x - target.x) / 2.0).max(0.0), 0.0),
                    target,
                    canvas,
                )
            }
            None => {
                let size = Vec2::new(target.x.round().max(1.0), target.y.round().max(1.0));
                (size, Vec2::ZERO, size, natural)
            }
        };
        let width = canvas_size.x as u32;
        let height = canvas_size.y as u32;
        let (_canvas, context) = canvas_2d(window, width, height)?;
        let _ = context.draw_image_with_image_bitmap_and_dw_and_dh(
            bitmap,
            f64::from(offset.x),
            f64::from(offset.y),
            f64::from(draw_size.x),
            f64::from(draw_size.y),
        );
        let data = context
            .get_image_data(0.0, 0.0, f64::from(width), f64::from(height))
            .ok()?
            .data();
        // Keep `source_size` at the layout size so layout (CSS `max-width`/`max-height` gives a
        // fractional box, e.g. 126×94.5 for a 960×720 backdrop) is unchanged; only the texel count
        // shrinks.
        Some(Arc::new(
            egui::ColorImage::from_rgba_unmultiplied(
                [width as usize, height as usize],
                &data.0,
            )
            .with_source_size(source_size),
        ))
    }

}
