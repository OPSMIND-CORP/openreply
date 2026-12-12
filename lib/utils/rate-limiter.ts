/**
 * Rate Limiter
 *
 * Redis-based rate limiter for Instagram private replies.
 *
 * The cap matches Meta's documented limit for this exact call: 750 private
 * replies per hour per Instagram professional account, for comments on posts
 * and reels. Exceeding it risks 429s and app-level restrictions, so the worker
 * requeues rather than pushing through.
 * https://developers.facebook.com/docs/graph-api/overview/rate-limiting/
 *
 * Note this is a hard ceiling with no headroom. If Meta throttles before the
 * documented limit, or other calls on the same account share the bucket, lower
 * this value.
 */

import Redis from "ioredis";

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(raw) ? Math.min(max, Math.max(min, raw)) : fallback;
}

// Meta documents 750 private replies/hour, but in practice an account can be
// throttled (error 613) well below that — e.g. ~120-140 comments/hour on a
// viral reel when each comment also gets a public reply. Tune per deployment.
const RATE_LIMIT_MAX = envInt("IG_PRIVATE_REPLY_HOURLY_LIMIT", 750, 1, 750);
const RATE_LIMIT_WINDOW = 3600; // 1 hour in seconds
const REQUEUE_DELAY_MS = 30 * 60 * 1000; // 30 minutes
// How many times a comment may be pushed back (our hourly cap or a Meta
// throttle) before it is given up. Private replies stay possible for 7 days.
const MAX_REQUEUE_ATTEMPTS = envInt("IG_RATE_LIMIT_MAX_REQUEUES", 3, 1, 200);
// After Meta throttles an account, pause every DM for it this long.
const META_COOLDOWN_MS = envInt("IG_META_COOLDOWN_MINUTES", 20, 1, 240) * 60 * 1000;
// Throttles in a row double the pause (20 → 40 → 80 … min) up to this ceiling.
// A long Meta block (hours) answers every early probe with another 613, and
// probing every 20 min can keep the block alive; backing off lets it expire.
const META_COOLDOWN_MAX_MS =
  Math.max(
    envInt("IG_META_COOLDOWN_MAX_MINUTES", 240, 1, 24 * 60) * 60 * 1000,
    envInt("IG_META_COOLDOWN_MINUTES", 20, 1, 240) * 60 * 1000
  );

let redis: Redis | null = null;

function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // required by BullMQ
    });
  }
  return redis;
}

export interface RateLimitResult {
  allowed: boolean;
  currentCount: number;
  remainingDMs: number;
  shouldRequeue: boolean;
  requeueDelayMs: number;
  shouldSkip: boolean;
  reserved: boolean;
}

const RESERVE_DM_SLOT_SCRIPT = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local max = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

if current >= max then
  return {0, current, 0}
end

local next_count = redis.call("INCR", KEYS[1])
if next_count == 1 then
  redis.call("EXPIRE", KEYS[1], ttl)
end

