#!/usr/bin/env node
// Runs on GitHub Actions (no AI, no laptop needed).
//   node tools/cloud.mjs tick     every 30 min: Telegram taps/commands → publish approved via Buffer → official news check
//   node tools/cloud.mjs report   every evening: Buffer metrics → scoreboard.csv + Telegram summary
// Never posts anything you haven't approved. X posts are queued (x_status: pending) for Claude to post with you.

import { readFileSync, writeFileSync, readdirSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { env, ROOT } from './lib/env.mjs';
import { weight, nextSlot } from './lib/clips.mjs';
import { buffer, blockedUntil, RESERVE } from './lib/buffer.mjs';
import * as buf from './lib/buffer.mjs';
import { youtubeReady, uploadShort } from './youtube.mjs';

const DRAFTS = join(ROOT, 'drafts');
const STATE = join(ROOT, 'state');
mkdirSync(STATE, { recursive: true });
const wat = () => new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos' });
const log = (m) => console.log(`[${wat()}] ${m}`);
const drafts = () => readdirSync(DRAFTS).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(DRAFTS, f), 'utf8')));
const saveDraft = (d) => writeFileSync(join(DRAFTS, `${d.id}.json`), JSON.stringify(d, null, 2) + '\n');
const node = (args) => execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 600_000 }).trim();

async function telegram(text) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: text.slice(0, 3900), link_preview_options: { is_disabled: true } }),
  }).catch((e) => log(`telegram failed: ${e.message}`));
}

// ---------- publish approved drafts ----------
// Auto-made clips must have passed the completeness check (tools/lib/gemini.mjs completeCut / tools/recheck.mjs).
const complete = (d) => d.judge?.complete === true || !d.source?.file;
function score(x) { return (x.judge?.quality ?? 6) * weight('source', x.category ?? '') * (x.category === 'streamer' ? weight('streamer', x.credit) : 1); }

// ---------- YouTube: direct upload, once a day, independent of Buffer ----------
// 2026-12-11: streamer clips have had 0-19 views there since Nov 25; tips and comparisons are what worked.
const YT_PER_DAY = 1, YT_HOUR = 17;   // WAT
const YT_KINDS = { comparison: 3, guide: 2, compilation: 1, creator: 1 };
async function publishYouTube() {
  if (!youtubeReady() || existsSync(join(STATE, 'paused'))) return;
  const day = (t) => new Date(new Date(t).getTime() + 3600_000).toISOString().slice(0, 10);
  const all = drafts(), today = day(Date.now());
  const has = (d) => d.buffer?.youtube?.videoId || d.buffer?.youtube?.id;
  const done = all.filter((d) => has(d) && d.buffer.youtube.dueAt && day(d.buffer.youtube.dueAt) === today);
  if (done.length >= YT_PER_DAY) return;
  const failedToday = all.filter((d) => d.buffer?.youtube?.error && d.buffer.youtube.at && day(d.buffer.youtube.at) === today);
  if (failedToday.length >= 2) return;   // don't hammer the upload limit
  const last = all.filter(has).sort((a, b) => String(b.buffer.youtube.dueAt ?? '').localeCompare(String(a.buffer.youtube.dueAt ?? '')))[0];
  const lastHooks = new Set(all.filter(has).map((d) => d.hook?.toLowerCase()));
  const picks = all.filter((d) => ['approved', 'published_buffer'].includes(d.status) && d.platforms?.includes('youtube') && !has(d) && !d.buffer?.youtube?.error
    && YT_KINDS[d.category] && complete(d) && d.judge?.complete && (d.judge?.quality ?? 0) >= 7 && d.media_url && !lastHooks.has(d.hook?.toLowerCase())
    && Date.now() - new Date(d.slot ?? 0) < 14 * 86400_000)
    .sort((a, b) => (YT_KINDS[b.category] - (b.category === last?.category ? 1.5 : 0)) - (YT_KINDS[a.category] - (a.category === last?.category ? 1.5 : 0))   // alternate kinds
      || b.judge.quality - a.judge.quality);
  const d = picks[0];
  if (!d) return log('youtube: no complete tip/comparison ready today');
  const at = new Date(`${today}T${YT_HOUR}:00:00+01:00`);
  d.buffer ??= {};
  try {
    const r = await uploadShort(d, at);
    d.buffer.youtube = { direct: true, videoId: r.id, url: r.url, dueAt: (at > new Date(Date.now() + 10 * 60_000) ? at : new Date()).toISOString() };
    log(`✓ youtube ${d.id} "${d.hook}": ${r.url}`);
  } catch (e) { d.buffer.youtube = { error: e.message.slice(0, 200), at: new Date().toISOString() }; log(`✗ youtube ${d.id}: ${e.message.slice(0, 200)}`); }
  saveDraft(d);
}

