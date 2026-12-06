#!/usr/bin/env node
// Re-uploads stuck drafts' local media to the current media host and schedules them hourly.
// usage: node tools/requeue.mjs <first slot ISO> ID [ID...]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { upload } from './publish.mjs';
import { ROOT } from './lib/env.mjs';
const [first, ...ids] = process.argv.slice(2);
let t = new Date(first);
for (const id of ids) {
  const p = join(ROOT, 'drafts', `${id}.json`);
  const d = JSON.parse(readFileSync(p, 'utf8'));
  if (['approved', 'published_buffer'].includes(d.status) && /github\.com/.test(d.media_url ?? '')) { console.log(`${id}: already requeued`); continue; }
  if (!existsSync(join(ROOT, d.media))) { console.log(`${id}: no local media, skipped`); continue; }
  try {
    d.media_url = (await upload(d.media)).url;
    if (d.media_x && existsSync(join(ROOT, d.media_x))) d.media_x_url = (await upload(d.media_x)).url;
  } catch (e) { console.log(`${id}: upload failed (${e.cause?.code ?? e.message.slice(0, 80)}), skipped`); continue; }
  const h = new Date(t.getTime() + 3600_000).getUTCHours();              // WAT hour; posting window 08-23
  if (h < 8) t.setUTCHours(7, 0, 0, 0);
  Object.assign(d, { status: 'approved', slot: t.toISOString().replace('.000Z', '+00:00'), buffer: {}, publish_platforms: undefined });
  writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
  console.log(`${id}: ${d.slot} ${d.media_url}`);
  t = new Date(t.getTime() + 3600_000);
  if (new Date(t.getTime() + 3600_000).getUTCHours() === 0) { t.setUTCDate(t.getUTCDate() + 1); t.setUTCHours(7, 0, 0, 0); }
}
