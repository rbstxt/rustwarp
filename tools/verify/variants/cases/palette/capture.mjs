import { diffBounds } from '../../../region_diff.mjs';

export async function preparePalettePage(page, isReference) {
    await page.evaluate(reference => {
        let vm = window.vm;
        // The pinned development build exposes the VM through React.
        if (!vm && reference) {
            const root = document.querySelector('[class*="gui_page-wrapper_"]');
            const key = Object.keys(root).find(k => k.startsWith('__reactInternalInstance$'));
            for (let fiber = root[key]; fiber && !vm; fiber = fiber.return) {
                vm = fiber.memoizedProps?.store?.getState?.().scratchGui?.vm;
            }
        }
        const getBlocksXML = vm.runtime.getBlocksXML.bind(vm.runtime);
        // scratch3_translate chooses a random target language at extension load.
        // Use the same value in both palettes so unrelated runs are comparable.
        vm.runtime.getBlocksXML = target => getBlocksXML(target).map(category =>
            category.id === 'translate' ? {
                ...category,
                xml: category.xml.replace(
                    /(<shadow type="translate_menu_languages"><field name="languages">)[^<]*/,
                    '$1en'
                ),
            } : category
        );
        if (reference) {
            // blocks_common/colour.js also randomizes fields with no XML value.
            const fromJson = ScratchBlocks.FieldColourSlider.fromJson;
            ScratchBlocks.FieldColourSlider.fromJson = options => fromJson({...options, colour: '#800000'});
        }
    }, isReference);
}

async function referencePalette(page, category, scroll, waitForFrames) {
    await page.waitForFunction(id => ScratchBlocks.getMainWorkspace()?.getFlyout()
        ?.categoryScrollPositions.some(item => item.categoryId === id), category);
    if (scroll !== null) {
        await page.evaluate(scrollTop => {
            const flyout = ScratchBlocks.getMainWorkspace().getFlyout();
            const {contentHeight} = flyout.getWorkspace().getMetrics();
            flyout.scrollTarget = null;
            // Move the flyout camera as setMetrics_ normally does. The last
            // block needs its full crop even at the end of scrollbar travel.
            // scratch-blocks/core/flyout_vertical.js:285-308
            flyout.setMetrics_({y: Math.max(0, scrollTop) / contentHeight});
        }, scroll);
        await waitForFrames(page, 3);
    }
    return page.evaluate(id => {
        const Blockly = ScratchBlocks;
        const flyout = Blockly.getMainWorkspace().getFlyout();
        const ws = flyout.getWorkspace();
        const categories = flyout.categoryScrollPositions;
        const i = categories.findIndex(item => item.categoryId === id);
        const start = categories[i].position;
        const end = categories[i + 1]?.position ?? Infinity;
        const {x, y, width, height} = flyout.svgBackground_.getBoundingClientRect();
        const transform = ws.getCanvas().getScreenCTM();
        const worldRect = block => {
            const {topLeft, bottomRight} = block.getBoundingRectangle();
            return [
                transform.e + topLeft.x * ws.scale,
                transform.f + (topLeft.y - (block.startHat_ ? Blockly.BlockSvg.START_HAT_HEIGHT : 0)) * ws.scale,
                (bottomRight.x - topLeft.x) * ws.scale,
                (bottomRight.y - topLeft.y) * ws.scale,
            ];
        };

        const fieldClasses = [
            ['field_variable', 'FieldVariable'],
            ['field_numberdropdown', 'FieldNumberDropdown'],
            ['field_dropdown', 'FieldDropdown'],
            ['field_angle', 'FieldAngle'],
            ['field_note', 'FieldNote'],
            ['field_number', 'FieldNumber'],
            ['field_input', 'FieldTextInput'],
            ['field_colour_slider', 'FieldColourSlider'],
            ['field_matrix', 'FieldMatrix'],
        ];
        const part = block => {
            const fields = block.inputList.flatMap(input => input.fieldRow);
            const shape = block.outputConnection
                ? ['Unknown', 'Boolean', 'Round', 'Square'][block.getOutputShape()]
                : block.startHat_ ? 'Hat' : block.nextConnection ? 'Stack' : 'Cap';
            return {
                opcode: block.type,
                shape,
                shadow: block.isShadow(),
                labels: fields.map(f => f.textElement_?.textContent).filter(Boolean),
                arrows: fields.filter(f => f.arrow_).length,
                fields: fields.flatMap(field => {
                    const kind = fieldClasses.find(([, cls]) => Blockly[cls] && field instanceof Blockly[cls])?.[0];
                    return field.name && kind ? [[field.name, kind]] : [];
                }),
                fill: block.svgPath_.getAttribute('fill')?.toLowerCase(),
                stroke: block.svgPath_.getAttribute('stroke')?.toLowerCase(),
            };
        };
        const blocks = ws.getTopBlocks(true).filter(block => {
            const {y} = block.getRelativeToSurfaceXY();
            return start <= y && y < end;
        }).map(block => {
            const box = block.getSvgRoot().getBoundingClientRect();
            return {
                opcode: block.type,
                rect: box.width && box.height ? [box.x, box.y, box.width, box.height] : worldRect(block),
                parts: block.getDescendants().map(part),
            };
        });
        return {clip: [x, y, width, height], scroll: -ws.scrollY, blocks};
    }, category);
}

