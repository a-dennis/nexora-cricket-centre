# Cricket Centre

Ball-by-ball scoring for a friendly tournament, with a shareable live scoreboard.
Developed by Anthony Dennis.

- A scorer link enters every ball. A separate view-only link can be shared with anyone.
- 1 to 10 overs per match. Wide and no-ball penalties and a bowler over limit are set per match.
- Data is an append-only ball log. Undo removes the last entry. Scorecards are replayed from the log.
- Storage: Postgres when `DATABASE_URL` is set, otherwise a temporary file.

Run: `npm install && npm start`. Test: `npm test`.

## Match alerts (added 2026-12-17)

Phones can opt in to free web push notifications: match start, innings break, result,
batter fifties and hundreds. Wickets go only to someone who taps "Follow closely" on that
match. Nothing is sent between 10pm and 8am, nothing for practice matches or unlisted
tournaments, and the organiser console has an on/off switch per tournament.

- `sw.js` is a push-only service worker. It has no fetch handler and caches nothing, so it
  cannot serve an old page.
- Sending happens after the scorer's save has already been answered, in the background.
  Scoring never waits for a notification.
- Subscriptions and the VAPID key pair live in the existing settings store; no paid push
  service and no extra account are involved. Test: `node test_push.js`.
