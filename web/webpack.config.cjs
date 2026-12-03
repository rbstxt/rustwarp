const path = require('node:path');
const fs = require('node:fs');
const {BannerPlugin, ProvidePlugin, sources: {RawSource}} = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');

const addons = path.join(__dirname, 'addons', 'index.js');
const workerLoader = path.join(__dirname, 'worker-source-loader.cjs');

const STATIC_ASSETS = [
    ['favicon.ico', path.join(__dirname, 'favicon.ico')],
    ['manifest.webmanifest', path.join(__dirname, 'manifest.webmanifest')],
    ['images/192.png', path.join(__dirname, 'images', '192.png')],
    ['images/512.png', path.join(__dirname, 'images', '512.png')],
    ['images/apple-touch-icon.png', path.join(__dirname, 'images', 'apple-touch-icon.png')],
    ['_headers', path.join(__dirname, '_headers')],
    ['_redirects', path.join(__dirname, '_redirects')],
    ['sw.js', path.join(__dirname, 'sw.js')],
    // build.sh が書く、この web/dist を作った git コミット。CI は wasm に焼き込まれた
    // 同じ値（rw-app の BUILD_SHA）と突き合わせて、別コミットのビルドを計測しないようにする。
    ['build-sha.txt', path.join(__dirname, 'pkg', 'build-sha.txt')],
];

const I18N_DATA_DIR = path.resolve(__dirname, '..', 'crates', 'rw-i18n', 'data');
const PAINT_FONTS_DIR = path.resolve(__dirname, '..', 'crates', 'rw-paint', 'assets', 'fonts');

// Inline the loader's messages and images so they can paint before any bundle loads.
const loaderMessages = (() => {
    const directory = path.join(I18N_DATA_DIR, 'gui');
    const keys = fs.readFileSync(path.join(directory, 'keys.bin'));
    const ids = ['gui.loader.creating', 'gui.loader.headline', 'tw.loader.projectData'];
    const selected = new Map();
    // Binary format documented in crates/rw-i18n/src/table.rs.
    for (let index = 0, offset = 4; index < keys.readUInt32LE(0); index++) {
        const length = keys.readUInt16LE(offset);
        offset += 2;
        const id = keys.toString('utf8', offset, offset + length);
        if (ids.includes(id)) selected.set(index, id);
        offset += length;
    }

    const messages = {};
    for (const filename of fs.readdirSync(directory)) {
        if (!filename.endsWith('.bin') || filename === 'keys.bin') continue;
        const table = fs.readFileSync(path.join(directory, filename));
        const locale = {};
        for (let index = 0, offset = 4; index < table.readUInt32LE(0); index++) {
            const id = selected.get(table.readUInt16LE(offset));
            const length = table.readUInt16LE(offset + 2);
            offset += 4;
            if (id) locale[id] = table.toString('utf8', offset, offset + length);
            offset += length;
        }
        messages[path.basename(filename, '.bin')] = locale;
    }
    return JSON.stringify(messages).replace(/</g, '\\u003c');
})();

const loaderBlocks = ['top', 'middle', 'bottom'].map(position => {
    const asset = path.join(__dirname, '../assets/gui/components/loader', `${position}-block.svg`);
    return 'data:image/svg+xml;base64,' + fs.readFileSync(asset).toString('base64');
});

function packLocaleBundle(slug) {
    const gui = fs.readFileSync(path.join(I18N_DATA_DIR, 'gui', `${slug}.bin`));
    const blocks = fs.readFileSync(path.join(I18N_DATA_DIR, 'blocks', `${slug}.bin`));
    const addons = fs.readFileSync(path.join(I18N_DATA_DIR, 'addons', `${slug}.bin`));
    const header = Buffer.alloc(12);
    header.writeUInt32LE(gui.length, 0);
    header.writeUInt32LE(blocks.length, 4);
    header.writeUInt32LE(addons.length, 8);
    return Buffer.concat([header, gui, blocks, addons]);
}

class EmitStaticAssetsPlugin {
    apply(compiler) {
        compiler.hooks.thisCompilation.tap('EmitStaticAssetsPlugin', compilation => {
            compilation.hooks.processAssets.tap(
                {name: 'EmitStaticAssetsPlugin', stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL},
                () => {
                    for (const [assetName, filePath] of STATIC_ASSETS) {
                        if (fs.existsSync(filePath)) {
                            compilation.emitAsset(assetName, new RawSource(fs.readFileSync(filePath)));
                        }
                    }
                    const guiDir = path.join(I18N_DATA_DIR, 'gui');
                    if (fs.existsSync(guiDir)) {
                        for (const entry of fs.readdirSync(guiDir)) {
                            if (!entry.endsWith('.bin') || entry === 'keys.bin' || entry === 'en.bin') continue;
                            const slug = entry.slice(0, -4);
                            compilation.emitAsset(
                                `static/i18n/${slug}.rwi18n`,
                                new RawSource(packLocaleBundle(slug)),
                            );
                        }
                    }
                    if (fs.existsSync(PAINT_FONTS_DIR)) {
                        for (const entry of fs.readdirSync(PAINT_FONTS_DIR)) {
                            if (!entry.endsWith('.ttf')) continue;
                            compilation.emitAsset(
                                `static/fonts/${entry}`,
                                new RawSource(fs.readFileSync(path.join(PAINT_FONTS_DIR, entry))),
                            );
                        }
                    }
                },
            );
        });
    }
}

