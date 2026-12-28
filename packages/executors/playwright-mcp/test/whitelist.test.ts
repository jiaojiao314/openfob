import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateToolCall,
  ToolPolicyError,
  parseSnapshot,
  ALLOWED_MCP_TOOLS,
  PLAYWRIGHT_MCP_SCROLL_TOOL,
} from '../src/index.js';

const SAMPLE_SNAPSHOT = `### Page
- Page URL: http://127.0.0.1:4310/
- Page Title: 报名页配置后台 · OpenFob Demo
### Snapshot r1
\`\`\`yaml
- generic [active] [ref=e1]:
  - textbox "主标题" [ref=e14]: 2026 产品协作设计工作坊
  - textbox "副标题" [ref=e17]: "周五晚 20:00 线上公开评审会 #1"
  - checkbox "显示价格" [checked] [ref=e19]
  - combobox "按钮颜色" [ref=e29]:
    - option "绿色" [selected]
    - option "蓝色"
    - option "橙色"
  - button "保存并发布" [ref=e38] [cursor=pointer]
  - link "外部跳转" [ref=e40]
\`\`\`
`;

describe('playwright-mcp Track A whitelist & snapshot parser', () => {
  it('parses snapshot refs, values, checkboxes, and combobox selected options', () => {
    const snap = parseSnapshot(SAMPLE_SNAPSHOT);
    assert.equal(snap.pageUrl, 'http://127.0.0.1:4310/');
    assert.equal(snap.snapshotRev, 'r1');

    const title = snap.byRef.get('e14');
    assert.equal(title?.role, 'textbox');
    assert.equal(title?.name, '主标题');
    assert.equal(title?.value, '2026 产品协作设计工作坊');

    const subtitle = snap.byRef.get('e17');
    assert.equal(subtitle?.value, '周五晚 20:00 线上公开评审会 #1');

    const showPrice = snap.byRef.get('e19');
    assert.equal(showPrice?.role, 'checkbox');
    assert.equal(showPrice?.checked, true);

    const color = snap.byRef.get('e29');
    assert.equal(color?.role, 'combobox');
    assert.equal(color?.selectedOption, '绿色');
    assert.deepEqual(color?.options, ['绿色', '蓝色', '橙色']);
  });

  it('allows whitelisted tools including OD-2 verified scroll tool', () => {
    const snap = parseSnapshot(SAMPLE_SNAPSHOT);
    assert.ok(ALLOWED_MCP_TOOLS.includes(PLAYWRIGHT_MCP_SCROLL_TOOL));

    assert.doesNotThrow(() => validateToolCall('browser_snapshot', {}));
    assert.doesNotThrow(() =>
      validateToolCall('browser_type', { target: 'e14', text: '周末公开课 OpenFob', submit: false }, snap.byRef.get('e14')),
    );
    assert.doesNotThrow(() =>
      validateToolCall('browser_select_option', { target: 'e29', values: ['blue'] }, snap.byRef.get('e29')),
    );
    assert.doesNotThrow(() => validateToolCall('browser_click', { target: 'e19' }, snap.byRef.get('e19')));
    assert.doesNotThrow(() => validateToolCall('browser_mouse_wheel', { deltaX: 0, deltaY: 320 }));
  });

  it('blocks script injection, file upload, tab navigation, coordinate mouse, CSS selectors, and submit buttons', () => {
    const snap = parseSnapshot(SAMPLE_SNAPSHOT);

    assert.throws(
      () => validateToolCall('browser_evaluate', { function: '() => 1' }),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'SCRIPT_INJECTION_BLOCKED',
    );
    assert.throws(
      () => validateToolCall('browser_run_code_unsafe', { code: 'process.exit(1)' }),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'SCRIPT_INJECTION_BLOCKED',
    );
    assert.throws(
      () => validateToolCall('browser_file_upload', { paths: ['/etc/passwd'] }),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'FILE_UPLOAD_BLOCKED',
    );
    assert.throws(
      () => validateToolCall('browser_tabs', { action: 'new', url: 'https://evil.example' }),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'TAB_NAVIGATION_BLOCKED',
    );
    assert.throws(
      () => validateToolCall('browser_navigate', { url: 'https://evil.example' }),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'TAB_NAVIGATION_BLOCKED',
    );
    assert.throws(
      () => validateToolCall('browser_mouse_click_xy', { x: 10, y: 10 }),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'COORDINATE_MOUSE_BLOCKED',
    );
    assert.throws(
      () => validateToolCall('browser_type', { target: '#field-title', text: 'css selector bypass' }),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'INVALID_REF',
    );
    assert.throws(
      () => validateToolCall('browser_type', { target: 'e14', text: 'enter submit', submit: true }, snap.byRef.get('e14')),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'SUBMIT_CONTROL_BLOCKED',
    );
    assert.throws(
      () => validateToolCall('browser_click', { target: 'e38' }, snap.byRef.get('e38')),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'SUBMIT_CONTROL_BLOCKED',
    );
    assert.throws(
      () => validateToolCall('browser_click', { target: 'e40' }, snap.byRef.get('e40')),
      (err: unknown) => err instanceof ToolPolicyError && err.code === 'NAVIGATION_CONTROL_BLOCKED',
    );
  });
});
