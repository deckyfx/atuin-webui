import { describe, expect, test } from "bun:test";
import { gridTicks, shownColumn } from "../viz";

describe("column chart gridlines", () => {
  test("max 1: the midpoint reads 0.5, not a second 1", () => {
    expect(gridTicks(1, 100, 0.8).map((t) => t.label)).toEqual(["1", "0.5"]);
  });

  test("an odd max labels the midpoint with its half, not a rounded count", () => {
    expect(gridTicks(7, 100, 0.8).map((t) => t.label)).toEqual(["7", "3.5"]);
    expect(gridTicks(1204, 100, 0.8).map((t) => t.label)).toEqual([(1204).toLocaleString(), (602).toLocaleString()]);
  });

  test("the lines sit at the full and half height of the plot", () => {
    const [top, mid] = gridTicks(4, 100, 0.8);
    expect(top?.top).toBeCloseTo(20);
    expect(mid?.top).toBeCloseTo(60);
  });
});

describe("column chart active column", () => {
  test("the pointer leaving falls back to the focused column", () => {
    expect(shownColumn(3, 1)).toBe(3);
    expect(shownColumn(null, 1)).toBe(1);
  });

  test("column 0 is a column, not an absence", () => {
    expect(shownColumn(null, 0)).toBe(0);
    expect(shownColumn(0, 4)).toBe(0);
  });

  test("neither hover nor focus shows nothing", () => {
    expect(shownColumn(null, null)).toBeNull();
  });
});
