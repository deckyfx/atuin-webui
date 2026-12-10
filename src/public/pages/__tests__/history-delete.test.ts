import { describe, expect, test } from "bun:test";
import { dateBounds, describeHistoryDelete, describeHistoryDeleteFailure, localDayStart } from "../HistoryPage";
import { dropsConfirmation, scopeStale } from "../../lib/batch-delete";
import { HttpError } from "../../lib/http";

describe("history date bounds", () => {
  test("a valid local-day range passes through, To through the end of its day", () => {
    expect(dateBounds("2024-03-01", "2024-03-02")).toEqual({
      ok: true,
      from: new Date(2024, 2, 1).getTime(),
      to: new Date(2024, 2, 3).getTime(),
    });
  });

  test("empty fields set no bound", () => {
    expect(dateBounds("", "")).toEqual({ ok: true, from: undefined, to: undefined });
  });

  test("a From before the epoch is refused rather than sent as a negative bound", () => {
    const b = dateBounds("1969-12-31", "");
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.field).toBe("from");
  });

  test("a To past what the API can express is refused", () => {
    const b = dateBounds("", "2262-04-12");
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.field).toBe("to");
  });

  test("years below 100 are not read as 19xx", () => {
    // new Date(99, 0, 1) is 1999: this From would have passed as 1999.
    expect(new Date(localDayStart("0099-01-01") ?? 0).getFullYear()).toBe(99);
    expect(dateBounds("0099-01-01", "").ok).toBe(false);
  });
});

describe("history delete toast", () => {
  test("names each refused command with the server's own reason", () => {
    const text = describeHistoryDelete({
      deleted: 1,
      alreadyGone: 0,
      removedRows: 4,
      total: 2,
      refused: [{ command: "git push", message: "Refusing: atuin would delete 5 entries, history.db has 4." }],
    });
    expect(text).toContain("git push: Refusing: atuin would delete 5 entries");
    expect(text).not.toContain("longer commands");
    expect(text.startsWith("Deleted 1 of 2 commands (4 entries)")).toBe(true);
  });

  test("a clean batch says how many went", () => {
    expect(describeHistoryDelete({ deleted: 2, alreadyGone: 1, removedRows: 6, total: 3, refused: [] })).toBe(
      "Deleted 2 of 3 commands (6 entries); 1 already gone."
    );
  });

  test("tolerates a response without the optional counts", () => {
    expect(describeHistoryDelete({ deleted: 1, total: 1 })).toBe("Deleted 1 of 1 command (0 entries).");
  });
});

describe("a history delete's confirmation", () => {
  test("drops when atuin may have half done it, flagged on the batch or an item", () => {
    expect(dropsConfirmation(new HttpError(500, "x", { outcomeUnknown: true }))).toBe(true);
    expect(
      dropsConfirmation(new HttpError(500, "x", { refused: [{ command: "a", outcomeUnknown: true }] }))
    ).toBe(true);
    expect(scopeStale({ refused: [{ command: "a", scopeChanged: true }] })).toBe(true);
  });

  test("stays armed after a known refusal", () => {
    expect(dropsConfirmation(new HttpError(500, "x", { refused: [{ command: "a", message: "Refusing" }] }))).toBe(
      false
    );
  });
});

describe("a history delete the server refused outright", () => {
  test("lists each refused command after a summary that names none", () => {
    const err = new HttpError(500, "x", {
      message: "Nothing was deleted. None of the 2 commands could be deleted.",
      refused: [
        { command: "make", message: "Refusing: 3 longer commands match" },
        { command: "ls -la", message: "Skipped: could not confirm atuin's scope." },
      ],
    });
    const text = describeHistoryDeleteFailure(err);
    expect(text).toStartWith("Nothing was deleted.");
    expect(text).toContain("make");
    expect(text).toContain("ls -la");
    expect(text).toContain("could not confirm");
  });

  test("a single refusal's reason is already in the message", () => {
    const err = new HttpError(500, "x", {
      message: "Nothing was deleted. Refusing: 3 longer commands match",
      refused: [{ command: "make", message: "Refusing: 3 longer commands match" }],
    });
    expect(describeHistoryDeleteFailure(err)).toBe("Nothing was deleted. Refusing: 3 longer commands match");
  });
});
