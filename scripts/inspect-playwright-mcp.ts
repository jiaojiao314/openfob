import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_MCP_TOOLS,
  PLAYWRIGHT_MCP_PINNED_VERSION,
  PLAYWRIGHT_MCP_UPSTREAM_COMMIT,
  PLAYWRIGHT_MCP_SCROLL_TOOL,
  resolvePlaywrightMcpCli,
} from '@openfob/executor-playwright-mcp';

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
}

async function probeTools(extraArgs: string[]): Promise<McpTool[]> {
  const cli = resolvePlaywrightMcpCli();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, '--no-webmcp', ...extraArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Timed out probing playwright-mcp tools'));
    }, 10000);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number; result?: { tools?: McpTool[] } };
        if (msg.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
        } else if (msg.id === 2) {
          clearTimeout(timer);
          child.kill('SIGTERM');
          resolve(msg.result?.tools ?? []);
        }
      }
    });
    child.on('error', reject);
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'openfob-od2-inspector', version: '0.1.0' },
        },
      }) + '\n',
    );
  });
}

const cliPath = resolvePlaywrightMcpCli();
const pkgPath = path.join(path.dirname(cliPath), 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
  name: string;
  version: string;
  license: string;
  dependencies?: Record<string, string>;
};
const licensePath = path.join(path.dirname(pkgPath), 'LICENSE');
const hasLicense = fs.existsSync(licensePath);

const defaultTools = await probeTools([]);
const visionTools = await probeTools(['--caps', 'vision']);
const defaultSet = new Set(defaultTools.map((t) => t.name));
const visionAdded = visionTools.filter((t) => !defaultSet.has(t.name));

const report = {
  package: pkg.name,
  installedVersion: pkg.version,
  pinnedVersion: PLAYWRIGHT_MCP_PINNED_VERSION,
  upstreamCommit: PLAYWRIGHT_MCP_UPSTREAM_COMMIT,
  license: pkg.license,
  hasLicenseFile: hasLicense,
  dependencies: pkg.dependencies,
  defaultToolCount: defaultTools.length,
  defaultTools: defaultTools.map((t) => ({
    name: t.name,
    props: Object.keys(t.inputSchema?.properties ?? {}),
    whitelisted: (ALLOWED_MCP_TOOLS as readonly string[]).includes(t.name),
  })),
  visionAddedCount: visionAdded.length,
  visionAddedTools: visionAdded.map((t) => ({
    name: t.name,
    props: Object.keys(t.inputSchema?.properties ?? {}),
    whitelisted: (ALLOWED_MCP_TOOLS as readonly string[]).includes(t.name),
  })),
  verifiedScrollTool: PLAYWRIGHT_MCP_SCROLL_TOOL,
  whitelistedTools: [...ALLOWED_MCP_TOOLS],
};

console.log(JSON.stringify(report, null, 2));