async function rustPalette(page, category, scroll, waitForFrames) {
    await page.evaluate(request => {
        window.__rwPaletteProbe.result = null;
        window.__rwPaletteProbe.request = JSON.stringify(request);
    }, {category, scroll});
    // A static egui editor wakes up on pointer input.
    await page.mouse.move(1277, 716);
    await page.mouse.move(1278, 716);
    await page.waitForFunction(() => window.__rwPaletteProbe.result);
    await waitForFrames(page, 4);
    return page.evaluate(() => JSON.parse(window.__rwPaletteProbe.result));
}

function indexBlocks(blocks) {
    const counts = new Map();
    return blocks.map(block => {
        const count = (counts.get(block.opcode) ?? 0) + 1;
        counts.set(block.opcode, count);
        return {...block, key: `${block.opcode}#${count}`};
    });
}

function crop(png, block, clip) {
    const [x, y, w, h] = block;
    const left = Math.max(0, Math.round(clip[0]), Math.floor(x) - 1);
    const top = Math.max(0, Math.round(clip[1]), Math.floor(y) - 1);
    const right = Math.min(png.width, Math.round(clip[0] + clip[2]), Math.ceil(x + w) + 1);
    const bottom = Math.min(png.height, Math.round(clip[1] + clip[3]), Math.ceil(y + h) + 1);
    const width = right - left;
    const height = bottom - top;
    const data = Buffer.alloc(width * height * 4);
    for (let i = 0; i < height; i++) {
        const start = ((top + i) * png.width + left) * 4;
        png.data.copy(data, i * width * 4, start, start + width * 4);
    }
    const bg = (top * png.width + Math.ceil(clip[0] + 2)) * 4;
    return {width, height, data, background: png.data.subarray(bg, bg + 4)};
}

async function captureSide(page, category, readPalette, helpers) {
    const seen = new Map();
    let view = await readPalette(page, category, null, helpers.waitForFrames);
    for (;;) {
        const blocks = indexBlocks(view.blocks);
        const remaining = blocks.filter(block => !seen.has(block.key));
        if (!remaining.length) return seen;
        const [, y, , h] = view.clip;
        const visible = remaining.filter(({rect}) =>
            rect[1] >= y + 1 && rect[1] + rect[3] <= y + h - 2
        );
        if (visible.length) {
            const png = await helpers.capturePng(page, null);
            for (const block of visible) {
                seen.set(block.key, {...block, image: crop(png, block.rect, view.clip)});
            }
        }
        const next = remaining.find(block => !seen.has(block.key));
        if (!next) return seen;
        const scroll = view.scroll + next.rect[1] - y - 8;
        const previous = view.scroll;
        view = await readPalette(page, category, scroll, helpers.waitForFrames);
        if (!visible.length && Math.abs(view.scroll - previous) < 1) {
            throw new Error(
                `Could not bring ${category}/${next.key} into the ${readPalette.name} viewport ` +
                `(block ${next.rect.join(', ')}, clip ${view.clip.join(', ')}, scroll ${view.scroll})`
            );
        }
    }
}

