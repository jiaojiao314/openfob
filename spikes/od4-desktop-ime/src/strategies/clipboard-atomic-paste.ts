import type { ImeStrategy, StrategyResult } from '../types.js';
export class ClipboardAtomicPasteStrategy implements ImeStrategy {
  readonly name = 'clipboard-atomic-paste';
  evaluate(input: string, context = { focused: true }): StrategyResult {
    const risks = ['Writes only approved UTF-8 payload and must restore snapshot atomically', 'Focus lock and clipboard race protection are mandatory'];
    if (!context.focused) return { ok: false, reason: 'focus-lock-required', risks };
    return { ok: true, output: input, risks };
  }
}
