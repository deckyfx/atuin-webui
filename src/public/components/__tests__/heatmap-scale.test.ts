import { describe, expect, test } from "bun:test";
import { legendSteps, stepOf } from "../Heatmap";

/**
 * The legend must describe the shades actually drawn. It is derived from
 * stepOf, and these pin the two cases where an inverted closed form did not
 * agree with it.
 */
describe("heatmap legend", () => {
  test("max 25: the second shade starts at 1, despite float error in (1/5)^2", () => {
    expect(stepOf(1, 25)).toBe(1);
    expect(legendSteps(25)).toEqual([
      { step: 1, from: 1 },
      { step: 2, from: 4 },
      { step: 3, from: 9 },
      { step: 4, from: 16 },
    ]);
  });

  test("max 3: only the reachable shades are listed, each once", () => {
    expect([1, 2, 3].map((c) => stepOf(c, 3))).toEqual([2, 4, 4]);
    expect(legendSteps(3)).toEqual([
      { step: 2, from: 1 },
      { step: 4, from: 2 },
    ]);
  });

  test("every count is drawn in the shade whose legend range contains it", () => {
    for (let max = 1; max <= 300; max++) {
      const legend = legendSteps(max);
      for (let count = 1; count <= max; count++) {
        // The last legend entry starting at or below this count.
        const entry = legend.filter((l) => l.from <= count).at(-1);
        expect(entry?.step).toBe(stepOf(count, max));
      }
    }
  });

  test("an empty grid has no legend steps", () => {
    expect(legendSteps(0)).toEqual([]);
  });
});
