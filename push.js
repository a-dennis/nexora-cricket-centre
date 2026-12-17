'use strict';
/* ---------- match alerts (free web push) ----------
   What this does: keeps a list of phones that tapped "Enable match alerts", works out
   which cricket moments just happened from the match record itself, and sends one small
   notification to each phone. The phone's own browser (Chrome on Android, Safari on a
   Home Screen iPhone) carries the message, so it arrives with the page closed.

   Rules it enforces (agreed with Denny):
   - match start, innings break, result, batter fifty and hundred go to everyone who
     enabled alerts; wickets go only to someone who tapped "Follow this match".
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
    const opts = { TTL: 1800, urgency: 'high' };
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

async function tgSend(cfg, text) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TG_TIMEOUT_MS);
  try {
    const r = await fetch(TG_API() + '/bot' + cfg.token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.chat, text: text, disable_web_page_preview: false }),
      signal: ctrl.signal,
    });
    let j = null; try { j = await r.json(); } catch (e) { j = null; }
    if (!r.ok || !j || j.ok !== true) return { ok: false, error: (j && j.description) || ('Telegram answered ' + r.status) };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally { clearTimeout(timer); }
}

/* One alert, one channel message. Never throws: the caller decides what to do. */
async function tgPublish(items, matchId) {
  try {
    const cfg = await tgConfig();
    if (!cfg) return { sent: 0, skipped: 'no channel' };
    const base = process.env.PUBLIC_URL || 'https://nexora-cricket-centre.onrender.com';
    let sent = 0, lastErr = null;
    for (const it of items) {
      const r = await tgSend(cfg, 'KCL · ' + it.title + '\n' + it.body + '\n' + base + '/m/' + matchId);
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

  if (!live(before) && live(after)) {
    out.push({ kind: 'start', title: 'Match starting', body: teamName(cfg, 0) + ' vs ' + teamName(cfg, 1) + ' has started. Tap for the live score.' });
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
      });
    }

    // batter fifty and hundred
    Object.keys(a.batters || {}).forEach((p) => {
      const nb = a.batters[p], ob = (b.batters || {})[p] || { runs: 0 };
      if (!nb || !nb.in) return;
      const was = ob.runs || 0, now = nb.runs || 0;
      const nm = (cfg.teams[a.bat].players[p] || 'Batter');
      if (was < 100 && now >= 100) out.push({ kind: 'hundred', title: 'HUNDRED!', body: nm + ' (' + teamName(cfg, a.bat) + ') ' + now + ' off ' + nb.balls + ' balls.' });
      else if (was < 50 && now >= 50) out.push({ kind: 'fifty', title: 'FIFTY', body: nm + ' (' + teamName(cfg, a.bat) + ') ' + now + ' off ' + nb.balls + ' balls.' });
    });

    // innings break
    if (a.done && !b.done && i + 1 < after.innings.length && !after.result) {
      const chase = after.innings[i + 1];
      out.push({
        kind: 'break', title: 'Innings break',
        body: teamName(cfg, a.bat) + ' ' + a.runs + '/' + a.wkts + ' (' + oversText(a.balls) + ' ov). ' +
          (chase && chase.target ? teamName(cfg, chase.bat) + ' need ' + chase.target + ' to win.' : 'Second innings next.'),
      });
    }
  });

  if (after.result && !before.result) {
    out.push({ kind: 'result', title: 'Result', body: (after.result.text || 'Match finished') + '.' });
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

    await ensureKeys();
    const subs = await listSubs();
    let sent = 0;
    await Promise.all(subs.map(async (sub) => {
      const mine = items.filter((it) => !it.wicketsOnly || (sub.follow && sub.follow[info.id]));
      if (!mine.length) return;
      for (const it of mine) {
        const r = await sendOne(sub, {
          title: it.title,
          body: it.body,
          url: '/m/' + info.id,
          tag: it.kind + '-' + info.id + '-' + (info.newEvents || []).length,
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

    // The channel comes after the phones, on its own, so a Telegram failure changes
    // nothing that already went out. A channel is its own opt-in: it gets every alert,
    // wickets included, whether or not anyone is following that match on a phone.
    let tg = null;
    try { tg = await tgPublish(items, info.id); } catch (e) { tg = null; }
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
    body: 'This is a test. Match start, innings break, result, fifties and hundreds will come here.',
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
