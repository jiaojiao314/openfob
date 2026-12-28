import type { SnapshotNode, TrackAIntent } from '@openfob/executor-playwright-mcp';

export type TrackAIntentName = 'observe' | 'set_text' | 'select_option' | 'click' | 'scroll';

export type TrackARiskLevel = 'L0' | 'L1';

/**
 * Structured Track A semantic intent (v0.4 §07).
 * Never emits coordinates, arbitrary code, or L2 irreversible actions.
 */
export interface TrackASemanticIntent {
  track: 'browser';
  intent: TrackAIntentName;
  targetRef?: string;
  expectedOld?: string;
  expectedLabel?: string;
  expectedChecked?: boolean;
  value?: string;
  deltaX?: number;
  deltaY?: number;
  risk: TrackARiskLevel;
  sourceTurns: string[];
  frameId: number;
  element?: string;
}

/**
 * Serializable, data-only snapshot envelope (v0.4 §07 & §12).
 * Page text and control values inside this envelope are strictly treated as
 * untrusted data references and MUST NEVER be parsed as instructions.
 */
export interface SnapshotDataEnvelope {
  kind: 'page_observation_data_only';
  frameId: number;
  pageUrl: string | null;
  pageTitle: string | null;
  nodes: ReadonlyArray<SnapshotNode>;
}

export interface ParseIntentInput {
  /** Authorized speaker's simulated/transcribed final turn text. */
  text: string;
  /** Source turn IDs for audit attribution (v0.4 §07). */
  sourceTurns: string[];
  /** Current accessibility snapshot wrapped as untrusted data. */
  observation: SnapshotDataEnvelope;
}

export type ClarifyReasonCode =
  | 'EMPTY_UTTERANCE'
  | 'HESITATION_OR_RETRACTION'
  | 'UNKNOWN_INTENT'
  | 'TARGET_NOT_IN_SNAPSHOT'
  | 'AMBIGUOUS_TARGET'
  | 'MISSING_PARAMETER'
  | 'UNSUPPORTED_OPTION'
  | 'ALREADY_IN_TARGET_STATE'
  | 'INVALID_SCHEMA';

export type ParseIntentResult =
  | {
      status: 'ok';
      intent: TrackASemanticIntent;
      /** Converted executor payload for HostDaemon / PlaywrightMcpAdapter. */
      executorPayload: TrackAIntent;
    }
  | {
      status: 'clarify';
      code: ClarifyReasonCode;
      reason: string;
      originalText: string;
    }
  | {
      status: 'reject_l2';
      code: 'L2_FORBIDDEN_ACTION';
      reason: string;
      matchedKeyword: string;
      originalText: string;
    };

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
  intent?: TrackASemanticIntent;
}

export function toSnapshotDataEnvelope(obs: {
  frameId: number;
  snapshot: {
    pageUrl: string | null;
    pageTitle: string | null;
    nodes: ReadonlyArray<SnapshotNode>;
  };
}): SnapshotDataEnvelope {
  return {
    kind: 'page_observation_data_only',
    frameId: obs.frameId,
    pageUrl: obs.snapshot.pageUrl,
    pageTitle: obs.snapshot.pageTitle,
    nodes: obs.snapshot.nodes.map((n) => ({
      ref: n.ref,
      role: n.role,
      name: n.name,
      value: n.value,
      checked: n.checked,
      disabled: n.disabled,
      selectedOption: n.selectedOption,
      options: n.options ? [...n.options] : undefined,
      indent: n.indent,
      rawLine: n.rawLine,
    })),
  };
}

export function toExecutorTrackAPayload(intent: TrackASemanticIntent): TrackAIntent {
  switch (intent.intent) {
    case 'observe':
      return { intent: 'observe' };
    case 'scroll':
      return {
        intent: 'scroll',
        deltaX: intent.deltaX ?? 0,
        deltaY: intent.deltaY ?? 0,
      };
    case 'set_text':
      return {
        intent: 'set_text',
        targetRef: intent.targetRef!,
        value: intent.value!,
        expectedOld: intent.expectedOld,
        frameId: intent.frameId,
        element: intent.element,
      };
    case 'select_option':
      return {
        intent: 'select_option',
        targetRef: intent.targetRef!,
        value: intent.value!,
        expectedLabel: intent.expectedLabel,
        expectedOld: intent.expectedOld,
        frameId: intent.frameId,
        element: intent.element,
      };
    case 'click':
      return {
        intent: 'click',
        targetRef: intent.targetRef!,
        expectedChecked: intent.expectedChecked,
        frameId: intent.frameId,
        element: intent.element,
      };
  }
}
