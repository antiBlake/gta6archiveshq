#!/usr/bin/env node
// GTA 5 vs GTA 6 comparisons (owner request, 2026-12-11). Runs on the Mac (clipper calls it), one a day.
// Takes a comparison video, lets Gemini pick the 3 best same-thing-in-both-games pairs, and rebuilds them in our own
// format: GTA 5 on top, GTA 6 underneath, playing at the same time. Every pair runs to its result, then a fresh Gemini
// viewing checks the labels and that each pair is complete; bad pairs are removed and the video needs at least 2.
//   node tools/compare.mjs            (respects the schedule)
//   node tools/compare.mjs --force    (make one now)
//   node tools/compare.mjs --force --dry   (no upload, no draft: just the file)

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, env } from './lib/env.mjs';
import { upload } from './publish.mjs';
import { riskReasons } from './lib/risk.mjs';
import { findComparisons, checkComparison } from './lib/gemini.mjs';
import { BIN, STATE, log, sh, tool, readJSON, drafts, saveDraft, nextSlot, captionsFor, plainText, ytdlp, ytPausedUntil } from './lib/clips.mjs';

const force = process.argv.includes('--force'), dry = process.argv.includes('--dry');
const lastF = join(STATE, 'last_comparison'), usedF = join(STATE, 'compare_used.json');
const last = existsSync(lastF) ? new Date(readFileSync(lastF, 'utf8')) : new Date(0);
const waiting = drafts().filter((d) => d.category === 'comparison' && d.status === 'approved' && !d.buffer?.youtube);
if (!env.GEMINI_API_KEY || (!force && (Date.now() - last < 20 * 3600_000 || waiting.length >= 4))) { console.log('compare: not due'); process.exit(0); }
if (ytPausedUntil()) { console.log('compare: not due (YouTube paused after a bot check)'); process.exit(0); }
if (!dry) writeFileSync(lastF, new Date().toISOString());   // also counts failed tries, so a bad day doesn't loop every 15 min

const YT = (args) => ytdlp(['--no-warnings', '--socket-timeout', '20', '--retries', '5', '--fragment-retries', '5', '--ffmpeg-location', BIN, ...args], { timeout: 600_000 });
const sources = readJSON(join(ROOT, 'channels.json'), []).filter((c) => c.type === 'comparison');
const used = readJSON(usedF, {});   // videoId -> { uses, features: [], bad }
const BAD = /leak|mods?\b|concept|trailer|fan.?made|remake|rdr|red dead|gta ?(4|iv)\b|san andreas|online|parody|mobile|map size/i;

const found = [];
for (const s of sources) {
  try {
    for (const l of YT(['--flat-playlist', '--print', '%(id)s\t%(duration)s\t%(view_count)s\t%(channel)s\t%(channel_url)s\t%(title)s', `ytsearch25:${s.search}`]).split('\n')) {
      const [id, dur, views, channel, channel_url, title] = l.split('\t');
      if (!title || found.some((f) => f.id === id)) continue;
      if (!/GTA ?(6|VI)\b/i.test(title) || !/GTA ?(5|V)\b/i.test(title) || BAD.test(title) || !(dur >= 120 && dur <= 900)) continue;
      if (used[id]?.bad || (used[id]?.uses ?? 0) >= 4) continue;
      found.push({ id, dur: +dur, views: +views || 0, channel, channel_url, title });
    }
  } catch (e) { log(`compare: search failed: ${e.message.split('\n')[0]}`); }
}
const PREFER = /ENXGMA|Onespot Gaming|GameV|Betaz|averagePCgames|ElAnalistaDeBits/i;   // real gameplay, side by side
found.sort((a, b) => PREFER.test(b.channel) - PREFER.test(a.channel) || (used[a.id]?.uses ?? 0) - (used[b.id]?.uses ?? 0) || b.views - a.views);
const saveUsed = () => { if (!dry) writeFileSync(usedF, JSON.stringify(used, null, 1)); };

const W = 1080, H = 960;
const FONT = join(ROOT, 'tools', 'fonts', 'TikTokSans-SemiBold.ttf'), FONT2 = join(ROOT, 'tools', 'fonts', 'TikTokSans-Medium.ttf');
const ff = (args) => sh(tool('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-y', ...args], { timeout: 1_800_000 });
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const isBox = (b) => b && b.w >= 0.25 && b.h >= 0.25;
const wrap = (t, n) => plainText(t).split(' ').reduce((ls, w) => { const l = ls.at(-1); if (l && (l + ' ' + w).length <= n) ls[ls.length - 1] = l + ' ' + w; else ls.push(w); return ls; }, []);

