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
];

const I18N_DATA_DIR = path.resolve(__dirname, '..', 'crates', 'rw-i18n', 'data');
const PAINT_FONTS_DIR = path.resolve(__dirname, '..', 'crates', 'rw-paint', 'assets', 'fonts');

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
                test: /\.wasm\.gz$/,
                type: 'asset/resource',
                generator: {filename: 'rw_app_bg.[contenthash].wasm.gz'},
            },
            {
                test: /rw_app_bg\.wasm$/,
                type: 'asset/resource',
                generator: {filename: 'rw_app_bg.[contenthash].wasm'},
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
            include: /^main\./,
            raw: true,
        }),
        // Scratch's archive parser and legacy importers use Webpack 4's Buffer global.
        new ProvidePlugin({Buffer: ['buffer', 'Buffer']}),
        ...htmlPages.map(filename => new HtmlWebpackPlugin({
            template: 'index.html',
            filename,
            chunks: ['early-preload', 'external-assets', 'main'],
            chunksSortMode: 'manual',
            templateParameters(compilation, assets) {
                const wasm = compilation.getAssets().find(({name}) => /^rw_app_bg\.[a-f0-9]+\.wasm$/.test(name));
                if (!wasm) throw new Error('Missing editor Wasm asset');
                return {wasmUrl: assets.publicPath + wasm.name, title: PAGE_TITLES[filename]};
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
