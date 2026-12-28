import type { ImeStrategy, StrategyResult } from '../types.js';
export class AxValueDirectStrategy implements ImeStrategy {
  readonly name = 'ax-value-direct';
  evaluate(input: string, context = { focused: true, undoVerified: false }): StrategyResult {
    const risks = ['Requires target application AXUIElement AXValue write support', 'Undo-stack behavior must be verified per application'];
    if (!context.focused) return { ok: false, reason: 'focus-lock-required', risks };
    if (!context.undoVerified) return { ok: false, reason: 'undo-verification-required', risks };
    return { ok: true, output: input, risks };
  }
}
