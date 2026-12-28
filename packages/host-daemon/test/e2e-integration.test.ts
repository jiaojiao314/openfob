import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDemoServer } from '@openfob/demo-app';
import { findNodeByRoleAndName, ToolPolicyError } from '@openfob/executor-playwright-mcp';
import { HostDaemon } from '../src/index.js';

describe('host-daemon + playwright-mcp + demo-app E2E integration', () => {
  it('enforces idempotency, serial gate, domain allowlist, whitelist, scroll, and out-of-band e-stop without killing browser', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-e2e-'));
    const dbPath = path.join(tmpDir, 'daemon.sqlite');
    const demo = await startDemoServer({ port: 0 });
    const daemon = new HostDaemon({
      dbPath,
      roomSessionId: 'e2e-session-1',
      initialEpoch: 1,
      workspaceUrl: demo.url,
      allowedDomains: ['127.0.0.1', 'localhost'],
      headless: true,
    });

    try {
      await daemon.start();
      const chromePidBefore = daemon.browserHost.pid;
      assert.ok(chromePidBefore !== null);

      // 1. Observe initial snapshot
      const obs1 = await daemon.observe();
      const titleNode = findNodeByRoleAndName(obs1.snapshot, 'textbox', '主标题');
      const publishBtn = findNodeByRoleAndName(obs1.snapshot, 'button', '保存并发布');
      assert.ok(titleNode, 'Should find 主标题 textbox');
      assert.ok(publishBtn, 'Should find 保存并发布 button');

      // 2. Execute mixed CN/EN edit + DOM readback
      const res1 = await daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-1',
        stepId: 'step-edit-1',
        epoch: 1,
        track: 'browser',
        frameId: obs1.frameId,
        payload: {
          intent: 'set_text',
          targetRef: titleNode.ref,
          expectedOld: titleNode.value ?? '',
          value: '周末公开课 OpenFob v0.4',
        },
      });
      assert.equal(res1.status, 'succeeded');
      assert.equal(res1.readbackVerified, true);
      assert.equal(res1.after?.value, '周末公开课 OpenFob v0.4');

      // 3. Idempotency: replaying same stepId returns cached result without re-executing
      const replay = await daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-1',
        stepId: 'step-edit-1',
        epoch: 1,
        track: 'browser',
        payload: {
          intent: 'set_text',
          targetRef: titleNode.ref,
          value: 'SHOULD_NOT_EXECUTE',
        },
      });
      assert.equal(replay.deduplicated, true);
      assert.equal(replay.after?.value, '周末公开课 OpenFob v0.4');

      // 4. Domain allowlist rejection
      const domainRejected = await daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-1',
        stepId: 'step-bad-domain',
        epoch: 1,
        track: 'browser',
        workspaceUrl: 'https://evil.example.com/phish',
        payload: { intent: 'scroll', deltaY: 100 },
      });
      assert.equal(domainRejected.status, 'failed');
      assert.match(domainRejected.reason ?? '', /DOMAIN_NOT_ALLOWED/);

      // 5. Blocked L2 submit button click & blocked script injection
      const l2Blocked = await daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-1',
        stepId: 'step-l2-publish',
        epoch: 1,
        track: 'browser',
        payload: {
          intent: 'click',
          targetRef: publishBtn.ref,
        },
      });
      assert.equal(l2Blocked.status, 'failed');
      assert.match(l2Blocked.reason ?? '', /SUBMIT_CONTROL_BLOCKED/);

      await assert.rejects(
        () => daemon.executorAdapter.callGuardedTool('browser_evaluate', { function: '() => document.title' }),
        (err: unknown) => err instanceof ToolPolicyError && err.code === 'SCRIPT_INJECTION_BLOCKED',
      );

      // 6. Scriptless scroll tool (OD-2: browser_mouse_wheel)
      const scrollRes = await daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-1',
        stepId: 'step-scroll-1',
        epoch: 1,
        track: 'browser',
        payload: { intent: 'scroll', deltaX: 0, deltaY: 280 },
      });
      assert.equal(scrollRes.status, 'succeeded');

      // 7. Out-of-band emergency stop: kills MCP subprocess, keeps browser alive & form state intact
      const ack = daemon.emergencyStop({
        roomSessionId: 'e2e-session-1',
        stopId: 'stop-1',
        epoch: 2,
        by: 'guest-b',
      });
      assert.equal(ack.state, 'paused');
      assert.equal(ack.epoch, 2);
      assert.equal(ack.browserAlive, true);
      assert.equal(daemon.browserHost.pid, chromePidBefore, 'Persistent Chrome PID must not change on e-stop');
      assert.equal(await daemon.browserHost.verifyAliveViaCdp(), true);

      // Old epoch request immediately rejected
      const staleAfterStop = await daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-1',
        stepId: 'step-after-stop',
        epoch: 1,
        track: 'browser',
        payload: { intent: 'scroll', deltaY: 100 },
      });
      assert.equal(staleAfterStop.status, 'failed');
      assert.match(staleAfterStop.reason ?? '', /DAEMON_PAUSED/);

      // 8. Owner resume re-attaches playwright-mcp to same live browser and preserves edited title
      const resumed = await daemon.ownerResume('e2e-session-1', 'owner-1');
      assert.equal(resumed.session.epoch, 3);
      assert.equal(resumed.session.state, 'active');
      const titleAfterResume = findNodeByRoleAndName(resumed.observation.snapshot, 'textbox', '主标题');
      assert.equal(titleAfterResume?.value, '周末公开课 OpenFob v0.4');

      // 9. Single-step serial gate: concurrent step while one is in-flight is rejected with SERIAL_GATE_BUSY
      const subtitleNode = findNodeByRoleAndName(resumed.observation.snapshot, 'textbox', '副标题');
      assert.ok(subtitleNode);
      const clearSub = await daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-serial-clear',
        stepId: 'step-serial-clear',
        epoch: 3,
        track: 'browser',
        frameId: resumed.observation.frameId,
        payload: {
          intent: 'set_text',
          targetRef: subtitleNode.ref,
          value: '',
        },
      });
      assert.equal(clearSub.status, 'succeeded');

      const obsBeforeSerial = await daemon.observe();
      const emptySubNode = findNodeByRoleAndName(obsBeforeSerial.snapshot, 'textbox', '副标题');
      assert.ok(emptySubNode);
      const p1 = daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-serial',
        stepId: 'step-serial-1',
        epoch: 3,
        track: 'browser',
        frameId: obsBeforeSerial.frameId,
        payload: {
          intent: 'set_text',
          targetRef: emptySubNode.ref,
          value: '串行闸门测试副标题_LongText_1234567890',
          slowly: true,
        },
      });
      // Give p1 a brief tick to enter in-flight state past getActivePageUrl()
      await new Promise((r) => setTimeout(r, 40));
      const p2 = await daemon.executeStep({
        roomSessionId: 'e2e-session-1',
        runId: 'run-serial',
        stepId: 'step-serial-2',
        epoch: 3,
        track: 'browser',
        payload: { intent: 'scroll', deltaY: 80 },
      });
      const r1Serial = await p1;
      assert.equal(r1Serial.status, 'succeeded', `Expected r1Serial succeeded, got: ${r1Serial.reason}`);
      assert.equal(p2.status, 'failed');
      assert.match(p2.reason ?? '', /SERIAL_GATE_BUSY/);
    } finally {
      await daemon.shutdown();
      await demo.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
