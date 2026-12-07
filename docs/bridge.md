# Browser runtime bridge

The browser installs `window.rustwarpHost` before calling the wasm entry point, `start("rustwarp-canvas")`. The host owns the TurboWarp VM, renderer, storage and audio engine.

## Running the host

From `web/`, run `npm ci --ignore-scripts` and `npm run dev`. Open `http://127.0.0.1:5173/`. For rebuilds while editing Rust, run `npm run wasm:watch` in another terminal. Webpack reloads the page when the wasm or JavaScript changes. `npm run build` builds the release wasm and writes the static site to `web/dist/`.

Install the Rust `wasm32-unknown-unknown` target and use a `wasm-bindgen` CLI that matches the version in `Cargo.lock`. Set `WASM_BINDGEN` to its path if the executable is outside `PATH`. The GitHub package tarballs pin the commits in TurboWarp scratch-gui's lockfile. Webpack handles the upstream shader and extension worker imports.

The initial project comes from TurboWarp's bundled English default project. Use `?project_url=…` for a project URL or `#<id>` for a public Scratch project. The ID loader obtains the project token through TurboWarp's metadata service unless a token was supplied in the URL. If `web/addons/index.js` exists when webpack starts, the host calls its `installAddons(vm, host)` export before loading the project.

## Transport

- `send(json)` takes a JSON string with one command. Failures arrive as `error` events.
- `poll()` returns a JSON string containing the pending event array and drains that queue.
- `setStageRect(json)` takes `[left, top, width, height]` in CSS pixels from the viewport origin, or `null` to hide the stage.
- `setEventCallback(callback)` lets the wasm app request a repaint after events arrive.

The wire format uses camelCase `type` tags and snake_case Rust fields. Target IDs are opaque strings. Costume and sound indices are zero-based within the target's current asset list. Bytes are arrays of integers from 0 through 255.

The stage is a WebGL canvas below egui's transparent canvas. Monitor and question elements are DOM overlays anchored to the stage rectangle. The monitor overlay scales from logical stage dimensions. Monitor drag, readout mode, slider settings and visibility changes update VM monitor records. List import reads text or a selected CSV/TSV column. List export uses CRLF-separated text. Mouse, touch, wheel and keyboard input go to the VM. The question form takes input focus while open.

## Typed commands

The tables link the Rust module that sends each command. Line numbers move as the crates change, so search for the
command name inside the linked file rather than relying on a line anchor.

| Method | Caller | Arguments | Host status |
| --- | --- | --- | --- |
| `greenFlag` | [rw-gui/src/stage_header/controls.rs](../crates/rw-gui/src/stage_header/controls.rs) | None | Starts the project. |
| `stopAll` | [rw-gui/src/stage_header/controls.rs](../crates/rw-gui/src/stage_header/controls.rs) | None | Stops scripts and releases stage input. |
| `saveProject` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | None | Downloads an SB3 and emits `projectSaved`. |
| `setEditingTarget` | [rw-gui/src/target_pane/sprite_list.rs](../crates/rw-gui/src/target_pane/sprite_list.rs), [rw-gui/src/target_pane/stage_selector.rs](../crates/rw-gui/src/target_pane/stage_selector.rs) | `id` | Selects a VM target. |
| `loadProject` | [rw-gui/src/menu_bar/file_load.rs](../crates/rw-gui/src/menu_bar/file_load.rs), [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `bytes` | Loads an SB3 and emits project metadata. |
| `loadProjectUrl` | Public bridge method | `url`, a CORS-readable project URL | Loads a URL. |
| `loadProjectId` | Public bridge method | `id`, a string with an optional `?token=…` suffix | Loads a Scratch project and retains its ID. |
| `setTurboMode` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs), [rw-gui/src/stage_header/controls.rs](../crates/rw-gui/src/stage_header/controls.rs) | `enabled` | Updates VM turbo mode. |
| `setFramerate` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs), [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs) | `fps` | Updates the VM framerate. |
| `setInterpolation` | [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs) | `enabled` | Updates VM interpolation. |
| `setHighQualityPen` | [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs) | `enabled` | Updates the renderer. |
| `setStageSize` | [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs) | `width`, `height`, in Scratch stage coordinates | Updates the renderer and the VM. |
| `blockEvent` | [rw-blocks/src/lib.rs](../crates/rw-blocks/src/lib.rs) | `json`, a serialized Blockly event | Routes the event to the requested VM listener. |
| `getToolbox` | [rw-blocks/src/lib.rs](../crates/rw-blocks/src/lib.rs) | `target`, optional target ID | Emits `toolboxUpdate`. |
| `getCostumeAsset` | [rw-paint/src/editor.rs](../crates/rw-paint/src/editor.rs) | `target`, `index` | Emits `costumeAsset`. |
| `getCostumeThumbnail` | [rw-gui/src/target_pane/thumbnails.rs](../crates/rw-gui/src/target_pane/thumbnails.rs) | `target`, `index`, optional `size` | Always answers with a `costumeThumbnail` binary frame: target, index, asset id, `u32` width, `u32` height, then `width * height * 4` straight-alpha RGBA bytes (`0 x 0` with no bytes for a failure). No PNG is encoded on either side. |
| `getSoundSamples` | Public bridge method | `target`, `index` | Emits deinterleaved `soundSamples`. |

