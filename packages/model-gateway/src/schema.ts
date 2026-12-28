import type { SnapshotNode } from '@openfob/executor-playwright-mcp';
import type {
  SchemaValidationResult,
  SnapshotDataEnvelope,
  TrackAIntentName,
  TrackASemanticIntent,
} from './types.js';

const ALLOWED_INTENTS = new Set<TrackAIntentName>([
  'observe',
  'set_text',
  'select_option',
  'click',
  'scroll',
]);

const ALLOWED_KEYS = new Set<string>([
  'track',
  'intent',
  'targetRef',
  'expectedOld',
  'expectedLabel',
  'expectedChecked',
  'value',
  'deltaX',
  'deltaY',
  'risk',
  'sourceTurns',
  'frameId',
  'element',
]);

const TRANSIENT_REF_RE = /^e\d+$/;
const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox']);
const SELECT_ROLES = new Set(['combobox', 'listbox']);
const ALLOWED_CLICK_ROLES = new Set(['checkbox', 'radio', 'switch', 'tab', 'button', 'option']);
const BLOCKED_L2_BUTTON_RE =
  /(保存|发布|提交|删除|清空|移除|支付|付款|下单|发送|上传|下载|退出|注销|submit|publish|save|delete|remove|destroy|reset|pay|checkout|send|upload|download|logout|sign\s*out)/i;

/**
 * Formal JSON Schema (Draft 2020-12) for Track A structured semantic intents (v0.4 §07).
 * Exported so both the deterministic Sprint 0A rule parser and future LLM adapters
 * share the exact same output contract.
 */
export const TRACK_A_INTENT_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'OpenFobTrackASemanticIntent',
  type: 'object',
  additionalProperties: false,
  required: ['track', 'intent', 'risk', 'sourceTurns', 'frameId'],
  properties: {
    track: { const: 'browser' },
    intent: {
      type: 'string',
      enum: ['observe', 'set_text', 'select_option', 'click', 'scroll'],
    },
    targetRef: {
      type: 'string',
      pattern: '^e\\d+$',
    },
    expectedOld: { type: 'string' },
    expectedLabel: { type: 'string' },
    expectedChecked: { type: 'boolean' },
    value: { type: 'string', minLength: 1 },
    deltaX: { type: 'number', minimum: -5000, maximum: 5000 },
    deltaY: { type: 'number', minimum: -5000, maximum: 5000 },
    risk: {
      type: 'string',
      enum: ['L0', 'L1'],
    },
    sourceTurns: {
      type: 'array',
      minItems: 1,
      items: { type: 'string', minLength: 1 },
    },
    frameId: {
      type: 'integer',
      minimum: 1,
    },
    element: { type: 'string' },
  },
} as const;

/**
 * Strictly validates an untrusted candidate object against the Track A JSON Schema
 * AND against the current accessibility snapshot candidate ref list (v0.4 §07 & §11).
 */