return {1, next_count, max - next_count}
`;

function toScriptNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number.parseInt(value, 10);
  return 0;
}

function blockedResult(
  count: number,
  requeueAttempt: number
): RateLimitResult {
  if (requeueAttempt >= MAX_REQUEUE_ATTEMPTS) {
    return {
      allowed: false,
      currentCount: count,
      remainingDMs: 0,
      shouldRequeue: false,
      requeueDelayMs: 0,
      shouldSkip: true,
      reserved: false,
    };
  }

  return {
    allowed: false,
    currentCount: count,
    remainingDMs: 0,
    shouldRequeue: true,
    requeueDelayMs: REQUEUE_DELAY_MS,
    shouldSkip: false,
    reserved: false,
  };
}

/**
 * Check if an Instagram account is within its DM rate limit.
 *
 * Uses a Redis counter with a 1-hour TTL per account.
 * Key pattern: `rate:dm:{instagramAccountId}`
 *
 * @param instagramAccountId - The Instagram account ID to check
 * @param requeueAttempt - How many times this job has been requeued (0 = first attempt)
 * @returns Rate limit result with action recommendations
 */
export async function checkRateLimit(
  instagramAccountId: string,
  requeueAttempt: number = 0
): Promise<RateLimitResult> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;

  const currentCount = await client.get(key);
  const count = currentCount ? parseInt(currentCount, 10) : 0;

  if (count >= RATE_LIMIT_MAX) {
    // Over the limit
    if (requeueAttempt >= MAX_REQUEUE_ATTEMPTS) {
      // Exceeded max requeue attempts — skip this DM
      return {
        allowed: false,
        currentCount: count,
        remainingDMs: 0,
        shouldRequeue: false,
        requeueDelayMs: 0,
        shouldSkip: true,
        reserved: false,
      };
    }

    return {
      allowed: false,
      currentCount: count,
      remainingDMs: 0,
      shouldRequeue: true,
      requeueDelayMs: REQUEUE_DELAY_MS,
      shouldSkip: false,
      reserved: false,
    };
  }

  return {
    allowed: true,
    currentCount: count,
    remainingDMs: RATE_LIMIT_MAX - count,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: false,
  };
}

/**
 * Minimum gap between two private replies of the same account. Meta throttles
 * bursts (613) well below the hourly cap, and every throttle pauses the account
 * for META_COOLDOWN_MS, so a steady drip delivers far more per hour than letting
 * the worker fire as fast as the hourly counter allows. 0 = no pacing.
 */
export const DM_MIN_INTERVAL_MS =
  envInt("IG_DM_MIN_INTERVAL_SECONDS", 0, 0, 3600) * 1000;

/**
 * Comments younger than this jump the line: a commenter who wrote a minute ago
 * is still in the app waiting for the DM. Older ones drain when there is room.
 */
export const DM_FRESH_WINDOW_MS =
  envInt("IG_DM_FRESH_MINUTES", 15, 1, 24 * 60) * 60 * 1000;

/**
 * Adaptive pace (AIMD). The gap between two private replies starts at
 * DM_MIN_INTERVAL_MS and moves with what Instagram tolerates for the account:
 * a throttle widens it (×1.3), and once the account has been calm for an hour
 * it narrows a little (×0.9, at most every 30 min). It never goes below the
 * floor nor above the ceiling, so a viral reel drains at the fastest steady
 * rate the account allows without hitting the multi-hour blocks that bursts
 * trigger.
 */
export const DM_INTERVAL_FLOOR_MS =
  Math.min(
    envInt("IG_DM_INTERVAL_FLOOR_SECONDS", 26, 1, 3600) * 1000,
    Math.max(DM_MIN_INTERVAL_MS, 1000)
  );
export const DM_INTERVAL_CEIL_MS =
  Math.max(
    envInt("IG_DM_INTERVAL_CEIL_SECONDS", 120, 1, 3600) * 1000,
    DM_MIN_INTERVAL_MS
  );
const CALM_BEFORE_SPEEDUP_MS =
  envInt("IG_DM_SPEEDUP_AFTER_MINUTES", 60, 1, 24 * 60) * 60 * 1000;
const SPEEDUP_EVERY_MS = 30 * 60 * 1000;

const intervalKey = (id: string) => `rate:dm:interval:${id}`;
const calmKey = (id: string) => `rate:dm:calm:${id}`;
const speedupKey = (id: string) => `rate:dm:speedup:${id}`;

const PACE_SCRIPT = `
local interval = tonumber(redis.call("GET", KEYS[2]) or ARGV[2])
local last = tonumber(redis.call("GET", KEYS[1]) or "0")
local now = tonumber(ARGV[1])
if now - last >= interval then
  redis.call("SET", KEYS[1], now, "PX", interval * 4)
  return 0
