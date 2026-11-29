import { readFileSync, writeFileSync } from 'node:fs';

const fixture = name => JSON.parse(readFileSync(
    new URL(`../custom-blocks/${name}.project.json`, import.meta.url), 'utf8'
));
const block = opcode => ({
    opcode, next: null, parent: null, inputs: {}, fields: {},
    shadow: false, topLevel: true, x: 60, y: 60,
});

// Keep a block from each extension in the SB3. Scratch VM discovers the
// required extensions by scanning block opcodes (serialization/sb3.js).
const categories = [
    ['motion', 'Motion'],
    ['looks', 'Looks'],
    ['looks-stage', 'Looks on Stage', 'Stage', 'looks'],
    ['sound', 'Sound'],
    ['events', 'Events'],
    ['events-stage', 'Events on Stage', 'Stage', 'events'],
    ['control', 'Control'],
    ['sensing', 'Sensing'],
    ['operators', 'Operators'],
    ['variables', 'Variables and lists'],
    ['my-blocks', 'My Blocks and custom reporters', 'Sprite1', 'myBlocks'],
    ['pen', 'Pen', 'Sprite1', 'pen', 'pen_clear'],
    ['music', 'Music', 'Sprite1', 'music', 'music_getTempo'],
    ['video-sensing', 'Video Sensing', 'Sprite1', 'videoSensing', 'videoSensing_setVideoTransparency'],
    ['text-to-speech', 'Text to Speech', 'Sprite1', 'text2speech', 'text2speech_setVoice'],
    ['translate', 'Translate', 'Sprite1', 'translate', 'translate_getViewerLanguage'],
    ['makey-makey', 'Makey Makey', 'Sprite1', 'makeymakey', 'makeymakey_whenMakeyKeyPressed'],
    ['microbit', 'micro:bit', 'Sprite1', 'microbit', 'microbit_displayClear'],
    ['ev3', 'LEGO MINDSTORMS EV3', 'Sprite1', 'ev3', 'ev3_getDistance'],
    ['boost', 'LEGO BOOST', 'Sprite1', 'boost', 'boost_getMotorPosition'],
    ['wedo2', 'LEGO WeDo 2.0', 'Sprite1', 'wedo2', 'wedo2_getDistance'],
    ['gdxfor', 'Vernier Go Direct Force and Acceleration', 'Sprite1', 'gdxfor', 'gdxfor_getForce'],
    ['tw', 'TurboWarp Blocks', 'Sprite1', 'tw', 'tw_getLastKeyPressed'],
    ['face-sensing', 'Face Sensing', 'Sprite1', 'faceSensing', 'faceSensing_faceSize'],
];

// Run 46205186943 and corrected-camera measurements using the f77f878 CI build.
// Limits use the higher valid measurement per case plus 0.25 percentage points.
const variants = ['en-light', 'en-dark', 'ja-light', 'ja-dark'];
const ceilingsByCategory = {
    'boost': [8.73, 6.86, 9.87, 8.54],
    'control': [4.99, 5.06, 4.11, 4.70],
    'ev3': [8.50, 7.41, 8.44, 7.36],
    'events': [3.90, 5.04, 4.77, 6.08],
    'events-stage': [4.13, 5.12, 5.43, 6.33],
    'face-sensing': [7.16, 7.55, 7.31, 7.64],
    'gdxfor': [10.18, 8.46, 10.84, 8.88],
    'looks': [3.47, 5.16, 3.55, 5.62],
    'looks-stage': [4.20, 5.39, 3.71, 5.65],
    'makey-makey': [5.91, 4.94, 6.29, 6.16],
    'microbit': [7.12, 6.20, 7.25, 6.20],
    'motion': [3.57, 4.45, 3.76, 4.88],
    'music': [5.70, 4.63, 6.73, 5.50],
    'my-blocks': [7.59, 9.54, 6.16, 8.14],
    'operators': [6.38, 6.18, 5.79, 5.57],
    'pen': [9.31, 10.68, 10.43, 11.42],
    'sensing': [5.03, 4.82, 4.58, 4.22],
    'sound': [3.74, 4.57, 3.91, 4.93],
    'text-to-speech': [12.38, 14.72, 15.20, 18.08],
    'translate': [23.26, 24.90, 22.19, 23.73],
    'tw': [16.31, 18.23, 17.18, 19.07],
    'variables': [7.27, 9.82, 8.96, 11.96],
    'video-sensing': [13.39, 16.05, 13.71, 16.17],
    'wedo2': [11.40, 14.25, 13.44, 16.83],
};

for (const [name, title, target = 'Sprite1', palette = name, opcode] of categories) {
    const base = new URL(`./${name}`, import.meta.url).href;
    const project = fixture(name === 'my-blocks' ? 'return-reporter' : 'args-0');
    const [stage, sprite] = project.targets;
    if (name !== 'my-blocks') {
        const current = target === 'Stage' ? stage : sprite;
        sprite.blocks = {};
        current.blocks = {palette_marker: block(opcode ?? 'event_whenflagclicked')};
    }
    if (name === 'variables') {
        stage.variables = {points: ['points', 0]};
        stage.lists = {items: ['items', []]};
    }
    if (opcode) project.extensions = [palette];
    if (palette === 'faceSensing') {
        // Extension library entry in scratch-gui/src/lib/libraries/extensions/index.jsx.
        project.extensionURLs = {faceSensing: 'https://extensions.turbowarp.org/lab/face-sensing.js'};
    }
    writeFileSync(new URL(`${base}.project.json`), JSON.stringify(project) + '\n');
    const ceilings = Object.fromEntries(variants.map((variant, index) => [
        variant, ceilingsByCategory[name][index],
    ]));
    writeFileSync(new URL(`${base}.meta.json`), JSON.stringify({title, target, palette, ceilings}, null, 2) + '\n');
}
