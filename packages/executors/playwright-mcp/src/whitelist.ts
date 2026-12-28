import type { SnapshotNode } from './snapshot.js';

export const PLAYWRIGHT_MCP_PINNED_VERSION = '0.0.88';
export const PLAYWRIGHT_MCP_UPSTREAM_COMMIT = '8725bb0ab6791d126c60561ba9c78b2782fe7779';
export const PLAYWRIGHT_MCP_LICENSE = 'Apache-2.0';
export const PLAYWRIGHT_MCP_SCROLL_TOOL = 'browser_mouse_wheel';

export const ALLOWED_MCP_TOOLS = [
  'browser_snapshot',
  'browser_type',
  'browser_select_option',
  'browser_click',
  'browser_mouse_wheel',
] as const;

export type AllowedMcpTool = (typeof ALLOWED_MCP_TOOLS)[number];

const ALLOWED_TOOL_SET = new Set<string>(ALLOWED_MCP_TOOLS);

const SCRIPT_INJECTION_TOOLS = new Set(['browser_evaluate', 'browser_run_code_unsafe']);
const FILE_UPLOAD_TOOLS = new Set(['browser_file_upload', 'browser_drop']);
const TAB_NAV_TOOLS = new Set(['browser_tabs', 'browser_navigate', 'browser_navigate_back', 'browser_close']);
const COORDINATE_MOUSE_TOOLS = new Set([
  'browser_mouse_move_xy',
  'browser_mouse_click_xy',
  'browser_mouse_drag_xy',
  'browser_mouse_down',
  'browser_mouse_up',
]);

const TRANSIENT_REF_RE = /^e\d+$/;

const BLOCKED_CLICK_ROLES = new Set(['link', 'menuitem']);
const ALLOWED_CLICK_ROLES = new Set(['checkbox', 'radio', 'switch', 'tab', 'button', 'option']);

const BLOCKED_SUBMIT_LABEL_RE =
  /(保存|发布|提交|删除|清空|移除|支付|付款|下单|发送|上传|下载|退出|注销|submit|publish|save|delete|remove|destroy|reset|pay|checkout|send|upload|download|logout|sign\s*out)/i;

const FORBIDDEN_CLICK_MODIFIERS = new Set(['Meta', 'Control', 'ControlOrMeta', 'Shift']);

export interface PolicyViolation {
  code:
    | 'TOOL_NOT_WHITELISTED'
    | 'SCRIPT_INJECTION_BLOCKED'
    | 'FILE_UPLOAD_BLOCKED'
    | 'TAB_NAVIGATION_BLOCKED'
    | 'COORDINATE_MOUSE_BLOCKED'
    | 'INVALID_ARGS'
    | 'INVALID_REF'
    | 'SUBMIT_CONTROL_BLOCKED'
    | 'NAVIGATION_CONTROL_BLOCKED'
    | 'UNSAFE_MODIFIER_BLOCKED';
  message: string;
}

export class ToolPolicyError extends Error {
  readonly code: PolicyViolation['code'];

  constructor(violation: PolicyViolation) {
    super(`[${violation.code}] ${violation.message}`);
    this.name = 'ToolPolicyError';
    this.code = violation.code;
  }
}

export function isAllowedMcpTool(toolName: string): toolName is AllowedMcpTool {
  return ALLOWED_TOOL_SET.has(toolName);
}