A Blockly event uses the normal `toJson()` fields. Include the serialized block XML as `xml` for a create event. The host parses it as XML and passes the DOM element to the VM. The optional `listener` field accepts `workspace` (default), `flyout` (also updates monitor blocks), `variable` (the stage variable map), or `monitor`. A move needs `blockId`, `newParentId` and `newInputName` when attaching to an input. For a top-level position, `newCoordinate` accepts either the Blockly `"x, y"` string or an object with numeric `x` and `y`.

## Raw commands

Send `{"type":"raw","method":"…","args_json":"…"}`. Serialize positional arguments as an array. The host retains the standalone object forms documented for the sound editor and accepts the old menu objects for `tw.newProject`, `tw.setProjectTitle` and `tw.setLocale`.

### Project, editor, and extensions

| Method | Caller | Arguments | Host status |
| --- | --- | --- | --- |
| `tw.newProject` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[]` | Loads the bundled project. |
| `tw.openPackager` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[]` | Opens the Packager and transfers the SB3 with the P4 handshake. |
| `tw.openProjectPage` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[]` | Opens the source Scratch project page when a project ID exists. |
| `tw.restoreDeleted` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[]` | Runs the latest VM sprite, costume, or sound undo callback. |
| `tw.changeUsername` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[username]` | Sets VM user data and persists `tw:username`. |
| `tw.toggleCloudVariables` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[]` | Changes the preference. VM cloud values stay local without a provider. |
| `tw.setProjectTitle` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[title]` | Sets the title used by exports and restore points. |
| `tw.setLocale` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[locale]` | Updates VM locale. |
| `openURL` | [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs), [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs), [rw-gui/src/modals/dialogs.rs](../crates/rw-gui/src/modals/dialogs.rs) | `[url]`, HTTP or HTTPS | Opens a new tab. |
| `restorePoints.list` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | `[]` | Emits `restorePointsUpdated`. |
| `restorePoints.create` | [rw-gui/src/modals/dialogs.rs](../crates/rw-gui/src/modals/dialogs.rs) | `[]` | Creates a manual restore point and reloads the list. |
| `restorePoints.load` | [rw-gui/src/modals/dialogs.rs](../crates/rw-gui/src/modals/dialogs.rs) | `[id]` | Loads an SB3 reconstructed from the restore point. |
| `restorePoints.export` | [rw-gui/src/modals/dialogs.rs](../crates/rw-gui/src/modals/dialogs.rs) | `[id]` | Downloads the restore point as SB3. |
| `restorePoints.delete` | [rw-gui/src/modals/dialogs.rs](../crates/rw-gui/src/modals/dialogs.rs) | `[id]` | Deletes a point and unreferenced data. |
| `restorePoints.deleteAll` | [rw-gui/src/modals/dialogs.rs](../crates/rw-gui/src/modals/dialogs.rs) | `[]` | Clears all restore point stores. |
| `restorePoints.setInterval` | [rw-gui/src/modals/dialogs.rs](../crates/rw-gui/src/modals/dialogs.rs) | `[minutes]`, with `0` for never | Persists and reschedules automatic restore points. |
| `setFramerate` | [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs) | `[fps]`, including fractional values | Updates the VM framerate. |
| `setCompilerOptions` | [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs) | `[{enabled?, warpTimer?}]` | Merges compiler options. |
| `setRuntimeOptions` | [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs) | `[{fencing?, miscLimits?, maxClones?}]`, with `null` for unlimited clones | Merges runtime options. |
| `storeProjectOptions` | [rw-gui/src/modals/settings.rs](../crates/rw-gui/src/modals/settings.rs) | `[]` | Stores settings in the project. |
| `loadExtensionURL` | [rw-blocks/src/widgets.rs](../crates/rw-blocks/src/widgets.rs) | `[built-in ID or URL]` | Loads an extension. |
| `extensionManager.loadExtensionURL` | [rw-gui/src/modals/custom_extension.rs](../crates/rw-gui/src/modals/custom_extension.rs), [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs) | `[built-in ID or URL]` | Loads an extension. |
| `setExtensionUnsandboxed` | [rw-gui/src/modals/custom_extension.rs](../crates/rw-gui/src/modals/custom_extension.rs) | `[data URL, ...]` | Allows explicitly trusted inline and file extensions to run unsandboxed. |
| `procedures.enableReturn` | [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs) | `[]` | Emits `procedureReturnsEnabled` for the My Blocks flyout. |
| `handleExtensionButtonPress` | [rw-blocks/src/input.rs](../crates/rw-blocks/src/input.rs) | `[callback key]` | Invokes the VM extension callback. |
| `playNote` | [rw-blocks/src/widgets.rs](../crates/rw-blocks/src/widgets.rs) | `[midiNote, extensionId?]`, default extension `music` | Auditions through the VM extension’s `PLAY_NOTE` handler. |
| `stageEyedropper.start` | [rw-blocks/src/widgets.rs](../crates/rw-blocks/src/widgets.rs) | `[]` | Enables pointer sampling and selection. |
| `stageEyedropper.sample` | Public bridge method | `[x, y]` in viewport CSS pixels | Emits the color and a 40×40 RGBA loupe image. |
| `stageEyedropper.cancel` | Public bridge method | `[]` | Ends sampling. |