async function make(src) {
  const id = `G${Math.max(0, ...drafts().filter((d) => /^G\d+$/.test(d.id)).map((d) => parseInt(d.id.slice(1)))) + 1}`;
  const rel = join('media', 'work', id), work = join(ROOT, rel);
  rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true }); mkdirSync(join(ROOT, 'media', 'edits'), { recursive: true });
  const url = `https://www.youtube.com/watch?v=${src.id}`;
  const u = (used[src.id] ??= { uses: 0, features: [] });
  try {
    log(`compare: ${src.channel} "${src.title}" (${src.dur} s)`);
    const low = join(work, 'low.mp4');
    YT(['-q', '-f', 'bv*[height<=240]+ba[abr<=70]/bv*[height<=240]+ba/b[height<=360]', '--merge-output-format', 'mp4', '-o', low, url]);
    const v = await findComparisons(low, { title: src.title, duration: src.dur, used: u.features });
    const risk = /nude|naked|strip ?club|sex|glitch|exploit/i;
    let pairs = (v.pairs ?? []).filter((p) => [p.gta5, p.gta6].every((s) => isBox(s.box) && s.end - s.start >= 2.5 && s.end - s.start <= 15 && s.start >= 0 && s.end <= src.dur + 1) && !risk.test(`${p.feature} ${p.label}`)).slice(0, 4);
    if (!v.usable || v.narrated || (v.quality ?? 0) < 6 || pairs.length < 2) { u.bad = true; saveUsed(); log(`compare: skipped (${v.narrated ? 'talking over it' : v.why}; ${pairs.length} good pair(s))`); return null; }

    // 1080p pieces, only the seconds we need
    const piece = (s, name) => { const f = join(work, `${name}.mp4`); YT(['-q', '--download-sections', `*${s.start}-${s.end}`, '--force-keyframes-at-cuts', '-f', 'bv*[height<=1080]+ba/b[height<=1080]', '--merge-output-format', 'mp4', '-o', f, url]); return f; };
    const half = (n, s, d) => {
      const b = s.box, x = clamp(b.x, 0, 0.95), y = clamp(b.y, 0, 0.95), w = clamp(b.w, 0.05, 1 - x), h = clamp(b.h, 0.05, 1 - y);
      return `[${n}:v]crop=iw*${w.toFixed(4)}:ih*${h.toFixed(4)}:iw*${x.toFixed(4)}:ih*${y.toFixed(4)},scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=30,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=15,trim=duration=${d}`;
    };
    const hook = plainText(v.hook);
    const render = (p, i, n) => {
      const d = clamp(Math.max(p.gta5.end - p.gta5.start, p.gta6.end - p.gta6.start), 3.5, 11).toFixed(2);   // the longer action decides, so neither is cut short
      let last = 'v0', k = 0, chain = `${half(0, p.gta5, d)}[a];${half(1, p.gta6, d)}[b];[a][b]vstack=inputs=2[v0]`;
      const text = (t, size, y, o = {}) => {
        const f = join(work, `t${i}_${k}.txt`); writeFileSync(f, t);
        chain += `;[${last}]drawtext=fontfile='${o.font ?? FONT}':textfile='${f}':expansion=none:fontsize=${size}:fontcolor=${o.color ?? 'white'}:borderw=4:bordercolor=black@0.85:x=${o.x ?? '(w-text_w)/2'}:y=${y}${o.box ? `:box=1:boxcolor=${o.box}:boxborderw=18` : ''}${o.when ? `:enable='${o.when}'` : ''}[t${k}]`;
        last = `t${k}`; k++;
      };
      if (i === 0) wrap(hook, 26).forEach((l, j) => text(l, 64, 150 + j * 78, { when: 'lt(t,3.2)' }));
      text('GTA 5', 52, 800, { x: '60', box: 'black@0.6' });
      text('GTA 6', 52, 1010, { x: '60', box: '0xE6398B@0.85' });
      text(`${i + 1}/${n}  ${plainText(p.label).slice(0, 28)}`, 56, 908, { color: '0xFFE135', box: 'black@0.75' });
      text(plainText(`via ${src.channel}`), 28, 1500, { font: FONT2 });
      if (i === n - 1) text('Which one did it better?', 60, 1380, { when: `gt(t,${(d - 2.2).toFixed(2)})` });
      const out = join(work, `pair${i}.mp4`);
      ff(['-i', p.f5, '-i', p.f6, '-filter_complex', `${chain};[${last}]format=yuv420p[v];[1:a]apad,atrim=duration=${d},afade=t=in:d=0.15,afade=t=out:st=${(d - 0.3).toFixed(2)}:d=0.3[a1]`, '-map', '[v]', '-map', '[a1]', '-t', d, '-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-maxrate', '6M', '-bufsize', '12M', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2', out]);
      return out;
    };
    const outMain = `media/edits/${id}.mp4`, outX = `media/edits/${id}_x.mp4`;
    const build = () => {
      const parts = pairs.map((p, i) => render(p, i, pairs.length));
      writeFileSync(join(work, 'list.txt'), parts.map((f) => `file '${f}'`).join('\n'));
      ff(['-f', 'concat', '-safe', '0', '-i', join(work, 'list.txt'), '-c', 'copy', '-movflags', '+faststart', join(ROOT, outMain)]);
    };
    pairs.forEach((p, i) => { p.f5 = piece(p.gta5, `p${i}_5`); p.f6 = piece(p.gta6, `p${i}_6`); });
    build();
    let c = await checkComparison(join(ROOT, outMain), pairs.map((p) => p.label));
    const good = (n) => { const r = c.pairs?.find((x) => x.number === n + 1); return r?.same_feature && r?.both_complete; };
    const bad = pairs.filter((_, i) => !good(i));
    bad.forEach((p) => log(`compare: removed "${p.label}" (${c.pairs?.find((x) => x.number === pairs.indexOf(p) + 1)?.problem ?? 'unchecked'})`));
    u.features.push(...pairs.map((p) => p.feature)); u.uses++; saveUsed();
    if (!c.labels_correct) { log('compare: dropped, GTA 5 / GTA 6 labels could be wrong'); return null; }
    pairs = pairs.filter((p) => !bad.includes(p));
    if (pairs.length < 2) { log(`compare: dropped, only ${pairs.length} complete pair(s)`); return null; }
    if (bad.length) build();
    const dur = parseFloat(sh(tool('ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', outMain]));
    log(`compare: ${id} ready, ${Math.round(dur)} s: ${pairs.map((p) => p.label).join(' / ')}`);
    if (dry) return id;

    const kbps = Math.max(800, Math.min(3200, Math.floor(72_000 / dur) - 160));
    ff(['-i', outMain, '-c:v', 'libx264', '-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.1)}k`, '-bufsize', `${kbps * 2}k`, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outX]);
    const taken = new Set(drafts().map((d) => d.slot).filter(Boolean));
    const reasons = riskReasons({ hook, caption: `${v.post_caption} ${pairs.map((p) => p.label).join(' ')}` });
    const d = {
      id, platforms: ['x', 'tiktok', 'youtube', 'instagram'], status: reasons.length ? 'draft' : 'approved', auto_approved: !reasons.length, slot: nextSlot(taken, 'odd'),
      credit: src.channel, category: 'comparison', media: outMain, media_x: outX,
      media_url: (await upload(outMain)).url, media_x_url: (await upload(outX)).url,
      hook, captions: captionsFor({ name: src.channel, platform: 'YouTube', handles: {} }, v.post_caption),
      judge: { complete: true, quality: v.quality, what: `GTA 5 vs GTA 6: ${pairs.map((p) => p.feature).join('; ')}`, model: v.model, layout: 'comparison' },
      source: { url, start: 0, end: Math.round(dur), pairs: pairs.map(({ f5, f6, ...p }) => p) },
      channel_url: src.channel_url, notes: `GTA 5 vs GTA 6 comparison, footage from ${src.channel}: ${url}`,
      ...(reasons.length ? { flags: reasons } : {}),
    };
    for (const p of ['tiktok', 'youtube', 'instagram']) d.captions[p] = d.captions[p].replace('#GTA6', '#GTA6 #GTA5');
    saveDraft(d);
    if (reasons.length) sh(process.execPath, ['tools/approve.mjs', 'send', id]);
    log(`✓ comparison ${id} "${hook}" → ${d.slot}`);
    return id;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

let made = null;
for (const src of found.slice(0, 4)) {
  try { made = await make(src); } catch (e) { log(`compare: ${src.id} failed: ${e.message.split('\n')[0]}`); }
  if (made) break;
}
if (!made) { log('compare: nothing made this time'); if (!dry) writeFileSync(lastF, new Date(Date.now() - 16 * 3600_000).toISOString()); }   // try again in 4 h