end
return interval - (now - last)
`;

/**
 * Take the account's next send slot. Returns 0 when this job may send now, or
 * the milliseconds until the next free slot (the caller defers the job).
 */
export async function claimPaceSlot(instagramAccountId: string): Promise<number> {
  if (DM_MIN_INTERVAL_MS <= 0) return 0;
  const result = await getRedis().eval(
    PACE_SCRIPT,
    2,
    `rate:dm:pace:${instagramAccountId}`,
    intervalKey(instagramAccountId),
    Date.now(),
    DM_MIN_INTERVAL_MS
  );
  return Math.max(0, toScriptNumber(result));
}

/** Current gap between two DMs of the account, in milliseconds. */
export async function currentDMInterval(instagramAccountId: string): Promise<number> {
  const raw = await getRedis().get(intervalKey(instagramAccountId));
  const value = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(value) ? value : DM_MIN_INTERVAL_MS;
}

/** Next gap after a throttle: wider, capped at the ceiling. */
export function slowerInterval(intervalMs: number): number {
  return Math.min(DM_INTERVAL_CEIL_MS, Math.round(intervalMs * 1.3));
}

/** Next gap after a calm hour: a little narrower, never below the floor. */
export function fasterInterval(intervalMs: number): number {
  return Math.max(DM_INTERVAL_FLOOR_MS, Math.round(intervalMs * 0.9));
}

/** Instagram throttled the account: send more slowly from now on. */
export async function slowDownPace(instagramAccountId: string): Promise<number> {
  if (DM_MIN_INTERVAL_MS <= 0) return 0;
  const next = slowerInterval(await currentDMInterval(instagramAccountId));
  const client = getRedis();
  await client.set(intervalKey(instagramAccountId), String(next), "EX", 7 * 24 * 3600);
  return next;
}

/**
 * A DM went through. After an hour without throttles, narrow the gap a little
 * (at most once every 30 min). Returns the new gap when it changed, else 0.
 */
export async function notePaceSuccess(instagramAccountId: string): Promise<number> {
  if (DM_MIN_INTERVAL_MS <= 0) return 0;
  const client = getRedis();
  if ((await client.exists(calmKey(instagramAccountId))) > 0) return 0;
  const current = await currentDMInterval(instagramAccountId);
  const next = fasterInterval(current);
  if (next >= current) return 0;
  const won = await client.set(speedupKey(instagramAccountId), "1", "PX", SPEEDUP_EVERY_MS, "NX");
  if (won !== "OK") return 0;
  await client.set(intervalKey(instagramAccountId), String(next), "EX", 7 * 24 * 3600);
  return next;
}

const replyCooldownKey = (instagramAccountId: string) =>
  `rate:reply:cooldown:${instagramAccountId}`;

/** Public comment replies hit Meta's limit: stop posting them for a while. */
export async function startPublicReplyCooldown(
  instagramAccountId: string,
  ms: number = META_COOLDOWN_MS
): Promise<void> {
  await getRedis().set(replyCooldownKey(instagramAccountId), "1", "PX", ms);
}

export async function publicReplyCooldownRemaining(
  instagramAccountId: string
): Promise<number> {
  const ttl = await getRedis().pttl(replyCooldownKey(instagramAccountId));
  return ttl > 0 ? ttl : 0;
}

const cooldownKey = (instagramAccountId: string) => `rate:dm:cooldown:${instagramAccountId}`;

const throttleCountKey = (instagramAccountId: string) =>
  `rate:dm:throttles:${instagramAccountId}`;

/** Pause for the n-th throttle in a row: base × 2^(n-1), capped. */
export function metaCooldownFor(consecutiveThrottles: number): number {
  const n = Math.max(1, consecutiveThrottles);
  return Math.min(META_COOLDOWN_MAX_MS, META_COOLDOWN_MS * 2 ** Math.min(n - 1, 16));
}

/**
 * Meta throttled this account (error 613 / 4 / 17 / 32): pause every DM for it
 * so the other queued jobs don't keep hitting the API and extend the block.
 * Each throttle in a row (no successful send in between) doubles the pause.
 * Returns the pause applied, in milliseconds.
 */
export async function startMetaCooldown(
  instagramAccountId: string,
  ms?: number
): Promise<number> {
  const client = getRedis();
  let pause = ms;
  if (pause === undefined) {
    const key = throttleCountKey(instagramAccountId);
    const count = await client.incr(key);
    await client.expire(key, 24 * 3600);
    pause = metaCooldownFor(count);
  }
  await client.set(cooldownKey(instagramAccountId), "1", "PX", pause);
  // The calm hour that allows speeding up again counts from the end of the
  // pause, so a lifted block never resumes straight into a faster pace.
  await client.set(calmKey(instagramAccountId), "1", "PX", pause + CALM_BEFORE_SPEEDUP_MS);
  return pause;
}

/** A DM went through: the next throttle starts again from the base pause. */
export async function clearMetaThrottles(instagramAccountId: string): Promise<void> {
  await getRedis().del(throttleCountKey(instagramAccountId));
}

/** Milliseconds left of the Meta cooldown for this account (0 = none). */
export async function metaCooldownRemaining(
  instagramAccountId: string
): Promise<number> {
  const ttl = await getRedis().pttl(cooldownKey(instagramAccountId));
  return ttl > 0 ? ttl : 0;
}

/**
 * Atomically reserve a DM send slot for an Instagram account.
 * This is the worker-safe path; it prevents concurrent jobs from all passing
 * the rate-limit check before any of them increments the Redis counter.
 */
export async function reserveDMSlot(
  instagramAccountId: string,
  requeueAttempt: number = 0
): Promise<RateLimitResult> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;

  const result = await client.eval(
    RESERVE_DM_SLOT_SCRIPT,
    1,
    key,
    RATE_LIMIT_MAX,
    RATE_LIMIT_WINDOW
  );
  const values = Array.isArray(result) ? result : [];
  const allowedFlag = toScriptNumber(values[0]);
  const count = toScriptNumber(values[1]);
  const remaining = toScriptNumber(values[2]);

  if (allowedFlag !== 1) {
    return blockedResult(count, requeueAttempt);
  }

  return {
    allowed: true,
    currentCount: count,
    remainingDMs: remaining,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  };
}

/**
 * Backwards-compatible helper for tests and admin scripts.
 * Prefer reserveDMSlot in workers.
 */
export async function incrementDMCounter(
  instagramAccountId: string
): Promise<number> {
  const result = await reserveDMSlot(instagramAccountId, MAX_REQUEUE_ATTEMPTS);
  return result.currentCount;
}

/**
 * Get the current DM count for an Instagram account.
 */
export async function getCurrentDMCount(
  instagramAccountId: string
): Promise<number> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;
  const count = await client.get(key);
  return count ? parseInt(count, 10) : 0;
}

/**
 * Reset the rate limiter for an account (useful for testing).
 */
export async function resetRateLimit(
  instagramAccountId: string
): Promise<void> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;
  await client.del(key);
}

// Export constants for use in tests
export { RATE_LIMIT_MAX, RATE_LIMIT_WINDOW, REQUEUE_DELAY_MS, MAX_REQUEUE_ATTEMPTS, META_COOLDOWN_MS, META_COOLDOWN_MAX_MS };
