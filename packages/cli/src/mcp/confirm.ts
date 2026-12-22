import { randomUUID } from 'node:crypto';
import { CliError, EXIT } from '../errors.js';

export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

/** The most previews pending at a time, and the most bytes of attachments they hold in all (design 6.2). */
export const MAX_PENDING = 10;
export const MAX_PENDING_BYTES = 200 * 1024 * 1024;

export interface PendingLimits {
  entries: number;
  bytes: number;
}

/** The timer of the registry, as a test can replace it. The registry calls `unref` on what `set` gives back: the timer must not keep the process alive. */
export interface Timers {
  set(fn: () => void, ms: number): { unref(): unknown };
  clear(handle: unknown): void;
}

const REAL_TIMERS: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** What a token that cannot be used is told: it may be any of these, and what to do is the same. */
const UNKNOWN =
  'the confirmation token is unknown, already used, expired, or replaced by newer previews; preview again';
const EXPIRED = 'the confirmation token has expired (it is valid for 10 minutes); preview again';

/**
 * Single-use, short-lived tokens, each standing for one prepared write. Kept in memory only. What is pending is limited, because
 * a plan holds its attachments in memory: a new token first clears away the tokens that have run out, and then the oldest
 * pending ones, until the count and the bytes of all of them, the new one included, are within the limits. A dropped token is
 * unknown from then on, and nothing is sent for it.
 *
 * A token that has run out releases what it holds at once: every call (`issue`, `take`) clears away all of them, and a timer, that
 * does not keep the process alive, is set for the earliest expiry and set again for the next, so that nothing is held while nobody calls.
 */
export class ConfirmationRegistry<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number; bytes: number }>();
  private timer: unknown;

  constructor(
    private readonly now: () => Date,
    private readonly ttlMs = CONFIRMATION_TTL_MS,
    private readonly limits: PendingLimits = { entries: MAX_PENDING, bytes: MAX_PENDING_BYTES },
    private readonly timers: Timers = REAL_TIMERS,
  ) {}

  /** How many tokens are held, valid or not yet cleared away. */
  get size(): number {
    return this.entries.size;
  }

  /** Clears away every token that has run out at `now`, and sets the timer for the next one that will. */
  private sweep(now: number): void {
    this.release(now);
    this.arm(now);
  }

  private release(now: number): void {
    for (const [token, entry] of this.entries)
      if (entry.expiresAt <= now) this.entries.delete(token);
  }

  /** One timer, for the earliest expiry: the one that was set is replaced. Nothing is set while nothing is pending. */
  private arm(now: number): void {
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    if (this.entries.size === 0) return;
    // The clock is the wall clock, which can be set back, so the first entry is not taken for the earliest.
    const earliest = Math.min(...[...this.entries.values()].map((e) => e.expiresAt));
    // At least a millisecond: a timer can fire a moment before the clock reads what it was set for. And never longer than a token
    // lives: with the clock set back, `earliest - now` can be larger than a timer can take (2^31 - 1 ms, about 24.8 days), and Node
    // then fires it after 1 ms, again and again, with a warning each time. A timer that is early arms itself again.
    const timer = this.timers.set(
      () => this.sweep(this.now().getTime()),
      Math.min(this.ttlMs, Math.max(1, earliest - now)),
    );
    timer.unref();
    this.timer = timer;
  }

  /**
   * `bytes`: what the value holds in memory that counts against the limit (the attachments of a plan). A value that is larger than
   * the limit by itself is kept alone; the caller keeps what it holds within the limit (attachments are capped when they are read).
   */
  issue(value: T, bytes = 0): { token: string; expiresAt: string } {
    const now = this.now().getTime();
    this.release(now);
    let held = 0;
    for (const entry of this.entries.values()) held += entry.bytes;
    // A Map keeps the order of insertion, so the first entry is the oldest.
    for (const [token, entry] of this.entries) {
      if (this.entries.size + 1 <= this.limits.entries && held + bytes <= this.limits.bytes) break;
      this.entries.delete(token);
      held -= entry.bytes;
    }
    const token = randomUUID();
    const expiresAt = now + this.ttlMs;
    this.entries.set(token, { value, expiresAt, bytes });
    this.arm(now);
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * The value, once: the token is gone before this returns, with no `await` between the look and the removal, so that two calls
   * at the same time cannot both get it. An unknown, used, expired or dropped token is refused.
   */
  take(token: string): T {
    const entry = this.entries.get(token);
    this.entries.delete(token);
    const now = this.now().getTime();
    this.sweep(now);
    if (!entry) throw new CliError(UNKNOWN, EXIT.USAGE);
    if (entry.expiresAt <= now) throw new CliError(EXPIRED, EXIT.USAGE);
    return entry.value;
  }
}
