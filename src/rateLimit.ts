/**
 * Simple in-memory per-principal token bucket. Deliberately crude for v1 —
 * good enough to stop one misbehaving gateway from degrading the service for
 * everyone else; not a distributed rate limiter. Revisit if nachos-server
 * ever runs as more than one process (state would need to move to Postgres
 * or Redis).
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastRefill: number }>();

  constructor(
    private readonly capacity: number = 60,
    private readonly refillPerSecond: number = 1,
  ) {}

  /** Returns true if the request is allowed, false if the principal is over budget. */
  tryConsume(principalId: string): boolean {
    const now = Date.now();
    const bucket = this.buckets.get(principalId) ?? { tokens: this.capacity, lastRefill: now };
    const elapsedSeconds = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSeconds * this.refillPerSecond);
    bucket.lastRefill = now;

    if (bucket.tokens < 1) {
      this.buckets.set(principalId, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.buckets.set(principalId, bucket);
    return true;
  }
}
