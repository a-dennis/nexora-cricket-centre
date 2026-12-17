'use strict';
/* Unit tests for match alerts (push.js). No network: the push sender is stubbed, so this
   checks only what the app decides to send and to whom. Run: node test_push.js */
const assert = require('assert');
const engine = require('./engine');
const webpush = require('web-push');
const push = require('./push');

let sent = [];
const sender = async (sub, payload) => { sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) }); return { statusCode: 201 }; };

function memStore(listed = true, opts = {}) {
  const m = new Map();
  return {
    kind: 'test',
    async getSetting(k) { return m.has(k) ? m.get(k) : null; },
    async setSetting(k, v) { if (v === null) m.delete(k); else m.set(k, v); },
    async listSettings(p) { return [...m.entries()].filter(([k]) => k.startsWith(p)).map(([k, v]) => ({ k, v })); },
    async tget(id) { return opts.noTournament ? null : { id, name: 'KCL', listed }; },
    _dump: () => Object.fromEntries(m),
  };
}

const cfg = (o) => engine.normalizeConfig(Object.assign({
  title: 'T', overs: 5, batFirst: 0, wideRun: 1, nbRun: 1, maxOversPerBowler: 0, demo: false,
  teams: [{ name: 'Alpha', players: ['A1', 'A2', 'A3'] }, { name: 'Beta', players: ['B1', 'B2', 'B3'] }],
}, o || {}));

const SEL = [{ t: 'sel', role: 'striker', player: 0 }, { t: 'sel', role: 'non', player: 1 }, { t: 'sel', role: 'bowler', player: 0 }];
const sixes = (n) => Array.from({ length: n }, () => ({ t: 'ball', r: 6 }));
/* A1 faces the first over (six sixes). The strike turns over at the end of each over, so
   every later over starts with a single to A2 and then five sixes to A1 again. */
function batA1(overs, bowler) {
  const ev = SEL.concat(sixes(6));
  for (let o = 1; o < overs; o++) {
    ev.push({ t: 'sel', role: 'bowler', player: bowler === undefined ? 1 : bowler });
    ev.push({ t: 'ball', r: 1 });
    ev.push.apply(ev, sixes(5));
  }
  return ev;
}

function detectAt(config, events) {
  const before = engine.replay(config, events.slice(0, -1));
  const after = engine.replay(config, events);
  return push.detect({ id: 'abcdefgh', config }, before, after);
}
/* The events up to and including the save that first produces this kind of alert. */
function milestoneEvents(config, evs, kind) {
  for (let k = 1; k <= evs.length; k++) if (detectAt(config, evs.slice(0, k)).some((x) => x.kind === kind)) return evs.slice(0, k);
  throw new Error('no ' + kind + ' in this sequence');
}
/* Every alert the app would send while this whole innings is scored, one save at a time. */
function scan(config, events) {
  const out = [];
  for (let k = 1; k <= events.length; k++) {
    for (const d of detectAt(config, events.slice(0, k))) out.push({ step: k, kind: d.kind, body: d.body });
  }
  return out;
}

