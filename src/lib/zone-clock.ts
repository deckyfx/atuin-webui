/**
 * Wall-clock bucketing in an arbitrary IANA time zone.
 *
 * The browser sends its zone name (e.g. "Europe/Berlin"), not an offset. A
 * single offset is wrong for any history that spans a DST change: bucketing a
 * year of commands at today's +01:00 files every summer command an hour early,
 * which is exactly the distortion an hour-of-day chart exists to avoid. SQLite
 * has no zone database (its 'localtime' is the *server's* zone), so the
 * conversion happens here, with the zone rules Bun already ships via Intl.
 *
 * SQL groups rows into fixed 15-minute UTC slots and this maps each slot to a
 * local date / weekday / hour. Fifteen minutes because every offset in use
 * today is a multiple of it (India +05:30, Nepal +05:45, Chatham +12:45) and
 * transitions fall on those boundaries, so a slot never straddles two local
 * hours. Hour-wide slots would smear half of every Indian hour into the next.
 *
 * Historical offsets that were not (Africa/Monrovia at -00:44:30 until 1972,
 * other local mean times before about 1970) can file a command in the
 * neighbouring hour. Deliberately not handled: atuin did not exist then, so
 * no history it recorded can be that old, and exact bucketing would give up
 * the grouped SQL for every query to cover data that cannot occur.
 */

/** Width of one SQL bucket, in nanoseconds (atuin's timestamp unit). */
export const SLOT_NS = 900_000_000_000;

/** Width of one SQL bucket, in milliseconds. */
export const SLOT_MS = 900_000;

const DAY_MS = 86_400_000;

/**
 * True when the runtime recognises `tz` as an IANA zone (or "UTC").
 *
 * Offset identifiers such as `+00:01` are refused although Intl accepts them:
 * an offset that is not a multiple of 15 minutes would split a slot across
 * two local hours, and a fixed offset is the DST distortion this module
 * exists to avoid. Every IANA name starts with a letter.
 */
export function isValidTimeZone(tz: string): boolean {
  if (tz.startsWith("+") || tz.startsWith("-")) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** A moment expressed in the zone's wall clock. */
export interface LocalParts {
  /** Calendar date, YYYY-MM-DD. */
  date: string;
  /** 0 = Sunday … 6 = Saturday, as Date#getDay. */
  weekday: number;
  /** 0–23. */
  hour: number;
}

/**
 * Converts instants to wall-clock parts in one zone.
 *
 * Offsets are cached per UTC day: Intl formatting is the expensive part, and
 * a history has far more 15-minute slots than days. A day whose offset is the
 * same at both ends has no transition inside it (zones change at most twice a
 * year); only the two transition days per year are resolved slot by slot.
 */
export class ZoneClock {
  private readonly fmt: Intl.DateTimeFormat;
  /** UTC day number → its constant offset, or null when it holds a transition. */
  private readonly dayOffsets = new Map<number, number | null>();

  constructor(readonly timeZone: string) {
    this.fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      // h23, not hour12:false: the latter renders midnight as "24" in some
      // engines, which would put it on the wrong day.
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  /** The zone's UTC offset at `epochMs`, in milliseconds (east positive). */
  private rawOffset(epochMs: number): number {
    const p: Record<string, number> = {};
    for (const part of this.fmt.formatToParts(new Date(epochMs))) {
      if (part.type !== "literal") p[part.type] = Number(part.value);
    }
    const wall = Date.UTC(
      p["year"] ?? 1970,
      (p["month"] ?? 1) - 1,
      p["day"] ?? 1,
      p["hour"] ?? 0,
      p["minute"] ?? 0,
      p["second"] ?? 0
    );
    // Compared at whole-second precision, because the formatted wall clock
    // drops the milliseconds.
    return wall - Math.floor(epochMs / 1000) * 1000;
  }

  /** Offset at `epochMs`, using the per-day cache where it is safe to. */
  offsetMs(epochMs: number): number {
    const day = Math.floor(epochMs / DAY_MS);
    let cached = this.dayOffsets.get(day);
    if (cached === undefined) {
      const start = this.rawOffset(day * DAY_MS);
      const end = this.rawOffset(day * DAY_MS + DAY_MS - 1);
      cached = start === end ? start : null;
      this.dayOffsets.set(day, cached);
    }
    return cached ?? this.rawOffset(epochMs);
  }

  /**
   * The zone's offset over `fromMs`..`toMs` as runs of one offset each,
   * oldest first: each applies from its `fromMs` until the next one's.
   *
   * Walked a UTC day at a time on the per-day cache; only a day with a
   * transition inside it is stepped slot by slot (transitions fall on slot
   * boundaries). A history with DST has about two runs a year.
   */
  offsetRuns(fromMs: number, toMs: number): Array<{ fromMs: number; offsetMs: number }> {
    const runs: Array<{ fromMs: number; offsetMs: number }> = [];
    const add = (at: number, offset: number) => {
      if (runs.at(-1)?.offsetMs !== offset) runs.push({ fromMs: at, offsetMs: offset });
    };
    for (let day = Math.floor(fromMs / DAY_MS); day <= Math.floor(toMs / DAY_MS); day++) {
      const start = day * DAY_MS;
      const offset = this.offsetMs(start);
      if (this.dayOffsets.get(day) !== null) {
        add(start, offset);
        continue;
      }
      for (let at = start; at < start + DAY_MS; at += SLOT_MS) add(at, this.rawOffset(at));
    }
    return runs;
  }

  /** Wall-clock date, weekday and hour of `epochMs` in this zone. */
  parts(epochMs: number): LocalParts {
    const local = new Date(epochMs + this.offsetMs(epochMs));
    return {
      date: local.toISOString().slice(0, 10),
      weekday: local.getUTCDay(),
      hour: local.getUTCHours(),
    };
  }

  /**
   * The `days` calendar dates ending today in this zone, oldest first.
   *
   * Stepped on a UTC-noon calendar rather than by subtracting 24h from now:
   * a local day can be 23 or 25 hours long, and stepping in fixed hours from
   * a time near midnight skips or repeats a date across a transition.
   */
  recentDates(nowMs: number, days: number): string[] {
    const today = this.parts(nowMs).date;
    const [y, m, d] = today.split("-").map(Number) as [number, number, number];
    const noon = Date.UTC(y, m - 1, d, 12);
    const out: string[] = [];
    for (let i = days - 1; i >= 0; i--) {
      out.push(new Date(noon - i * DAY_MS).toISOString().slice(0, 10));
    }
    return out;
  }
}
