#!/usr/bin/env node
// Checks finished clips that were cut before 2026-12-11 (or any clip not yet checked) for completeness.
// Complete → cleared to post. Incomplete → status "incomplete", never posted.
//   node tools/recheck.mjs [max]      best clips first, tips before streamer clips (default 15, one Gemini call each)
import { writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkComplete } from './lib/gemini.mjs';
import { drafts, saveDraft, log } from './lib/clips.mjs';

const max = Number(process.argv[2] ?? 15);
const rank = (d) => (d.category === 'guide' ? 100 : 0) + (d.judge?.quality ?? 0) * 10 + (d.source.end - d.source.start) / 10;
const todo = drafts().filter((d) => d.status === 'approved' && d.source?.file && d.judge && d.judge.complete === undefined && d.media_url).sort((a, b) => rank(b) - rank(a)).slice(0, max);
const dir = mkdtempSync(join(tmpdir(), 'recheck-'));
let ok = 0, bad = 0;
for (const d of todo) {
  try {
    const len = d.source.end - d.source.start;
    let c;
    if (len < (d.category === 'guide' ? 11 : 6.5)) c = { complete: false, why: `only ${Math.round(len)} s` };
    else {
      const res = await fetch(d.media_url, { signal: AbortSignal.timeout(300_000) });
      if (!res.ok) throw new Error(`media ${res.status}`);
      const f = join(dir, `${d.id}.mp4`);
      writeFileSync(f, Buffer.from(await res.arrayBuffer()));
      c = await checkComplete(f, null, null, { hook: d.hook, tip: d.category === 'guide' });
      rmSync(f, { force: true });
    }
    d.judge.complete = c.complete; d.judge.complete_why = c.why;
    if (c.complete) ok++; else { bad++; d.status = 'incomplete'; }
    saveDraft(d);
    log(`${c.complete ? '✓' : '✗'} ${d.id} "${d.hook}" — ${c.why}`);
  } catch (e) { log(`${d.id}: check failed: ${e.message}`); }
}
rmSync(dir, { recursive: true, force: true });
log(`recheck: ${ok} complete, ${bad} incomplete, of ${todo.length}`);
