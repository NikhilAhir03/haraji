/**
 * A bucket of tokens per key (an address, a bidder). It holds `burst` tokens and refills over `perMs`.
 * Returns how many seconds the caller must wait, 0 when the request may pass.
 */
export function rateLimiter(burst: number, perMs: number, now: () => number = Date.now, maxKeys = 20_000) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (key: string): number => {
    if (burst <= 0) return 0; // switched off
    const t = now();
    let b = buckets.get(key);
    if (!b) {
      // A flood of new keys must not eat all memory: forget the one we heard from longest ago.
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value!);
      b = { tokens: burst, at: t };
    } else {
      buckets.delete(key);
      b.tokens = Math.min(burst, b.tokens + ((t - b.at) / perMs) * burst);
      b.at = t;
    }
    buckets.set(key, b); // moves it to the end: the Map stays ordered by last use
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((((1 - b.tokens) / burst) * perMs) / 1000);
  };
}

/** One home connection owns a whole IPv6 block, so count the block and not each address in it. */
export const addressKey = (ip: string) => {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1]!;
  return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
};