function compareParts(ref, rw) {
    if (!ref || !rw) return ['block missing'];
    const reference = indexBlocks(ref.parts);
    const rust = new Map(indexBlocks(rw.parts).map(part => [part.key, part]));
    const mismatches = [];
    for (const block of reference) {
        const other = rust.get(block.key);
        if (!other) {
            mismatches.push(`${block.key}: block or shadow missing`);
            continue;
        }
        rust.delete(block.key);
        const normalize = labels => labels.map(label => label.replace(/\s/g, ' ')).join(' ').trim();
        for (const field of ['shape', 'shadow', 'fill', 'stroke', 'arrows']) {
            if (block[field] !== other[field]) {
                mismatches.push(`${block.key}: ${field} ${block[field]} vs ${other[field]}`);
            }
        }
        if (normalize(block.labels) !== normalize(other.labels)) {
            mismatches.push(`${block.key}: labels "${normalize(block.labels)}" vs "${normalize(other.labels)}"`);
        }
        const kinds = new Map(other.fields);
        for (const [name, kind] of block.fields) {
            if (kinds.get(name) !== kind) {
                mismatches.push(`${block.key}: ${name} kind ${kind} vs ${kinds.get(name) ?? 'missing'}`);
            }
            kinds.delete(name);
        }
        for (const [name, kind] of kinds) mismatches.push(`${block.key}: extra field ${name} (${kind})`);
    }
    for (const part of rust.values()) mismatches.push(`${part.key}: extra block or shadow`);
    return mismatches;
}

function tile(png, image, y, width, height, background) {
    const offset = y * png.width * 4;
    for (let row = 0; row < height; row++) {
        const start = offset + row * png.width * 4;
        png.data.fill(background, start, start + width * 4);
        if (image && row < image.height) {
            const from = row * image.width * 4;
            image.data.copy(png.data, start, from, from + image.width * 4);
        }
    }
}

export async function capturePalette(refPage, rwPage, category, helpers) {
    const [reference, rust] = await Promise.allSettled([
        captureSide(refPage, category, referencePalette, helpers),
        captureSide(rwPage, category, rustPalette, helpers),
    ]).then(async results => {
        await rwPage.evaluate(() => { window.__rwPaletteProbe.request = null; });
        return results.map(result => {
            if (result.status === 'rejected') throw result.reason;
            return result.value;
        });
    });
    const keys = [...new Set([...reference.keys(), ...rust.keys()])];
    if (!keys.length) throw new Error(`No rendered blocks in the ${category} palette`);

    const tiles = keys.map(key => {
        const ref = reference.get(key);
        const rw = rust.get(key);
        return {
            key, ref, rw,
            width: Math.max(ref?.image.width ?? 0, rw?.image.width ?? 0),
            height: Math.max(ref?.image.height ?? 0, rw?.image.height ?? 0),
        };
    });
    const width = Math.max(...tiles.map(block => block.width));
    const height = tiles.reduce((total, block) => total + block.height, 0);
    const refPng = new helpers.PNG({width, height});
    const rwPng = new helpers.PNG({width, height});
    const errors = [];
    let y = 0;
    const paletteBlocks = tiles.map(({key, ref, rw, width, height}) => {
        const background = ref?.image.background ?? rw.image.background;
        tile(refPng, ref?.image, y, width, height, background);
        tile(rwPng, rw?.image, y, width, height, rw?.image.background ?? background);
        const bounds = [0, y, width, y + height];
        const {gt16Pct, gt16Px, totalPx} = diffBounds(refPng, rwPng, bounds);
        y += height;
        const mismatches = compareParts(ref, rw);
        for (const part of ref?.parts ?? []) {
            if (!part.shadow || !part.opcode.includes('_menu_')) continue;
            const other = rw?.parts.find(candidate => candidate.opcode === part.opcode);
            if (!other || part.shape !== other.shape || part.arrows !== other.arrows ||
                !other.fields.some(([, kind]) => kind === 'field_dropdown')) {
                errors.push(`${key}/${part.opcode}: extension menu shadow has the wrong shape or field`);
            }
        }
        return {key, gt16Pct, gt16Px, totalPx, mismatches};
    });
    return {refPng, rwPng, paletteBlocks, errors};
}
