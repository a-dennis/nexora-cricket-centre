'use strict';
/* ---------- match alerts (free web push) ----------
   What this does: keeps a list of phones that tapped "Enable match alerts", works out
   which cricket moments just happened from the match record itself, and sends one small
   notification to each phone. The phone's own browser (Chrome on Android, Safari on a
   Home Screen iPhone) carries the message, so it arrives with the page closed.

   Rules it enforces (agreed with Denny):
   - a phone gets four moments in a match and nothing else: match start, innings break,
     second innings start and the result (revised 2026-12-18).
   - wickets, fifties and hundreds go to the Telegram channel only.
   - never a ball, a boundary or a run-by-run update.
   - nothing between 10pm and 8am (India time).
   - nothing for practice matches, unlisted (retired) tournaments, or a tournament whose
     alerts switch is off in the organiser console.
   - the scorer's save is answered first; everything here runs afterwards, in the
     background, so scoring can never be slowed down or broken by a push problem.

   Storage lives in the existing settings store (one row per phone, plus the VAPID key
   pair), so it works on both the Postgres and the file store without a schema change. */

const crypto = require('crypto');

let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.error('push: web-push is not installed, alerts are off'); }

const TZ = 'Asia/Kolkata';
const QUIET_START = 22;   // 10pm
const QUIET_END = 8;      // 8am
const MAX_SUBS = 2000;
const SUB_PREFIX = 'push_sub_';
const SENT_PREFIX = 'push_sent_';   // per match: which phone milestones have gone out
// The only four things a phone is told about. Everything else is Telegram's job.
const PHONE_KINDS = ['start', 'break', 'start2', 'result'];
const VAPID_KEY = 'push_vapid';
const OFF_PREFIX = 'push_off_';

let store = null, engine = null, vapid = null, sender = null;
const testHits = new Map(); // token -> [ms]  (only to stop a runaway "send me a test")

function iso() { return new Date().toISOString(); }
function newToken() { return crypto.randomBytes(12).toString('base64url'); }
function stripToken(rec) { const c = Object.assign({}, rec); delete c.token; return c; }

/* ---------- keys ---------- */
async function ensureKeys() {
  if (!webpush) return null;
  if (vapid) return vapid;
  let raw = await store.getSetting(VAPID_KEY);
  if (raw) { try { vapid = JSON.parse(raw); } catch (e) { vapid = null; } }
  if (!vapid || !vapid.publicKey || !vapid.privateKey) {
    vapid = webpush.generateVAPIDKeys();
    await store.setSetting(VAPID_KEY, JSON.stringify(vapid));
  }
  webpush.setVapidDetails('https://nexora-cricket-centre.onrender.com', vapid.publicKey, vapid.privateKey);
  return vapid;
}

/* ---------- quiet hours (India) ---------- */
function istHour(at) {
  const s = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(at || new Date());
  return Number(s) % 24;
}
function quietNow(at) { const h = istHour(at); return h >= QUIET_START || h < QUIET_END; }

/* ---------- subscriptions ---------- */
async function listSubs() {
  const rows = await store.listSettings(SUB_PREFIX);
  const out = [];
  for (const r of rows) {
    try {
      const s = JSON.parse(r.v);
      if (!s || !s.endpoint) continue;
      s.token = r.k.slice(SUB_PREFIX.length);
      out.push(s);
    } catch (e) { /* skip a broken row */ }
  }
  return out;
}

async function getSub(token) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(token || ''))) return null;
  const raw = await store.getSetting(SUB_PREFIX + token);
  if (!raw) return null;
  try { const s = JSON.parse(raw); s.token = token; return s; } catch (e) { return null; }
}

async function putSub(sub) { await store.setSetting(SUB_PREFIX + sub.token, JSON.stringify(stripToken(sub))); }

async function subscribe(body) {
  const s = (body && body.subscription) || body || {};
  const endpoint = String(s.endpoint || '');
  const keys = s.keys || {};
  const p256dh = String(keys.p256dh || ''), auth = String(keys.auth || '');
  if (!/^https:\/\/[^\s]{20,600}$/.test(endpoint)) return { error: 'That phone did not send a usable alert address.' };
  if (!/^[A-Za-z0-9_-]{40,220}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,120}$/.test(auth)) return { error: 'That phone did not send usable alert keys.' };
  const subs = await listSubs();
  const same = subs.find((x) => x.endpoint === endpoint);
  if (same) { same.at = iso(); await putSub(same); return { token: same.token }; }
  if (subs.length >= MAX_SUBS) return { error: 'Too many phones are signed up for alerts right now.' };
  const rec = { endpoint, p256dh, auth, at: iso(), follow: {}, ua: String((body && body.ua) || '').slice(0, 160) };
  rec.token = newToken();
  await putSub(rec);
  return { token: rec.token };
}

