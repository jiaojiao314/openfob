import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface PersistentBrowserOptions {
  initialUrl: string;
  headless?: boolean;
  executablePath?: string;
  startupTimeoutMs?: number;
}

const DEFAULT_CHROME_CANDIDATES = [
  process.env.OPENFOB_CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((p): p is string => Boolean(p));

export function resolveChromeExecutable(explicitPath?: string): string {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Specified browser binary not found: ${explicitPath}`);
    }
    return explicitPath;
  }
  for (const candidate of DEFAULT_CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `No Chromium/Chrome executable found. Set OPENFOB_CHROME_BIN or install Google Chrome. Checked: ${DEFAULT_CHROME_CANDIDATES.join(', ')}`,
  );
}

async function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate loopback port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function sendCdpCommand(wsUrl: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error(`CDP command ${method} timed out`));
    }, 3000);
    timer.unref?.();

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
        if (msg.id === 1) {
          clearTimeout(timer);
          ws.close();
          if (msg.error) {
            reject(new Error(`CDP ${method} error: ${msg.error.message ?? JSON.stringify(msg.error)}`));
          } else {
            resolve(msg.result);
          }
        }
      } catch {}
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`CDP WebSocket error: ${String(err)}`));
    });
  });
}

/**
 * Manages an independent, persistent isolated Chromium instance with a temporary user-data-dir
 * and loopback --remote-debugging-port.
 *
 * Crucially, playwright-mcp attaches to this browser via --cdp-endpoint. When Host Daemon
 * triggers an out-of-band emergency stop and SIGKILLs playwright-mcp, this browser window
 * stays alive and retains all live page/form state.
 */
export class PersistentBrowserHost {
  private readonly options: PersistentBrowserOptions;
  private child: ChildProcess | null = null;
  private userDataDir: string | null = null;
  private cdpPort = 0;
  private browserWsUrl: string | null = null;

  constructor(options: PersistentBrowserOptions) {
    this.options = options;
  }

  get cdpEndpoint(): string {
    if (!this.cdpPort) throw new Error('Browser host has not been started.');
    return `http://127.0.0.1:${this.cdpPort}`;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get profileDir(): string | null {
    return this.userDataDir;
  }

  isAlive(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null;
  }

  async start(): Promise<void> {
    if (this.isAlive()) return;

    const executable = resolveChromeExecutable(this.options.executablePath);
    this.cdpPort = await allocateFreeLoopbackPort();
    this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfob-browser-profile-'));

    // Pre-seed Chromium profile preferences: disable downloads & external protocol handlers
    const defaultDir = path.join(this.userDataDir, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(
      path.join(defaultDir, 'Preferences'),
      JSON.stringify(
        {
          download: {
            prompt_for_download: false,
            restrictions: 3, // Block all downloads
          },
          profile: {
            default_content_setting_values: {
              automatic_downloads: 2,
              clipboard: 2,
              notifications: 2,
            },
          },
          protocol_handler: {
            excluded_schemes: {
              mailto: true,
              tel: true,
              file: true,
              ssh: true,
              javascript: true,
              itms: true,
              facetime: true,
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const args = [
      `--remote-debugging-port=${this.cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${this.userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--deny-permission-prompts',
      '--window-size=1280,860',
    ];

    if (this.options.headless ?? true) {
      args.push('--headless=new');
    }

    args.push(this.options.initialUrl);

    this.child = spawn(executable, args, {
      stdio: 'ignore',
      detached: false,
    });

    const deadline = Date.now() + (this.options.startupTimeoutMs ?? 12000);
    let versionInfo: { webSocketDebuggerUrl?: string } | null = null;

    while (Date.now() < deadline) {
      if (!this.isAlive()) {
        throw new Error(`Browser exited prematurely during startup (code=${this.child?.exitCode})`);
      }
      try {
        const res = await fetch(`${this.cdpEndpoint}/json/version`);
        if (res.ok) {
          versionInfo = (await res.json()) as { webSocketDebuggerUrl?: string };
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }

    if (!versionInfo) {
      await this.close();
      throw new Error(`Browser CDP endpoint ${this.cdpEndpoint} did not become ready in time`);
    }

    this.browserWsUrl = versionInfo.webSocketDebuggerUrl ?? null;

    // Enforce download denial at Chromium browser level via CDP
    if (this.browserWsUrl) {
      try {
        await sendCdpCommand(this.browserWsUrl, 'Browser.setDownloadBehavior', {
          behavior: 'deny',
        });
      } catch {
        // Fallback already enforced via Preferences download.restrictions=3
      }
    }

    // Wait briefly until the initial page target appears in /json/list
    const pageDeadline = Date.now() + 5000;
    while (Date.now() < pageDeadline) {
      const url = await this.getActivePageUrl();
      if (url && !url.startsWith('about:blank')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  async verifyAliveViaCdp(): Promise<boolean> {
    if (!this.isAlive()) return false;
    try {
      const res = await fetch(`${this.cdpEndpoint}/json/version`);
      return res.ok;
    } catch {
      return false;
    }
  }

  async getActivePageUrl(): Promise<string | null> {
    if (!this.isAlive()) return null;
    try {
      const res = await fetch(`${this.cdpEndpoint}/json/list`);
      if (!res.ok) return null;
      const targets = (await res.json()) as Array<{ type: string; url: string }>;
      const page = targets.find((t) => t.type === 'page');
      return page?.url ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Host-side local CDP screenshot capture for human-verifiable demo artifacts.
   * Never exposed to the LLM or Track A MCP whitelist.
   */
  async capturePageScreenshot(): Promise<Buffer> {
    if (!this.isAlive()) {
      throw new Error('Cannot capture screenshot: browser host is not alive.');
    }
    const res = await fetch(`${this.cdpEndpoint}/json/list`);
    if (!res.ok) {
      throw new Error(`Failed to query CDP targets: HTTP ${res.status}`);
    }
    const targets = (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page?.webSocketDebuggerUrl) {
      throw new Error('No active page target available for CDP screenshot.');
    }
    const result = (await sendCdpCommand(page.webSocketDebuggerUrl, 'Page.captureScreenshot', {
      format: 'png',
    })) as { data?: string };
    if (!result?.data) {
      throw new Error('CDP Page.captureScreenshot returned empty image data.');
    }
    return Buffer.from(result.data, 'base64');
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.browserWsUrl = null;

    if (child && !child.killed && child.exitCode === null) {
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      try {
        child.kill('SIGTERM');
      } catch {}
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, 2000));
      await Promise.race([exited, timeout]);
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    }

    if (this.userDataDir) {
      const dir = this.userDataDir;
      this.userDataDir = null;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
}
