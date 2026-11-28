#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Assert the quantitative results of `crates/rw-app/examples/paper_minecraft.rs`.

The harness writes one PNG per stage frame plus `report.json`. This script is the CI gate: it
never opens an image, it only reads the numbers the harness measured (non-white pixel counts,
distinct 4-bit colour buckets, per-frame deltas, VM state), so a broken renderer or a dead input
path fails the build instead of producing a pretty picture nobody checks.

Thresholds are deliberately loose enough to survive a real project revision but tight enough to
catch the failures we care about:

* a blank / single-colour / all-white stage,
* assets that never reached the renderer,
* a green flag that starts no scripts,
* a title screen where "New Game" cannot be clicked,
* world generation that never finishes or stops before the 160x160 tile grid is filled,
* keyboard/mouse input that never reaches `scratch-vm` (every probe must be present),
* a frame the harness no longer dumps, or a PNG that is empty/not a PNG,
* any V8 exception, compile error or project-load error.

Usage: python3 tools/paper-minecraft/check_report.py artifacts/report.json
       python3 tools/paper-minecraft/check_report.py artifacts/report.json parity/parity.json  # + native↔TurboWarp parity
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

STAGE_PIXELS = 480 * 360

# --- expectations for griffpatch's "Paper Minecraft v11.7" (project 10128407) ---------------
MIN_TARGETS = 25
MIN_COSTUMES = 700
MIN_SOUNDS = 80
MIN_DRAWABLES = 25
# `_Level` is the whole 160x160 tile grid (25 600 entries). native-parity.mjs compares the exact
# length with the reference TurboWarp build; this bound catches a generation that stopped early
# without pinning a revision-dependent exact count in the native gate.
MIN_LEVEL_TILES = 20000
# The splash screen fills most of the stage with the painted Minecraft logo and menu buttons.
MIN_TITLE_NON_WHITE_FRACTION = 0.15
MIN_TITLE_DISTINCT_COLORS = 24
# A click has to move at least this many pixels before we believe it reached the project.
MIN_CLICK_CHANGED_PIXELS = 500
# At least this many of the six scripted input actions must visibly change the stage.
MIN_INPUTS_WITH_CHANGE = 2
MIN_INPUT_CHANGED_PIXELS = 200
# The last frame must still be a filled, shaded world scene.
MIN_FINAL_NON_WHITE_FRACTION = 0.40
MIN_FINAL_DISTINCT_COLORS = 64

# Frames the harness must always produce (world frames vary in count, so they are matched by
# suffix). A renamed/removed dump is a regression in the harness, not in the project.
REQUIRED_FRAMES = [
    "01-title",
    "02-world-options",
    "03-done-click",
    "16-input-walk_right_d",
    "17-input-walk_left_a",
    "18-input-jump_space",
    "19-input-up_w",
    "20-input-mouse-move",
    "21-input-world-click",
    "22-final",
]
REQUIRED_INPUTS = {
    "walk_right_d",
    "walk_left_a",
    "jump_space",
    "up_w",
    "mouse_move",
    "world_click",
}


class Failure(Exception):
    pass


def require(condition: bool, message: str) -> None:
    if not condition:
        raise Failure(message)


