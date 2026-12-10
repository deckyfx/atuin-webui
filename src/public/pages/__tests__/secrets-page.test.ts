import { describe, expect, test } from "bun:test";
import { describeDelete, groupClickAdds, MAX_SELECTION, selectGroup } from "../SecretsPage";
import { dropsConfirmation } from "../../lib/batch-delete";
import { HttpError } from "../../lib/http";

describe("group selection", () => {
  const ids = Array.from({ length: MAX_SELECTION + 50 }, (_, i) => `id${i}`);

  test("a group larger than the limit clears on the click after it fills the selection", () => {
    const filled = selectGroup(new Set(), ids, groupClickAdds(new Set(), ids));
    expect(filled.size).toBe(MAX_SELECTION);
    expect(groupClickAdds(filled, ids)).toBe(false);
    expect(selectGroup(filled, ids, groupClickAdds(filled, ids)).size).toBe(0);
  });

  test("a partly selected group with room left adds the rest", () => {
    const small = ["a", "b", "c"];
    expect(groupClickAdds(new Set(["a"]), small)).toBe(true);
    expect(groupClickAdds(new Set(small), small)).toBe(false);
  });

  test("adds no more than one delete takes, most repeated first", () => {
    const next = selectGroup(new Set(), ids, true);
    expect(next.size).toBe(MAX_SELECTION);
    expect(next.has("id0")).toBe(true);
    expect(next.has(`id${MAX_SELECTION}`)).toBe(false);
  });

  test("counts what is already selected against the limit", () => {
    const next = selectGroup(new Set(["other1", "other2"]), ids, true);
    expect(next.size).toBe(MAX_SELECTION);
    expect(next.has("other1")).toBe(true);
  });

  test("deselecting removes the whole group", () => {
    const next = selectGroup(new Set(["id0", "id1", "keep"]), ids, false);
    expect([...next]).toEqual(["keep"]);
  });
});

describe("a failed delete's confirmation", () => {
  test("is dropped when atuin may have removed entries", () => {
    expect(dropsConfirmation(new HttpError(500, "x", { outcomeUnknown: true }))).toBe(true);
  });

  test("stays armed after a known failure or a transport error", () => {
    expect(dropsConfirmation(new HttpError(500, "x", { outcomeUnknown: false }))).toBe(false);
    expect(dropsConfirmation(new HttpError(500, "x"))).toBe(false);
    expect(dropsConfirmation(new TypeError("fetch failed"))).toBe(false);
  });
});

describe("delete toast", () => {
  test("names commands already gone apart from those deleted", () => {
    expect(
      describeDelete({ deleted: 0, alreadyGone: 1, removedRows: 0, total: 1, refused: [] })
    ).toBe("Deleted 0 of 1 command (0 entries); 1 already gone.");
    expect(
      describeDelete({ deleted: 2, alreadyGone: 0, removedRows: 5, total: 2, refused: [] })
    ).toBe("Deleted 2 of 2 commands (5 entries).");
  });
});
