import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostStateStore, isUrlAllowedByDomainWhitelist } from '../src/index.js';

describe('host-daemon persisted (roomSessionId, epoch), WAL crash recovery, and domain allowlist', () => {
  it('persists monotonic (roomSessionId, epoch) across store restarts without resetting to zero', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-daemon-test-'));
    const dbPath = path.join(tmpDir, 'host-daemon.sqlite');

    try {
      const store1 = new HostStateStore(dbPath);
      const s1 = store1.ensureSession('room-sess-1', 1);
      assert.equal(s1.epoch, 1);

      store1.setSessionEpoch('room-sess-1', 5, 'active');
      assert.throws(() => store1.setSessionEpoch('room-sess-1', 4, 'active'), /MONOTONIC_EPOCH_VIOLATION/);

      // Simulate an in-flight step that crashes before completion
      store1.beginStep('step-crash-1', 'room-sess-1', 'run-1', 5);
      store1.close();

      // Reopen store after simulated daemon restart
      const store2 = new HostStateStore(dbPath);
      const resumed = store2.ensureSession('room-sess-1', 1);
      assert.equal(resumed.epoch, 5, 'Epoch must not reset to 1 on restart');

      const crashedStep = store2.getStep('step-crash-1');
      assert.equal(crashedStep?.status, 'unknown');
      assert.equal(crashedStep?.result?.status, 'unknown');
      assert.equal(crashedStep?.result?.reason, 'DAEMON_CRASHED_BEFORE_COMPLETION');

      // New roomSessionId starts independently
      const newSess = store2.ensureSession('room-sess-2', 1);
      assert.equal(newSess.epoch, 1);
      store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces strict domain allowlist and blocks non-http(s) protocols', () => {
    const allow = ['127.0.0.1', 'localhost', '*.openfob.local'];
    assert.equal(isUrlAllowedByDomainWhitelist('http://127.0.0.1:4310/', allow), true);
    assert.equal(isUrlAllowedByDomainWhitelist('https://app.openfob.local/admin', allow), true);
    assert.equal(isUrlAllowedByDomainWhitelist('https://evil.example.com/', allow), false);
    assert.equal(isUrlAllowedByDomainWhitelist('file:///etc/passwd', allow), false);
    assert.equal(isUrlAllowedByDomainWhitelist('javascript:alert(1)', allow), false);
    assert.equal(isUrlAllowedByDomainWhitelist('openfob.local', allow), false);
  });
});