def load_report(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        raise Failure(f"report not found: {path} (did the harness crash?)")
    except json.JSONDecodeError as err:
        raise Failure(f"report is not valid JSON: {err}")


def check_load(report: dict) -> list[str]:
    lines = []
    load = report.get("load") or {}
    targets = load.get("targets", 0)
    costumes = load.get("costumes", 0)
    sounds = load.get("sounds", 0)
    lines.append(
        f"load: {targets} targets, {costumes} costumes, {sounds} sounds, "
        f"{load.get('sb3_bytes', 0)} bytes, {load.get('ms', 0)} ms, "
        f"compiler={load.get('compiler_enabled')}"
    )
    require(targets >= MIN_TARGETS, f"only {targets} targets loaded (expected >= {MIN_TARGETS})")
    require(
        costumes >= MIN_COSTUMES,
        f"only {costumes} costumes loaded (expected >= {MIN_COSTUMES}); assets are missing",
    )
    require(
        sounds >= MIN_SOUNDS,
        f"only {sounds} sounds loaded (expected >= {MIN_SOUNDS}); assets are missing",
    )
    require(load.get("sb3_bytes", 0) > 1_000_000, "project download is suspiciously small")
    require(load.get("compiler_enabled") is True, "TurboWarp JS compiler is disabled")

    renderer = report.get("renderer") or {}
    missing = renderer.get("missing_assets") or []
    require(not missing, f"{len(missing)} assets never reached the renderer: {missing[:5]}")
    blank = renderer.get("blank_costumes") or []
    require(
        not blank,
        f"{len(blank)} costumes rasterized to nothing (invisible sprites): {blank[:5]}",
    )
    thumbnails = renderer.get("costume_thumbnails", 0)
    expected_thumbnails = renderer.get("expected_thumbnails", 0)
    sound_buffers = renderer.get("sound_buffers", 0)
    expected_sounds = renderer.get("expected_sounds", 0)
    lines.append(
        f"assets: {thumbnails}/{expected_thumbnails} costume thumbnails, "
        f"{sound_buffers}/{expected_sounds} sound buffers, 0 blank costumes"
    )
    require(
        expected_thumbnails > 600,
        f"only {expected_thumbnails} costumes have drawable source content; the download looks "
        "incomplete",
    )
    require(
        thumbnails >= expected_thumbnails,
        f"{expected_thumbnails - thumbnails} costumes with drawable content produced no thumbnail",
    )
    require(
        sound_buffers >= expected_sounds,
        f"{expected_sounds - sound_buffers} targets produced no decoded sound buffer",
    )
    drawables = renderer.get("drawables", 0)
    skins = renderer.get("skins", 0)
    lines.append(f"renderer: {drawables} drawables, {skins} skins")
    require(
        drawables >= MIN_DRAWABLES,
        f"only {drawables} drawables after load (expected >= {MIN_DRAWABLES})",
    )
    require(skins > 0, "no skins were created in the stage renderer")
    return lines


def check_frames(report: dict, base_dir: Path) -> list[str]:
    lines = []
    frames = report.get("frames") or []
    require(len(frames) >= 6, f"only {len(frames)} stage frames were captured")

    title = frames[0]
    require(title.get("frame") == "01-title", f"unexpected first frame: {title.get('frame')}")
    pixels = title.get("width", 0) * title.get("height", 0)
    require(
        pixels == STAGE_PIXELS,
        f"stage frame is {title.get('width')}x{title.get('height')}, expected 480x360",
    )
    non_white = title.get("non_white_pixels", 0)
    colors = title.get("distinct_colors", 0)
    fraction = non_white / STAGE_PIXELS
    lines.append(
        f"title screen: {non_white} non-white px ({fraction:.1%}), {colors} distinct colours"
    )
    require(
        fraction >= MIN_TITLE_NON_WHITE_FRACTION,
        f"title screen is nearly blank: {fraction:.1%} non-white "
        f"(expected >= {MIN_TITLE_NON_WHITE_FRACTION:.0%})",
    )
    require(
        colors >= MIN_TITLE_DISTINCT_COLORS,
        f"title screen has only {colors} distinct colours "
        f"(expected >= {MIN_TITLE_DISTINCT_COLORS}); looks like a flat/solid render",
    )

    for frame in frames:
        require(
            frame.get("width") == 480 and frame.get("height") == 360,
            f"frame {frame.get('frame')} is {frame.get('width')}x{frame.get('height')}",
        )

    # Every frame the harness promises must be there, and the PNG it wrote must be a real image.
    names = {str(frame.get("frame")) for frame in frames}
    missing = [name for name in REQUIRED_FRAMES if name not in names]
    require(not missing, f"frames missing from the report: {missing}")
    world_frames = [f for f in frames if "-world-" in str(f.get("frame"))]
    require(len(world_frames) >= 1, "no world-generation frame was captured")
    for frame in frames:
        # The report records the path the harness wrote on its own host (macOS in CI); the parity
        # job re-runs this gate on Linux against the downloaded artifact, so fall back to the file
        # name next to report.json.
        recorded = Path(str(frame.get("png") or ""))
        path = recorded if recorded.is_file() else base_dir / recorded.name
        require(path.is_file(), f"frame PNG missing: {recorded} (looked for {path})")
        data = path.read_bytes()
        require(
            len(data) > 1000 and data[:8] == b"\x89PNG\r\n\x1a\n",
            f"frame PNG is empty or not a PNG: {path} ({len(data)} bytes)",
        )

    require(
        world_frames[-1].get("non_white_pixels", 0) >= STAGE_PIXELS // 2,
        "the generated world does not fill the stage",
    )
    final = frames[-1]
    require(str(final.get("frame")) == "22-final", f"last frame is {final.get('frame')}")
    final_fraction = final.get("non_white_pixels", 0) / STAGE_PIXELS
    lines.append(
        f"final frame: {final.get('non_white_pixels')} non-white px ({final_fraction:.1%}), "
        f"{final.get('distinct_colors')} distinct colours"
    )
    require(
        final_fraction >= MIN_FINAL_NON_WHITE_FRACTION,
        f"the final frame is mostly blank: {final_fraction:.1%} non-white "
        f"(expected >= {MIN_FINAL_NON_WHITE_FRACTION:.0%})",
    )
    require(
        final.get("distinct_colors", 0) >= MIN_FINAL_DISTINCT_COLORS,
        f"the final frame has only {final.get('distinct_colors')} distinct colours",
    )
    require(
        title.get("fingerprint") != final.get("fingerprint"),
        "the title screen and the final frame are the same image; the game never rendered",
    )
    return lines


def check_world(report: dict) -> list[str]:
    lines = []
    click = report.get("new_game_click")
    require(click is not None, "clicking the New Game button changed nothing on the stage")
    lines.append(
        f"new game click at canvas ({click.get('canvas_x'):.1f}, {click.get('canvas_y'):.1f}) "
        f"changed {click.get('changed_pixels')} px"
    )
    require(
        click.get("changed_pixels", 0) >= MIN_CLICK_CHANGED_PIXELS,
        "the New Game click barely changed the stage",
    )

    world = report.get("world_generation") or {}
    tiles = world.get("level_tiles") or 0
    lines.append(
        f"world generation: {world.get('frames')} frames / {world.get('ms')} ms, "
        f"done={world.get('done')}, level_tiles={tiles}, "
        f"max_threads={world.get('max_threads')}, threads={world.get('threads')}"
    )
    require(world.get("done") is True, "world generation never reached the running state")
    require(
        tiles >= MIN_LEVEL_TILES,
        f"the tile list has only {tiles} entries (expected the whole 160x160 grid, "
        f">= {MIN_LEVEL_TILES}); terrain generation stopped early",
    )
    progress = world.get("progress") or []
    require(len(progress) >= 2, "world generation reported fewer than two progress samples")
    require(
        (progress[-1].get("level_tiles") or 0) >= MIN_LEVEL_TILES,
        f"the last progress sample has only {progress[-1].get('level_tiles')} tiles",
    )
    require(
        (progress[0].get("level_tiles") or 0) <= (progress[-1].get("level_tiles") or 0),
        "the tile list shrank during generation",
    )
    require(
        (progress[-1].get("stage_sprite") or {}).get("costume") == "backdrop1",
        "`Stage Sprite` did not return to `backdrop1` after generation",
    )
    require(
        (progress[-1].get("stage_sprite") or {}).get("visible") is False,
        "`Stage Sprite` is still visible after generation",
    )
    require(
        (world.get("threads") or 0) >= 1,
        "no scratch-vm threads are alive after world generation",
    )

    clones = report.get("clones")
    lines.append(f"clones alive: {clones}")
    require(
        isinstance(clones, (int, float)) and clones >= 1,
        f"expected clone sprites after world generation, got {clones}",
    )
    return lines


def check_inputs(report: dict) -> list[str]:
    lines = []
    inputs = report.get("inputs") or []
    require(len(inputs) >= 4, f"only {len(inputs)} input probes ran")
    labels = {str(item.get("input")) for item in inputs}
    missing = sorted(REQUIRED_INPUTS - labels)
    require(not missing, f"input probes missing from the report: {missing}")
    changed = [item for item in inputs if item.get("changed_pixels", 0) >= MIN_INPUT_CHANGED_PIXELS]
    for item in inputs:
        lines.append(
            f"input {item.get('input')}: changed {item.get('changed_pixels')} px "
            f"(delta {item.get('mean_abs_delta', 0):.2f}), non-white "
            f"{item.get('non_white_pixels')}"
        )
    require(
        len(changed) >= MIN_INPUTS_WITH_CHANGE,
        f"only {len(changed)} of {len(inputs)} inputs changed the stage "
        f"(expected >= {MIN_INPUTS_WITH_CHANGE}); keyboard/mouse input is not reaching scratch-vm",
    )
    return lines


def check_health(report: dict) -> list[str]:
    lines = []
    diagnostics = report.get("diagnostics") or []
    require(not diagnostics, "harness reported diagnostics:\n  " + "\n  ".join(diagnostics))
    cloud = report.get("cloud") or {}
    lines.append(
        f"cloud: has_cloud_variables={cloud.get('has_cloud_variables')}, "
        f"provider_round_trip={cloud.get('provider_round_trip')}, "
        f"username={cloud.get('username')!r}"
    )
    # Paper Minecraft itself has no `☁` variables (verified from its project.json), so this
    # asserts the subsystem is coherent and the native provider installs/removes cleanly rather
    # than demanding cloud data that the project does not contain.
    require(
        isinstance(cloud.get("has_cloud_variables"), bool),
        "the runtime did not report a definite cloud-variable state",
    )
    require(
        cloud.get("provider_round_trip") is True,
        "installing the native cloud provider raised an error",
    )
    require(
        isinstance(cloud.get("username"), str) and cloud.get("username"),
        f"the runtime has no cloud username ({cloud.get('username')!r})",
    )
    audio = report.get("audio") or {}
    lines.append(f"audio: active voices {audio.get('active_voices')}")
    renderer_end = report.get("renderer_end") or {}
    lines.append(
        f"renderer at end: {renderer_end.get('drawables')} drawables, "
        f"{renderer_end.get('skins')} skins"
    )
    require(
        (renderer_end.get("drawables") or 0) > 0,
        "the stage renderer lost all drawables while the project ran",
    )
    threads = report.get("threads") or 0
    lines.append(f"threads alive at end: {threads}")
    require(threads <= 4000, f"{threads} scratch-vm threads alive; looks like a thread leak")
    lines.append(f"total wall time: {report.get('elapsed_ms')} ms")
    return lines


def check_parity(path: Path) -> list[str]:
    """Optional: assert the native↔TurboWarp parity report written by native-parity.mjs."""
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        raise Failure(f"parity report not found: {path}")
    except json.JSONDecodeError as err:
        raise Failure(f"parity report is not valid JSON: {err}")
    checks = data.get("checks") or []
    require(checks, "parity report contains no checks")
    failed = [item for item in checks if not item.get("passed")]
    require(
        not failed,
        "native↔TurboWarp parity failed:\n  "
        + "\n  ".join(f"{item.get('name')}: {item.get('detail')}" for item in failed[:6]),
    )
    diffs = data.get("diffs") or {}
    summary = ", ".join(
        f"{name} {diff.get('fraction', 0) * 100:.2f}%"
        for name, diff in diffs.items()
        if isinstance(diff, dict)
    )
    return [f"native↔TurboWarp parity: {len(checks)} checks, frame diffs: {summary or 'n/a'}"]


def main(argv: list[str]) -> int:
    path = Path(argv[1] if len(argv) > 1 else "artifacts/report.json")
    parity_path = Path(argv[2]) if len(argv) > 2 else None
    report = load_report(path)
    lines: list[str] = []
    try:
        lines.extend(check_load(report))
        lines.extend(check_frames(report, path.parent))
        for check in (check_world, check_inputs, check_health):
            lines.extend(check(report))
        if parity_path is not None:
            lines.extend(check_parity(parity_path))
    except Failure as err:
        for line in lines:
            print(f"  {line}")
        print(f"\nFAIL: {err}", file=sys.stderr)
        return 1
    print("Paper Minecraft native verification passed:")
    for line in lines:
        print(f"  {line}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
