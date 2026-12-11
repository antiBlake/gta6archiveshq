// Buffer's free plan allows 3,000 API requests per 30 days (600/day). On 2026-12-07 our own nightly stats and
// retries used them all up and every post failed. Everything that talks to Buffer goes through here:
// after a "too many requests" answer we stop calling until Buffer says we may again.
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { env, ROOT } from './env.mjs';

const FILE = join(ROOT, 'state', 'buffer_blocked_until');
export const RESERVE = 600;   // requests always kept back for posting (stats stop before this)
export let remaining = null;  // left in the tightest 30-day window, as reported by Buffer

export function blockedUntil() {
  if (!existsSync(FILE)) return null;
  const t = new Date(readFileSync(FILE, 'utf8').trim());
  if (t > new Date()) return t;
  rmSync(FILE, { force: true });
  return null;
}

export async function buffer(query, variables) {
  if (!env.BUFFER_API_KEY) throw new Error('Missing BUFFER_API_KEY');
  const b = blockedUntil();
  if (b) throw new Error(`Buffer limit reached: blocked until ${b.toISOString()}`);
  const res = await fetch('https://api.buffer.com', {
    method: 'POST', headers: { authorization: `Bearer ${env.BUFFER_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(120_000),
  });
  const m = (res.headers.get('ratelimit') ?? '').match(/"30d"; r=(\d+)/);
  if (m) remaining = Number(m[1]);
  if (res.status === 429) {
    const wait = Math.max(60, Number(res.headers.get('retry-after')) || 900) + 60;
    const until = new Date(Date.now() + wait * 1000);
    writeFileSync(FILE, until.toISOString());
    throw new Error(`Buffer limit reached: blocked until ${until.toISOString()}`);
  }
  const data = await res.json();
  if (data.errors) throw new Error(`Buffer: ${JSON.stringify(data.errors).slice(0, 400)}`);
  return data.data;
}