// ---------- after an outage: never dump the backlog all at once ----------
const BACKLOG_MAX = 24;
function rescheduleBacklog() {
  const all = drafts();
  const late = all.filter((x) => x.status === 'approved' && x.slot && new Date(x.slot) < new Date(Date.now() - 2 * 3600_000)).sort((a, b) => score(b) - score(a));
  if (!late.length) return;
  const taken = new Set(all.filter((x) => !late.includes(x)).map((x) => x.slot).filter(Boolean));
  late.forEach((x, i) => {
    const slot = i < BACKLOG_MAX && complete(x) ? nextSlot(taken) : null;
    if (slot) { x.slot = slot; taken.add(slot); log(`${x.id}: late, moved to ${slot}`); }
    else { x.status = 'expired'; log(`${x.id}: expired (${complete(x) ? 'too many late clips' : 'not checked as complete'})`); }
    saveDraft(x);
  });
}

async function publishApproved() {
  if (existsSync(join(STATE, 'paused'))) return log('paused: not publishing');
  const blocked = blockedUntil();
  if (blocked) return log(`Buffer limit reached: TikTok/Instagram wait until ${blocked.toISOString()}`);
  rescheduleBacklog();
  const CAPS = { tiktok: 4, instagram: 16 };   // per day (WAT). YouTube: see publishYouTube()
  const dayOf = (iso) => new Date(new Date(iso ?? Date.now()).getTime() + 3600_000).toISOString().slice(0, 10);
  const used = {};                                        // `${day}|${platform}` -> count already sent to Buffer
  for (const x of drafts()) for (const [p, b] of Object.entries(x.buffer ?? {})) if ((b.id || b.videoId) && !b.deleted && !['pulled', 'superseded'].includes(x.status)) { const k = `${dayOf(x.slot ?? b.dueAt)}|${p}`; used[k] = (used[k] ?? 0) + 1; }
  // spread clashes: the cloud and the Mac can pick the same free hour; keep one per hour
  {
    const all = drafts();
    const used = new Set(all.filter((x) => x.status === 'published_buffer' && x.slot).map((x) => x.slot));
    for (const x of all.filter((y) => y.status === 'approved' && y.slot).sort((a, b) => a.slot.localeCompare(b.slot))) {
      let t = new Date(x.slot);
      while (used.has(new Date(t).toISOString()) || [...used].some((u) => new Date(u).getTime() === t.getTime())) t = new Date(t.getTime() + 3600_000);
      const hourWAT = new Date(t.getTime() + 3600_000).getUTCHours();
      if (hourWAT > 23 || hourWAT < 8) { const n = new Date(t.getTime() + 3600_000); n.setUTCDate(n.getUTCDate() + (hourWAT > 23 ? 1 : 0)); n.setUTCHours(7, 0, 0, 0); t = n; } // 08:00 WAT next day
      const iso = new Date(t).toISOString().replace('.000Z', '+00:00');
      if (new Date(iso).getTime() !== new Date(x.slot).getTime()) { log(`${x.id}: ${x.slot} taken → ${iso}`); x.slot = iso; saveDraft(x); }
      used.add(new Date(t).toISOString());
    }
  }
  const due = drafts().filter((x) => x.status === 'approved' && (!x.slot || new Date(x.slot) <= new Date(Date.now() + 8 * 3600_000)))
    .filter((x) => { if (complete(x)) return true; log(`${x.id}: held, not checked as complete`); return false; })
    .sort((a, b) => score(b) - score(a));   // best (and proven) clips claim TikTok first
  for (const d of due) {
    const day = dayOf(d.slot);
    d.publish_platforms = d.platforms.filter((p) => !['x', 'youtube'].includes(p) && !d.buffer?.[p]?.id && (used[`${day}|${p}`] ?? 0) < (CAPS[p] ?? Infinity));
    for (const p of d.publish_platforms) used[`${day}|${p}`] = (used[`${day}|${p}`] ?? 0) + 1;
    const to = d.publish_platforms;
    if (!to.length) {
      if (Object.entries(d.buffer ?? {}).some(([p, b]) => p !== 'youtube' && b.id)) d.status = 'published_buffer';
      else if (d.platforms.every((p) => p === 'x')) Object.assign(d, { status: 'queued_x', x_status: 'pending' });   // X-only (e.g. news)
      else Object.assign(d, { status: 'over_daily_caps', x_status: 'pending' });                              // all of today's platform slots used
      saveDraft(d); log(`${d.id}: ${d.status}`); continue;
    }
    saveDraft(d);
    const slot = d.slot ? new Date(d.slot) : null;
    const when = slot && slot > new Date(Date.now() + 5 * 60_000) ? ['--at', d.slot] : ['--now'];
    try {
      log(node(['tools/publish.mjs', d.id, ...when]));
      const after = JSON.parse(readFileSync(join(DRAFTS, `${d.id}.json`), 'utf8'));
      const failed = Object.entries(after.buffer ?? {}).filter(([s, v]) => to.includes(s) && v.error);
      after.status = failed.length ? 'publish_error' : 'published_buffer';
      saveDraft(after);
      appendFileSync(join(ROOT, 'log.md'), `| ${wat()} | ${when[0] === '--at' ? d.slot : 'now'} | ${to.join('+')} (GitHub) | ${(d.captions.x ?? '').split('\n')[0]} | ${d.media_url ?? ''} | ${d.credit ?? ''} | ${failed.length ? 'ERROR' : 'ok'} |\n`);
      if (failed.length) telegram(`⚠️ ${d.id} failed: ${failed.map(([s, v]) => `${s}: ${v.error}`).join('; ')}`);
    } catch (e) {
      log(`publish ${d.id} failed: ${e.message.split('\n')[0]}`);
      const until = blockedUntil();
      if (until) { await telegram(`⚠️ Buffer's API limit is used up, so TikTok and Instagram posts wait until ${until.toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })}. YouTube still posts.`); break; }   // stop: retrying only burns more requests
    }
  }
}

