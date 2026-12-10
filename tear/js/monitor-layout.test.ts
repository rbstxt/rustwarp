// SPDX-License-Identifier: GPL-3.0-only
//
// Property tests for `web/monitor-layout.js`: the port of scratch-gui's monitor placement
// reducer (`reference/scratch-gui/src/reducers/monitor-layout.js:15-246`).
//
// What the port promises, and what `web/monitors.js` relies on:
//   - `getInitialPosition` always returns a rect of exactly the requested size, with
//     `lowerEnd = upperStart + (width, height)`.
//   - A monitor with a user-chosen position is put back there verbatim (`:155-161`).
//   - An auto-placed monitor never intersects a monitor already placed (`:164-232`), which is
//     the entire point of the candidate search.
//   - `remove` keeps the saved position, because a hidden monitor comes back where the user left
//     it (`:212-223`).
//   - `reset` forgets everything (`PROJECT_LOADED` in `web/monitors.js:180`).
//
// The random "plan C" fallback (`:236-247`) runs only when the screen is genuinely full, so the
// properties below keep the layouts small enough that the deterministic search always finds a
// spot; a layout that reached plan C would make them meaningless.
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import { createMonitorLayout } from "../../web/monitor-layout.js";

/** `PADDING` in `reference/scratch-gui/src/reducers/monitor-layout.js:149`. */
const PADDING = 5;

const widthGen = gen.int({min: 1, max: 60});
const heightGen = gen.int({min: 1, max: 24});
const coordGen = gen.int({min: 0, max: 400});

const rectOf = (upperStart, width, height) => ({
    upperStart,
    lowerEnd: {x: upperStart.x + width, y: upperStart.y + height},
});

const intersects = (a, b) =>
    a.upperStart.x < b.lowerEnd.x && b.upperStart.x < a.lowerEnd.x &&
    a.upperStart.y < b.lowerEnd.y && b.upperStart.y < a.lowerEnd.y;

// An empty layout puts the first monitor on the padding corner: the only candidate is `(0, 0)`
// and the rect it returns is offset by `PADDING` (`monitor-layout.js:92-93`).
propTest(
    "monitor-layout: the first monitor lands on the padding corner",
    property(widthGen, heightGen, (width, height) => {
        const layout = createMonitorLayout();
        expect(layout.getInitialPosition("m", width, height))
            .toEqual(rectOf({x: PADDING, y: PADDING}, width, height));
    }),
);

// Auto placement must keep clear of every monitor already on the stage, and must report the size
// the caller asked for.
propTest(
    "monitor-layout: auto-placed monitors never overlap and keep their size",
    property(
        gen.array(gen.tuple(widthGen, heightGen), {minLength: 1, maxLength: 3}),
        sizes => {
            const layout = createMonitorLayout();
            const placed = [];
            sizes.forEach(([width, height], index) => {
                const id = `m${index}`;
                const position = layout.getInitialPosition(id, width, height);
                expect(position.lowerEnd.x - position.upperStart.x).toBe(width);
                expect(position.lowerEnd.y - position.upperStart.y).toBe(height);
                for (const other of placed) expect(intersects(position, other)).toBe(false);
                layout.add(id, position.upperStart.x, position.upperStart.y, width, height, false);
                placed.push(position);
            });
        },
    ),
);

// `_addMonitorRect` records `{x, y}` in `savedMonitorPositions` when `savePosition` is set, and
// `getInitialPosition` prefers it before any candidate search (`monitor-layout.js:62-68`).
propTest(
    "monitor-layout: a saved position wins over auto placement",
    property(coordGen, coordGen, widthGen, heightGen, (x, y, width, height) => {
        const layout = createMonitorLayout();
        layout.add("m", x, y, 10, 10, true);
        expect(layout.getInitialPosition("m", width, height))
            .toEqual(rectOf({x, y}, width, height));
    }),
);

// `_moveMonitorRect` keeps the monitor's size and saves the new corner (`:69-103`).
propTest(
    "monitor-layout: a move keeps the size and saves the new corner",
    property(
        coordGen,
        coordGen,
        coordGen,
        coordGen,
        widthGen,
        heightGen,
        (x0, y0, x1, y1, width, height) => {
            const layout = createMonitorLayout();
            layout.add("m", x0, y0, width, height, false);
            layout.move("m", x1, y1);
            expect(layout.getInitialPosition("m", 7, 9))
                .toEqual(rectOf({x: x1, y: y1}, 7, 9));
        },
    ),
);

// A monitor that hides and comes back must reappear where it was: `_removeMonitorRect` deletes
// the rect but keeps `savedMonitorPositions` (`:212-223`).
propTest(
    "monitor-layout: removing a monitor keeps its saved position",
    property(coordGen, coordGen, widthGen, heightGen, (x, y, width, height) => {
        const layout = createMonitorLayout();
        layout.add("m", x, y, width, height, true);
        expect(layout.has("m")).toBe(true);
        layout.remove("m");
        expect(layout.has("m")).toBe(false);
        expect(layout.getInitialPosition("m", width, height))
            .toEqual(rectOf({x, y}, width, height));
    }),
);

// `reset()` is what `PROJECT_LOADED` calls (`web/monitors.js:180`); nothing may survive it.
propTest(
    "monitor-layout: reset forgets rects and saved positions",
    property(coordGen, coordGen, widthGen, heightGen, (x, y, width, height) => {
        const layout = createMonitorLayout();
        layout.add("m", x, y, width, height, true);
        layout.move("m", x, y);
        layout.reset();
        expect(layout.has("m")).toBe(false);
        expect(layout.getInitialPosition("m", width, height))
            .toEqual(rectOf({x: PADDING, y: PADDING}, width, height));
    }),
);

// `move` on an unknown id only remembered the position upstream too (`:69-73` logs an error and
// returns the state); the Rust port saves it instead, which is what makes a moved monitor keep
// its spot when it is hidden and re-shown.
test("monitor-layout: a move before add still saves the position", () => {
    const layout = createMonitorLayout();
    layout.move("m", 40, 60);
    expect(layout.getInitialPosition("m", 10, 10))
        .toEqual(rectOf({x: 40, y: 60}, 10, 10));
});

// `resize` replaces only the lower end of a known rect (`:105-133`); an unknown id is ignored, so
// a stale resize from a removed monitor must not create an entry that later blocks placement.
test("monitor-layout: resize ignores an unknown id", () => {
    const layout = createMonitorLayout();
    layout.resize("ghost", 100, 100);
    // The ghost must not occupy the corner: the first real monitor still lands on it.
    expect(layout.getInitialPosition("m", 20, 20))
        .toEqual(rectOf({x: PADDING, y: PADDING}, 20, 20));
});
