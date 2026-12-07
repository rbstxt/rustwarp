import WavEncoder from 'wav-encoder';
import {inlineSvgFonts} from '@turbowarp/scratch-svg-renderer';
import {frameCostumeThumbnail, frameSoundData, frameSoundSamples} from './workspace-binary.js';

// A timed-out VM encoder can still finish later. Keep its asset reference so
// another edit cannot overtake it.
const pendingBitmapAssets = new WeakMap();
// LRU cache of rasterized thumbnail `ImageData` keyed by assetId so duplicate costumes
// (hundreds in massive projects) never re-decode or re-rasterize. Bounded by *bytes* as well as
// by count: a browser-zoomed vector raster is up to 1024² × 4 B = 4 MiB, so a fixed count of 256
// would let the cache grow to a gigabyte.
const thumbnailCache = new Map();
const THUMBNAIL_CACHE_MAX = 256;
const THUMBNAIL_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let thumbnailCacheBytes = 0;

function thumbnailCacheEvict() {
    while (
        thumbnailCache.size > 0 &&
        (thumbnailCache.size >= THUMBNAIL_CACHE_MAX ||
            thumbnailCacheBytes > THUMBNAIL_CACHE_MAX_BYTES)
    ) {
        const [key, value] = thumbnailCache.entries().next().value;
        thumbnailCache.delete(key);
        thumbnailCacheBytes -= value.data.byteLength;
    }
}

function thumbnailCacheGet(cacheKey) {
    const hit = thumbnailCache.get(cacheKey);
    if (hit === undefined) return null;
    thumbnailCache.delete(cacheKey);
    thumbnailCache.set(cacheKey, hit);
    return hit;
}

function thumbnailCacheSet(cacheKey, raster) {
    // A replaced entry must give back its bytes, otherwise the running total drifts upward and
    // evicts the whole cache long before the real budget is reached.
    const previous = thumbnailCache.get(cacheKey);
    if (previous !== undefined) {
        thumbnailCache.delete(cacheKey);
        thumbnailCacheBytes -= previous.data.byteLength;
    }
    thumbnailCacheBytes += raster.data.byteLength;
    thumbnailCache.set(cacheKey, raster);
    thumbnailCacheEvict();
}

// Assets that could not be rasterized, with the assetId they were tried at. A costume edit gives
// a new asset id, so the entry stops applying; until then a repeat request fails fast instead of
// re-running a decode that will fail again.
const thumbnailFailures = new Set();
const THUMBNAIL_FAILURE_MAX = 512;
/// Drop the negative cache: a new project (or a recovered VM) must not inherit the previous one's
/// failures, and two projects can share an assetId for different content.
export function resetThumbnailFailures() {
    thumbnailFailures.clear();
}

// One in-flight rasterize per assetId+size: a tile that is requested again while its first
// rasterize is still running (the throttle's retry, a second visible tile showing the same
// costume) awaits the same promise instead of starting a duplicate canvas pass.
const thumbnailInFlight = new Map();

function thumbnailRasterOnce(cacheKey, start) {
    if (!cacheKey) return start();
    const existing = thumbnailInFlight.get(cacheKey);
    if (existing) return existing;
    const promise = Promise.resolve()
        .then(start)
        .finally(() => thumbnailInFlight.delete(cacheKey));
    thumbnailInFlight.set(cacheKey, promise);
    return promise;
}

export function getTarget(vm, id) {
    const target = id == null ? vm.editingTarget : vm.runtime.getTargetById(id);
    if (!target) throw new Error(id == null ? 'No editing target' : `Unknown target ${id}`);
    return target;
}

export function getAsset(target, kind, index) {
    const assets = kind === 'costume' ? target.getCostumes() : target.getSounds();
    const asset = assets[index];
    if (!Number.isInteger(index) || !asset) throw new Error(`Unknown ${kind} index ${index}`);
    return asset;
}

function editableCostume(target, index) {
    const costume = getAsset(target, 'costume', index);
    if (pendingBitmapAssets.has(costume) && pendingBitmapAssets.get(costume) === costume.asset) {
        throw new Error('The VM is still encoding a bitmap for this costume');
    }
    return costume;
}

