import { describe, expect, it } from "vitest";
import { formatRateLimit, formatWait, RateLimiter } from "../src/rate-limit.js";

const MINUTE = 60_000;
const HOUR = 3_600_000;

/** A limiter on a clock the test moves by hand. */
function limiterAt(limits: { max: number; windowMs: number }[]) {
  const clock = { now: 0 };
  return { limiter: new RateLimiter(limits, () => clock.now), clock };
}

function acquire(limiter: RateLimiter, times: number) {
  for (let i = 0; i < times; i++) {
    expect(limiter.tryAcquire()).toBeNull();
  }
}

describe("RateLimiter", () => {
  it("allows events up to the limit and refuses the next", () => {
    const { limiter } = limiterAt([{ max: 3, windowMs: MINUTE }]);
    acquire(limiter, 3);
    expect(limiter.tryAcquire()).toEqual({
      limit: { max: 3, windowMs: MINUTE },
      retryAfterMs: MINUTE,
    });
  });

  it("frees a slot exactly when the oldest event leaves the window", () => {
    const { limiter, clock } = limiterAt([{ max: 2, windowMs: MINUTE }]);
    acquire(limiter, 1);
    clock.now = 10_000;
    acquire(limiter, 1);

    clock.now = 30_000;
    expect(limiter.tryAcquire()?.retryAfterMs).toBe(30_000);
    clock.now = MINUTE - 1;
    expect(limiter.tryAcquire()?.retryAfterMs).toBe(1);
    clock.now = MINUTE;
    expect(limiter.tryAcquire()).toBeNull();
    // The second event still blocks until it ages out as well.
    expect(limiter.tryAcquire()?.retryAfterMs).toBe(10_000);
  });

  it("does not count refused events", () => {
    const { limiter, clock } = limiterAt([{ max: 1, windowMs: MINUTE }]);
    acquire(limiter, 1);
    for (let i = 0; i < 100; i++) {
      clock.now += 100;
      expect(limiter.tryAcquire()).not.toBeNull();
    }
    clock.now = MINUTE;
    expect(limiter.tryAcquire()).toBeNull();
  });

  describe("with a per minute and a per hour limit", () => {
    const limits = [
      { max: 10, windowMs: MINUTE },
      { max: 30, windowMs: HOUR },
    ];

    it("lets bursts through until the hourly limit is used up", () => {
      const { limiter, clock } = limiterAt(limits);
      acquire(limiter, 10);
      expect(limiter.tryAcquire()?.limit.windowMs).toBe(MINUTE);

      clock.now = MINUTE;
      acquire(limiter, 10);
      clock.now = 2 * MINUTE;
      acquire(limiter, 10);

      clock.now = 3 * MINUTE;
      expect(limiter.tryAcquire()).toEqual({ limit: limits[1], retryAfterMs: HOUR - 3 * MINUTE });

      clock.now = HOUR;
      acquire(limiter, 10);
    });

    it("reports the longest wait when both limits are exceeded", () => {
      const { limiter, clock } = limiterAt(limits);
      for (const start of [0, MINUTE, 2 * MINUTE]) {
        clock.now = start;
        acquire(limiter, 10);
      }
      clock.now = 2 * MINUTE + 5_000;
      expect(limiter.tryAcquire()).toEqual({
        limit: limits[1],
        retryAfterMs: HOUR - 2 * MINUTE - 5_000,
      });
    });
  });
});

describe("formatRateLimit", () => {
  it.each([
    [{ max: 10, windowMs: MINUTE }, "10 per minute"],
    [{ max: 30, windowMs: HOUR }, "30 per hour"],
    [{ max: 5, windowMs: 1_000 }, "5 per second"],
    [{ max: 5, windowMs: 90_000 }, "5 per 90 seconds"],
  ])("formats %o as %s", (limit, text) => {
    expect(formatRateLimit(limit)).toBe(text);
  });
});

describe("formatWait", () => {
  it.each([
    [1, "1 second"],
    [1_000, "1 second"],
    [1_001, "2 seconds"],
    [59_500, "60 seconds"],
    [119_000, "119 seconds"],
    [120_000, "2 minutes"],
    [HOUR - 3 * MINUTE, "57 minutes"],
  ])("formats %i ms as %s", (ms, text) => {
    expect(formatWait(ms)).toBe(text);
  });
});
