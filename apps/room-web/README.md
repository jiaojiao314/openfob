# Room Web Console

Dependency-free Node 22 prototype for a 2–4 person collaborative control room. Run demo mode with `node --experimental-strip-types apps/room-web/src/server.ts --port 14100`, then open `http://localhost:14100`. Live proxy mode is `node --experimental-strip-types apps/room-web/src/server.ts --control-core-url http://127.0.0.1:14000` and forwards `/api/proxy/*` to control-core.

The in-memory simulator models Owner, Host-P, Speaker A/B and an unadmitted Guest-U. It exposes pairing, admission and epoch bumps, host transfer and proposal invalidation, grant-to-speak, emergency stop with stop/observe barriers, resume, proposals and audit state. The UI includes directed pending-commit countdown, discuss proposal cards, stage/audio indicators, task states and privacy messaging.

Verified locally with Node 22 and `node --experimental-strip-types --test apps/room-web/test/server.test.js` (5 tests). LiveKit media and a real control-core WebSocket are represented by the stage slot and proxy contract only.