// ---------- official news watch ----------
const FEEDS = [
  ['PlayStation Blog', 'https://blog.playstation.com/feed/'],
  ['Xbox Wire', 'https://news.xbox.com/en-us/feed/'],
];
async function newsWatch() {
  const seenFile = join(STATE, 'news_seen.json');
  const seen = new Set(existsSync(seenFile) ? JSON.parse(readFileSync(seenFile, 'utf8')) : []);
  const first = seen.size === 0;
  let n = drafts().filter((d) => /^N\d+$/.test(d.id)).length;
  for (const [source, url] of FEEDS) {
    let xml = '';
    try { xml = await (await fetch(url, { signal: AbortSignal.timeout(30_000) })).text(); } catch (e) { log(`${source} feed failed: ${e.message}`); continue; }
    for (const item of xml.split('<item>').slice(1, 30)) {
      const title = (item.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/)?.[1] ?? '').replace(/&#8217;|&rsquo;/g, "'").replace(/&amp;/g, '&').replace(/&#\d+;/g, '').trim();
      const link = item.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim();
      if (!link || seen.has(link)) continue;
      seen.add(link);
      if (first || !/\bGTA\b|Grand Theft Auto/i.test(title)) continue; // first run only remembers the backlog
      const d = { id: `N${++n}`, platforms: ['x'], status: 'draft', credit: source,
        captions: { x: `GTA 6 news: ${title}\n\nSource: ${source} 🔗 ${link}` },
        notes: `Official source (${source}). Check the article before approving. ${link}` };
      saveDraft(d);
      try { log(node(['tools/approve.mjs', 'send', d.id])); } catch (e) { log(`send ${d.id} failed: ${e.message.split('\n')[0]}`); }
    }
  }
  writeFileSync(seenFile, JSON.stringify([...seen].slice(-500)));
}

