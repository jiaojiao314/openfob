import { PlaywrightMcpClient, McpAbortedError, type McpToolCallResult, type PlaywrightMcpClientOptions } from './client.js';
import { parseSnapshot, findNodeByRoleAndName, type ParsedSnapshot, type SnapshotNode } from './snapshot.js';
import { validateToolCall, ToolPolicyError } from './whitelist.js';

export type TrackAIntent =
  | {
      intent: 'observe';
    }
  | {
      intent: 'set_text';
      targetRef: string;
      value: string;
      expectedOld?: string;
      slowly?: boolean;
      frameId?: number;
      element?: string;
    }
  | {
      intent: 'select_option';
      targetRef: string;
      value: string;
      expectedLabel?: string;
      expectedOld?: string;
      frameId?: number;
      element?: string;
    }
  | {
      intent: 'click';
      targetRef: string;
      expectedChecked?: boolean;
      frameId?: number;
      element?: string;
    }
  | {
      intent: 'scroll';
      deltaX?: number;
      deltaY: number;
    };

export interface TrackAObservation {
  frameId: number;
  snapshot: ParsedSnapshot;
}

export interface TrackAStepResult {
  status: 'succeeded' | 'failed' | 'unknown';
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  readbackVerified: boolean;
  frameId: number;
  pageUrl: string | null;
  reason?: string;
  recovery?: string;
}

function extractText(result: McpToolCallResult): string {
  return result.content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n');
}

export class PlaywrightMcpAdapter {
  readonly client: PlaywrightMcpClient;
  private latestSnapshot: ParsedSnapshot | null = null;
  private latestFrameId = 0;

  constructor(options: PlaywrightMcpClientOptions) {
    this.client = new PlaywrightMcpClient(options);
  }

  get currentFrameId(): number {
    return this.latestFrameId;
  }

  get currentSnapshot(): ParsedSnapshot | null {
    return this.latestSnapshot;
  }

  async ensureReady(): Promise<void> {
    await this.client.start();
  }

  /**
   * Guarded raw tool call entry point: enforces Track A whitelist before any MCP IPC.
   */
  async callGuardedTool(
    toolName: string,
    args: Record<string, unknown>,
    targetNode?: SnapshotNode,
  ): Promise<McpToolCallResult> {
    validateToolCall(toolName, args, targetNode);
    return this.client.callTool(toolName, args);
  }

  async observe(): Promise<TrackAObservation> {
    const res = await this.callGuardedTool('browser_snapshot', {});
    const text = extractText(res);
    if (res.isError) {
      throw new Error(`browser_snapshot failed: ${text}`);
    }
    const snapshot = parseSnapshot(text);
    this.latestSnapshot = snapshot;
    this.latestFrameId += 1;
    return { frameId: this.latestFrameId, snapshot };
  }

