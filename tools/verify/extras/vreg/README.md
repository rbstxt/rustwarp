# Modular vreg checks

One file per check, so parallel PRs never touch the same lines.
`verify_user_regressions.mjs` loads every `*.mjs` here in name order and runs it in the
`Verify Extras (vreg)` job after the built-in checks `vreg_1`–`vreg_17` (14 and 16 excepted).

Name files `NN_short_name.mjs` with `NN` the check number (`18_sound_editor_effects.mjs`).

```js
export default {
    id: 'vreg_18_sound_editor_effects',
    needsRef: true, // skipped when the Reference TurboWarp build is missing
    async run({ browser, rwUrl, refUrl, lib }) {
        const { openHost, checkResult, diffRegion, VIEWPORT } = lib;
        // ...
        return checkResult(this.id, 'title', failures.length === 0, details, failures.join('; ') || null);
    },
};
```

`lib` holds the runner's shared helpers and constants (`openHost`, `injectBlocks`, `checkResult`,
`diffRegion`, `scanRegion`, `capturePngSafe`, `shot`, `VIEWPORT`, `DISABLED_ADDONS`, … — see
`sharedLib()` in `verify_user_regressions.mjs`). Do not import `verify_user_regressions.mjs`
from a check: importing it runs `main()`. Helpers only one check needs stay in the check's file.

Document each check in its own `docs/verify-coverage/vreg_NN.md` (assertions, measured result,
dispatch run) instead of editing the shared tables in `docs/verify-coverage.md`.