function canvasFor(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

/**
 * Raster size bounds shared with `rw-gui` (`target_pane/thumbnails.rs`).
 *
 * The sprite tile paints `.sprite-image` at `max-width/max-height: 32px`
 * (`reference/scratch-gui/src/components/sprite-selector-item/sprite-selector-item.css:57-62`) as an
 * `<img>` of the costume's own data URL (`lib/get-costume-url.js`), so upstream is a fresh vector
 * rasterization at 32 CSS px × `devicePixelRatio` × browser zoom. Rendering the raster at that same
 * device-pixel size is what keeps a zoomed-in browser sharp.
 */
const THUMBNAIL_DEFAULT_SIZE = 96;
const THUMBNAIL_MAX_SIZE = 1024;

/**
 * The raw raster of one costume thumbnail: straight-alpha RGBA plus its pixel size.
 *
 * The Rust side only ever uploads these texels to a wgpu texture, so the old PNG round trip
 * (`canvas.toBlob('image/png')` here, `createImageBitmap` there) was two full encodes/decodes of
 * every tile. `ImageData` is already the canvas's own buffer format.
 */
async function thumbnailRaster(costume, customFonts, requestedSize) {
    const asset = costume.asset;
    if (!asset?.data) throw new Error('Missing costume thumbnail asset');
    const fmt = (costume.dataFormat || asset.dataFormat || '').toLowerCase();
    const size = Math.min(
        THUMBNAIL_MAX_SIZE,
        Math.max(1, Math.round(Number(requestedSize) || THUMBNAIL_DEFAULT_SIZE))
    );
    // Bitmaps upstream serves as bitmaps, so their raster stays at the historical 96px and the
    // cache key keeps the requested size only for vectors (which the size actually changes).
    const requestedForRaster = fmt === 'svg' ? size : THUMBNAIL_DEFAULT_SIZE;
    const fontKey = fmt === 'svg' && customFonts ? Object.keys(customFonts).sort().join(',') : '';
    const cacheKey = costume.assetId ?
        `${costume.assetId}:${costume.dataFormat ?? ''}:${fontKey}:${requestedForRaster}` : null;
    if (cacheKey) {
        if (thumbnailFailures.has(cacheKey)) return null;
        const hit = thumbnailCacheGet(cacheKey);
        if (hit) return hit;
    }
    return thumbnailRasterOnce(cacheKey, async () => {
        // Another caller may have finished between the lookup above and the dedupe queue.
        if (cacheKey) {
            const hit = thumbnailCacheGet(cacheKey);
            if (hit) return hit;
        }
        try {
            const raster = await rasterizeCostume(
                costume, asset, fmt, requestedForRaster, customFonts,
            );
            if (cacheKey) thumbnailCacheSet(cacheKey, raster);
            return raster;
        } catch (error) {
            if (cacheKey) {
                if (thumbnailFailures.size >= THUMBNAIL_FAILURE_MAX) thumbnailFailures.clear();
                thumbnailFailures.add(cacheKey);
            }
            throw error;
        }
    });
}

async function rasterizeCostume(costume, asset, fmt, requestedForRaster, customFonts) {
    const mime = fmt === 'svg' ? 'image/svg+xml' :
        fmt === 'jpg' || fmt === 'jpeg' ? 'image/jpeg' :
        fmt === 'gif' ? 'image/gif' :
        fmt === 'bmp' ? 'image/bmp' : 'image/png';
    let blobData = asset.data;
    if (fmt === 'svg' && customFonts && Object.keys(customFonts).length > 0) {
        try {
            const svgText = typeof asset.decodeText === 'function' ?
                asset.decodeText() : new TextDecoder().decode(asset.data);
            blobData = inlineSvgFonts(svgText, customFonts);
        } catch {
            // Fall back to raw SVG bytes if font inlining fails.
        }
    }
    const blob = new Blob([blobData], {type: mime});

    let source;
    let naturalWidth;
    let naturalHeight;
    let cleanup;
    if (fmt !== 'svg' && typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        source = bitmap;
        naturalWidth = bitmap.width;
        naturalHeight = bitmap.height;
        cleanup = () => bitmap.close();
    } else {
        const url = URL.createObjectURL(blob);
        const image = new Image();
        cleanup = () => URL.revokeObjectURL(url);
        try {
            image.src = url;
            await image.decode();
        } catch (err) {
            cleanup();
            throw err;
        }
        source = image;
        naturalWidth = image.naturalWidth;
        naturalHeight = image.naturalHeight;
    }

    try {
        const [width, height] = costume.size?.every(value => value > 0) ?
            costume.size : [naturalWidth, naturalHeight];
        const scale = requestedForRaster / Math.max(width, height, 1);
        const w = Math.max(1, Math.round(width * scale));
        const h = Math.max(1, Math.round(height * scale));
        const canvas = canvasFor(w, h);
        // Read the texels back immediately, so keep that work off the GPU queue.
        const ctx = canvas.getContext('2d', {willReadFrequently: true});
        if (!ctx) throw new Error('2D canvas context unavailable');
        ctx.drawImage(source, 0, 0, w, h);
        // The canvas buffer is exactly what the Rust texture upload wants; no PNG encode.
        // The loader scales it to the painted box (`paint_bitmap`), keeping the historical
        // area-average downscale for 32px tiles and the full-resolution minify for the stage.
        return ctx.getImageData(0, 0, w, h);
    } finally {
        cleanup();
    }
}

export function emitCostumeAsset(vm, emit, {target, index}) {
    const costume = getAsset(getTarget(vm, target), 'costume', index);
    const dataUrl = costume.asset?.encodeDataURI();
    if (!dataUrl) throw new Error(`Missing costume asset for index ${index}`);
    emit('costumeAsset', {target, index, asset_id: costume.assetId, data_url: dataUrl});
}

/**
 * Answer one `getCostumeThumbnail` request, always.
 *
 * A failure is still an answer (`raster == null`): the receiver then stops re-requesting that
 * asset instead of retrying a corrupt or missing costume forever. The reply carries the asset id
 * the raster was rendered from (or `null` when the costume is already gone), so a stale frame
 * cannot paint a different costume that now lives at the same index, and a failure reply can
 * never overwrite a good raster for a different asset.
 */
export async function emitCostumeThumbnail(vm, emitBinary, {target, index, size}) {
    const owner = target == null ? vm.editingTarget : vm.runtime.getTargetById(target);
    if (!owner) return false;
    const costume = owner.getCostumes()[index];
    if (!costume) return false;
    const asset = costume.asset;
    const assetId = costume.assetId ?? asset?.assetId ?? null;
    let raster = null;
    if (asset?.data && assetId) {
        try {
            raster = await thumbnailRaster(costume, vm.renderer?.customFonts, size);
        } catch {
            // A corrupt asset (or a browser that cannot rasterize it) is a permanent failure for
            // this asset; report it as such rather than throwing per retry.
            raster = null;
        }
    }
    // The asset id is captured from *this* costume; if the costume changed while rasterizing, the
    // caller's command is stale and the answer is meaningless.
    if (vm.runtime.getTargetById(owner.id) !== owner ||
        owner.getCostumes()[index] !== costume || costume.asset !== asset) return false;
    emitBinary(frameCostumeThumbnail(owner.id, index, assetId ?? '', raster));
    return true;
}

function soundBuffer(sprite, index) {
    const sound = getAsset(sprite, 'sound', index);
    const buffer = sprite.sprite.soundBank?.getSoundPlayer(sound.soundId)?.buffer;
    if (!buffer) throw new Error(`Missing audio buffer for index ${index}`);
    return {sound, buffer};
}

export function emitSoundSamples(vm, emitBinary, {target, index}) {
    const {sound, buffer} = soundBuffer(getTarget(vm, target), index);
    const channels = Array.from({length: buffer.numberOfChannels}, (_, channel) =>
        buffer.getChannelData(channel));
    emitBinary(frameSoundSamples(target, index, sound.assetId, buffer.sampleRate, channels));
}

export function emitSoundData(vm, emitBinary, index, id) {
    if (!vm.runtime.audioEngine) return;
    if (index && typeof index === 'object') {
        id = index.target ?? index.id ?? id;
        index = index.index;
    }
    const target = getTarget(vm, id);
    const {sound, buffer} = soundBuffer(target, index);
    emitBinary(frameSoundData(
        target.id,
        index,
        sound.name,
        buffer.getChannelData(0),
        buffer.sampleRate,
        buffer.numberOfChannels,
        sound.asset?.data.byteLength ?? 0,
    ));
}

async function imageData(bitmap) {
    if (typeof bitmap !== 'string') {
        if (!bitmap || !bitmap.width || !bitmap.height || bitmap.width <= 0 || bitmap.height <= 0) {
            throw new Error('Empty image dimensions');
        }
        return new ImageData(Uint8ClampedArray.from(bitmap.data), bitmap.width, bitmap.height);
    }
    if (!/^data:image\/png[;,]/i.test(bitmap)) throw new Error('Expected a PNG data URL');
    const image = new Image();
    image.src = bitmap;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) {
        throw new Error('Empty image dimensions');
    }
    const canvas = canvasFor(image.naturalWidth, image.naturalHeight);
    const context = canvas.getContext('2d', {willReadFrequently: true});
    if (!context) throw new Error('2D canvas context unavailable');
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, canvas.width, canvas.height);
}

