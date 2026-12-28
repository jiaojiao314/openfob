import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
}

export interface PlaywrightMcpClientOptions {
  cdpEndpoint: string;
  actionTimeoutMs?: number;
  settleTimeoutMs?: number;
  callTimeoutMs?: number;
  caps?: string[];
  cliPath?: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpAbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpAbortedError';
  }
}

export function resolvePlaywrightMcpCli(): string {
  const req = createRequire(import.meta.url);
  const pkgPath = req.resolve('@playwright/mcp/package.json');
  return path.join(path.dirname(pkgPath), 'cli.js');
}

export class PlaywrightMcpClient {
  private readonly options: PlaywrightMcpClientOptions;
  private readonly outputDir: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private stderrTail = '';
  private nextId = 1;
  private initialized = false;
  private pending = new Map<number, PendingRpc>();
  private startPromise: Promise<void> | null = null;

  constructor(options: PlaywrightMcpClientOptions) {
    this.options = options;
    this.outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-pwmcp-out-'));
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get isRunning(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null && this.initialized;
  }

  get inFlightCount(): number {
    return this.pending.size;
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.spawnAndInitialize().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnAndInitialize(): Promise<void> {
    this.cleanupChildOnly('Restarting MCP subprocess');

    const cliPath = this.options.cliPath ?? resolvePlaywrightMcpCli();
    const caps = this.options.caps ?? ['vision'];
    const args = [
      cliPath,
      '--no-webmcp',
      '--block-service-workers',
      '--cdp-endpoint',
      this.options.cdpEndpoint,
      '--output-dir',
      this.outputDir,
      '--timeout-action',
      String(this.options.actionTimeoutMs ?? 3000),
      '--timeout-settle',
      String(this.options.settleTimeoutMs ?? 150),
    ];
    if (caps.length > 0) {
      args.push('--caps', caps.join(','));
    }

    const child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    this.child = child;
    this.buffer = '';
    this.stderrTail = '';
    this.initialized = false;

    child.stderr.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2000);
    });

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (!entry) continue;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const errObj = msg.error as { message?: string; code?: number };
            entry.reject(new Error(`MCP RPC error (${errObj.code ?? 'unknown'}): ${errObj.message ?? JSON.stringify(errObj)}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.initialized = false;
      this.rejectAllPending(
        new McpAbortedError(`playwright-mcp exited (code=${code}, signal=${signal}). ${this.stderrTail}`.trim()),
      );
    });

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.rejectAllPending(err);
    });

    await this.sendRequest(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'openfob-host-daemon', version: '0.1.0' },
      },
      10000,
    );

    this.sendNotification('notifications/initialized', {});
    this.initialized = true;
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      throw new McpAbortedError('Cannot send MCP notification: child process is not running.');
    }
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private sendRequest<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      return Promise.reject(new McpAbortedError('MCP child process is not running.'));
    }
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.options.callTimeoutMs ?? 10000;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeout}ms`));
      }, timeout);
      timer.unref?.();

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        this.child!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async listTools(): Promise<McpToolDefinition[]> {
    await this.start();
    const result = await this.sendRequest<{ tools: McpToolDefinition[] }>('tools/list', {});
    return result.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<McpToolCallResult> {
    await this.start();
    return this.sendRequest<McpToolCallResult>(
      'tools/call',
      { name, arguments: args },
      timeoutMs,
    );
  }

  /**
   * Out-of-band emergency abort: immediately rejects all pending RPC promises
   * and SIGKILLs the playwright-mcp child process WITHOUT touching the attached Chromium window.
   */
  forceAbort(reason = 'Emergency stop triggered'): { killedPid: number | null; abortedCalls: number } {
    const killedPid = this.child?.pid ?? null;
    const abortedCalls = this.pending.size;
    this.cleanupChildOnly(reason);
    return { killedPid, abortedCalls };
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private cleanupChildOnly(reason: string): void {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.rejectAllPending(new McpAbortedError(reason));
    if (child && !child.killed && child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }

  async dispose(): Promise<void> {
    this.cleanupChildOnly('Client disposed');
    try {
      fs.rmSync(this.outputDir, { recursive: true, force: true });
    } catch {}
  }
}