async function unsubscribe(token) {
  const s = await getSub(token);
  if (!s) return { ok: true };
  await store.setSetting(SUB_PREFIX + token, null);
  return { ok: true };
}

async function follow(token, match, on) {
  const s = await getSub(token);
  if (!s) return { error: 'This phone is not signed up for alerts.' };
  if (!/^[a-z0-9]{6,12}$/.test(String(match || ''))) return { error: 'Unknown match.' };
  s.follow = s.follow && typeof s.follow === 'object' ? s.follow : {};
  if (on) s.follow[match] = 1; else delete s.follow[match];
  await putSub(s);
  return { ok: true, follow: Object.keys(s.follow) };
}

async function state(token) {
  const s = await getSub(token);
  if (!s) return { on: false };
  return { on: true, follow: Object.keys(s.follow || {}) };
}

async function count() { return (await listSubs()).length; }

/* ---------- tournament switch (organiser console) ---------- */
async function alertsEnabled(tid) { return (await store.getSetting(OFF_PREFIX + tid)) !== '1'; }
async function setAlerts(tid, on) { await store.setSetting(OFF_PREFIX + tid, on ? null : '1'); return { on: !!on }; }

/* ---------- sending ---------- */
async function sendOne(sub, payload) {
  try {
    const target = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
    // urgency normal: a cricket alert should not wake a screen the way a chat message does.
    const opts = { TTL: 1800, urgency: 'normal' };
    if (sender) await sender(target, JSON.stringify(payload), opts);
    else await webpush.sendNotification(target, JSON.stringify(payload), opts);
    return { ok: true };
  } catch (e) {
    const code = e && e.statusCode;
    // 404/410 means the push service says this subscription no longer exists. One of
    // those can be a hiccup, so the record is only dropped after two in a row; a single
    // bad answer must never take a live phone off the list.
    if (code === 404 || code === 410) return { ok: false, code: code, gone: true, message: 'the phone no longer accepts alerts (expired or cleared on the phone)' };
    return { ok: false, code: code || 0, message: String((e && e.message) || e).slice(0, 200) };
  }
}

/* ---------- Telegram channel (free, optional) ----------
   Same alerts, posted into a channel he owns. The bot token and channel id come from the
   server environment when they are set there, otherwise from a value the organiser saved
   in the console. Nothing is sent unless a channel is configured and the tournament
   switch is on, and a Telegram problem is caught on its own so it can never affect
   scoring or the phone notifications. */
const TG_API = () => process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const TG_TIMEOUT_MS = 5000;

async function tgConfig() {
  const tok = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHANNEL_ID;
  if (tok && chat) return { token: tok, chat: chat, source: 'server' };
  let raw = null;
  try { raw = await store.getSetting('telegram'); } catch (e) { raw = null; }
  if (raw) {
    try { const j = JSON.parse(raw); if (j && j.token && j.chat) return { token: j.token, chat: j.chat, source: 'console' }; } catch (e) {}
  }
  return null;
}

async function tgStatus() {
  const c = await tgConfig();
  let last = null;
  try { last = JSON.parse((await store.getSetting('telegram_last')) || 'null'); } catch (e) { last = null; }
  return { configured: !!c, channel: c ? c.chat : '', source: c ? c.source : '', last: last };
}