async function updateBitmap(vm, index, bitmap, x, y, resolution, id) {
    const target = getTarget(vm, id);
    const costume = editableCostume(target, index);
    const pixels = await imageData(bitmap);
    if (!target.getCostumes().includes(costume) || vm.runtime.getTargetById(target.id) !== target) {
        throw new Error('The costume was removed before it could be updated');
    }
    const previousAsset = costume.asset;

    // The VM sends targetsUpdate only after canvas.toBlob and FileReader finish.
    // Wait for the new asset so a subsequent edit or save sees the encoded PNG.
    await new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timeout);
            vm.off('targetsUpdate', check);
        };
        const check = () => {
            if (costume.asset === previousAsset) return;
            pendingBitmapAssets.delete(costume);
            cleanup();
            resolve();
        };
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error('The VM did not finish encoding the costume bitmap'));
        }, 10000);
        vm.on('targetsUpdate', check);
        try {
            pendingBitmapAssets.set(costume, previousAsset);
            vm._updateBitmap(costume, pixels, x, y, resolution);
        } catch (error) {
            pendingBitmapAssets.delete(costume);
            cleanup();
            reject(error);
        }
    });
}

function localAsset(storage, type, descriptor, format) {
    const {bytes, ...asset} = descriptor;
    if (bytes) {
        const data = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
        asset.asset = storage.createAsset(type, format, data, null, true);
        asset.assetId = asset.asset.assetId;
        asset.dataFormat = asset.asset.dataFormat;
    }
    return asset;
}

