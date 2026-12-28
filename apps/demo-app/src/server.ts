import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DemoSnapshotStore, type RegistrationConfig, type DemoAppState } from './store.js';
import { renderDemoPage } from './ui.js';

export interface DemoServerHandle {
  url: string;
  port: number;
  store: DemoSnapshotStore;
  close(): Promise<void>;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

export async function startDemoServer(options?: {
  host?: string;
  port?: number;
  initialConfig?: RegistrationConfig;
}): Promise<DemoServerHandle> {
  const host = options?.host ?? '127.0.0.1';
  const port = options?.port ?? 0;
  const store = new DemoSnapshotStore(options?.initialConfig);
  const sseClients = new Set<http.ServerResponse>();

  const broadcastState = (state: DemoAppState, showUndo: boolean): void => {
    const payload = `event: state\ndata: ${JSON.stringify({ state, showUndo })}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = urlObj.pathname;
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/') {
        const html = renderDemoPage(store.getState());
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, store.getState());
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`event: state\ndata: ${JSON.stringify({ state: store.getState(), showUndo: false })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'PATCH' && pathname === '/api/config') {
        const body = (await readJsonBody(req)) as Partial<RegistrationConfig>;
        const result = store.applyPatch(body);
        if (result.changed) {
          broadcastState(result.state, true);
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/rollback') {
        const body = await readJsonBody(req);
        const step = Number(body.step);
        const state = store.rollbackToStep(step);
        broadcastState(state, false);
        sendJson(res, 200, { state });
        return;
      }

      if (method === 'POST' && pathname === '/api/undo') {
        const state = store.undo();
        broadcastState(state, false);
        sendJson(res, 200, { state });
        return;
      }

      if (method === 'POST' && pathname === '/api/reset') {
        const state = store.reset();
        broadcastState(state, false);
        sendJson(res, 200, { state });
        return;
      }

      if (method === 'POST' && pathname === '/api/simulate-dom-replace') {
        const state = store.bumpDomGeneration();
        broadcastState(state, false);
        sendJson(res, 200, { state });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;

  return {
    url: `http://${host}:${boundPort}`,
    port: boundPort,
    store,
    async close(): Promise<void> {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {}
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
