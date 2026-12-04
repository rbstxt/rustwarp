import {execFileSync} from 'node:child_process';
import {readFile, stat} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {withStaticSite} from './static-site.mjs';
import {out} from './common.mjs';

export const commit = '28132778f766e97d1cc7553bc5e4f269c6737bb8';
export const packageVersion = '3.2.37';

// The pinned manifests enable these addons on a fresh profile.
const enabledByDefault = [
    'bitmap-copy', 'block-cherry-picking', 'block-switching', 'block-duplicate', 'color-picker',
    'drag-drop', 'editor-searchable-dropdowns', 'editor-comment-previews', 'editor-devtools',
    'find-bar', 'folders', 'jump-to-def', 'middle-click-popup', 'move-to-top-bottom', 'pause',
    'mute-project', 'paint-skew', 'onion-skinning', 'pick-colors-from-stage', 'rename-broadcasts',
    'reorder-custom-inputs'
];
export const disabledAddons = Object.fromEntries(enabledByDefault.map(id => [id, {enabled: false}]));

export async function withReference(callback) {
    const override = process.env.REFERENCE_URL;
    if (override) {
        if (new URL(override).origin !== 'https://turbowarp.org') {
            throw new Error('Use REFERENCE_BUILD for a local build or REFERENCE_URL for the hosted TurboWarp editor.');
        }
        const version = process.env.REFERENCE_VERSION;
        if (!version) throw new Error('Set REFERENCE_VERSION to the observed hosted TurboWarp version.');
        return callback(override, {source: 'hosted', version});
    }
    const provenance = {source: 'local', commit, packageVersion};

    const checkout = resolve(process.env.REFERENCE_BUILD ?? join(out, 'scratch-gui'));
    const marker = await readFile(join(checkout, '.pixel-reference-commit'), 'utf8').catch(() => '');
    // A prepared Git checkout is also usable, provided it points at the pin.
    const actualCommit = marker.trim() || (() => {
        try {
            return execFileSync('git', ['rev-parse', 'HEAD'], {cwd: checkout, stdio: ['ignore', 'pipe', 'ignore']})
                .toString().trim();
        } catch {
            return '';
        }
    })();
    if (actualCommit !== commit) throw new Error('Prepare the pinned reference build as described in docs/pixel-parity.md.');
    const build = join(checkout, 'build');
    await stat(join(build, 'editor.html'));

    await withStaticSite(build, url => callback(new URL('editor.html', url).href, provenance));
}
