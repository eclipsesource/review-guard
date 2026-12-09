/**
 * Sliding window rate limiter. Counts events per window and refuses one that
 * would exceed any of the configured limits. Used to rein in an agent that
 * uploads more images than a review plausibly needs.
 */

export interface RateLimit {
  max: number;
  windowMs: number;
}

export interface RateLimitExceeded {
  /** The limit that keeps the next event waiting longest. */
  limit: RateLimit;
  /** Time until the next event would be allowed. */
  retryAfterMs: number;
}

const UNITS: [ms: number, name: string][] = [
  [3_600_000, "hour"],
  [60_000, "minute"],
  [1_000, "second"],
];

/** A limit as text, e.g. "10 per minute". */
export function formatRateLimit(limit: RateLimit): string {
  const unit = UNITS.find(([ms]) => limit.windowMs === ms);
  return `${limit.max} per ${unit ? unit[1] : `${limit.windowMs / 1000} seconds`}`;
}

/** A wait as text, in seconds below two minutes and in minutes above. */
export function formatWait(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 120) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  return `${Math.ceil(seconds / 60)} minutes`;
}

export class RateLimiter {
  /** Times of recorded events, oldest first. */
  private readonly events: number[] = [];
  private readonly longestWindowMs: number;

  /**
   * The clock defaults to `performance.now()`, which is monotonic, so a
   * change of the system time cannot reset the limits.
   */
  constructor(
    private readonly limits: readonly RateLimit[],
    private readonly now: () => number = () => performance.now(),
  ) {
    this.longestWindowMs = Math.max(0, ...limits.map((limit) => limit.windowMs));
  }

  /**
   * Records an event if every limit allows it and returns null. Otherwise
   * records nothing and reports how long to wait.
   */
  tryAcquire(): RateLimitExceeded | null {
    const now = this.now();
    while (this.events.length > 0 && this.events[0] <= now - this.longestWindowMs) {
      this.events.shift();
    }

    let exceeded: RateLimitExceeded | null = null;
    for (const limit of this.limits) {
      const inWindow = this.events.filter((time) => time > now - limit.windowMs);
      if (inWindow.length < limit.max) continue;
      // The window frees up once enough of its events have aged out.
      const retryAfterMs = inWindow[inWindow.length - limit.max] + limit.windowMs - now;
      if (!exceeded || retryAfterMs > exceeded.retryAfterMs) {
        exceeded = { limit, retryAfterMs };
      }
    }

    if (!exceeded) this.events.push(now);
    return exceeded;
  }
}
