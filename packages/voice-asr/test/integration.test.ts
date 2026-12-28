import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeakerTrackRouter, TurnCommitController } from '../src/index.js';

test('turn.final is epoch-bound and estop.voice_trigger is urgent', async () => {
  const router = new SpeakerTrackRouter(); router.register({participantIdentity:'p1',memberId:'m1',roomSessionId:'rs',epoch:2});
  const events:any[]=[]; const controller = new TurnCommitController({commitWindowMs:1,onEvent:e=>events.push(e)});
  const final = router.ingest('p1',{kind:'turn.final',text:'please change e1',epochAtFinal:2}); assert.ok(final); controller.process(final!);
  await new Promise(r=>setTimeout(r,5)); assert.equal(events[0].kind,'turn.final');
  const stop = router.ingest('p1',{kind:'turn.final',text:'stop now',epochAtFinal:2}); assert.ok(stop); const urgent=controller.process(stop!); assert.equal(urgent?.kind,'estop.voice_trigger'); assert.equal(urgent?.urgent,true);
  assert.equal(router.ingest('p1',{kind:'turn.final',text:'stale',epochAtFinal:1}),null);
});
