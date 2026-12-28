import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startDemoServer, INITIAL_CONFIG, type DemoAppState } from '../src/index.js';

describe('demo-app snapshot store & HTTP API', () => {
  it('records snapshots per step, rolls back to step n, and resets to initial state', async () => {
    const server = await startDemoServer({ port: 0 });
    try {
      const s0 = (await (await fetch(`${server.url}/api/state`)).json()) as DemoAppState;
      assert.equal(s0.currentStep, 0);
      assert.deepEqual(s0.config, INITIAL_CONFIG);

      // Step 1: update title
      const r1 = (await (
        await fetch(`${server.url}/api/config`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: '周末公开课 Workshop 2026' }),
        })
      ).json()) as { changed: boolean; state: DemoAppState };
      assert.equal(r1.changed, true);
      assert.equal(r1.state.currentStep, 1);
      assert.equal(r1.state.config.title, '周末公开课 Workshop 2026');

      // Step 2: update buttonColor & Step 3: toggle showPrice
      await fetch(`${server.url}/api/config`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ buttonColor: 'blue' }),
      });
      const r3 = (await (
        await fetch(`${server.url}/api/config`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ showPrice: false }),
        })
      ).json()) as { changed: boolean; state: DemoAppState };
      assert.equal(r3.state.currentStep, 3);
      assert.equal(r3.state.snapshots.length, 4);

      // Rollback to step 1
      const rb = (await (
        await fetch(`${server.url}/api/rollback`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ step: 1 }),
        })
      ).json()) as { state: DemoAppState };
      assert.equal(rb.state.currentStep, 1);
      assert.equal(rb.state.config.title, '周末公开课 Workshop 2026');
      assert.equal(rb.state.config.buttonColor, 'green');
      assert.equal(rb.state.config.showPrice, true);

      // Reset to initial
      const rs = (await (await fetch(`${server.url}/api/reset`, { method: 'POST' })).json()) as {
        state: DemoAppState;
      };
      assert.equal(rs.state.currentStep, 0);
      assert.deepEqual(rs.state.config, INITIAL_CONFIG);
    } finally {
      await server.close();
    }
  });
});
