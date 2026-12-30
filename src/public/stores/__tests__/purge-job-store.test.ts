import { describe, expect, spyOn, test } from "bun:test";
import { usePurgeJobStore } from "../purge-job-store";

describe("purge job store clock", () => {
  test("a slow answer is not taken for clock skew: the offset is measured from when the read was sent", async () => {
    let now = 10_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let answer: (res: Response) => void = () => {};
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (() => new Promise<Response>((resolve) => (answer = resolve))) as unknown as typeof fetch
    );
    try {
      const done = usePurgeJobStore.getState().refresh();
      // The server read its clock 10 ms after the request left (clocks in
      // step); the answer took a full second more to arrive.
      now = 11_010;
      answer(Response.json({ job: null, queue: [], recent: [], now: 10_010 }));
      await done;
      // In step to within the transit time, and never behind: a job that
      // ended at 9,500, before a page opened at 10,000, stays before it.
      const offset = usePurgeJobStore.getState().clockOffset;
      expect(offset).toBe(10);
      expect(9_500 < 10_000 + offset).toBe(true);
    } finally {
      clock.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