const htmlPages = [
    'index.html',
    'addons.html',
    'embed.html',
    'editor.html',
    'fullscreen.html',
];

/**
 * Document `<title>`s, exactly like scratch-gui `webpack.config.js:188-222`
 * (`title: \`${APP_NAME} - Run Scratch projects faster\`` for the player,
 * editor and fullscreen documents, `Embedded Project - ${APP_NAME}` for the
 * embed and `Addon Settings - ${APP_NAME}` for the settings document).
 * RustWarp previously shipped a bare `RustWarp` for every document.
 */
const PAGE_TITLES = {
    'index.html': 'RustWarp - Run Scratch projects faster',
    'editor.html': 'RustWarp - Run Scratch projects faster',
    'fullscreen.html': 'RustWarp - Run Scratch projects faster',
    'embed.html': 'Embedded Project - RustWarp',
    'addons.html': 'Addon Settings - RustWarp',
};

module.exports = (_env, argv = {}) => ({
    entry: {
        'early-preload': './early-preload.js',
        'external-assets': './external-assets.js',
        main: './main.js',
        'addons-entry': './addons-entry.js',
    },
    output: {
        path: path.join(__dirname, 'dist'),
        filename: '[name].[contenthash].js',
        // Root-absolute public path, like TurboWarp's `publicPath: root` with ROOT='/'
        // (scratch-gui webpack.config.js:63) and its `__webpack_public_path__ = process.env.ROOT`
        // (scratch-gui src/playground/public-path.js). Cloudflare Pages serves the SPA shell at any
        // depth (`/10128407`, `/10128407/editor`, `/10128407/fullscreen`, `/10128407/embed`,
        // `/editor`, `/fullscreen`, `/embed`, `/addons`), so every emitted URL (JS, WASM,
        // asset/resource images and fonts) must come from the origin root instead of the
        // document's directory. `RUSTWARP_PUBLIC_PATH` allows a relative build for a static
        // export opened from the filesystem.
        publicPath: process.env.RUSTWARP_PUBLIC_PATH ?? '/',
        clean: true,
    },
    module: {
        rules: [
            {test: /\.(css|svg)$/, resourceQuery: /raw/, type: 'asset/source'},
            {test: /\.(mp3|png|gif|wav)$/, type: 'asset/resource'},
            {
                test: /rw_app_bg\.wasm\.gz$/,
                type: 'asset/resource',
                generator: {filename: 'rw_app_bg.[contenthash].wasm.gz'},
            },
            {
                test: /rw_addons_page_bg\.wasm\.gz$/,
                type: 'asset/resource',
                generator: {filename: 'rw_addons_page_bg.[contenthash].wasm.gz'},
            },
            {
                test: /rw_(?:app|addons_page)_bg\.wasm$/,
                type: 'asset/resource',
                generator: {filename: '[name].[contenthash][ext]'},
            },
            {test: /\.svg$/, resourceQuery: /url/, type: 'asset/resource'},
        ],
    },
    resolveLoader: {alias: {'./tw-load-script-as-plain-text': workerLoader, 'worker-loader': workerLoader}},
    resolve: {
        alias: {'rustwarp-addons$': fs.existsSync(addons) ? addons : false},
        fallback: {buffer: require.resolve('buffer/'), events: require.resolve('events/'), fs: false},
    },
    plugins: [
        new BannerPlugin({
            banner: "if (new URLSearchParams(location.search).get('perf') === '1') performance.mark('rustwarp:bundle-start');",
            include: /^(?:main|addons-entry)\./,
            raw: true,
        }),
        // Scratch's archive parser and legacy importers use Webpack 4's Buffer global.
        new ProvidePlugin({Buffer: ['buffer', 'Buffer']}),
        ...htmlPages.map(filename => new HtmlWebpackPlugin({
            template: 'index.html',
            filename,
            chunks: filename === 'addons.html'
                ? ['external-assets', 'addons-entry']
                : ['early-preload', 'external-assets', 'main'],
            chunksSortMode: 'manual',
            templateParameters(compilation, assets) {
                const prefix = filename === 'addons.html' ? 'rw_addons_page_bg' : 'rw_app_bg';
                const pattern = new RegExp(`^${prefix}\\.[a-f0-9]+\\.wasm$`);
                const wasm = compilation.getAssets().find(({name}) => pattern.test(name));
                if (!wasm) throw new Error(`Missing Wasm asset for ${filename}`);
                return {
                    wasmUrl: assets.publicPath + wasm.name,
                    title: PAGE_TITLES[filename],
                    isAddons: filename === 'addons.html',
                    loaderBlocks,
                    loaderMessages,
                };
            },
        })),
        new EmitStaticAssetsPlugin(),
    ],
    devServer: {
        host: '127.0.0.1',
        port: 5173,
        hot: false,
        headers: {'Document-Isolation-Policy': 'isolate-and-credentialless'},
    },
    devtool: argv.mode === 'production' ? false : 'cheap-module-source-map',
    performance: {hints: false},
});
