import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PlaywrightMcpAdapter } from '../src/adapter.js';
import { McpAbortedError } from '../src/client.js';
import { parseSnapshot, type ParsedSnapshot } from '../src/snapshot.js';

const raw = (value: string) => `### Page\n- Page URL: http://127.0.0.1:4310/\n### Snapshot r1\n\`\`\`yaml\n- textbox "Title" [ref=e1]: ${JSON.stringify(value)}\n\`\`\`\n`;
const result = (text = '') => ({ content: [{ type: 'text', text }] });

function harness(initial: string) {
  const adapter = new PlaywrightMcpAdapter({ cdpEndpoint: 'http://offline.invalid' });
  let current = initial;
  let reads = 0;
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const initialSnapshot = parseSnapshot(raw(initial));
  (adapter as any).latestSnapshot = initialSnapshot;
  (adapter as any).latestFrameId = 1;
  (adapter as any).observe = async (): Promise<{ frameId: number; snapshot: ParsedSnapshot }> => {
    reads += 1;
    const snapshot = parseSnapshot(raw(current));
    (adapter as any).latestSnapshot = snapshot;
    (adapter as any).latestFrameId += 1;
    return { frameId: (adapter as any).latestFrameId, snapshot };
  };
  (adapter as any).calls = calls;
  return { adapter, calls, get current() { return current; }, set current(v: string) { current = v; }, get reads() { return reads; } };
}

const action = { intent: 'set_text' as const, targetRef: 'e1', value: 'new', slowly: true };

describe('slow set_text partial-write recovery', () => {
  it('clears, types, and verifies a normal replacement', async () => {
    const h = harness('old');
    (h.adapter as any).callGuardedTool = async (name: string, args: any) => {
      h.calls.push({ name, args });
      h.current = args.text;
      return result();
    };
    const out = await h.adapter.actOne(action);
    assert.equal(out.status, 'succeeded');
    assert.equal(out.readbackVerified, true);
    assert.equal((out.after as any).value, 'new');
    assert.deepEqual(h.calls.map((c) => c.args.text), ['', 'new']);
  });

  it('reads back and restores after a mutating pre-clear rejection', async () => {
    const h = harness('old');
    let n = 0;
    (h.adapter as any).callGuardedTool = async (name: string, args: any) => {
      h.calls.push({ name, args });
      n += 1;
      if (n === 1) { h.current = ''; return { ...result('clear rejected'), isError: true }; }
      h.current = args.text;
      return result();
    };
    const out = await h.adapter.actOne(action);
    assert.equal(out.status, 'failed');
    assert.equal(out.recovery, 'restored-verified');
    assert.equal((out.after as any).value, 'old');
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].args.text, 'old');
  });

  it('restores after slow typing rejects following a successful clear', async () => {
    const h = harness('old');
    let n = 0;
    (h.adapter as any).callGuardedTool = async (name: string, args: any) => {
      h.calls.push({ name, args });
      n += 1;
      if (n === 1) { h.current = ''; return result(); }
      if (n === 2) { h.current = 'par'; return { ...result('type rejected'), isError: true }; }
      h.current = args.text;
      return result();
    };
    const out = await h.adapter.actOne(action);
    assert.equal(out.status, 'failed');
    assert.equal(out.recovery, 'restored-verified');
    assert.equal((out.after as any).value, 'old');
    assert.deepEqual(h.calls.map((c) => c.args.text), ['', 'new', 'old']);
  });

  it('propagates an E-Stop from slow typing without readback or restoration', async () => {
    const h = harness('old');
    let n = 0;
    (h.adapter as any).callGuardedTool = async (name: string, args: any) => {
      h.calls.push({ name, args });
      n += 1;
      if (n === 1) { h.current = ''; return result(); }
      throw new McpAbortedError('stop.ack');
    };
    await assert.rejects(() => h.adapter.actOne(action), McpAbortedError);
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls.map((c) => c.name), ['browser_type', 'browser_type']);
    assert.equal(h.reads, 0);
  });

  it('reports an unrecovered partial write when restoration fails', async () => {
    const h = harness('old');
    let n = 0;
    (h.adapter as any).callGuardedTool = async (name: string, args: any) => {
      h.calls.push({ name, args });
      n += 1;
      if (n === 1) { h.current = ''; return result(); }
      if (n === 2) { h.current = 'par'; return { ...result('type rejected'), isError: true }; }
      return { ...result('restore rejected'), isError: true };
    };
    const out = await h.adapter.actOne(action);
    assert.equal(out.status, 'failed');
    assert.equal(out.recovery, 'unrecovered');
    assert.match(out.reason ?? '', /restoration failed/);
    assert.equal((out.after as any).value, 'par');
  });
});
