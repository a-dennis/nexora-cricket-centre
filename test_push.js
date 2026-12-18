'use strict';
/* Unit tests for match alerts (push.js). No network: the push sender is stubbed, so this
   checks only what the app decides to send and to whom. Run: node test_push.js */
const assert = require('assert');
const engine = require('./engine');
const webpush = require('web-push');
const push = require('./push');

let sent = [];
const sender = async (sub, payload, opts) => { sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), opts: opts || {} }); return { statusCode: 201 }; };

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

  // ---- who receives what: a phone gets the four moments, wickets and fifties never ----
  const store = memStore(true);
  push.init({ store, engine, sender });
  sent = [];
  const subNo = await push.subscribe({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', keys: { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) } }, ua: 'test' });
  const subYes = await push.subscribe({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', keys: { p256dh: 'D'.repeat(87), auth: 'E'.repeat(22) } }, ua: 'test' });
  assert.ok(subNo.token && subYes.token && subNo.token !== subYes.token, 'two phones, two tokens');
  await push.follow(subYes.token, 'abcdefgh', true);

  const conf = cfg(); conf.tid = 'hovxdntl';
  const wicketEvents = SEL.concat([{ t: 'ball', r: 1 }, { t: 'ball', r: 0, w: { k: 'bowled', who: 's' } }]);
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: wicketEvents.slice(0, -1), newEvents: wicketEvents });
  assert.strictEqual(sent.length, 0, 'a wicket no longer reaches a phone, not even one following the match');
  const fiftyEvents = milestoneEvents(cfg(), batA1(2), 'fifty');
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 0, 'a fifty no longer reaches a phone');
  console.log('ok phones: wickets and fifties stay off the phone');

  // a whole one-over match, so start, break and result are real
  const oneOver = () => {
    const c = cfg({ overs: 1 }); c.tid = 'hovxdntl';
    let ev = SEL.slice();
    for (let i = 0; i < 6; i++) ev.push({ t: 'ball', r: 1 });
    ev = ev.concat(SEL.slice());
    for (let i = 0; i < 6; i++) ev.push({ t: 'ball', r: 2 });
    return { c, ev };
  };
  const m1 = oneOver();
  const startEvents = m1.ev.slice(0, 4);
  const breakEvents = milestoneEvents(m1.c, m1.ev, 'break');
  const resultEvents = milestoneEvents(m1.c, m1.ev, 'result');

  sent = [];
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: [], newEvents: startEvents });
  assert.strictEqual(sent.length, 2, 'match start reaches both phones');
  assert.deepStrictEqual(sent.map((x) => x.payload.tag), ['kcl-abcdefgh', 'kcl-abcdefgh'], 'one tag per match, the same for both phones');
  assert.strictEqual(sent[0].opts.urgency, 'normal', 'alerts go out at normal urgency, so they do not wake a screen');
  assert.ok(/\/n\/mute\//.test(sent[0].payload.mute), 'every alert carries a mute link');
  assert.strictEqual(sent[0].endpoint, JSON.parse(store._dump()['push_sub_' + subNo.token]).endpoint);

  sent = [];
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: breakEvents.slice(0, -1), newEvents: breakEvents });
  assert.strictEqual(sent.length, 2, 'the innings break now reaches both phones');
  assert.ok(sent.every((x) => x.payload.title === 'Innings break'), 'break title: ' + sent[0].payload.title);
  assert.ok(/need \d+ to win/.test(sent[0].payload.body), 'break body: ' + sent[0].payload.body);

  // ---- second innings start: its own alert, and it fires once ----
  const start2Events = milestoneEvents(m1.c, m1.ev, 'start2');
  sent = [];
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: start2Events.slice(0, -1), newEvents: start2Events });
  assert.strictEqual(sent.length, 2, 'the second innings start reaches both phones');
  assert.ok(sent.every((x) => x.payload.title === 'Second innings'), 'second innings title: ' + sent[0].payload.title);
  assert.ok(/Beta are batting/.test(sent[0].payload.body), 'second innings names the batting side: ' + sent[0].payload.body);
  assert.ok(/need \d+ to win from 1 over\b/.test(sent[0].payload.body), 'second innings carries the chase, one over said in the singular: ' + sent[0].payload.body);
  assert.deepStrictEqual(sent.map((x) => x.payload.tag), ['kcl-abcdefgh', 'kcl-abcdefgh'], 'the second innings carries the same match tag');
  sent = [];
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: start2Events.slice(0, -1), newEvents: start2Events });
  assert.strictEqual(sent.length, 0, 'a resent first ball of the chase does not buzz twice');

  sent = [];
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: [], newEvents: startEvents });
  assert.strictEqual(sent.length, 0, 'a retried save does not send the start twice');

  const again = await push.subscribe({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', keys: { p256dh: 'D'.repeat(87), auth: 'E'.repeat(22) } } });
  assert.strictEqual(again.token, subYes.token, 'reconnecting reuses the same token');
  assert.strictEqual((await push.listSubs()).length, 2, 'a reconnect does not add a second record for the same phone');
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: [], newEvents: startEvents });
  assert.strictEqual(sent.length, 0, 'a reconnect cannot double-buzz the start');

  sent = [];
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: resultEvents.slice(0, -1), newEvents: resultEvents });
  assert.strictEqual(sent.length, 2, 'the result reaches both phones');
  assert.deepStrictEqual(sent.map((x) => x.payload.tag), ['kcl-abcdefgh', 'kcl-abcdefgh'], 'the result carries the same tag as the start, so it replaces it');
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: resultEvents.slice(0, -1), newEvents: resultEvents });
  assert.strictEqual(sent.length, 2, 'a resent result does not buzz twice');
  console.log('ok phones: one start, break, second innings and result per match, retries and reconnects included');

  // ---- never for practice or retired tournaments ----
  sent = [];
  const practice = cfg(); // no tid
  await push.afterSave({ id: 'abcdefgh', config: practice, oldEvents: [], newEvents: startEvents });
  assert.strictEqual(sent.length, 0, 'practice match sends nothing');

  push.init({ store: memStore(false), engine, sender });
  sent = [];
  await push.afterSave({ id: 'abcdefgh', config: m1.c, oldEvents: [], newEvents: startEvents });
  assert.strictEqual(sent.length, 0, 'unlisted (retired) tournament sends nothing');

  // ---- the organiser kill switch ----
  push.init({ store, engine, sender });
  sent = [];
  await push.setAlerts('hovxdntl', false);
  assert.strictEqual(await push.alertsEnabled('hovxdntl'), false);
  await push.afterSave({ id: 'switchid1', config: m1.c, oldEvents: [], newEvents: startEvents });
  assert.strictEqual(sent.length, 0, 'kill switch stops everything');
  await push.setAlerts('hovxdntl', true);
  await push.afterSave({ id: 'switchid1', config: m1.c, oldEvents: [], newEvents: startEvents });
  assert.strictEqual(sent.length, 2, 'turning it back on resumes');
  console.log('ok practice / retired / kill switch');

  // ---- mute one tap ----
  sent = [];
  const page = await push.unsubscribe(subYes.token);
  assert.ok(page.ok);
  await push.afterSave({ id: 'muteid11', config: m1.c, oldEvents: [], newEvents: startEvents });
  assert.strictEqual(sent.length, 1, 'the muted phone gets nothing, the other still does');
  assert.deepStrictEqual(await push.state(subYes.token), { on: false });
  console.log('ok mute');

  // ---- undo never alerts ----
  sent = [];
  await push.afterSave({ id: 'undoing1', config: m1.c, oldEvents: startEvents, newEvents: [] });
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
  assert.strictEqual(sent.length, 0, 'a fifty is channel-only now, no phone push');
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
  assert.strictEqual(sent.length, 0, 'still no phone push for a fifty');
  assert.strictEqual(tgHits.length, 1, 'the channel gets one message');
  assert.ok(/FIFTY/.test(tgHits[0].body.text) && /A1/.test(tgHits[0].body.text), 'channel text: ' + tgHits[0].body.text);
  assert.ok(/\/m\/abcdefgh/.test(tgHits[0].body.text), 'channel text carries the match link');
  assert.strictEqual(tgHits[0].body.chat_id, '-1001234567890');
  // a wicket reaches the channel even when nobody is following that match
  sent = []; tgHits = [];
  const wk = SEL.concat([{ t: 'ball', r: 1 }, { t: 'ball', r: 0, w: { k: 'bowled', who: 's' } }]);
  await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: wk.slice(0, -1), newEvents: wk });
  assert.strictEqual(sent.length, 0, 'a wicket is channel-only, no phone push');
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
  assert.strictEqual(sent.length, 0, 'the channel retry never touches a phone');
  assert.ok(rb.telegram && rb.telegram.sent === 1, 'the channel counts the retry as sent');
  console.log('ok telegram: a refused format falls back to plain text');
  console.log('ok telegram: configured sends, token never returned');

  // a broken channel must not stop the phones
  tgFail = true; sent = []; tgHits = [];
  const r3 = await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 0, 'a broken channel changes nothing for phones');
  assert.strictEqual(tgHits.length, 1, 'Telegram was tried once');
  assert.ok(r3.telegram && r3.telegram.error, 'the failure is reported, not thrown');
  tgFail = false;

  // a channel that throws outright (bad host) must not stop anything either
  process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:9';
  sent = [];
  const r4 = await push.afterSave({ id: 'abcdefgh', config: conf, oldEvents: fiftyEvents.slice(0, -1), newEvents: fiftyEvents });
  assert.strictEqual(sent.length, 0, 'an unreachable channel changes nothing for phones');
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

  // ---- all six milestones still reach the channel in one run ----
  const http6 = require('http');
  const tgHits6 = [];
  const tgSrv6 = http6.createServer((req, res) => {
    let b = ''; req.on('data', (c) => b += c);
    req.on('end', () => { tgHits6.push(JSON.parse(b || '{}')); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); });
  });
  await new Promise((r) => tgSrv6.listen(8152, r));
  process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:8152';
  await push.tgSave({ token: '123456:' + 'A'.repeat(35), chat: '-1001234567890' });
  const six = cfg({ overs: 4 }); six.tid = 'hovxdntl';
  let ev6 = batA1(4);                                     // fifty and hundred for A1
  const innings2 = SEL.slice();
  innings2.push({ t: 'ball', r: 1 });
  innings2.push({ t: 'ball', r: 0, w: { k: 'bowled', who: 's' } });   // a wicket in the chase
  innings2.push({ t: 'sel', role: 'newbat', player: 2 });
  for (let i = 0; i < 22; i++) innings2.push({ t: 'ball', r: 2 });   // the chase runs out of overs
  ev6 = ev6.concat(innings2);
  tgHits6.length = 0; sent = [];
  for (let k = 1; k <= ev6.length; k++) {
    await push.afterSave({ id: 'sixkinds1', config: six, oldEvents: ev6.slice(0, k - 1), newEvents: ev6.slice(0, k) });
  }
  const allText = tgHits6.map((h) => h.text).join('\n---\n');
  for (const pair of [['start', /MATCH STARTING/], ['wicket', /WICKET!/], ['fifty', /FIFTY!/], ['hundred', /HUNDRED!/], ['break', /INNINGS BREAK/], ['result', /RESULT/]]) {
    assert.ok(pair[1].test(allText), 'the channel must still get the ' + pair[0] + ' milestone');
  }
  assert.deepStrictEqual(sent.map((x) => x.payload.title), ['Match starting', 'Innings break', 'Second innings', 'Result'],
    'the phones on the same run got exactly the four moments, in match order');
  assert.strictEqual(tgHits6.length, 6, 'the channel got its six messages, no more: ' + tgHits6.map((h) => h.text.split('\n')[0]).join(' | '));
  assert.ok(!/second innings/i.test(allText), 'the channel must NOT get the second innings start: ' + allText);
  tgSrv6.close();
  console.log('ok telegram: all six milestones on one run, phones get the four and the channel none of the second innings');

  // ---- a whole match scored one save at a time: exactly four phone buzzes, in order ----
  const fourStore = memStore(true);
  push.init({ store: fourStore, engine, sender });
  await push.subscribe({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD', keys: { p256dh: 'H'.repeat(87), auth: 'J'.repeat(22) } } });
  const m4 = oneOver();
  sent = [];
  for (let k = 1; k <= m4.ev.length; k++) {
    await push.afterSave({ id: 'fourkinds1', config: m4.c, oldEvents: m4.ev.slice(0, k - 1), newEvents: m4.ev.slice(0, k) });
  }
  assert.deepStrictEqual(sent.map((x) => x.payload.title), ['Match starting', 'Innings break', 'Second innings', 'Result'],
    'a whole match on a phone is four buzzes, in order: ' + JSON.stringify(sent.map((x) => x.payload.title)));
  assert.ok(sent.every((x) => x.payload.tag === 'kcl-fourkinds1'), 'every one of the four keeps the one-tag-per-match rule');
  assert.ok(sent.every((x) => x.payload.url === '/m/fourkinds1'), 'every one of the four opens the match');
  console.log('ok phones: a whole match is exactly four buzzes - start, innings break, second innings, result');

  // ---- a match entered as a completed summary never invents a second-innings alert ----
  const sumC = cfg({ overs: 5 }); sumC.tid = 'hovxdntl';
  const sumEv = [{ t: 'completedSummary', innings: [{ runs: 120, wkts: 6, balls: 30 }, { runs: 110, wkts: 8, balls: 30 }], winner: 0 }];
  sent = [];
  await push.afterSave({ id: 'summarym1', config: sumC, oldEvents: [], newEvents: sumEv });
  // A match typed in as a completed summary already produced start + result in one save
  // before this change; what must never appear is a second-innings alert for a chase
  // that was never played.
  assert.deepStrictEqual(sent.map((x) => x.payload.title), ['Match starting', 'Result'], 'a summary match buzzes start and result, never a second innings');
  console.log('ok phones: a completed summary does not invent a second innings');

  // ---- what the service worker is actually told ----
  // This is the part that can be proven here: both pushes carry the same tag, and the
  // service worker shows them with renotify set, which is what tells the browser to
  // alert again when it replaces the earlier notification.
  const vm = require('vm');
  const swSrc = require('fs').readFileSync(__dirname + '/sw.js', 'utf8');
  const shown = [], listeners = {};
  const sandbox = {
    self: {
      addEventListener: (t, fn) => { listeners[t] = fn; },
      registration: { showNotification: (title, opts) => { shown.push({ title, opts }); return Promise.resolve(); } },
      clients: { matchAll: () => Promise.resolve([]), openWindow: () => Promise.resolve() },
      skipWaiting() {}, claim() {},
    },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(swSrc, sandbox);
  const deliver = (data) => {
    let done;
    listeners['push']({ data: { json: () => data }, waitUntil: (x) => { done = x; } });
    return Promise.resolve(done);
  };
  await deliver({ title: 'Match starting', body: 'Alpha vs Beta has started.', url: '/m/abcdefgh', tag: 'kcl-abcdefgh' });
  await deliver({ title: 'Result', body: 'Alpha won.', url: '/m/abcdefgh', tag: 'kcl-abcdefgh' });
  assert.strictEqual(shown.length, 2, 'the service worker shows both notifications');
  assert.strictEqual(shown[0].opts.tag, 'kcl-abcdefgh', 'the start carries the match tag');
  assert.strictEqual(shown[1].opts.tag, 'kcl-abcdefgh', 'the result carries the same tag, so it replaces the start');
  assert.strictEqual(shown[0].opts.renotify, true, 'the start re-alerts');
  assert.strictEqual(shown[1].opts.renotify, true, 'the replacement re-alerts, so the result is not silent');
  console.log('ok service worker: one tag per match, renotify set on both (final buzz on the phone is not testable here)');

  console.log('\nALL PUSH TESTS PASSED');
})().catch((e) => { console.error('FAILED:', e && e.message); process.exit(1); });