(async () => {
  // ---- quiet hours ----
  assert.strictEqual(push.quietNow(new Date('2026-12-17T23:00:00+05:30')), true, '11pm is quiet');
  assert.strictEqual(push.quietNow(new Date('2026-12-17T03:00:00+05:30')), true, '3am is quiet');
  assert.strictEqual(push.quietNow(new Date('2026-12-17T07:59:00+05:30')), true, '7:59am is quiet');
  assert.strictEqual(push.quietNow(new Date('2026-12-17T08:00:00+05:30')), false, '8am is awake');
  assert.strictEqual(push.quietNow(new Date('2026-12-17T22:00:00+05:30')), true, '10pm is quiet');
  assert.strictEqual(push.quietNow(new Date('2026-12-17T21:59:00+05:30')), false, '9:59pm is awake');
  console.log('ok quiet hours');

  // ---- match start ----
  let ev = SEL.concat([{ t: 'ball', r: 1 }]);
  let d = detectAt(cfg(), ev);
  assert.deepStrictEqual(d.map((x) => x.kind), ['start']);
  assert.ok(/Alpha vs Beta/.test(d[0].body), 'start names both teams');
  console.log('ok start');

  // ---- wicket ----
  ev = SEL.concat([{ t: 'ball', r: 4 }, { t: 'ball', r: 0, w: { k: 'bowled', who: 's' } }]);
  d = detectAt(cfg(), ev);
  const w = d.find((x) => x.kind === 'wicket');
  assert.ok(w, 'wicket detected');
  assert.ok(w.wicketsOnly === true, 'wicket is a followers-only alert');
  assert.ok(/A1/.test(w.body) && /Alpha 4\/1/.test(w.body), 'wicket names batter and score: ' + w.body);
  console.log('ok wicket');

  // ---- fifty: fires once, at 54 ----
  const fiftyScan = scan(cfg(), batA1(2)).filter((x) => x.kind === 'fifty');
  assert.strictEqual(fiftyScan.length, 1, 'exactly one fifty alert, got ' + fiftyScan.length);
  assert.ok(/A1/.test(fiftyScan[0].body) && /54/.test(fiftyScan[0].body), 'fifty body: ' + fiftyScan[0].body);
  console.log('ok fifty');

  // ---- hundred: fires once, at 102, and the fifty fired earlier and only once ----
  let evs = batA1(4);
  const hundredScan = scan(cfg({ overs: 10 }), evs);
  const hundreds = hundredScan.filter((x) => x.kind === 'hundred');
  const fifties = hundredScan.filter((x) => x.kind === 'fifty');
  assert.strictEqual(hundreds.length, 1, 'exactly one hundred alert, got ' + hundreds.length);
  assert.ok(/102/.test(hundreds[0].body), 'hundred body: ' + hundreds[0].body);
  assert.strictEqual(fifties.length, 1, 'exactly one fifty before it, got ' + fifties.length);
  console.log('ok hundred');

  // ---- innings break ----
  evs = SEL.slice();
  for (let i = 0; i < 6; i++) evs.push({ t: 'ball', r: 1 });
  d = detectAt(cfg({ overs: 1 }), evs);
  const br = d.find((x) => x.kind === 'break');
  assert.ok(br, 'innings break detected');
  assert.ok(/Alpha 6\/0/.test(br.body) && /need 7/.test(br.body), 'break body: ' + br.body);
  console.log('ok innings break');

  // ---- result ----
  evs = SEL.slice();
  for (let i = 0; i < 6; i++) evs.push({ t: 'ball', r: 1 });
  evs = evs.concat([{ t: 'sel', role: 'striker', player: 0 }, { t: 'sel', role: 'non', player: 1 }, { t: 'sel', role: 'bowler', player: 0 }]);
  for (let i = 0; i < 6; i++) evs.push({ t: 'ball', r: 2 });
  const res = scan(cfg({ overs: 1 }), evs).filter((x) => x.kind === 'result');
  assert.strictEqual(res.length, 1, 'exactly one result alert, got ' + res.length);
  assert.ok(/won/.test(res[0].body), 'result body: ' + res[0].body);
  console.log('ok result');

  // ---- no alert for a plain ball or boundary ----
  ev = SEL.concat([{ t: 'ball', r: 4 }]);
  assert.deepStrictEqual(detectAt(cfg(), ev).filter((x) => !['start'].includes(x.kind)), [], 'a four sends nothing');
  console.log('ok no boundary noise');

  // ---- who receives what ----
  const store = memStore(true);
  push.init({ store, engine, sender });
  sent = [];
  const subNo = await push.subscribe({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', keys: { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) } }, ua: 'test' });
  const subYes = await push.subscribe({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', keys: { p256dh: 'D'.repeat(87), auth: 'E'.repeat(22) } }, ua: 'test' });
  assert.ok(subNo.token && subYes.token && subNo.token !== subYes.token, 'two phones, two tokens');
  await push.follow(subYes.token, 'abcdefgh', true);

  const conf = cfg(); conf.tid = 'hovxdntl';
  const wicketEvents = SEL.concat([{ t: 'ball', r: 1 }, { t: 'ball', r: 0, w: { k: 'bowled', who: 's' } }]);
  let r = await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: wicketEvents.slice(0, -1), newEvents: wicketEvents });
  assert.strictEqual(sent.length, 1, 'a wicket goes to the follower only');
  assert.strictEqual(sent[0].endpoint, JSON.parse(store._dump()['push_sub_' + subYes.token]).endpoint);
  assert.ok(/\/n\/mute\//.test(sent[0].payload.mute), 'every alert carries a mute link');

  sent = [];
  const fiftyEvents = milestoneEvents(cfg(), batA1(2), 'fifty');
  r = await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 2, 'a fifty goes to everyone who enabled alerts');
  console.log('ok audience: wickets to followers, milestones to all');

  // ---- never for practice or retired tournaments ----
  sent = [];
  const practice = cfg(); // no tid
  await push.afterSave({ id: 'abcdefgh', config: practice, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 0, 'practice match sends nothing');

  push.init({ store: memStore(false), engine, sender });
  sent = [];
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 0, 'unlisted (retired) tournament sends nothing');

  // ---- the organiser kill switch ----
  push.init({ store, engine, sender });
  sent = [];
  await push.setAlerts('hovxdntl', false);
  assert.strictEqual(await push.alertsEnabled('hovxdntl'), false);
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 0, 'kill switch stops everything');
  await push.setAlerts('hovxdntl', true);
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 2, 'turning it back on resumes');
  console.log('ok practice / retired / kill switch');

  // ---- mute one tap ----
  sent = [];
  const page = await push.unsubscribe(subYes.token);
  assert.ok(page.ok);
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 1, 'the muted phone gets nothing, the other still does');
  assert.deepStrictEqual(await push.state(subYes.token), { on: false });
  console.log('ok mute');

  // ---- undo never alerts ----
  sent = [];
  const undoBefore = fiftyEvents;
  const undoAfter = fiftyEvents.slice(0, -1);
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: undoBefore, newEvents: undoAfter });
  assert.strictEqual(sent.length, 0, 'undo is silent');
  console.log('ok undo silent');

  // ---- Telegram channel ----
  const http = require('http');
  let tgHits = [], tgFail = false, tgBadHtml = false;
  const tgSrv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => b += c);
    req.on('end', () => {
      const body = JSON.parse(b || '{}');
      tgHits.push({ url: req.url, body: body });
      if (tgFail) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, description: 'nope' })); return; }
      if (tgBadHtml && body.parse_mode === 'HTML') { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" })); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => tgSrv.listen(8151, r));
  process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:8151';

  const tstore = memStore(true);
  push.init({ store: tstore, engine, sender });
  await push.subscribe({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC', keys: { p256dh: 'F'.repeat(87), auth: 'G'.repeat(22) } } });

  sent = []; tgHits = [];
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 1, 'phones still get the fifty');
  assert.strictEqual(tgHits.length, 0, 'no channel configured, nothing sent to Telegram');
  assert.strictEqual((await push.tgStatus()).configured, false);

  const badTok = await push.tgSave({ token: 'nonsense', chat: '-1001234567890' });
  assert.ok(badTok.error, 'a bad token is refused');
  const saved = await push.tgSave({ token: '123456:' + 'A'.repeat(35), chat: '-1001234567890' });
  assert.ok(saved.ok, 'a good token and channel are saved');
  assert.strictEqual((await push.tgStatus()).configured, true);
  assert.ok(!JSON.stringify(await push.tgStatus()).includes('AAAA'), 'the token is never handed back');

  sent = []; tgHits = [];
  const r2 = await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 1, 'phone still gets it');
  assert.strictEqual(tgHits.length, 1, 'the channel gets one message');
  assert.ok(/FIFTY/.test(tgHits[0].body.text) && /A1/.test(tgHits[0].body.text), 'channel text: ' + tgHits[0].body.text);
  assert.ok(/\/m\/abcdefgh/.test(tgHits[0].body.text), 'channel text carries the match link');
  assert.strictEqual(tgHits[0].body.chat_id, '-1001234567890');
  // a wicket reaches the channel even when nobody is following that match
  sent = []; tgHits = [];
  const wk = SEL.concat([{ t: 'ball', r: 1 }, { t: 'ball', r: 0, w: { k: 'bowled', who: 's' } }]);
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: wk.slice(0, -1), newEvents: wk });
  assert.strictEqual(sent.length, 0, 'no phone follows this match, so no phone wicket alert');
  assert.strictEqual(tgHits.length, 1, 'the channel still gets the wicket');
  assert.ok(/WICKET/.test(tgHits[0].body.text), 'channel wicket text: ' + tgHits[0].body.text);
  console.log('ok telegram: wickets always reach the channel');

  // the channel message is a scorecard built from Telegram's own formatting
  const wt = tgHits[0].body.text;
  assert.strictEqual(tgHits[0].body.parse_mode, 'HTML', 'channel messages use Telegram HTML');
  assert.ok(/<b>WICKET!<\/b>/.test(wt), 'wicket headline is bold: ' + wt);
  assert.ok(wt.indexOf('<code>') < 0, 'no grey code block: ' + wt);
  assert.ok(/<b>ALPHA \d+\/\d+<\/b> \(\d/.test(wt), 'the score is capitals and bold on its own line: ' + wt);
  assert.ok(/\uD83D\uDD34/.test(wt), 'the wicket emoji is there: ' + wt);
  assert.ok(/Live score: https:\/\/nexora-cricket-centre\.onrender\.com\/m\/abcdefgh/.test(wt), 'the match link stays: ' + wt);
  assert.strictEqual(tgHits[0].body.disable_web_page_preview, true, 'a wicket keeps the link but not the big preview');
  console.log('ok telegram: the alert is a formatted scorecard');

  // the big preview picture is kept for match start, innings break and result only
  sent = []; tgHits = [];
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: SEL, newEvents: SEL.concat([{ t: 'ball', r: 1 }]) });
  assert.strictEqual(tgHits.length, 1, 'the start alert reaches the channel');
  assert.ok(/MATCH STARTING/.test(tgHits[0].body.text), 'start headline: ' + tgHits[0].body.text);
  assert.ok(/<b>ALPHA vs BETA<\/b>/.test(tgHits[0].body.text), 'teams are capitals and bold: ' + tgHits[0].body.text);
  assert.strictEqual(tgHits[0].body.disable_web_page_preview, false, 'match start keeps the preview picture');
  // on a fifty the batter's number takes the big line, the team total is the footnote
  sent = []; tgHits = [];
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(tgHits.length, 1, 'the fifty reaches the channel');
  const ft = tgHits[0].body.text.split('\n');
  assert.ok(/^<b>A1 \d+<\/b> from \d+ balls$/.test(ft[1]), 'the batter number is the big line: ' + JSON.stringify(ft));
  assert.ok(/^Alpha \d+\/\d+ \(/.test(ft[2]), 'the team total is the footnote: ' + JSON.stringify(ft));
  console.log('ok telegram: on a fifty the batter number leads');
  console.log('ok telegram: the preview picture only on start, break and result');

  // a team name with markup characters cannot break the message
  const oddConf = cfg({ teams: [{ name: 'Alpha & <Co>', players: ['A1', 'A2', 'A3'] }, { name: 'Beta', players: ['B1', 'B2', 'B3'] }] }); oddConf.tid = conf.tid;
  sent = []; tgHits = [];
  await push.afterSave({ id: 'abcdefgh', config: oddConf, oldEvents: SEL.concat([{ t: 'ball', r: 1 }]), newEvents: SEL.concat([{ t: 'ball', r: 1 }, { t: 'ball', r: 0, w: { k: 'bowled', who: 's' } }]) });
  assert.strictEqual(tgHits.length, 1, 'the odd-name wicket still goes to the channel');
  const ot = tgHits[0].body.text;
  assert.ok(ot.indexOf('<Co>') < 0, 'no raw markup from the team name: ' + ot);
  assert.ok(/ALPHA &amp; CO/.test(ot), 'the team name is escaped: ' + ot);
  assert.ok(!/&(?!amp;|lt;|gt;)/.test(ot.replace(/&amp;|&lt;|&gt;/g, '')), 'no bare ampersand is left in the HTML: ' + ot);
  console.log('ok telegram: names with markup characters are escaped');

  // if Telegram refuses the formatting, the same card still goes out as plain text
  tgBadHtml = true; sent = []; tgHits = [];
  const rb = await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  tgBadHtml = false;
  assert.strictEqual(tgHits.length, 2, 'tried HTML, then plain text');
  assert.strictEqual(tgHits[0].body.parse_mode, 'HTML', 'first attempt is formatted');
  assert.ok(!tgHits[1].body.parse_mode, 'retry is plain text');
  assert.ok(/FIFTY/.test(tgHits[1].body.text) && /A1/.test(tgHits[1].body.text), 'the retry still carries the alert: ' + tgHits[1].body.text);
  assert.ok(/Live score: /.test(tgHits[1].body.text), 'the retry keeps the link');
  assert.strictEqual(sent.length, 1, 'the phone is unaffected by the channel retry');
  assert.ok(rb.telegram && rb.telegram.sent === 1, 'the channel counts the retry as sent');
  console.log('ok telegram: a refused format falls back to plain text');
  console.log('ok telegram: configured sends, token never returned');

  // a broken channel must not stop the phones
  tgFail = true; sent = []; tgHits = [];
  const r3 = await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 1, 'phones still get it when Telegram is down');
  assert.strictEqual(tgHits.length, 1, 'Telegram was tried once');
  assert.ok(r3.telegram && r3.telegram.error, 'the failure is reported, not thrown');
  tgFail = false;

  // a channel that throws outright (bad host) must not stop anything either
  process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:9';
  sent = [];
  const r4 = await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 1, 'phones still get it when Telegram cannot be reached');
  assert.ok(r4.telegram && r4.telegram.error, 'unreachable channel reported');
  process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:8151';
  console.log('ok telegram: a failure never blocks the phones');

  // the tournament switch stops both
  sent = []; tgHits = [];
  await push.setAlerts('hovxdntl', false);
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length + tgHits.length, 0, 'switch off stops phones and channel');
  await push.setAlerts('hovxdntl', true);
  await push.tgSave({ clear: true });
  assert.strictEqual((await push.tgStatus()).configured, false, 'channel removed');
  tgSrv.close();
  console.log('ok telegram: switch and clear');

  console.log('\nALL PUSH TESTS PASSED');
})().catch((e) => { console.error('FAILED:', e && e.message); process.exit(1); });
