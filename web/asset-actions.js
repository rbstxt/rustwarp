// Upload, drag-drop, and surprise actions follow TurboWarp scratch-gui's sprite, costume and sound tabs (GPL-3.0).
import {fixForVanilla, sanitizeSvg} from '@turbowarp/scratch-svg-renderer';
import {library_catalog_json} from './pkg/rw_app.js';
import {getAsset, getTarget} from './assets.js';
import {download, withExtension} from './download.js';
import {getEditorAudioContext} from './editor-audio.js';
import {guardSpriteArchive} from './fast-sb3.js';
import {guiText, guiTextArgs} from './i18n.js';
import {guardSvgUpload} from './project-guard.js';

const MP3_TYPES = new Set(['audio/mp3', 'audio/mpeg']);
const WAV_TYPES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/x-pn-wav']);

const random = list => list[Math.floor(Math.random() * list.length)];
const libraryItems = new Map();

function library(kind) {
    if (!libraryItems.has(kind)) {
        libraryItems.set(kind, JSON.parse(library_catalog_json(kind)));
    }
    return libraryItems.get(kind);
}
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2" viewBox="0 0 2 2"></svg>';

const IMAGE_EXTENSIONS = new Set(['svg', 'png', 'bmp', 'jpg', 'jpeg', 'jfif', 'webp', 'gif']);

function hasSpriteMagic(bytes) {
    if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4B) return true; // ZIP (.sprite2/.sprite3)
    if (bytes.length >= 8 &&
        bytes[0] === 0x53 && bytes[1] === 0x63 && bytes[2] === 0x72 && bytes[3] === 0x61 &&
        bytes[4] === 0x74 && bytes[5] === 0x63 && bytes[6] === 0x68 && bytes[7] === 0x56) {
        return true; // ScratchV (.sprite)
    }
    let i = 0;
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) i = 3;
    while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0A || bytes[i] === 0x0D)) i++;
    return i < bytes.length && bytes[i] === 0x7B; // '{' JSON sprite
}

function isKnownImageFile(file, format) {
    return (file.type || '').toLowerCase().startsWith('image/') || IMAGE_EXTENSIONS.has(format);
}

let cachedPopWav = null;
function defaultPopWavBytes() {
    if (cachedPopWav) return cachedPopWav;
    const sampleRate = 44100;
    const numSamples = 1032;
    const dataSize = numSamples * 2;
    const buf = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);
    for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        const env = Math.exp(-t * 160);
        const freq = 520 + 360 * Math.exp(-t * 120);
        const sample = Math.sin(2 * Math.PI * freq * t) * env * 0.6;
        view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
    }
    cachedPopWav = new Uint8Array(buf);
    return cachedPopWav;
}

function splitFilename(filename) {
    const firstDot = filename.indexOf('.');
    const lastDot = filename.lastIndexOf('.');
    const name = firstDot > 0 ? filename.slice(0, firstDot) : filename;
    const format = lastDot > 0 ? filename.slice(lastDot + 1).toLowerCase() : '';
    return {name, format};
}

async function canvasToPngBytes(canvas) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Unable to encode uploaded image');
    return new Uint8Array(await blob.arrayBuffer());
}

async function decodeGifFrames(file) {
    const arrayBuffer = await file.arrayBuffer();
    if (typeof ImageDecoder !== 'undefined') {
        let decoder = null;
        try {
            const supported = await ImageDecoder.isTypeSupported('image/gif');
            if (supported) {
                decoder = new ImageDecoder({data: arrayBuffer, type: 'image/gif'});
                await decoder.tracks.ready;
                const count = Math.max(1, decoder.tracks.selectedTrack?.frameCount || 1);
                const frames = [];
                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d');
                for (let i = 0; i < count; i++) {
                    const {image} = await decoder.decode({frameIndex: i});
                    try {
                        const width = image.displayWidth || image.codedWidth;
                        const height = image.displayHeight || image.codedHeight;
                        if (canvas.width !== width || canvas.height !== height) {
                            canvas.width = width;
                            canvas.height = height;
                        }
                        ctx.clearRect(0, 0, width, height);
                        ctx.drawImage(image, 0, 0, width, height);
                        frames.push({
                            bytes: await canvasToPngBytes(canvas),
                            width,
                            height,
                        });
                    } finally {
                        image.close();
                    }
                }
                if (frames.length > 0) return frames;
            }
        } catch {
            // Fall through to single-frame bitmap decode.
        } finally {
            decoder?.close?.();
        }
    }
    const bitmap = await createImageBitmap(new Blob([arrayBuffer], {type: 'image/gif'}));
    const canvas = document.createElement('canvas');
    try {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        return [{bytes: await canvasToPngBytes(canvas), width: canvas.width, height: canvas.height}];
    } finally {
        bitmap.close();
    }
}

