import { createHmac, timingSafeEqual } from 'node:crypto';

const mac = (secret: string, id: string) => createHmac('sha256', secret).update(id).digest('base64url');

/** A bidder's id plus our signature. Without the server's secret nobody can make one for somebody else. */
export const sign = (secret: string, id: string) => `${id}.${mac(secret, id)}`;

/** Returns the bidder id when the signature is ours, otherwise null. */
export function verify(secret: string, token: string | undefined): string | null {
  const dot = token?.lastIndexOf('.') ?? -1;
  if (!token || dot <= 0) return null;
  const id = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const good = Buffer.from(mac(secret, id));
  // timingSafeEqual: comparing takes the same time whether the first or the last letter is wrong.
  return given.length === good.length && timingSafeEqual(given, good) && /^[0-9a-f-]{36}$/.test(id) ? id : null;
}

export function cookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}