### Sprites, costumes, and sounds

| Method | Caller | Arguments | Host status |
| --- | --- | --- | --- |
| `postSpriteInfo` | [rw-gui/src/target_pane/sprite_info.rs](../crates/rw-gui/src/target_pane/sprite_info.rs) | `[properties]` | Posts position, size, direction, visibility, draggable, rotation style, or costume data. |
| `renameSprite` | [rw-gui/src/target_pane/sprite_info.rs](../crates/rw-gui/src/target_pane/sprite_info.rs) | `[id, name]` | Renames a sprite. |
| `duplicateSprite` | [rw-gui/src/target_pane/sprite_list.rs](../crates/rw-gui/src/target_pane/sprite_list.rs) | `[id]` | Duplicates a sprite. |
| `deleteSprite` | [rw-gui/src/target_pane/sprite_list.rs](../crates/rw-gui/src/target_pane/sprite_list.rs) | `[id]` | Deletes a sprite and records its undo callback. |
| `reorderTarget` | [rw-gui/src/target_pane/sprite_list.rs](../crates/rw-gui/src/target_pane/sprite_list.rs) | `[from, to]`, including stage index 0 | Reorders targets. |
| `exportSprite` | [rw-gui/src/target_pane/sprite_list.rs](../crates/rw-gui/src/target_pane/sprite_list.rs) | `[id]` | Downloads the VM’s `.sprite3` archive. |
| `addSprite` | [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs) | `[sprite JSON object, JSON string, or sprite3 bytes]` | Imports a sprite. |
| `addCostumeFromLibrary` | [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs) | `[md5ext, costume]` | Loads a library costume using the VM library import path. |
| `addBackdrop` | [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs) | `[md5ext, costume]` | Adds a stage backdrop. |
| `setCostume` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[index, target?]` | Sets the current costume. |
| `renameCostume` | [rw-paint/src/editor.rs](../crates/rw-paint/src/editor.rs) | `[index, name, target?]` | Renames the costume. |
| `reorderCostume` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[target, from, to]` | Reorders costumes. |
| `reorderSound` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[target, from, to]` | Reorders sounds. |
| `duplicateCostume` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[index, target?]` | Duplicates a costume. |
| `duplicateSound` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[index, target?]` | Duplicates a sound. |
| `deleteCostume` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[index, target?]` | Deletes a costume and records its undo callback. |
| `deleteSound` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[index, target?]` | Deletes a sound and records its undo callback. |
| `exportCostume` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[index, target?]` | Downloads the native costume file. |
| `exportSound` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[index, target?]` | Downloads the native sound file. |
| `updateSvg` | [rw-paint/src/editor.rs](../crates/rw-paint/src/editor.rs) | `[index, svg, centerX, centerY, target?]` | Updates the costume and its saved asset. |
| `updateBitmap` | [rw-paint/src/editor.rs](../crates/rw-paint/src/editor.rs) | `[index, PNG data URL or {width,height,data}, centerX, centerY, resolution, target?]` | Updates the costume and waits for encoded PNG bytes. |
| `getSoundBuffer` | [rw-sound/src/editor/mod.rs](../crates/rw-sound/src/editor/mod.rs) | `[index, target?]` | Emits `soundData` with channel 0 PCM and asset metadata. |
| `updateSoundBuffer` | [rw-sound/src/editor/mod.rs](../crates/rw-sound/src/editor/mod.rs) | `[index, {sampleRate, channels}, target?]` or `{index, samples, sampleRate}` | Replaces the sound buffer and encodes WAV. |
| `playSoundPreview` | [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs) | `[md5ext]` | Decodes through scratch-audio and plays through the shared audio context. |
| `stopSoundPreview` | [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs) | `[]` | Stops playback and discards any in-flight preview. |
| `addSound` | [rw-gui/src/modals/library.rs](../crates/rw-gui/src/modals/library.rs), [rw-sound/src/editor/mod.rs](../crates/rw-sound/src/editor/mod.rs) | `[sound, target?]` or `{name, samples, sampleRate}` | Loads a library sound or encodes supplied PCM. |
| `uploadSprite` | [rw-gui/src/target_pane.rs](../crates/rw-gui/src/target_pane.rs) | `[]` | Opens the browser chooser and imports selected files. |
| `surpriseSprite` | [rw-gui/src/target_pane.rs](../crates/rw-gui/src/target_pane.rs) | `[]` | Adds a randomly selected library asset. |
| `paintNewSprite` | [rw-gui/src/target_pane.rs](../crates/rw-gui/src/target_pane.rs) | `[]` | Creates a blank SVG asset. |
| `uploadBackdrop` | [rw-gui/src/target_pane/stage_selector.rs](../crates/rw-gui/src/target_pane/stage_selector.rs) | `[]` | Opens the browser chooser and imports selected files. |
| `surpriseBackdrop` | [rw-gui/src/target_pane/stage_selector.rs](../crates/rw-gui/src/target_pane/stage_selector.rs) | `[]` | Adds a randomly selected library asset. |
| `paintNewBackdrop` | [rw-gui/src/target_pane/stage_selector.rs](../crates/rw-gui/src/target_pane/stage_selector.rs) | `[]` | Creates a blank SVG asset. |
| `uploadCostume` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[]` | Opens the browser chooser and imports selected files. |
| `surpriseCostume` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[]` | Adds a randomly selected library asset. |
| `paintNewCostume` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[]` | Creates a blank SVG asset. |
| `uploadSound` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[]` | Opens the browser chooser and imports selected files. |
| `surpriseSound` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | `[]` | Adds a randomly selected library asset. |
| `recordSound` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs), [rw-blocks/src/widgets.rs](../crates/rw-blocks/src/widgets.rs) | `[]` | Opens the recorder and requests microphone access. |
| `soundRecorder.listen` | [rw-gui/src/modals/sound_recorder.rs](../crates/rw-gui/src/modals/sound_recorder.rs) | `[]` | Requests microphone input and emits RMS levels. |
| `soundRecorder.start` | [rw-gui/src/modals/sound_recorder.rs](../crates/rw-gui/src/modals/sound_recorder.rs) | `[]` | Starts PCM capture after `soundRecorderReady`. |
| `soundRecorder.stop` | [rw-gui/src/modals/sound_recorder.rs](../crates/rw-gui/src/modals/sound_recorder.rs) | `[]` | Stops capture and emits PCM, RMS envelope, and trim suggestions. |
| `soundRecorder.play` | [rw-gui/src/modals/sound_recorder.rs](../crates/rw-gui/src/modals/sound_recorder.rs) | `[{trimStart?, trimEnd?}]` | Auditions the chosen part of the recording. |
| `soundRecorder.encode` | [rw-gui/src/modals/sound_recorder.rs](../crates/rw-gui/src/modals/sound_recorder.rs) | `[{name?, trimStart?, trimEnd?, add?}]` | Encodes trimmed WAV and optionally adds it to the original target. |
| `soundRecorder.cancel` | [rw-gui/src/modals/sound_recorder.rs](../crates/rw-gui/src/modals/sound_recorder.rs) | `[]` | Releases microphone and playback resources. |

Costume descriptors use `name`, `dataFormat`, `bitmapResolution`, `rotationCenterX`, and `rotationCenterY`. Supply `bytes` in the descriptor for a local asset. Sound descriptors use `name`, `md5` or `md5ext`, and optionally `dataFormat`, `rate`, and `sampleCount`. A local sound can supply `bytes` and `dataFormat`, or PCM with `sampleRate` and `samples` or `channels`. Recording trim bounds are fractions from zero to one.

### Additional host methods

| Method | Caller | Arguments | Host status |
| --- | --- | --- | --- |
| `loadProjectFile` | Public bridge method | `[]` | Opens the project chooser. |
| `loadDefaultProject` | Public bridge method | `[]` | Loads the bundled project. |
| `saveProject` | Public bridge method | `[filename?]` | Downloads the project. |
| `setProjectTitle` | Public bridge method | `[title]` | Updates the name used for exports. |
| `setStageSize` | Public bridge method | `[width, height]` | Updates stage dimensions. |
| `renderer.setUseHighQualityRender` | Public bridge method | `[enabled]` | Updates the renderer. |
| `setEditorDragStyle` | Public bridge method | `[enabled]` | Allows dragging any sprite or monitor in the editor. |
| `getBlocksXML` | Public bridge method | `[target?]` | Emits `toolboxUpdate`. |
| `getBlocksJSON` | Public bridge method | `[target?]` | Emits `toolboxUpdate`. |
| `getCostumeThumbnail` | Public bridge method | `[{target, index}]` | Emits `costumeThumbnail`. |
| `blockListener` | Public bridge method | `[event]` | Routes to the workspace listener. |
| `flyoutBlockListener` | Public bridge method | `[event]` | Routes to the flyout listener. |
| `variableListener` | Public bridge method | `[event]` | Routes to the stage variable listener. |
| `monitorBlockListener` | Public bridge method | `[event]` | Routes to the monitor listener. |
| `clearFlyoutBlocks` | Public bridge method | `[]` | Clears the flyout VM workspace. |
| `refreshWorkspace` | Public bridge method | `[]` | Refreshes workspace state. |
| `shareBlocksToTarget` | Public bridge method | `[blocks, destination, source?]` | Copies VM block objects to another target. |
| `addCostume` | Public bridge method | `[md5ext, costume, target?]` | Imports a costume or supplied asset bytes. |
| `renameSound` | Public bridge method | `[index, name, target?]` | Renames a sound. |
| `setVariableValue` | Public bridge method | `[target, variableId, value]` | Writes a scalar or list value. |

### Editor actions handled in Rust

| Method | Caller | Arguments | Host status |
| --- | --- | --- | --- |
| `tw.openAddons` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | Local UI action | Opens the Rust addon settings page. |
| `tw.openAddonSettings` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | Local UI action | Opens addon settings with the requested addon selected for search. |
| `tw.openAdvancedSettings` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | Local UI action | Opens `ModalKind::Settings`. |
| `tw.openRestorePoints` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | Local UI action | Opens the Rust dialog and requests `restorePoints.list`. |
| `tw.setGuiTheme` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | Local UI action | Updates the Rust theme preference. |
| `tw.setBlocksTheme` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | Local UI action | Updates the block palette preference. |
| `tw.setAccent` | [rw-gui/src/menu_bar.rs](../crates/rw-gui/src/menu_bar.rs) | Local UI action | Updates the Rust accent preference. |
| `openSpriteLibrary` | [rw-gui/src/target_pane.rs](../crates/rw-gui/src/target_pane.rs) | Local UI action | Opens the Rust sprite library. |
| `openBackdropLibrary` | [rw-gui/src/target_pane/stage_selector.rs](../crates/rw-gui/src/target_pane/stage_selector.rs), [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | Local UI action | Opens the Rust backdrop library. |
| `openCostumeLibrary` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | Local UI action | Opens the Rust costume library. |
| `openSoundLibrary` | [rw-gui/src/asset_list.rs](../crates/rw-gui/src/asset_list.rs) | Local UI action | Opens the Rust sound library. |

The addon runtime uses direct calls through `rustwarpHost.addons`. Its consumers include [rw-addons/src/lib.rs](../crates/rw-addons/src/lib.rs), [rw-addons/src/blocks.rs](../crates/rw-addons/src/blocks.rs).

## Events

| `type` | Other fields |
| --- | --- |
| `projectLoaded`, `projectChanged` | None |
| `projectMetadata` | `title`, `project_id` (Scratch project ID or null) |
| `usernameChanged` | `username` |
| `cloudVariablesChanged` | `enabled` |
| `deletionChanged` | `kind` (`sprite`, `costume`, `sound`, or null) |
| `restorePointsUpdated` | `points` with numeric `id`, `label`, and `size_bytes`, `interval_minutes`, and deduplicated `total_size` |
| `procedureReturnsEnabled`, `stageEyedropperEnded`, `soundPreviewEnded`, `soundRecorderOpened` | None |
| `stageColorSampled` | Viewport `x`, `y`, image `width` and `height`, `rgba` color, flat RGBA `pixels`, and `selected` |
| `soundRecorderReady` | `sample_rate` |
| `soundRecorderLevel` | `level` (RMS) |
| `soundRecorderStopped` | Mono PCM `samples`, `levels`, `sample_rate`, `trim_start`, and `trim_end` |
| `soundRecorderEncoded` | `name`, `wav` bytes |
| `soundRecorderError` | `message` |
| `projectSaved` | `bytes`, the SB3 archive |
| `targetsUpdate` | `targets`, `editing_target` (ID or null) |
| `workspaceUpdate` | `target`, `xml` (VM workspace XML, including variables and comments) |
| `runningChanged` | `running` |
| `turboModeChanged`, `interpolationChanged`, `highQualityPenChanged` | `enabled` |
| `framerateChanged` | `fps` |
| `stageSizeChanged` | `width`, `height` |
| `compilerOptionsChanged` | `enabled`, `warp_timer` |
| `runtimeOptionsChanged` | `fencing`, `misc_limits`, `max_clones` (number or null for unlimited) |
| `toolboxUpdate` | `target` (ID or null), `xml` (concatenated dynamic extension category XML), `blocks_json` (JSON string for the VM's Blockly definitions) |
| `extensionAdded`, `blocksInfoUpdate` | `id`, `category_json` (serialized VM category and block definitions) |
| `monitorsUpdate` | `monitors_json`, a JSON string containing an array of VM monitor records with fields including `id`, `opcode`, `params`, `spriteName`, `value`, `mode`, `visible`, `x`, `y`, `width`, `height`, `sliderMin`, `sliderMax`, and `isDiscrete` |
| `scriptGlow`, `blockGlow` | `id`, `active` |
| `visualReport` | `id`, `value` (formatted string) |
| `costumeAsset` | `target`, `index`, `asset_id`, `data_url` (base64-encoded source SVG or bitmap) |
| `costumeThumbnail` | `target`, `index`, `asset_id`, `width`, `height`, `rgba` (straight-alpha pixels, empty for a failure reply) |
| `soundSamples` | `target`, `index`, `asset_id`, `sample_rate`, `channels` (deinterleaved float PCM) |
| `soundData` | `target`, `index`, `name`, `samples` (channel 0 PCM), `rate` (sample rate), `channels` (original channel count), `size` (source asset bytes) |
| `error` | `message` |

Each target contains `id`, `name`, `is_stage`, `x`, `y`, `size`, `direction`, `visible`, `draggable`, `rotation_style`, `current_costume`, `costumes`, and `sounds`. Targets exclude clones. Costumes contain `name`, `asset_id`, `data_format`, `bitmap_resolution`, `rotation_center_x`, `rotation_center_y`, and `size` (`[width, height]` or null). Sounds contain `name`, `asset_id`, `data_format`, `rate`, and `sample_count`. Asset and multichannel sound responses include the asset ID so callers can check whether it changed while a request was in flight.

## Restore point storage

RustWarp uses the TurboWarp `TW_RestorePoints` IndexedDB database, version 2. Numeric keys index metadata in `meta`, project JSON in `projects`, and stage PNG snapshots in `thumbnails`. The `assets` store deduplicates binary data by `md5ext`. IndexedDB is scoped to the current site origin. Export writes a standard SB3 archive.

## Browser smoke test

With the webpack dev server running, use `node web/tests/host-smoke.mjs` from the repository root. The script uses Playwright from `tools/pixeldiff/node_modules` by default. Set `PLAYWRIGHT_MODULE` for an existing Playwright install, `CHROMIUM_PATH` for a cached Chromium executable, and `RUSTWARP_URL` for a nondefault dev server. The browser uses fixture responses for Scratch CDN assets and Chromium's simulated microphone.