// Exact port of better-img-uploads/userscript.js:112-238 HD SVG wrapping against 480x360.
async function wrapHdSvg(file, fitting = 'fit') {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    let naturalW;
    let naturalH;
    let dataUrl;
    try {
        naturalW = bitmap.width;
        naturalH = bitmap.height;
        canvas.width = naturalW;
        canvas.height = naturalH;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        dataUrl = canvas.toDataURL('image/png');
    } finally {
        bitmap.close();
    }

    // userscript.js:171-218 (`getResizedWidthHeight`) is a 480×360 stage fitted in *integers*:
    //   ratio = w / h; ratio ≥ 4/3 → 480 × floor(480 / ratio)
    //                  else      → floor(360 × ratio) × 360
    // Both dimensions ≤ the stage return the original size untouched.
    const STAGE_WIDTH = 480;
    const STAGE_HEIGHT = 360;
    const STAGE_RATIO = STAGE_WIDTH / STAGE_HEIGHT;
    let dim = {width: naturalW, height: naturalH};
    if (fitting === 'fit') {
        if (naturalW <= STAGE_WIDTH && naturalH <= STAGE_HEIGHT) {
            dim = {width: naturalW, height: naturalH};
        } else {
            const imageRatio = naturalW / naturalH;
            if (imageRatio >= STAGE_RATIO) {
                dim = {width: STAGE_WIDTH, height: Math.floor(STAGE_WIDTH / imageRatio)};
            } else {
                dim = {width: Math.floor(STAGE_HEIGHT * imageRatio), height: STAGE_HEIGHT};
            }
        }
    } else if (fitting === 'fill') {
        // userscript.js:139-154: fit to width, then to height, then to width again.
        let h = (naturalH / naturalW) * STAGE_WIDTH;
        let w = STAGE_WIDTH;
        if (h < STAGE_HEIGHT) {
            w = (w / h) * STAGE_HEIGHT;
            h = STAGE_HEIGHT;
        }
        if (w < STAGE_WIDTH) {
            h = (h / w) * STAGE_WIDTH;
            w = STAGE_WIDTH;
        }
        dim = {width: w, height: h};
    }
    const width = dim.width;
    const height = dim.height;
    // userscript.js:203-259: an SVG sized to the fitted dimensions whose single <image> keeps the
    // *original* pixel dimensions and is scaled by (dim / original).
    const svg = `<svg version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewbox="0,0,${width},${height}" width="${width}" height="${height}">
        <g>
          <g
              data-paper-data='{"isPaintingLayer":true}'
              fill="none"
              fill-rule="nonzero"
              stroke="none"
              stroke-width="0.5"
              stroke-linecap="butt"
              stroke-linejoin="miter"
              stroke-miterlimit="10"
              stroke-dasharray=""
              stroke-dashoffset="0"
              style="mix-blend-mode: normal;"
          >
            <image
                width="${naturalW}"
                height="${naturalH}"
                transform="scale(${width / naturalW},${height / naturalH})"
                xlink:href="${dataUrl}"
            />
          </g>
        </g>
      </svg>`;
    return {
        bytes: new TextEncoder().encode(svg),
        dataFormat: 'svg',
        bitmapResolution: 1,
        rotationCenterX: width / 2,
        rotationCenterY: height / 2,
    };
}