function soundChannels({channels, samples}) {
    const channelData = (channels ?? [samples]).map(channel => Float32Array.from(channel));
    if (!channelData.length || !channelData[0].length ||
        channelData.some(channel => channel.length !== channelData[0].length)) {
        throw new Error('All sound channels must have the same positive length');
    }
    return channelData;
}

async function wavBytes(sampleRate, channelData) {
    return new Uint8Array(await WavEncoder.encode({sampleRate, channelData}));
}

export function assetMethods(vm) {
    const storage = vm.runtime.storage;

    function addCostume(method, md5ext, descriptor, ...args) {
        const asset = localAsset(storage, /\.svg$/i.test(md5ext ?? '') || descriptor.dataFormat === 'svg' ?
            storage.AssetType.ImageVector : storage.AssetType.ImageBitmap,
        descriptor, descriptor.dataFormat ?? md5ext?.split('.').pop());
        const name = asset.asset ? `${asset.assetId}.${asset.dataFormat}` : md5ext;
        return vm[method](name, asset, ...args);
    }

    async function addSound(descriptor, id) {
        const target = getTarget(vm, id ?? descriptor?.target ?? descriptor?.id);
        if (Array.isArray(descriptor.samples) || Array.isArray(descriptor.channels)) {
            const {name, sampleRate} = descriptor;
            descriptor = {name, dataFormat: 'wav', bytes: await wavBytes(sampleRate, soundChannels(descriptor))};
        }
        const md5ext = descriptor.md5 ?? descriptor.md5ext;
        const dataFormat = descriptor.dataFormat || md5ext?.split('.').pop() || 'wav';
        const asset = localAsset(storage, storage.AssetType.Sound, {...descriptor, dataFormat}, dataFormat);
        asset.md5 = asset.asset ? `${asset.assetId}.${asset.dataFormat}` : asset.md5 ?? asset.md5ext;
        return vm.addSound(asset, target.id);
    }

    function editAsset(method, id, ...args) {
        const target = getTarget(vm, id);
        if (target === vm.editingTarget) return vm[method](...args);
        // These VM methods operate on the receiver's editingTarget. Bind event
        // emission to the live VM so the real selection is preserved.
        const receiver = {
            editingTarget: target,
            runtime: vm.runtime,
            emitTargetsUpdate: vm.emitTargetsUpdate.bind(vm),
        };
        return vm[method].call(receiver, ...args);
    }

    async function duplicateAsset(kind, index, id) {
        const target = getTarget(vm, id);
        const asset = {...getAsset(target, kind, index)};
        const costume = kind === 'costume';
        if (costume) await vm.addCostume(`${asset.assetId}.${asset.dataFormat}`, asset, target.id);
        else await vm.addSound(asset, target.id);
        const assets = costume ? target.getCostumes() : target.getSounds();
        const newIndex = assets.indexOf(asset);
        if (costume) {
            vm.reorderCostume(target.id, newIndex, index + 1);
            target.setCostume(index + 1);
            vm.emitTargetsUpdate();
        } else {
            vm.reorderSound(target.id, newIndex, index + 1);
            vm.emitTargetsUpdate();
        }
    }

    async function updateSoundBuffer(index, pcm, id) {
        if (typeof index === 'object') {
            pcm = index;
            index = pcm.index;
            id = pcm.target ?? pcm.id ?? id;
        }
        const target = getTarget(vm, id);
        const sound = getAsset(target, 'sound', index);
        const channelData = soundChannels(pcm);
        const newBuffer = new AudioBuffer({
            length: channelData[0].length,
            numberOfChannels: channelData.length,
            sampleRate: pcm.sampleRate,
        });
        channelData.forEach((channel, index) => newBuffer.copyToChannel(channel, index));
        const encoding = await wavBytes(pcm.sampleRate, channelData);
        if (target.getSounds()[index] !== sound || vm.runtime.getTargetById(target.id) !== target) {
            throw new Error('The sound was removed before it could be updated');
        }
        editAsset('updateSoundBuffer', target.id, index, newBuffer, encoding);
    }

    return {
        addCostume: (...args) => addCostume('addCostume', ...args),
        addBackdrop: (...args) => addCostume('addBackdrop', ...args),
        addCostumeFromLibrary: (md5ext, descriptor) => addCostume('addCostumeFromLibrary', md5ext, descriptor),
        addSound,
        renameCostume: (index, name, id) => editAsset('renameCostume', id, index, name),
        deleteCostume: (index, id) => editAsset('deleteCostume', id, index),
        duplicateCostume: (index, id) => duplicateAsset('costume', index, id),
        renameSound: (index, name, id) => editAsset('renameSound', id, index, name),
        deleteSound: (index, id) => editAsset('deleteSound', id, index),
        duplicateSound: (index, id) => duplicateAsset('sound', index, id),
        updateSvg: (index, svg, x, y, id) => vm._updateSvg(editableCostume(getTarget(vm, id), index), svg, x, y),
        updateBitmap: (...args) => updateBitmap(vm, ...args),
        updateSoundBuffer,
    };
}
