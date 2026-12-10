// Checks that the tear toolchain itself works in CI.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

propTest(
  "reverse twice is identity",
  property(gen.array(gen.int({ min: 0, max: 10 }), { maxLength: 8 }), (xs) => {
    expect([...xs].reverse().reverse()).toEqual(xs);
  }),
);