export function assetActions(vm, assets, enqueue, rememberDeletion) {
    const blank = name => ({name, dataFormat: 'svg', rotationCenterX: 1, rotationCenterY: 1,
        bitmapResolution: 1, bytes: new TextEncoder().encode(SVG)});
    const addImage = (kind, md5ext, descriptor, target) =>
        assets[kind === 'Backdrop' ? 'addBackdrop' : 'addCostume'](md5ext, descriptor, target);

    async function addSprite(source) {
        const sprite = {...source, x: Math.round(Math.random() * 100 - 50), y: Math.round(Math.random() * 100 - 50)};
        await vm.addSprite(JSON.stringify(sprite));
    }

    async function paintSprite() {
        const storage = vm.runtime.storage;
        // `containers/target-pane.jsx:122-127` names the blank sprite, its costume and its
        // pop sound through `lib/shared-messages.js` (`gui.sharedMessages.{sprite,costume,pop}`).
        const descriptor = blank(guiTextArgs('gui.sharedMessages.costume', 'costume{index}', {index: 1}));
        const asset = storage.createAsset(storage.AssetType.ImageVector, 'svg', descriptor.bytes, null, true);
        storage.cache(storage.AssetType.ImageVector, 'svg', asset.data, asset.assetId);
        const popBytes = defaultPopWavBytes();
        const soundAsset = storage.createAsset(storage.AssetType.Sound, 'wav', popBytes, null, true);
        storage.cache(storage.AssetType.Sound, 'wav', soundAsset.data, soundAsset.assetId);
        const spriteName = guiTextArgs('gui.sharedMessages.sprite', 'Sprite{index}', {index: 1});
        const popName = guiText('gui.sharedMessages.pop', 'pop');
        await addSprite({name: spriteName, isStage: false, visible: true, size: 100, direction: 90, draggable: false,
            rotationStyle: 'all around', currentCostume: 0, variables: {}, lists: {}, broadcasts: {}, blocks: {},
            comments: {}, sounds: [{name: popName, assetId: soundAsset.assetId, md5ext: `${soundAsset.assetId}.wav`,
                dataFormat: 'wav', rate: 44100, sampleCount: 1032}],
            costumes: [{name: descriptor.name, assetId: asset.assetId,
                md5ext: `${asset.assetId}.svg`, dataFormat: 'svg', bitmapResolution: 1,
                rotationCenterX: 1, rotationCenterY: 1}]});
    }

    async function importImageAsCostumes(file, name, format, options = {}) {
        const isSvg = format === 'svg' || file.type === 'image/svg+xml';
        if (isSvg) {
            // scratch-gui lib/file-uploader.js processes SVGs before any VM asset is created.
            let bytes = new Uint8Array(await file.arrayBuffer());
            // The same byte/element/nesting ceilings `.sb3` loading applies (bug #51), before the
            // fixup and sanitiser allocate anything for a hostile SVG.
            guardSvgUpload(bytes, undefined, name);
            try {
                bytes = fixForVanilla(bytes);
            } catch (error) {
                console.warn('SVG compatibility fixup failed', error);
            }
            bytes = sanitizeSvg.sanitizeByteStream(bytes);
            // The fixup can only shrink or keep the markup, but re-check so the VM sees the
            // guarded bytes.
            guardSvgUpload(bytes, undefined, name);
            return [{name, dataFormat: 'svg', bitmapResolution: 1, bytes}];
        }
        const isGif = format === 'gif' || file.type === 'image/gif';
        if (isGif) {
            const frames = await decodeGifFrames(file);
            return frames.map((frame, i) => ({
                name: i === 0 ? name : `${name}${i + 1}`,
                dataFormat: 'png',
                bitmapResolution: 1,
                rotationCenterX: frame.width / 2,
                rotationCenterY: frame.height / 2,
                bytes: frame.bytes,
            }));
        }
        if (options.hd && (/^(png|jpe?g|bmp)$/i.test(format) || /^image\/(png|jpeg|bmp)$/i.test(file.type))) {
            const wrapped = await wrapHdSvg(file, options.hdFitting || 'fit');
            return [{name, ...wrapped}];
        }
        const bitmap = await createImageBitmap(file);
        const canvas = document.createElement('canvas');
        try {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            canvas.getContext('2d').drawImage(bitmap, 0, 0);
            const bytes = await canvasToPngBytes(canvas);
            return [{
                name,
                dataFormat: 'png',
                bitmapResolution: 1,
                rotationCenterX: canvas.width / 2,
                rotationCenterY: canvas.height / 2,
                bytes,
            }];
        } finally {
            bitmap.close();
        }
    }

    async function importSoundFile(file, name, format, target) {
        const buffer = await file.arrayBuffer();
        const mime = (file.type || '').toLowerCase();
        const genericMime = !mime || mime === 'application/octet-stream';
        let rawFormat = null;
        if (MP3_TYPES.has(mime) || (genericMime && format === 'mp3')) {
            rawFormat = 'mp3';
        } else if (WAV_TYPES.has(mime) || (genericMime && format === 'wav')) {
            rawFormat = 'wav';
        }
        if (rawFormat) {
            await assets.addSound({name, dataFormat: rawFormat, bytes: new Uint8Array(buffer)}, target);
            return;
        }
        const audio = getEditorAudioContext();
        if (!audio) throw new Error('AudioContext is not supported');
        const decoded = await audio.decodeAudioData(buffer.slice(0));
        const channels = Array.from({length: decoded.numberOfChannels}, (_, channel) =>
            decoded.getChannelData(channel));
        await assets.addSound({name, sampleRate: decoded.sampleRate, channels}, target);
    }

    function picker(kind, accept, handler) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.multiple = true;
        input.addEventListener('change', () => {
            const target = vm.editingTarget?.id;
            const files = Array.from(input.files);
            enqueue(async () => {
                for (const file of files) {
                    const {name, format} = splitFilename(file.name);
                    await handler(file, name, format, target);
                }
            }, `Upload ${kind.toLowerCase()}`);
        });
        input.click();
    }

    async function loadImage(kind, file, name, format, target, options = {}) {
        const list = await importImageAsCostumes(file, name, format, options);
        for (const desc of list) {
            await addImage(kind, `${desc.name}.${desc.dataFormat}`, desc, target);
        }
    }

    async function importSpriteFile(file, name, format, options = {}) {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const isSprite = /^sprite[23]?$/.test(format) ||
            /scratch.*sprite/i.test(file.type || '') ||
            hasSpriteMagic(bytes) ||
            !isKnownImageFile(file, format);
        if (isSprite) {
            // `vm.addSprite` applies none of the malicious-project ceilings (bug #50); validate
            // the archive (sprite.json, duplicate entries, SVG complexity) before handing it over.
            // Sprite upload is an editor action, so the block-graph walk always runs.
            await guardSpriteArchive(buffer);
            await vm.addSprite(buffer);
            return;
        }
        const storage = vm.runtime.storage;
        const descriptors = await importImageAsCostumes(file, name, format, options);
        const builtCostumes = descriptors.map(desc => {
            const assetType = desc.dataFormat === 'svg'
                ? storage.AssetType.ImageVector
                : storage.AssetType.ImageBitmap;
            const asset = storage.createAsset(assetType, desc.dataFormat, desc.bytes, null, true);
            storage.cache(assetType, desc.dataFormat, asset.data, asset.assetId);
            return {
                name: desc.name,
                assetId: asset.assetId,
                md5ext: `${asset.assetId}.${desc.dataFormat}`,
                dataFormat: desc.dataFormat,
                bitmapResolution: desc.bitmapResolution ?? 1,
                rotationCenterX: desc.rotationCenterX,
                rotationCenterY: desc.rotationCenterY,
            };
        });
        await addSprite({
            name: name || 'Sprite',
            isStage: false,
            visible: true,
            size: 100,
            direction: 90,
            draggable: false,
            rotationStyle: 'all around',
            currentCostume: 0,
            blocks: {},
            variables: {},
            lists: {},
            broadcasts: {},
            comments: {},
            sounds: [],
            costumes: builtCostumes,
        });
    }

    function dropFiles(zone, files, options = {}, loadProjectFile) {
        const list = Array.from(files || []);
        if (list.length === 0) return;
        if (zone === 'project') {
            const file = list[0];
            if (file && loadProjectFile) {
                return loadProjectFile(file);
            }
            return;
        }
        const editingId = vm.editingTarget?.id;
        return enqueue(async () => {
            for (const file of list) {
                const {name, format} = splitFilename(file.name);
                if (zone === 'sprite') {
                    await importSpriteFile(file, name, format, options);
                } else if (zone === 'stage') {
                    const stageId = vm.runtime.getTargetForStage()?.id;
                    await loadImage('Backdrop', file, name, format, stageId, options);
                } else if (zone === 'costume') {
                    const isStage = vm.editingTarget?.isStage;
                    await loadImage(isStage ? 'Backdrop' : 'Costume', file, name, format, editingId, options);
                } else if (zone === 'sound') {
                    await importSoundFile(file, name, format, editingId);
                }
            }
        }, `Drop ${zone}`);
    }

    function exportAsset(kind, index, id) {
        const target = getTarget(vm, id);
        const item = getAsset(target, kind, index);
        if (kind === 'costume') {
            return download(new Blob([vm.getExportedCostume(item)]), withExtension(item.name, `.${item.dataFormat}`));
        }
        download(new Blob([item.asset.data]), withExtension(item.name, `.${item.dataFormat}`));
    }

    return {
        dropFiles,
        exportSprite: async id => download(await vm.exportSprite(id), withExtension(getTarget(vm, id).getName(), '.sprite3')),
        exportCostume: (index, id) => exportAsset('costume', index, id),
        exportSound: (index, id) => exportAsset('sound', index, id),
        deleteSprite: id => rememberDeletion(vm.deleteSprite(id), 'sprite'),
        deleteCostume: (...args) => rememberDeletion(assets.deleteCostume(...args), 'costume'),
        deleteSound: (...args) => rememberDeletion(assets.deleteSound(...args), 'sound'),
        uploadSprite: () => picker(
            'Sprite',
            '.svg,.png,.bmp,.jpg,.jpeg,.jfif,.webp,.gif,.sprite,.sprite2,.sprite3',
            (file, name, format) => importSpriteFile(file, name, format),
        ),
        uploadHdSprite: fitting => picker(
            'Sprite',
            'image/*',
            (file, name, format) => importSpriteFile(file, name, format, {hd: true, hdFitting: fitting || 'fit'}),
        ),
        uploadCostume: () => picker('Costume', 'image/*', (...args) => loadImage('Costume', ...args)),
        uploadHdCostume: fitting => picker(
            'Costume',
            'image/*',
            (...args) => loadImage('Costume', ...args, {hd: true, hdFitting: fitting || 'fit'}),
        ),
        uploadBackdrop: () => picker('Backdrop', 'image/*', async (...args) => {
            const stage = vm.runtime.getTargetForStage();
            if (stage) vm.setEditingTarget(stage.id);
            return loadImage('Backdrop', ...args);
        }),
        uploadHdBackdrop: fitting => picker('Backdrop', 'image/*', async (...args) => {
            const stage = vm.runtime.getTargetForStage();
            if (stage) vm.setEditingTarget(stage.id);
            return loadImage('Backdrop', ...args, {hd: true, hdFitting: fitting || 'fit'});
        }),
        uploadSound: () => picker('Sound', '.wav, .mp3, .ogg, .flac, .aac, .m4a', importSoundFile),
        surpriseSprite: () => {
            const sprites = library('sprites');
            const filtered = sprites.filter(s => !s.tags?.includes('letters') && !s.tags?.includes('numbers'));
            return addSprite(random(filtered.length ? filtered : sprites));
        },
        surpriseCostume: () => {
            const item = random(library('costumes'));
            return addImage('Costume', item.md5ext, item);
        },
        surpriseBackdrop: () => {
            const item = random(library('backdrops'));
            return addImage('Backdrop', item.md5ext, item);
        },
        surpriseSound: () => {
            const item = random(library('sounds'));
            return assets.addSound({...item, md5: item.md5ext, dataFormat: item.dataFormat ?? item.format});
        },
        paintNewSprite: paintSprite,
        // `containers/costume-tab.jsx:166-170`: a blank costume/backdrop is named with
        // `sharedMessages.costume` / `sharedMessages.backdrop`, index 1.
        paintNewCostume: () => addImage('Costume', 'blank.svg', blank(
            guiTextArgs('gui.sharedMessages.costume', 'costume{index}', {index: 1}))),
        paintNewBackdrop: () => {
            const stage = vm.runtime.getTargetForStage();
            if (stage) vm.setEditingTarget(stage.id);
            return addImage('Backdrop', 'blank.svg', blank(
                guiTextArgs('gui.sharedMessages.backdrop', 'backdrop{index}', {index: 1})));
        },
    };
}
