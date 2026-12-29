import type { ImeStrategy, StrategyResult } from '../types.js';
export class SyntheticKeystrokeStrategy implements ImeStrategy {
  readonly name = 'synthetic-keystroke';
  evaluate(_input: string, context = { focused: true }): StrategyResult {
    const risks = ['Pinyin composition invokes candidate windows and can commit a different string', 'Raw key events are layout and IME-state dependent'];
    if (!context.focused) return { ok: false, reason: 'focus-lock-required', risks };
    return { ok: false, reason: 'avoided-for-cn-text-under-active-ime', risks };
  }
}