  async actOne(action: TrackAIntent): Promise<TrackAStepResult> {
    if (action.intent === 'observe') {
      const obs = await this.observe();
      return {
        status: 'succeeded',
        before: null,
        after: { pageUrl: obs.snapshot.pageUrl, nodeCount: obs.snapshot.nodes.length },
        readbackVerified: true,
        frameId: obs.frameId,
        pageUrl: obs.snapshot.pageUrl,
      };
    }

    if (action.intent === 'scroll') {
      const args = { deltaX: action.deltaX ?? 0, deltaY: action.deltaY };
      const res = await this.callGuardedTool('browser_mouse_wheel', args);
      if (res.isError) {
        return {
          status: 'failed',
          before: null,
          after: null,
          readbackVerified: false,
          frameId: this.latestFrameId,
          pageUrl: this.latestSnapshot?.pageUrl ?? null,
          reason: extractText(res),
        };
      }
      const post = await this.observe();
      return {
        status: 'succeeded',
        before: { deltaX: args.deltaX, deltaY: args.deltaY },
        after: { pageUrl: post.snapshot.pageUrl, snapshotRev: post.snapshot.snapshotRev },
        readbackVerified: true,
        frameId: post.frameId,
        pageUrl: post.snapshot.pageUrl,
      };
    }

    // All ref-targeted actions require an active snapshot
    if (!this.latestSnapshot) {
      return {
        status: 'failed',
        before: null,
        after: null,
        readbackVerified: false,
        frameId: this.latestFrameId,
        pageUrl: null,
        reason: 'STALE_OR_MISSING_SNAPSHOT: call observe() before executing ref-targeted actions.',
      };
    }

    if (action.frameId !== undefined && action.frameId !== this.latestFrameId) {
      return {
        status: 'failed',
        before: { expectedFrameId: action.frameId, currentFrameId: this.latestFrameId },
        after: null,
        readbackVerified: false,
        frameId: this.latestFrameId,
        pageUrl: this.latestSnapshot.pageUrl,
        reason: `STALE_FRAME: step targets frameId=${action.frameId}, current frameId=${this.latestFrameId}.`,
      };
    }

    const targetNode = this.latestSnapshot.byRef.get(action.targetRef);
    if (!targetNode) {
      return {
        status: 'failed',
        before: { targetRef: action.targetRef },
        after: null,
        readbackVerified: false,
        frameId: this.latestFrameId,
        pageUrl: this.latestSnapshot.pageUrl,
        reason: `STALE_REF: targetRef "${action.targetRef}" does not exist in current snapshot (frameId=${this.latestFrameId}).`,
      };
    }

    if (action.intent === 'set_text') {
      if (action.expectedOld !== undefined && targetNode.value !== action.expectedOld) {
        return {
          status: 'failed',
          before: { ref: targetNode.ref, name: targetNode.name, value: targetNode.value },
          after: null,
          readbackVerified: false,
          frameId: this.latestFrameId,
          pageUrl: this.latestSnapshot.pageUrl,
          reason: `EXPECTED_OLD_MISMATCH: expected "${action.expectedOld}", found "${targetNode.value}".`,
        };
      }

      const beforeSummary = {
        ref: targetNode.ref,
        role: targetNode.role,
        name: targetNode.name,
        value: targetNode.value,
      };

      // @playwright/mcp 0.0.88 implements slowly=true with
      // pressSequentially(), which appends to the current value. Clear the
      // field first so a slow, interruptible edit retains set_text's replacement
      // semantics. Any non-abort failure is read back and, when needed, restored.
      if (action.slowly && targetNode.value) {
        const recoverSlowFailure = async (failure: unknown, phase: string, resultText?: string): Promise<TrackAStepResult> => {
          if (failure instanceof McpAbortedError) throw failure;
          let post: TrackAObservation;
          try {
            post = await this.observe();
          } catch (err) {
            if (err instanceof McpAbortedError) throw err;
            return {
              status: 'failed', before: beforeSummary, after: null, readbackVerified: false,
              frameId: this.latestFrameId, pageUrl: this.latestSnapshot?.pageUrl ?? null,
              reason: `${phase}_POST_FAILURE_READBACK_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}`,
              recovery: 'unverified',
            };
          }
          const postNode = post.snapshot.byRef.get(action.targetRef) ??
            findNodeByRoleAndName(post.snapshot, targetNode.role, targetNode.name);
          const observed = postNode?.value ?? null;
          const afterSummary = {
            ref: postNode?.ref ?? null, role: postNode?.role ?? targetNode.role,
            name: postNode?.name ?? targetNode.name, value: observed,
          };
          const detail = resultText ? `: ${resultText}` : failure instanceof Error ? `: ${failure.message}` : '';
          if (observed === beforeSummary.value) {
            return {
              status: 'failed', before: beforeSummary, after: afterSummary, readbackVerified: false,
              frameId: post.frameId, pageUrl: post.snapshot.pageUrl,
              reason: `${phase}_FAILED${detail}; no partial write occurred`, recovery: 'unchanged',
            };
          }
          if (!postNode) {
            return {
              status: 'failed', before: beforeSummary, after: afterSummary, readbackVerified: false,
              frameId: post.frameId, pageUrl: post.snapshot.pageUrl,
              reason: `${phase}_FAILED${detail}; partial write detected but target unavailable for restoration`,
              recovery: 'unrecovered',
            };
          }
          try {
            const restoreRes = await this.callGuardedTool('browser_type', {
              target: postNode.ref, element: postNode.name, text: beforeSummary.value ?? '', slowly: false, submit: false,
            }, postNode);
            if (restoreRes.isError) throw new Error(extractText(restoreRes));
          } catch (err) {
            if (err instanceof McpAbortedError) throw err;
            return {
              status: 'failed', before: beforeSummary, after: afterSummary, readbackVerified: false,
              frameId: post.frameId, pageUrl: post.snapshot.pageUrl,
              reason: `${phase}_FAILED${detail}; partial write detected, restoration failed: ${err instanceof Error ? err.message : String(err)}`,
              recovery: 'unrecovered',
            };
          }
          let restored: TrackAObservation;
          try {
            restored = await this.observe();
          } catch (err) {
            if (err instanceof McpAbortedError) throw err;
            return {
              status: 'failed', before: beforeSummary, after: null, readbackVerified: false,
              frameId: this.latestFrameId, pageUrl: this.latestSnapshot?.pageUrl ?? null,
              reason: `${phase}_FAILED${detail}; restoration issued but verification readback unavailable`,
              recovery: 'unverified',
            };
          }
          const restoredNode = restored.snapshot.byRef.get(action.targetRef) ??
            findNodeByRoleAndName(restored.snapshot, targetNode.role, targetNode.name);
          const restoredValue = restoredNode?.value ?? null;
          const verified = restoredValue === beforeSummary.value;
          return {
            status: 'failed', before: beforeSummary,
            after: { ref: restoredNode?.ref ?? null, role: restoredNode?.role ?? targetNode.role,
              name: restoredNode?.name ?? targetNode.name, value: restoredValue },
            readbackVerified: false, frameId: restored.frameId, pageUrl: restored.snapshot.pageUrl,
            reason: `${phase}_FAILED${detail}; partial write restored${verified ? ' and verified' : ', but restoration did not verify'}`,
            recovery: verified ? 'restored-verified' : 'unrecovered',
          };
        };

        let clearRes: McpToolCallResult;
        try {
          clearRes = await this.callGuardedTool('browser_type', {
            target: action.targetRef, element: action.element ?? targetNode.name, text: '', submit: false,
          }, targetNode);
        } catch (err) {
          return recoverSlowFailure(err, 'PRE_CLEAR');
        }
        if (clearRes.isError) return recoverSlowFailure(undefined, 'PRE_CLEAR', extractText(clearRes));

        let callRes: McpToolCallResult;
        try {
          callRes = await this.callGuardedTool('browser_type', {
            target: action.targetRef, element: action.element ?? targetNode.name,
            text: action.value, submit: false, slowly: true,
          }, targetNode);
        } catch (err) {
          return recoverSlowFailure(err, 'SLOW_TYPE');
        }
        if (callRes.isError) return recoverSlowFailure(undefined, 'SLOW_TYPE', extractText(callRes));
      } else {
        const callRes = await this.callGuardedTool('browser_type', {
          target: action.targetRef,
          element: action.element ?? targetNode.name,
          text: action.value,
          submit: false,
          ...(action.slowly ? { slowly: true } : {}),
        }, targetNode);
        if (callRes.isError) {
          return {
            status: 'failed', before: beforeSummary, after: null, readbackVerified: false,
            frameId: this.latestFrameId, pageUrl: this.latestSnapshot.pageUrl,
            reason: `MCP_ACTION_REJECTED: ${extractText(callRes)}`,
          };
        }
      }

      const post = await this.observe();
      const postNode =
        post.snapshot.byRef.get(action.targetRef) ??
        findNodeByRoleAndName(post.snapshot, targetNode.role, targetNode.name);

      const actualValue = postNode?.value ?? null;
      const verified = actualValue === action.value;

      return {
        status: verified ? 'succeeded' : 'failed',
        before: beforeSummary,
        after: {
          ref: postNode?.ref ?? null,
          role: postNode?.role ?? targetNode.role,
          name: postNode?.name ?? targetNode.name,
          value: actualValue,
        },
        readbackVerified: verified,
        frameId: post.frameId,
        pageUrl: post.snapshot.pageUrl,
        reason: verified
          ? undefined
          : `READBACK_MISMATCH: expected "${action.value}", observed "${String(actualValue)}".`,
      };
    }

    if (action.intent === 'select_option') {
      if (action.expectedOld !== undefined && targetNode.selectedOption !== action.expectedOld) {
        return {
          status: 'failed',
          before: { ref: targetNode.ref, name: targetNode.name, selectedOption: targetNode.selectedOption },
          after: null,
          readbackVerified: false,
          frameId: this.latestFrameId,
          pageUrl: this.latestSnapshot.pageUrl,
          reason: `EXPECTED_OLD_MISMATCH: expected "${action.expectedOld}", found "${String(targetNode.selectedOption)}".`,
        };
      }

      const beforeSummary = {
        ref: targetNode.ref,
        role: targetNode.role,
        name: targetNode.name,
        selectedOption: targetNode.selectedOption ?? targetNode.value,
      };

      const callRes = await this.callGuardedTool(
        'browser_select_option',
        {
          target: action.targetRef,
          element: action.element ?? targetNode.name,
          values: [action.value],
        },
        targetNode,
      );

      if (callRes.isError) {
        return {
          status: 'failed',
          before: beforeSummary,
          after: null,
          readbackVerified: false,
          frameId: this.latestFrameId,
          pageUrl: this.latestSnapshot.pageUrl,
          reason: `MCP_ACTION_REJECTED: ${extractText(callRes)}`,
        };
      }

      const post = await this.observe();
      const postNode =
        post.snapshot.byRef.get(action.targetRef) ??
        findNodeByRoleAndName(post.snapshot, targetNode.role, targetNode.name);

      const expectedObserved = action.expectedLabel ?? action.value;
      const observedOption = postNode?.selectedOption ?? postNode?.value ?? null;
      const verified = observedOption === expectedObserved || observedOption === action.value;

      return {
        status: verified ? 'succeeded' : 'failed',
        before: beforeSummary,
        after: {
          ref: postNode?.ref ?? null,
          role: postNode?.role ?? targetNode.role,
          name: postNode?.name ?? targetNode.name,
          selectedOption: observedOption,
        },
        readbackVerified: verified,
        frameId: post.frameId,
        pageUrl: post.snapshot.pageUrl,
        reason: verified
          ? undefined
          : `READBACK_MISMATCH: expected "${expectedObserved}", observed "${String(observedOption)}".`,
      };
    }

    // intent === 'click'
    const beforeSummary = {
      ref: targetNode.ref,
      role: targetNode.role,
      name: targetNode.name,
      checked: targetNode.checked,
    };

    try {
      const callRes = await this.callGuardedTool(
        'browser_click',
        {
          target: action.targetRef,
          element: action.element ?? targetNode.name,
        },
        targetNode,
      );
      if (callRes.isError) {
        return {
          status: 'failed',
          before: beforeSummary,
          after: null,
          readbackVerified: false,
          frameId: this.latestFrameId,
          pageUrl: this.latestSnapshot.pageUrl,
          reason: `MCP_ACTION_REJECTED: ${extractText(callRes)}`,
        };
      }
    } catch (err) {
      if (err instanceof ToolPolicyError) {
        return {
          status: 'failed',
          before: beforeSummary,
          after: null,
          readbackVerified: false,
          frameId: this.latestFrameId,
          pageUrl: this.latestSnapshot.pageUrl,
          reason: err.message,
        };
      }
      throw err;
    }

    const post = await this.observe();
    const postNode =
      post.snapshot.byRef.get(action.targetRef) ??
      findNodeByRoleAndName(post.snapshot, targetNode.role, targetNode.name);

    const verified =
      action.expectedChecked !== undefined
        ? postNode?.checked === action.expectedChecked
        : postNode !== undefined;

    return {
      status: verified ? 'succeeded' : 'failed',
      before: beforeSummary,
      after: {
        ref: postNode?.ref ?? null,
        role: postNode?.role ?? targetNode.role,
        name: postNode?.name ?? targetNode.name,
        checked: postNode?.checked,
      },
      readbackVerified: verified,
      frameId: post.frameId,
      pageUrl: post.snapshot.pageUrl,
      reason: verified
        ? undefined
        : `READBACK_MISMATCH: expected checked=${String(action.expectedChecked)}, observed=${String(postNode?.checked)}.`,
    };
  }

  /**
   * Out-of-band abort called by Host Daemon on emergency stop.
   * Immediately kills the MCP subprocess without killing the attached browser window.
   */
  forceAbort(reason?: string): { killedPid: number | null; abortedCalls: number } {
    this.latestSnapshot = null;
    return this.client.forceAbort(reason);
  }

  async dispose(): Promise<void> {
    this.latestSnapshot = null;
    await this.client.dispose();
  }
}

export { McpAbortedError };