// ---------- evening report ----------
async function report() {
  // Each post is read from Buffer at most twice (after 2 and 7 days; Instagram once) and kept in state/metrics.json,
  // which learn.mjs reuses. Reading every post every night is what used up Buffer's monthly limit.
  const mf = join(STATE, 'metrics.json');
  const metrics = existsSync(mf) ? JSON.parse(readFileSync(mf, 'utf8')) : {};
  const fresh = [];
  let calls = 0;
  for (const d of drafts()) for (const [service, b] of Object.entries(d.buffer ?? {})) {
    if (!b.id || b.deleted || ['pulled', 'superseded', 'rejected'].includes(d.status)) continue;
    const k = `${d.id}-${service}`, ageD = (Date.now() - new Date(b.dueAt ?? d.slot ?? 0)) / 86400_000;
    const stage = ageD >= 7 ? 2 : ageD >= 2 ? 1 : 0;
    if (!stage || ageD > 14 || (metrics[k]?.stage ?? 0) >= (service === 'instagram' ? 1 : stage)) continue;
    if (blockedUntil() || calls >= 40 || (buf.remaining !== null && buf.remaining < RESERVE)) continue;
    try {
      calls++;
      const p = (await buffer(`query($id: PostId!) { post(input:{id:$id}) { status sentAt externalLink metrics { name type value } } }`, { id: b.id })).post;
      if (!p || p.status !== 'sent') continue;
      const m = Object.fromEntries((p.metrics ?? []).map((x) => [x.type ?? x.name, x.value]));
      metrics[k] = { id: d.id, service, stage, sentAt: p.sentAt, read: new Date().toISOString(), m };
      fresh.push(metrics[k]);
      appendFileSync(join(ROOT, 'scoreboard.csv'), `${d.id}-${service},${new Date().toISOString().slice(0, 10)},snapshot,${service},,,,,${d.credit ?? ''},${m.views ?? m.impressions ?? ''},,,${m.likes ?? m.reactions ?? ''},${m.shares ?? ''},${m.comments ?? ''},${m.saves ?? ''},,,"${JSON.stringify(m).replace(/"/g, "'")}"\n`);
    } catch (e) { log(`metrics ${k}: ${e.message}`); }
  }
  writeFileSync(mf, JSON.stringify(metrics, null, 1));
  const rows = fresh;
  const views = (r) => r.m.views ?? r.m.impressions ?? r.m.reach ?? 0;
  rows.sort((a, b) => views(b) - views(a));
  const lines = rows.slice(0, 8).map((r) => `${r.id} ${r.service}: ${Math.round(views(r))} views, ${Math.round(r.m.likes ?? r.m.reactions ?? 0)} likes`);
  const pendingX = drafts().filter((d) => d.x_status === 'pending').map((d) => d.id);
  await telegram([`📊 Daily report (${wat()})`, ...(lines.length ? lines : ['No new numbers today.']), ...(blockedUntil() ? [`⚠️ Buffer limit reached: TikTok/Instagram posts wait until ${blockedUntil().toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })}`] : []), '', `X posts waiting for you + Claude: ${pendingX.join(', ') || 'none'}`].join('\n'));
}

// ---------- Mac watchdog: tell the owner when the clipper has gone quiet ----------
async function macWatchdog() {
  const f = join(STATE, 'last_alive'), sent = join(STATE, 'watchdog_sent');
  if (!existsSync(f)) return;
  const quietH = (Date.now() - new Date(readFileSync(f, 'utf8'))) / 3600_000;
  const lastSent = existsSync(sent) ? new Date(readFileSync(sent, 'utf8')) : new Date(0);
  if (quietH > 4 && Date.now() - lastSent > 8 * 3600_000) {
    await telegram(`💤 Your Mac clipper hasn't been online for ${Math.round(quietH)} h, so no new clips are being made. Wake the Mac, keep it plugged in and turn the VPN on. (Approved posts still publish from GitHub.)`);
    writeFileSync(sent, new Date().toISOString());
  }
}

const mode = process.argv[2] ?? 'tick';
if (mode === 'tick') {
  try { log(node(['tools/approve.mjs', 'poll'])); } catch (e) { log(`poll failed: ${e.message.split('\n')[0]}`); }
  try { await publishYouTube(); } catch (e) { log(`youtube step failed: ${e.message.split('\n')[0]}`); }
  await publishApproved();
  await newsWatch();
  await macWatchdog();
} else if (mode === 'report') await report();
log('done');
