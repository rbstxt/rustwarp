#!/bin/sh
set -eu

cd "$(dirname "$0")"
bindgen=${WASM_BINDGEN:-wasm-bindgen}
wasm_opt=${WASM_OPT:-$(command -v wasm-opt 2>/dev/null || true)}
no_pixeltest=${RUSTWARP_NO_PIXELTEST:-0}
mode=--release

# このビルドの元になったコミット。rw-app の `BUILD_SHA` として wasm に焼き込み、
# `pkg/build-sha.txt`（webpack が web/dist へコピーする）にも書く。
# CI の `tools/ci/check-build-sha.sh` はこの 2 つが `github.sha` と一致することを
# 確かめるので、復元されたビルドキャッシュが別コミットの wasm を計測させることはない。
build_sha=${RUSTWARP_BUILD_SHA:-}
if [ -z "$build_sha" ]; then
    build_sha=$(git rev-parse HEAD 2>/dev/null || true)
fi
[ -n "$build_sha" ] || build_sha=unknown
RUSTWARP_BUILD_SHA=$build_sha
export RUSTWARP_BUILD_SHA

for arg in "$@"; do
    case "$arg" in
        --release|--debug|--watch) mode=$arg ;;
        --no-pixeltest) no_pixeltest=1 ;;
        *) echo "Usage: $0 [--release | --debug | --watch] [--no-pixeltest]" >&2; exit 2 ;;
    esac
done

feature_args=""
if [ "$no_pixeltest" = 1 ]; then
    feature_args="--no-default-features"
fi

stage_external_assets() {
    node -e '
const fs = require("node:fs");
const path = require("node:path");
const i18nDir = path.resolve("..", "crates", "rw-i18n", "data");
const fontsDir = path.resolve("..", "crates", "rw-paint", "assets", "fonts");
const outI18n = path.join("dist", "static", "i18n");
const outFonts = path.join("dist", "static", "fonts");
fs.mkdirSync(outI18n, {recursive: true});
fs.mkdirSync(outFonts, {recursive: true});
for (const entry of fs.readdirSync(path.join(i18nDir, "gui"))) {
    if (!entry.endsWith(".bin") || entry === "keys.bin" || entry === "en.bin") continue;
    const slug = entry.slice(0, -4);
    const gui = fs.readFileSync(path.join(i18nDir, "gui", entry));
    const blocks = fs.readFileSync(path.join(i18nDir, "blocks", entry));
    const addons = fs.readFileSync(path.join(i18nDir, "addons", entry));
    const header = Buffer.alloc(12);
    header.writeUInt32LE(gui.length, 0);
    header.writeUInt32LE(blocks.length, 4);
    header.writeUInt32LE(addons.length, 8);
    fs.writeFileSync(path.join(outI18n, `${slug}.rwi18n`), Buffer.concat([header, gui, blocks, addons]));
}
for (const entry of fs.readdirSync(fontsDir)) {
    if (!entry.endsWith(".ttf")) continue;
    fs.copyFileSync(path.join(fontsDir, entry), path.join(outFonts, entry));
}
'
}

build() {
    profile=debug
    if [ "${1:-}" = --release ]; then
        profile=release
        CARGO_PROFILE_RELEASE_OPT_LEVEL=s \
            RUSTFLAGS="${RUSTFLAGS:-} -C target-feature=+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext" \
            cargo build --locked --target wasm32-unknown-unknown -p rw-app --lib --example rw_addons_page --release $feature_args || return $?
    else
        # Keep Cargo's debug dependencies, but remove DWARF from the final app
        # before wasm-bindgen reads it.
        cargo rustc --locked --target wasm32-unknown-unknown -p rw-app --lib $feature_args -- -C strip=debuginfo || return $?
        cargo rustc --locked --target wasm32-unknown-unknown -p rw-app --example rw_addons_page $feature_args -- -C strip=debuginfo || return $?
    fi
    target_dir=$(cargo metadata --locked --no-deps --format-version 1 |
        node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).target_directory')
    for wasm_path in rw_app examples/rw_addons_page; do
        wasm_name=${wasm_path##*/}
        "$bindgen" --target web --out-dir pkg "$target_dir/wasm32-unknown-unknown/$profile/$wasm_path.wasm"
        wasm_file="pkg/${wasm_name}_bg.wasm"
        if [ "$profile" = release ] && [ -n "$wasm_opt" ] && [ -x "$wasm_opt" ]; then
            "$wasm_opt" -O3 \
                --enable-simd \
                --enable-bulk-memory \
                --enable-nontrapping-float-to-int \
                --enable-sign-ext \
                -o "$wasm_file.opt" "$wasm_file"
            mv "$wasm_file.opt" "$wasm_file"
        fi
        if [ "$profile" = release ]; then
            gzip -9 -c "$wasm_file" > "$wasm_file.gz"
        else
            gzip -1 -c "$wasm_file" > "$wasm_file.gz"
        fi
    done
    printf '%s\n' "$RUSTWARP_BUILD_SHA" > pkg/build-sha.txt
    stage_external_assets
}

case "$mode" in
    --release) build --release ;;
    --debug) build ;;
    --watch)
        # Rebuild when Rust sources, manifests, or the workspace lockfile change.
        while :; do
            stamp=$(find ../crates ../Cargo.toml ../Cargo.lock -type f \( -name '*.rs' -o -name 'Cargo.toml' -o -name 'Cargo.lock' \) -exec cksum {} + | cksum)
            if [ "$stamp" != "${previous_stamp:-}" ]; then
                previous_stamp=$stamp
                build || true
            fi
            sleep 1
        done
        ;;
esac