async function tgSave(body) {
  const clear = !!(body && body.clear);
  if (clear) { await store.setSetting('telegram', null); await store.setSetting('telegram_last', null); return { ok: true, configured: false }; }
  const token = String((body && body.token) || '').trim();
  const chat = String((body && body.chat) || '').trim();
  if (!/^\d{6,15}:[A-Za-z0-9_-]{30,60}$/.test(token)) return { error: 'That does not look like a bot token. It has two parts, numbers then a colon, then letters.' };
  if (!/^(-?\d{6,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/.test(chat)) return { error: 'That does not look like a channel id. Use the number that starts with -100, or @yourchannel.' };
  await store.setSetting('telegram', JSON.stringify({ token: token, chat: chat, at: iso() }));
  return { ok: true, configured: true, channel: chat };
}

async function tgSend(cfg, text, opts) {
  const html = !!(opts && opts.html);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TG_TIMEOUT_MS);
  try {
    // preview: the big link card only on the alerts that carry it; elsewhere just the link.
    const body = { chat_id: cfg.chat, text: text, disable_web_page_preview: !(opts && opts.preview) };
    if (html) body.parse_mode = 'HTML';
    const r = await fetch(TG_API() + '/bot' + cfg.token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    let j = null; try { j = await r.json(); } catch (e) { j = null; }
    if (!r.ok || !j || j.ok !== true) {
      return { ok: false, status: r.status, error: (j && j.description) || ('Telegram answered ' + r.status),
        // 400 is how Telegram says "I could not parse that": worth one plain-text retry.
        plainRetry: html && r.status === 400 };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally { clearTimeout(timer); }
}

/* ---------- the channel message: a small scorecard, Telegram formatting only ----------
   No image, no dependency. Bold names, one monospace block so the score lines up like a
   scorecard, one emoji per event, and the match link at the end (which is also what makes
   Telegram show the branded preview card). Everything from the match is escaped, so a
   team or player name containing < or & cannot break the message. */
function tgEsc(x) {
  return String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const TG_EMOJI = { start: '🏏', wicket: '🔴', fifty: '5\uFE0F\u20E30\uFE0F\u20E3', hundred: '\uD83D\uDCAF', break: '\u23F8\uFE0F', result: '\uD83C\uDFC6' };

/* lines: [{left, right}] -> monospace block, left column padded so the numbers line up */
function tgBlock(lines) {
  // Only rows that carry a number set the column width, so a long sentence on the next
  // line cannot stretch the score row off a phone screen.
  const w = lines.filter((l) => l.right).reduce((m, l) => Math.max(m, String(l.left || '').length), 0);
  return lines.map((l) => (l.right ? String(l.left) + ' '.repeat(Math.max(2, w + 2 - String(l.left).length)) + l.right : String(l.left))).join('\n');
}

function tgCard(it, matchId, base) {
  const link = base + '/m/' + matchId;
  const c = it.card || null;
  const e = TG_EMOJI[(c && c.type) || it.kind] || '\uD83C\uDFCF';
  const up = (x) => String(x == null ? '' : x).toUpperCase();
  // The score line: capitals and bold, always the first line under the headline.
  const score = (team, sc, ov) => '<b>' + tgEsc(up(team) + ' ' + sc) + '</b> (' + ov + ')';
  if (!c) {
    return { html: e + ' <b>' + tgEsc(up(it.title)) + '</b>\n' + tgEsc(it.body) + '\nLive score: ' + link,
      plain: e + ' ' + up(it.title) + '\n' + it.body + '\nLive score: ' + link, preview: false };
  }
  // Telegram has no font sizes, so "bigger" means capitals, bold, and first under the
  // headline; the smaller detail sits underneath as a footnote.
  const lines = [];
  if (c.type === 'start') {
    lines.push(e + ' <b>MATCH STARTING</b>');
    lines.push('<b>' + tgEsc(up(c.teams[0]) + ' vs ' + up(c.teams[1])) + '</b>');
    lines.push(c.overs + ' overs a side' + (c.date ? ' \u00b7 ' + tgEsc(c.date) : ''));
  } else if (c.type === 'wicket') {
    lines.push(e + ' <b>WICKET!</b>');
    lines.push(score(c.team, c.score, c.overs));
    lines.push(tgEsc(c.batter + ' ' + c.how));
  } else if (c.type === 'fifty' || c.type === 'hundred') {
    lines.push(e + ' <b>' + (c.type === 'hundred' ? 'HUNDRED!' : 'FIFTY!') + '</b>');
    // On a fifty or a hundred the batter's number is the story: it takes the big
    // capitals line and the team total drops to the footnote.
    lines.push('<b>' + tgEsc(up(c.player + ' ' + c.runs)) + '</b> from ' + c.balls + ' balls');
    lines.push(tgEsc(c.team + ' ' + c.score + ' (' + c.overs + ')'));
  } else if (c.type === 'break') {
    lines.push(e + ' <b>INNINGS BREAK</b>');
    lines.push(score(c.team, c.score, c.overs));
    lines.push(tgEsc(c.target ? c.chase + ' need ' + c.target + ' to win' : 'Second innings next'));
  } else if (c.type === 'result') {
    lines.push(e + ' <b>RESULT</b>');
    (c.lines || []).forEach((l) => lines.push(score(l.team, l.score, l.overs)));
    lines.push('<b>' + tgEsc(c.text) + '</b>');
  }
  lines.push('Live score: ' + link);
  const plain = lines.map((l) => l.replace(/<[^>]+>/g, '')).join('\n');
  return { html: lines.join('\n'), plain: plain,
    // The big preview picture only where it earns its space; a wicket or a fifty keeps
    // the link but not the card, so a busy channel stays easy to scroll.
    preview: c.type === 'start' || c.type === 'break' || c.type === 'result' };
}

/* One alert, one channel message. Never throws: the caller decides what to do. */
async function tgPublish(items, matchId) {
  try {
    const cfg = await tgConfig();
    if (!cfg) return { sent: 0, skipped: 'no channel' };
    const base = process.env.PUBLIC_URL || 'https://nexora-cricket-centre.onrender.com';
    let sent = 0, lastErr = null;
    for (const it of items) {
      const m = tgCard(it, matchId, base);
      let r = await tgSend(cfg, m.html, { html: true, preview: m.preview });
      if (!r.ok && r.plainRetry) {
        // Telegram could not parse the formatting: the same card still goes out as plain text.
        console.error('push telegram: formatted message refused (' + r.error + '), retrying as plain text');
        r = await tgSend(cfg, m.plain, { preview: m.preview });
      }
      if (r.ok) sent++; else lastErr = r.error;
    }
    try { await store.setSetting('telegram_last', JSON.stringify({ at: iso(), ok: sent > 0, sent: sent, error: lastErr })); } catch (e) {}
    if (lastErr) console.error('push telegram: ' + lastErr);
    return { sent: sent, error: lastErr };
  } catch (e) {
    console.error('push telegram: ' + (e && e.message));
    return { sent: 0, error: String((e && e.message) || e) };
  }
}

/* ---------- what just happened ---------- */
function teamName(cfg, i) { return (cfg.teams[i] && cfg.teams[i].name) || ('Team ' + (i + 1)); }
function oversText(b) { return Math.floor(b / 6) + (b % 6 ? '.' + (b % 6) : ''); }

function detect(match, before, after) {
  const cfg = match.config, out = [];
  const live = (st) => st.innings.some((i) => (i.log && i.log.length) || i.balls > 0 || i.summary);
  // Has this one innings actually begun? A recorded summary counts as played; an innings
  // that only exists (created at the break, with its target) has not started yet.
  const innLive = (x) => !!(x && !x.summary && ((x.log && x.log.length) || x.balls > 0));

  if (!live(before) && live(after)) {
    out.push({ kind: 'start', title: 'Match starting', body: teamName(cfg, 0) + ' vs ' + teamName(cfg, 1) + ' has started. Tap for the live score.',
      card: { type: 'start', teams: [teamName(cfg, 0), teamName(cfg, 1)], overs: cfg.overs, date: cfg.date || '' } });
  }

  after.innings.forEach((a, i) => {
    const b = before.innings[i];
    if (!b || a.summary) return;

    // wicket: a batter who was not out is out now
    if ((a.wkts || 0) > (b.wkts || 0)) {
      const bp = Object.keys(a.batters || {}).find((p) => a.batters[p] && a.batters[p].out && !((b.batters || {})[p] || {}).out);
      const who = bp !== undefined ? a.batters[bp] : null;
      const name = bp !== undefined ? (cfg.teams[a.bat].players[bp] || 'Batter') : 'Batter';
      out.push({
        kind: 'wicket', wicketsOnly: true,
        title: 'WICKET!',
        body: name + (who && who.out && who.out.text ? ' ' + who.out.text : ' is out') + '. ' + teamName(cfg, a.bat) + ' ' + a.runs + '/' + a.wkts + ' (' + oversText(a.balls) + ' ov)',
        card: { type: 'wicket', batter: name, how: (who && who.out && who.out.text) || 'out', team: teamName(cfg, a.bat), score: a.runs + '/' + a.wkts, overs: oversText(a.balls) },
      });
    }

    // batter fifty and hundred
    Object.keys(a.batters || {}).forEach((p) => {
      const nb = a.batters[p], ob = (b.batters || {})[p] || { runs: 0 };
      if (!nb || !nb.in) return;
      const was = ob.runs || 0, now = nb.runs || 0;
      const nm = (cfg.teams[a.bat].players[p] || 'Batter');
      if (was < 100 && now >= 100) out.push({ kind: 'hundred', title: 'HUNDRED!', body: nm + ' (' + teamName(cfg, a.bat) + ') ' + now + ' off ' + nb.balls + ' balls.',
        card: { type: 'hundred', player: nm, team: teamName(cfg, a.bat), runs: now, balls: nb.balls, score: a.runs + '/' + a.wkts, overs: oversText(a.balls) } });
      else if (was < 50 && now >= 50) out.push({ kind: 'fifty', title: 'FIFTY', body: nm + ' (' + teamName(cfg, a.bat) + ') ' + now + ' off ' + nb.balls + ' balls.',
        card: { type: 'fifty', player: nm, team: teamName(cfg, a.bat), runs: now, balls: nb.balls, score: a.runs + '/' + a.wkts, overs: oversText(a.balls) } });
    });

    // second innings start: the first delivery of the chase. Phone only - the Telegram
    // channel keeps exactly the six moments it already posts, so this one is filtered
    // out before the channel is touched (see phoneOnly below).
    if (i === 1 && !innLive(b) && innLive(a)) {
      const need = a.target ? Math.max(0, a.target - (a.runs || 0)) : 0;
      out.push({
        kind: 'start2', phoneOnly: true, title: 'Second innings',
        body: teamName(cfg, a.bat) + ' are batting' + (need ? '. They need ' + need + ' to win from ' + cfg.overs + ' over' + (cfg.overs === 1 ? '' : 's') + '.' : '.'),
      });
    }

    // innings break
    if (a.done && !b.done && i + 1 < after.innings.length && !after.result) {
      const chase = after.innings[i + 1];
      out.push({
        kind: 'break', title: 'Innings break',
        body: teamName(cfg, a.bat) + ' ' + a.runs + '/' + a.wkts + ' (' + oversText(a.balls) + ' ov). ' +
          (chase && chase.target ? teamName(cfg, chase.bat) + ' need ' + chase.target + ' to win.' : 'Second innings next.'),
        card: { type: 'break', team: teamName(cfg, a.bat), score: a.runs + '/' + a.wkts, overs: oversText(a.balls),
          chase: chase ? teamName(cfg, chase.bat) : '', target: (chase && chase.target) || 0 },
      });
    }
  });

  if (after.result && !before.result) {
    out.push({ kind: 'result', title: 'Result', body: (after.result.text || 'Match finished') + '.',
      card: { type: 'result', text: after.result.text || 'Match finished',
        lines: after.innings.filter((x) => x && (x.balls || x.runs || x.wkts)).map((x) => ({ team: teamName(cfg, x.bat), score: (x.runs || 0) + '/' + (x.wkts || 0), overs: oversText(x.balls || 0) })) } });
  }
  return out.slice(0, 3);
}

/* ---------- the hook the scorer's save calls (in the background) ---------- */
async function afterSave(info) {
  if (!webpush) return { sent: 0 };
  try {
    const cfg = info && info.config;
    if (!cfg) return { sent: 0 };
    const tid = cfg.tid;
    if (!tid) return { sent: 0 };            // practice match (no tournament)
    if (cfg.demo) return { sent: 0 };        // practice match
    if (quietNow()) return { sent: 0, quiet: true };

    // Work out what happened first, in memory. An ordinary ball produces nothing, so it
    // costs no database read at all: only the handful of alert moments touch the store.
    let before, after;
    try {
      before = engine.replay(cfg, info.oldEvents || []);
      after = engine.replay(cfg, info.newEvents || []);
    } catch (e) { return { sent: 0 }; }
    const items = detect({ id: info.id, config: cfg }, before, after);
    if (!items.length) return { sent: 0 };

    const t = await store.tget(tid);
    if (!t || !t.listed) return { sent: 0 }; // retired or hidden tournament
    if (!(await alertsEnabled(tid))) return { sent: 0 };

    // A phone gets the four moments Denny asked for on 2026-12-18 and nothing else: the
    // start, the innings break, the second innings starting and the result. Wickets,
    // fifties and hundreds stay on the Telegram channel, exactly as before.
    const phoneItems = items.filter((it) => PHONE_KINDS.indexOf(it.kind) >= 0);

    // One milestone, one buzz. A retried save, a resent event or a phone that reconnects
    // can all reach this function again for a moment that has already been sent, so each
    // match remembers which of the four it has already pushed.
    let done = [];
    try { done = JSON.parse((await store.getSetting(SENT_PREFIX + info.id)) || '[]'); } catch (e) { done = []; }
    if (!Array.isArray(done)) done = [];
    const fresh = phoneItems.filter((it) => done.indexOf(it.kind) < 0);

    await ensureKeys();
    const subs = fresh.length ? await listSubs() : [];
    let sent = 0;
    await Promise.all(subs.map(async (sub) => {
      const mine = fresh;
      if (!mine.length) return;
      for (const it of mine) {
        const r = await sendOne(sub, {
          title: it.title,
          body: it.body,
          url: '/m/' + info.id,
          // One tag per match: the result replaces the start in the tray instead of
          // stacking under it. renotify keeps the replacement audible (see sw.js).
          tag: 'kcl-' + info.id,
          mute: '/n/mute/' + sub.token,
        });
        if (r.ok) { sent++; if (sub.gone) { delete sub.gone; await putSub(sub); } }
        else if (r.gone) {
          const n = (Number(sub.gone) || 0) + 1;
          if (n >= 2) await store.setSetting(SUB_PREFIX + sub.token, null);
          else { sub.gone = n; await putSub(sub); }
        }
      }
    }));

    // Remember what has been pushed for this match, so a repeat of the same save cannot
    // buzz anyone twice. Marked once the attempt is made, not per device: a device that
    // was offline must never make the others hear the same milestone again.
    if (fresh.length) {
      try {
        const now = done.concat(fresh.map((it) => it.kind));
        await store.setSetting(SENT_PREFIX + info.id, JSON.stringify(now));
      } catch (e) {}
    }

    // The channel comes after the phones, on its own, so a Telegram failure changes
    // nothing that already went out. A channel is its own opt-in: it gets every alert,
    // wickets included, whether or not anyone is following that match on a phone.
    let tg = null;
    try { tg = await tgPublish(items.filter((it) => !it.phoneOnly), info.id); } catch (e) { tg = null; }
    return { sent: sent, telegram: tg };
  } catch (e) {
    console.error('push afterSave: ' + (e && e.message));
    return { sent: 0 };
  }
}

/* ---------- "send me a test" ---------- */
async function sendTest(token) {
  const s = await getSub(token);
  if (!s) return { error: 'This phone is not signed up for alerts.' };
  const now = Date.now();
  const hits = (testHits.get(token) || []).filter((t) => now - t < 60e3);
  if (hits.length >= 3) return { error: 'Wait a minute before sending another test.' };
  hits.push(now); testHits.set(token, hits);
  await ensureKeys();
  const r = await sendOne(s, {
    title: 'KCL alerts are on',
    body: 'This is a test. Match start, innings break, second innings and result will come here.',
    url: '/live',
    tag: 'test',
    mute: '/n/mute/' + token,
  });
  if (r.ok) return { ok: true };
  // Say what actually went wrong, in words he can act on, and keep the detail in the log.
  const why = String(r.message || 'no answer').replace(/https?:\/\/\S+/g, '<link>').slice(0, 160);
  const detail = (r.code ? 'HTTP ' + r.code + ' ' : '') + why;
  console.error('push test failed for a phone: ' + detail + (r.gone ? ' (subscription removed)' : ''));
  return { error: 'The phone did not accept the test: ' + detail + '.' };
}

function init(opts) {
  store = opts.store;
  engine = opts.engine;
  if (opts.sender) sender = opts.sender; // tests only
  if (!webpush) return { ready: false };
  return { ready: true };
}

module.exports = { init, ensureKeys, subscribe, unsubscribe, follow, state, count, alertsEnabled, setAlerts, afterSave, sendTest, detect, quietNow, istHour, listSubs, getSub, tgStatus, tgSave, tgPublish, tgSend, tgConfig };
