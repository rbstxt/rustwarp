// Preloaded with `node --import ./scenarios-gpu.mjs <tool>.mjs` by
// the scenario runner and the costume latency benchmark in CI.
//
// `tools/pixeldiff/common.mjs` launches Chromium with
// `--enable-unsafe-swiftshader --enable-unsafe-webgpu` only, which is enough on a developer machine
// with a GPU but not on a headless Linux runner: `.github/workflows/ci.yml` documents that
// scratch-render's shaders need `--use-angle=swiftshader`, and WebGPU needs the Vulkan/SwiftShader
// adapter flags. Rather than edit `common.mjs` (its argument list is what interactive captures use),
// this module shadows `chromium.launch` before the capture tools call it and appends the same flags
// `.github/workflows/verify.yml` passes through `VERIFY_GPU_ARGS`.
import { chromium } from 'playwright';

const GPU_ARGS = [
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
];

const launch = chromium.launch.bind(chromium);

chromium.launch = options => {
    const args = [...(options?.args ?? [])];
    for (const flag of GPU_ARGS) if (!args.includes(flag)) args.push(flag);
    return launch({ ...options, args });
};
