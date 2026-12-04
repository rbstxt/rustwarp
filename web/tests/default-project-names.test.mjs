import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {localizeDefaultProject} from '../default-project/names.js';

const template = JSON.parse(await readFile(new URL('../default-project/project.json', import.meta.url)));

function names(project) {
    const [stage, sprite] = project.targets;
    return [stage.name, stage.costumes[0].name, sprite.name, sprite.costumes[0].name,
        Object.values(stage.variables)[0][0]];
}

test('default-project names use the localized messages without changing the template', () => {
    // scratch-gui lib/default-project/project-data.js:28-33,42,54,64, lib/shared-messages.js:4-18.
    const english = ['Stage', 'backdrop1', 'Sprite1', 'costume1', 'my variable'];
    assert.deepEqual(names(localizeDefaultProject(template)), english);

    // scratch-gui package-lock.json:2255-2257 pins @turbowarp/scratch-l10n.
    // locales/editor-msgs.js:29969,30037-30039.
    const japanese = {
        'gui.defaultProject.variable': '変数',
        'gui.sharedMessages.backdrop': '背景{index}',
        'gui.sharedMessages.costume': 'コスチューム{index}',
        'gui.sharedMessages.sprite': 'スプライト{index}',
    };
    globalThis.rustwarpTranslate = {gui: (key, fallback) => japanese[key] ?? fallback};
    try {
        assert.deepEqual(names(localizeDefaultProject(template)),
            ['Stage', '背景1', 'スプライト1', 'コスチューム1', '変数']);
        assert.deepEqual(names(template), english);
    } finally {
        delete globalThis.rustwarpTranslate;
    }
});
