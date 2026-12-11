import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { useProfileStore, type OwnerProfile } from "../profile-store";

const ALICE: OwnerProfile = {
  displayName: "Alice",
  email: "",
  username: "alice",
  saved: true,
  prefilledFrom: null,
  updatedAt: 1,
};

/** A fetch whose answer the test releases. */
function pendingFetch() {
  let answer: (res: Response) => void = () => {};
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    (() => new Promise<Response>((resolve) => (answer = resolve))) as unknown as typeof fetch
  );
  return { spy, answer: (res: Response) => answer(res) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => useProfileStore.getState().reset());

describe("profile store", () => {
  test("an answer read under a session that has since ended is dropped", async () => {
    const { spy, answer } = pendingFetch();
    try {
      useProfileStore.getState().ensure();
      useProfileStore.getState().reset();
      answer(Response.json(ALICE));
      await flush();
      expect(useProfileStore.getState().profile).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test("a failed load is published, and retry fetches again", async () => {
    const spy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ message: "Service unavailable" }, { status: 503 })
    );
    try {
      useProfileStore.getState().ensure();
      await flush();
      expect(useProfileStore.getState().error).toBe("Service unavailable");
      // ensure() does not hammer a failing endpoint; retry() is explicit.
      useProfileStore.getState().ensure();
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockResolvedValueOnce(Response.json(ALICE));
      useProfileStore.getState().retry();
      await flush();
      expect(useProfileStore.getState()).toMatchObject({ profile: ALICE, error: null });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("review round 2: profile store", () => {
  test("a save answered after a reset (another sign-in) is discarded", () => {
    const token = useProfileStore.getState().session();
    useProfileStore.getState().reset();
    useProfileStore.getState().applySave(token, ALICE);
    expect(useProfileStore.getState().profile).toBeNull();
  });

  test("a save answered in the same session is applied", () => {
    const token = useProfileStore.getState().session();
    useProfileStore.getState().applySave(token, ALICE);
    expect(useProfileStore.getState().profile).toEqual(ALICE);
  });
});
