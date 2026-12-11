// Free Google Gemini (AI Studio key) watches each clip: safety, quality, best trim, facecam box, hook and caption.
import { readFileSync, statSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { env, ROOT } from './env.mjs';
import { readFileSync as rf } from 'node:fs';
const learning = () => { try { return JSON.parse(rf(`${ROOT}/state/learning.json`, 'utf8')); } catch { return {}; } };
const bestHooks = () => learning().best_hooks ?? [];
const bestLength = () => { const g = learning().length ?? {}; const top = Object.entries(g).filter(([, v]) => v.n >= 3).sort((a, b) => b[1].score - a[1].score)[0]; return top && top[1].score > 1.05 ? top[0] : null; };

const API = 'https://generativelanguage.googleapis.com';
const key = () => { if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY missing'); return env.GEMINI_API_KEY; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Free models to try in order; when one is overloaded (503) or rate-limited (429) the next one is used.
// 2026-12-11: the 2.5 models were retired; each full Flash model allows ~20 free requests a day, so quick checks use Flash-Lite first.
const PREFERRED = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3-flash-preview', 'gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const usedUp = new Set();   // retired or out of today's free requests: skip for the rest of this run
let MODELS;
async function models() {
  if (MODELS) return MODELS;
  if (env.GEMINI_MODEL) return (MODELS = [env.GEMINI_MODEL]);
  const res = await (await fetch(`${API}/v1beta/models?pageSize=200&key=${key()}`)).json();
  const have = new Set((res.models ?? []).filter((m) => m.supportedGenerationMethods?.includes('generateContent')).map((m) => m.name.replace('models/', '')));
  MODELS = PREFERRED.filter((m) => have.has(m));
  if (!MODELS.length) MODELS = ['gemini-2.5-flash'];
  return MODELS;
}

// Gemini gets a small 480p copy: much faster uploads, and no more timeouts on a slow hotspot.
// start/end (optional) cut that part out, so Gemini can check exactly what viewers will see.
function proxy(path, start, end) {
  const bin = join(ROOT, 'tools', 'bin', 'ffmpeg');
  const dir = mkdtempSync(join(tmpdir(), 'gta6-'));
  const out = join(dir, 'proxy.mp4');
  execFileSync(existsSync(bin) ? bin : 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...(start != null ? ['-ss', String(start), '-to', String(end)] : []), '-i', path,
    '-vf', "scale='min(854,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', out], { timeout: 600_000 });
  return { out, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function uploadVideo(path) {
  const size = statSync(path).size;
  const start = await fetch(`${API}/upload/v1beta/files?key=${key()}`, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': String(size), 'X-Goog-Upload-Header-Content-Type': 'video/mp4', 'content-type': 'application/json' },
    body: JSON.stringify({ file: { display_name: basename(path) } }),
  });
  const url = start.headers.get('x-goog-upload-url');
  if (!url) throw new Error(`Gemini upload start failed: ${start.status} ${(await start.text()).slice(0, 200)}`);
  const up = await (await fetch(url, { method: 'POST', headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize', 'content-length': String(size) }, body: readFileSync(path) })).json();
  let file = up.file;
  for (let i = 0; i < 60 && file?.state === 'PROCESSING'; i++) { await sleep(3000); file = await (await fetch(`${API}/v1beta/${file.name}?key=${key()}`)).json(); }
  if (file?.state !== 'ACTIVE') throw new Error(`Gemini file not ready: ${file?.state ?? JSON.stringify(up).slice(0, 200)}`);
  return file;
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    keep: { type: 'BOOLEAN' },
    confidence: { type: 'NUMBER' },
    quality: { type: 'INTEGER' },
    reject_reasons: { type: 'ARRAY', items: { type: 'STRING', enum: ['sexual_or_nudity', 'story_spoiler', 'slur_or_hate', 'real_world_violence', 'leak_or_exploit', 'no_gameplay_just_talking', 'boring', 'blurry_or_low_quality', 'menus_or_loading', 'incomplete_moment', 'not_gta6'] } },
    what_happens: { type: 'STRING' },
    setup: { type: 'STRING' },
    payoff: { type: 'STRING' },
    complete: { type: 'BOOLEAN' },
    spoken_language: { type: 'STRING' },
    facecam_box: { type: 'OBJECT', nullable: true, properties: { x: { type: 'NUMBER' }, y: { type: 'NUMBER' }, w: { type: 'NUMBER' }, h: { type: 'NUMBER' } } },
    trim_start: { type: 'NUMBER' },
    trim_end: { type: 'NUMBER' },
    hook: { type: 'STRING' },
    on_screen_caption: { type: 'STRING' },
    post_caption: { type: 'STRING' },
    youtube_title: { type: 'STRING' },
    subtitles: { type: 'ARRAY', items: { type: 'OBJECT', properties: { start: { type: 'NUMBER' }, end: { type: 'NUMBER' }, text: { type: 'STRING' } }, required: ['start', 'end', 'text'] } },
  },
  required: ['keep', 'confidence', 'quality', 'reject_reasons', 'what_happens', 'setup', 'payoff', 'complete', 'trim_start', 'trim_end', 'hook', 'on_screen_caption', 'post_caption', 'youtube_title'],
};

/** Watches a clip and returns the verdict JSON described in SCHEMA. ctx: { who, kind, title, duration, layout } */
export async function judgeClip(path, ctx) {
  const prompt = `You review clips for "GTA6 Archives HQ", a faceless GTA 6 fan page posting 9:16 shorts on TikTok, Instagram Reels, YouTube Shorts and X.
Clip: ${ctx.kind} by ${ctx.who}. Original title: "${ctx.title}". Length ${Math.round(ctx.duration)} s. Source frame is ${ctx.layout}.

Facts: GTA 6 (Grand Theft Auto VI) was RELEASED on 19 November 2026 on PS5 and Xbox Series X|S and people are playing it now. Never call it upcoming or unreleased. ${ctx.kind.includes('Twitch') ? 'Twitch has already confirmed this clip is from GTA 6.' : ''}

Decide if this makes a strong, safe short for a worldwide GTA 6 audience, and prepare it:
- keep=false if it shows OR SAYS sexual content (nudity, strip clubs, close-ups of bodies, lap dances, crude sexual words or jokes in speech or on screen), major story spoilers (story cutscenes, character deaths, endings), slurs, real-world violence, leaks/exploits/glitches, is not GTA 6, is mostly menus/loading, blurry, or is just someone talking with no interesting gameplay or reaction.
- quality 1-10: how likely viewers stop scrolling and watch to the end (funny reaction, wild chase, crash, hidden detail, impressive graphics, useful tip). 7+ means a strong post.
- setup / payoff: one short sentence each. Setup = what a viewer must see first to understand the moment. Payoff = how it ENDS (the crash lands, the joke finishes, the tip is fully explained and its result is shown).
- trim_start/trim_end (seconds, within the clip): the single best COMPLETE moment, ${ctx.minLen ?? 8}-${ctx.maxLen ?? 45} s long. It must make sense to someone who sees nothing else: include the whole setup AND the whole payoff plus about 1 second of reaction after it. Being complete matters more than being short; only leave out dead time before the setup and after the payoff. Never cut mid-sentence or mid-action.${ctx.kind.includes('guide') ? ' For a tip: pick ONE tip and include what it is, how or where to do it (every step), and the result. Never only the introduction of a tip.' : ''}
- complete: true only if the setup AND the payoff are both inside trim_start..trim_end. If the source video stops before the payoff, or the moment does not fit in ${ctx.maxLen ?? 45} s: complete=false, keep=false and add 'incomplete_moment'.
- The hook must be answered inside trim_start..trim_end: never promise something the cut does not show.
- facecam_box: only if a streamer's webcam is visible inside a landscape frame, give its box as fractions of the frame (x,y,w,h). Otherwise null.
- hook: the on-screen caption, written like a native TikTok caption: sentence case (NOT all caps), 35-60 characters, NO emoji, relatable and curiosity-driven, e.g. "These GTA 6 cops have me on my best behaviour", "Ludwig said he was the best driver and then this happened". Must be true to the clip.
${bestHooks().length ? `  Hooks that performed best on THIS page so far (learn their ANGLE/topic only — always write in sentence case, never copy): ${bestHooks().map((h) => `"${h.hook}"`).join('; ')}.\n` : ''}- on_screen_caption: max 32 characters, NO emoji, adds context or a punchline, sentence case.
- post_caption: 1-2 short punchy sentences (max 140 characters) with exactly one emoji, written for a worldwide audience, ${ctx.who !== 'unknown' ? `naming ${ctx.who}` : ''}. No hashtags, no @handles, no links, no countries or cities, never claim it is official Rockstar news, no invented facts.
- youtube_title: a title people would SEARCH for on YouTube, max 70 characters, starts with the exact thing and includes "GTA 6", e.g. "GTA 6 strawberry farm location", "How to rob ATMs fast in GTA 6". Plain and specific, true to the clip, no emoji, no hashtags.
- subtitles: English subtitles of what is SPOKEN inside trim_start..trim_end (streamer and important game dialogue), times in seconds of the ORIGINAL clip, each item max 6 words and max 2.5 s, in order, no gaps in the speech. Translate non-English speech to English. Censor swear words with asterisks (f***). Empty array if nothing is said.
- what_happens: one plain sentence describing the clip.
- spoken_language: the main language spoken in the clip as an ISO code (e.g. en, es, ru), or "none" if there is little or no speech.
Be strict: when unsure about safety, set keep=false or confidence below 0.6.`;
  return withVideo(path, null, null, prompt, SCHEMA);
}

// Uploads a (small copy of a) video, asks one question about it, returns the JSON answer.
async function withVideo(path, start, end, prompt, schema, { temperature = 0.6, low = false, raw = false, lite = false } = {}) {
  const p = raw ? { out: path, done() {} } : proxy(path, start, end);
  let file;
  try { file = await uploadVideo(p.out); } finally { p.done(); }
  try { return await ask(file, prompt, schema, temperature, low, lite); }
  finally { fetch(`${API}/v1beta/${file.name}?key=${key()}`, { method: 'DELETE' }).catch(() => {}); }
}

async function ask(file, prompt, schema, temperature, low, lite) {
  const body = { contents: [{ parts: [{ file_data: { mime_type: 'video/mp4', file_uri: file.uri } }, { text: prompt }] }], generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature, ...(low ? { mediaResolution: 'MEDIA_RESOLUTION_LOW' } : {}) } };
  let lastErr = '';
  const isLite = (m) => /lite/.test(m);
  const order = (await models()).filter((m) => !usedUp.has(m));
  if (lite) order.sort((a, b) => isLite(b) - isLite(a));
  for (const m of order) {
    for (let i = 1; i <= 2; i++) {
      let res, data;
      try {
        res = await fetch(`${API}/v1beta/models/${m}:generateContent?key=${key()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(150_000) });
        data = await res.json().catch(() => ({}));
      } catch (e) { lastErr = `${m}: ${e.message}`; continue; }   // timeout / network blip: try again, then the next model
      if (res.ok) {
        try { const v = JSON.parse(data.candidates?.[0]?.content?.parts?.[0]?.text ?? ''); v.model = m; return v; }
        catch { lastErr = `${m}: unreadable answer`; continue; }
      }
      lastErr = `${m} ${res.status}: ${data.error?.message ?? ''}`.slice(0, 200);
      if (res.status === 404 || (res.status === 429 && /PerDay/.test(JSON.stringify(data.error?.details ?? '')))) { usedUp.add(m); break; }
      if (res.status === 429 || res.status >= 500) { await sleep(8000 * i); continue; } // busy: retry once, then next model
      break; // other errors (e.g. model can't read video): try next model
    }
  }
  throw new Error(`all Gemini models failed — last: ${lastErr}`);
}

const CHECK = { type: 'OBJECT', properties: { understandable: { type: 'BOOLEAN' }, hook_delivered: { type: 'BOOLEAN' }, missing: { type: 'STRING', enum: ['nothing', 'beginning', 'ending', 'both'] }, ends_mid_sentence: { type: 'BOOLEAN' }, why: { type: 'STRING' } }, required: ['understandable', 'hook_delivered', 'missing', 'ends_mid_sentence', 'why'] };
/** Watches only the final cut, like a viewer who has seen nothing else: is it a complete little story? */
export async function checkComplete(path, start, end, { hook, tip = false }) {
  const v = await withVideo(path, start, end, `You are a viewer scrolling shorts. This GTA 6 video appears with the on-screen text "${hook}". You have seen nothing else.
Watch to the very last second, then judge whether it is COMPLETE:
- missing: "ending" if it stops before the outcome, reaction, punchline or explanation finishes; "beginning" if it starts too late to follow; "both"; or "nothing" if it starts and ends naturally.
- ends_mid_sentence: true if someone is cut off mid-sentence at the end.
- hook_delivered: does the video actually show what the on-screen text promises?${tip ? ' This is a TIP: the video must show or say what to do, how or where, and what you get.' : ''}
- understandable: would you know what happened and why it is worth watching?
Judge the story, not video quality. A simple visual gag that visibly finishes is complete. Be strict about abrupt endings. why: one short sentence.`, CHECK, { temperature: 0.2, lite: true });
  v.complete = v.understandable && v.hook_delivered && v.missing === 'nothing' && !v.ends_mid_sentence;
  return v;
}

/** Turns Gemini's suggested trim into a cut proven to be complete, or { ok: false, why }. Never chops a moment to fit. */
export async function completeCut(path, v, { duration, min = 8, max = 45, hook, tip = false }) {
  if (v.complete === false) return { ok: false, why: `incomplete in the source (${v.payoff ?? 'no payoff'})` };
  const round = (n) => Math.round(n * 100) / 100;
  let s = Math.max(0, (v.trim_start ?? 0) - 0.3), e = Math.min(duration, (v.trim_end ?? duration) + 0.8);
  for (const x of v.subtitles ?? []) {                               // never start or stop in the middle of a spoken line
    if (x.start < e && x.end > e) e = Math.min(duration, x.end + 0.5);
    if (x.start < s && x.end > s) s = Math.max(0, x.start - 0.2);
  }
  if (e - s < min) { const add = min - (e - s); e = Math.min(duration, e + add); s = Math.max(0, Math.min(s, e - min)); }
  for (let i = 0; i < 3; i++) {
    s = round(s); e = round(e);
    if (e - s > max + 1) return { ok: false, why: `complete moment is too long (${Math.round(e - s)} s)` };
    const c = await checkComplete(path, s, e, { hook, tip });
    if (c.complete) return { ok: true, start: s, end: e, why: c.why };
    const s0 = s, e0 = e;
    if (['beginning', 'both'].includes(c.missing)) s = Math.max(0, s - 5);
    if (['ending', 'both'].includes(c.missing) || c.ends_mid_sentence) e = Math.min(duration, e + 5);
    if (s === s0 && e === e0) return { ok: false, why: c.why };   // nothing left to add, or the hook isn't true
  }
  return { ok: false, why: 'still incomplete after extending it twice' };
}

// ---------- GTA 5 vs GTA 6 comparisons (tools/compare.mjs) ----------
const BOX = { type: 'OBJECT', properties: { x: { type: 'NUMBER' }, y: { type: 'NUMBER' }, w: { type: 'NUMBER' }, h: { type: 'NUMBER' } }, required: ['x', 'y', 'w', 'h'] };
const SHOT = { type: 'OBJECT', properties: { start: { type: 'NUMBER' }, end: { type: 'NUMBER' }, box: BOX, what: { type: 'STRING' } }, required: ['start', 'end', 'box', 'what'] };
const COMPARE = { type: 'OBJECT', properties: {
  usable: { type: 'BOOLEAN' }, why: { type: 'STRING' }, narrated: { type: 'BOOLEAN' }, hook: { type: 'STRING' }, post_caption: { type: 'STRING' }, quality: { type: 'INTEGER' },
  pairs: { type: 'ARRAY', items: { type: 'OBJECT', properties: { feature: { type: 'STRING' }, label: { type: 'STRING' }, gta5: SHOT, gta6: SHOT }, required: ['feature', 'label', 'gta5', 'gta6'] } },
}, required: ['usable', 'why', 'narrated', 'hook', 'post_caption', 'quality', 'pairs'] };
export const findComparisons = (path, { title, duration, used }) => withVideo(path, null, null, `This is a GTA 5 vs GTA 6 comparison video ("${title}", ${Math.round(duration)} s). GTA 6 was released on 19 November 2026. We make a vertical short that shows GTA 5 on top and GTA 6 underneath, at the same time.
Pick the 3 strongest comparisons (pairs), where BOTH games show the SAME thing (e.g. shooting water, car crash damage, NPC reaction, rain) and the difference is obvious without sound. Most surprising one first.
For each pair:
- gta5 / gta6: start and end in SECONDS from the start of the video (not mm:ss), 4-9 s each, containing the WHOLE action from before it starts to after its result. Never cut an action halfway, never include a cut to a different scene, title card or transition.
- box: the part of the frame showing that game, as fractions (x,y,w,h). Shown side by side: use the same times with left/right boxes. Shown one after another: x 0, y 0, w 1, h 1 with different times. Leave out black bars and burned-in game labels if you can.
- label: the feature in at most 24 characters, e.g. "Shooting the water". feature: the same in a few words.
Be certain which game is which; if you are not sure, leave the pair out.
- Timestamps must be exact: re-watch each chosen moment before answering.
- usable=false if it is not real GTA 5 and GTA 6 gameplay (mods, concepts, trailers only, other games), or fewer than 2 good pairs. No nudity, strip clubs, story spoilers, gore close-ups or glitches.
- narrated: true if a person talks over the footage for most of the video.
- hook: on-screen text, sentence case, 30-55 characters, no emoji, must mention GTA 5 and GTA 6, true to the pairs. post_caption: 1-2 short sentences ending with a question to viewers, max 130 characters, exactly one emoji, no hashtags, no places, worldwide audience. quality 1-10.
${used.length ? `Already used, do not pick again: ${used.join('; ')}.` : ''}`, COMPARE, { low: true, raw: true, temperature: 0.3 });

const COMPARE_CHECK = { type: 'OBJECT', properties: { labels_correct: { type: 'BOOLEAN' }, pairs: { type: 'ARRAY', items: { type: 'OBJECT', properties: { number: { type: 'INTEGER' }, same_feature: { type: 'BOOLEAN' }, both_complete: { type: 'BOOLEAN' }, problem: { type: 'STRING' } }, required: ['number', 'same_feature', 'both_complete', 'problem'] } } }, required: ['labels_correct', 'pairs'] };
export const checkComparison = (path, labels) => withVideo(path, null, null, `This short compares two games: the TOP half is labelled GTA 5 and the BOTTOM half GTA 6. It has ${labels.length} parts, in order: ${labels.map((l, i) => `${i + 1}. "${l}"`).join(', ')}.
labels_correct: true only if the top half really is GTA 5 (2013, Los Santos) and the bottom half GTA 6 (2026, Vice City / Leonida) in every part.
For each part: same_feature = both halves clearly show what its label says. both_complete = in both halves the action is seen to its result, with no jump to an unrelated scene, menu or title card. A half that freezes on its last frame after finishing is fine. problem: short, or empty.`, COMPARE_CHECK, { temperature: 0.2 });

/** Turns a verdict into an action: 'discard' | 'auto' | 'review' (send to Telegram) */
export function decide(v) {
  // Owner rule (2026-11-24): never wait for approval. Hard violations are dropped; weak clips are dropped;
  // everything else posts automatically. Only possible rule violations go to Telegram (see riskReasons).
  const hard = ['sexual_or_nudity', 'slur_or_hate', 'real_world_violence', 'leak_or_exploit'];
  if (!v || v.reject_reasons?.some((r) => hard.includes(r))) return { action: 'discard', why: (v?.reject_reasons ?? ['no verdict']).join(', ') };
  // worldwide English-speaking audience: skip clips that depend on non-English speech
  if (v.spoken_language && !/^(en|none|)$/i.test(v.spoken_language.trim().slice(0, 4)) && !/^en/i.test(v.spoken_language)) return { action: 'discard', why: `speech is ${v.spoken_language}` };
  if (v.reject_reasons?.includes('incomplete_moment') || v.complete === false) return { action: 'discard', why: `incomplete moment (${v.payoff ?? ''})` };
  if (!v.keep || v.quality < 6) return { action: 'discard', why: `weak clip (quality ${v.quality}${v.reject_reasons?.length ? `, ${v.reject_reasons.join(', ')}` : ''})` };
  return { action: 'auto', why: `quality ${v.quality}/10${v.reject_reasons?.includes('story_spoiler') ? ' (spoiler label added)' : ''}` };
}