export function validateTrackAIntent(
  candidate: unknown,
  observation: SnapshotDataEnvelope,
): SchemaValidationResult {
  const errors: string[] = [];

  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return { valid: false, errors: ['Intent must be a non-null JSON object.'] };
  }

  const obj = candidate as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      errors.push(`Unexpected property "${key}" is not allowed by Track A schema.`);
    }
  }

  if (obj.track !== 'browser') {
    errors.push(`Field "track" must equal "browser", got "${String(obj.track)}".`);
  }

  if (typeof obj.intent !== 'string' || !ALLOWED_INTENTS.has(obj.intent as TrackAIntentName)) {
    errors.push(`Unknown or disallowed intent "${String(obj.intent)}".`);
  }

  if (obj.risk !== 'L0' && obj.risk !== 'L1') {
    errors.push(`Field "risk" must be "L0" or "L1" (L2 is strictly prohibited), got "${String(obj.risk)}".`);
  }

  if (
    !Array.isArray(obj.sourceTurns) ||
    obj.sourceTurns.length === 0 ||
    !obj.sourceTurns.every((t) => typeof t === 'string' && t.trim().length > 0)
  ) {
    errors.push('Field "sourceTurns" must be a non-empty array of non-empty strings.');
  }

  if (typeof obj.frameId !== 'number' || !Number.isInteger(obj.frameId) || obj.frameId < 1) {
    errors.push(`Field "frameId" must be a positive integer, got "${String(obj.frameId)}".`);
  } else if (obj.frameId !== observation.frameId) {
    errors.push(`Field "frameId" (${obj.frameId}) does not match current observation frameId (${observation.frameId}).`);
  }

  if (obj.expectedOld !== undefined && typeof obj.expectedOld !== 'string') {
    errors.push('Field "expectedOld" must be a string when provided.');
  }
  if (obj.expectedLabel !== undefined && typeof obj.expectedLabel !== 'string') {
    errors.push('Field "expectedLabel" must be a string when provided.');
  }
  if (obj.expectedChecked !== undefined && typeof obj.expectedChecked !== 'boolean') {
    errors.push('Field "expectedChecked" must be a boolean when provided.');
  }
  if (obj.element !== undefined && typeof obj.element !== 'string') {
    errors.push('Field "element" must be a string when provided.');
  }

  const nodeByRef = new Map<string, SnapshotNode>();
  for (const node of observation.nodes) {
    nodeByRef.set(node.ref, node);
  }

  const intentName = obj.intent as TrackAIntentName;
  if (ALLOWED_INTENTS.has(intentName)) {
    if (intentName === 'observe' || intentName === 'scroll') {
      if (obj.risk !== 'L0') {
        errors.push(`Read-only intent "${intentName}" must have risk="L0".`);
      }
      if (obj.targetRef !== undefined) {
        errors.push(`Intent "${intentName}" must not specify targetRef.`);
      }
      if (intentName === 'scroll') {
        if (typeof obj.deltaY !== 'number' || !Number.isFinite(obj.deltaY) || Math.abs(obj.deltaY) > 5000) {
          errors.push('Scroll intent requires finite numeric "deltaY" within [-5000, 5000].');
        }
        if (
          obj.deltaX !== undefined &&
          (typeof obj.deltaX !== 'number' || !Number.isFinite(obj.deltaX) || Math.abs(obj.deltaX) > 5000)
        ) {
          errors.push('Scroll intent "deltaX" must be a finite number within [-5000, 5000].');
        }
      }
    } else {
      if (obj.risk !== 'L1') {
        errors.push(`Mutating intent "${intentName}" must have risk="L1".`);
      }
      if (typeof obj.targetRef !== 'string' || !TRANSIENT_REF_RE.test(obj.targetRef)) {
        errors.push(`Intent "${intentName}" requires transient targetRef matching /^e\\d+$/.`);
      } else {
        const targetNode = nodeByRef.get(obj.targetRef);
        if (!targetNode) {
          errors.push(
            `targetRef "${obj.targetRef}" is not present in current snapshot (frameId=${observation.frameId}).`,
          );
        } else if (intentName === 'set_text') {
          if (typeof obj.value !== 'string' || obj.value.length === 0) {
            errors.push('Intent "set_text" requires non-empty string "value".');
          }
          if (!EDITABLE_ROLES.has(targetNode.role)) {
            errors.push(`set_text target ${targetNode.ref} has non-editable role "${targetNode.role}".`);
          }
        } else if (intentName === 'select_option') {
          if (typeof obj.value !== 'string' || obj.value.length === 0) {
            errors.push('Intent "select_option" requires non-empty string "value".');
          }
          if (!SELECT_ROLES.has(targetNode.role)) {
            errors.push(`select_option target ${targetNode.ref} has role "${targetNode.role}", expected combobox/listbox.`);
          }
        } else if (intentName === 'click') {
          if (!ALLOWED_CLICK_ROLES.has(targetNode.role)) {
            errors.push(`click target ${targetNode.ref} has disallowed role "${targetNode.role}".`);
          }
          if (targetNode.role === 'button' && BLOCKED_L2_BUTTON_RE.test(targetNode.name)) {
            errors.push(`click target "${targetNode.name}" (${targetNode.ref}) is blocked by L2 safety policy.`);
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    intent: obj as unknown as TrackASemanticIntent,
  };
}