export function validateToolCall(
  toolName: string,
  args: Record<string, unknown>,
  targetNode?: SnapshotNode,
): void {
  if (SCRIPT_INJECTION_TOOLS.has(toolName)) {
    throw new ToolPolicyError({
      code: 'SCRIPT_INJECTION_BLOCKED',
      message: `Script injection tool "${toolName}" is strictly prohibited in Track A.`,
    });
  }
  if (FILE_UPLOAD_TOOLS.has(toolName)) {
    throw new ToolPolicyError({
      code: 'FILE_UPLOAD_BLOCKED',
      message: `File upload/drop tool "${toolName}" is strictly prohibited in Track A.`,
    });
  }
  if (TAB_NAV_TOOLS.has(toolName)) {
    throw new ToolPolicyError({
      code: 'TAB_NAVIGATION_BLOCKED',
      message: `Tab/navigation tool "${toolName}" is strictly prohibited in Track A.`,
    });
  }
  if (COORDINATE_MOUSE_TOOLS.has(toolName)) {
    throw new ToolPolicyError({
      code: 'COORDINATE_MOUSE_BLOCKED',
      message: `Coordinate mouse tool "${toolName}" is blocked; only scriptless browser_mouse_wheel is allowed from vision caps.`,
    });
  }
  if (!isAllowedMcpTool(toolName)) {
    throw new ToolPolicyError({
      code: 'TOOL_NOT_WHITELISTED',
      message: `Tool "${toolName}" is not in the Track A whitelist (${ALLOWED_MCP_TOOLS.join(', ')}).`,
    });
  }

  switch (toolName) {
    case 'browser_snapshot': {
      if (args.filename !== undefined) {
        throw new ToolPolicyError({
          code: 'INVALID_ARGS',
          message: 'browser_snapshot must not write files to disk (filename is disallowed).',
        });
      }
      if (args.target !== undefined && (typeof args.target !== 'string' || !TRANSIENT_REF_RE.test(args.target))) {
        throw new ToolPolicyError({
          code: 'INVALID_REF',
          message: `browser_snapshot target must be a transient ref (e.g. e14), got "${String(args.target)}".`,
        });
      }
      return;
    }

    case 'browser_type': {
      if (typeof args.target !== 'string' || !TRANSIENT_REF_RE.test(args.target)) {
        throw new ToolPolicyError({
          code: 'INVALID_REF',
          message: `browser_type target must be a transient snapshot ref (e.g. e14), got "${String(args.target)}".`,
        });
      }
      if (typeof args.text !== 'string') {
        throw new ToolPolicyError({
          code: 'INVALID_ARGS',
          message: 'browser_type requires string "text".',
        });
      }
      if (args.submit === true) {
        throw new ToolPolicyError({
          code: 'SUBMIT_CONTROL_BLOCKED',
          message: 'browser_type with submit=true is prohibited (L2 submit guard).',
        });
      }
      if (targetNode) {
        const editableRoles = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox']);
        if (!editableRoles.has(targetNode.role)) {
          throw new ToolPolicyError({
            code: 'INVALID_ARGS',
            message: `browser_type target ${targetNode.ref} has non-editable role "${targetNode.role}".`,
          });
        }
      }
      return;
    }

    case 'browser_select_option': {
      if (typeof args.target !== 'string' || !TRANSIENT_REF_RE.test(args.target)) {
        throw new ToolPolicyError({
          code: 'INVALID_REF',
          message: `browser_select_option target must be a transient snapshot ref, got "${String(args.target)}".`,
        });
      }
      if (!Array.isArray(args.values) || args.values.length === 0 || !args.values.every((v) => typeof v === 'string')) {
        throw new ToolPolicyError({
          code: 'INVALID_ARGS',
          message: 'browser_select_option requires a non-empty string[] "values".',
        });
      }
      if (targetNode && targetNode.role !== 'combobox' && targetNode.role !== 'listbox') {
        throw new ToolPolicyError({
          code: 'INVALID_ARGS',
          message: `browser_select_option target ${targetNode.ref} has role "${targetNode.role}", expected combobox/listbox.`,
        });
      }
      return;
    }

    case 'browser_click': {
      if (typeof args.target !== 'string' || !TRANSIENT_REF_RE.test(args.target)) {
        throw new ToolPolicyError({
          code: 'INVALID_REF',
          message: `browser_click target must be a transient snapshot ref, got "${String(args.target)}".`,
        });
      }
      if (Array.isArray(args.modifiers)) {
        for (const mod of args.modifiers) {
          if (typeof mod === 'string' && FORBIDDEN_CLICK_MODIFIERS.has(mod)) {
            throw new ToolPolicyError({
              code: 'UNSAFE_MODIFIER_BLOCKED',
              message: `Modifier "${mod}" is blocked on browser_click to prevent new-tab/window navigation.`,
            });
          }
        }
      }
      if (!targetNode) {
        throw new ToolPolicyError({
          code: 'INVALID_REF',
          message: `browser_click requires a resolved snapshot node for "${args.target}" to enforce L2 submit/navigation guards.`,
        });
      }
      if (BLOCKED_CLICK_ROLES.has(targetNode.role)) {
        throw new ToolPolicyError({
          code: 'NAVIGATION_CONTROL_BLOCKED',
          message: `Clicking role "${targetNode.role}" ("${targetNode.name}") is prohibited.`,
        });
      }
      if (!ALLOWED_CLICK_ROLES.has(targetNode.role)) {
        throw new ToolPolicyError({
          code: 'SUBMIT_CONTROL_BLOCKED',
          message: `Clicking role "${targetNode.role}" is not allowed in Track A.`,
        });
      }
      if (targetNode.role === 'button' && BLOCKED_SUBMIT_LABEL_RE.test(targetNode.name)) {
        throw new ToolPolicyError({
          code: 'SUBMIT_CONTROL_BLOCKED',
          message: `Button "${targetNode.name}" (${targetNode.ref}) matches L2 submit/destructive guard and is blocked.`,
        });
      }
      return;
    }

    case 'browser_mouse_wheel': {
      const dx = args.deltaX;
      const dy = args.deltaY;
      if (typeof dx !== 'number' || !Number.isFinite(dx) || typeof dy !== 'number' || !Number.isFinite(dy)) {
        throw new ToolPolicyError({
          code: 'INVALID_ARGS',
          message: 'browser_mouse_wheel requires finite numeric deltaX and deltaY.',
        });
      }
      if (Math.abs(dx) > 5000 || Math.abs(dy) > 5000) {
        throw new ToolPolicyError({
          code: 'INVALID_ARGS',
          message: 'browser_mouse_wheel delta exceeds safe bound (±5000px).',
        });
      }
      return;
    }
  }
}
