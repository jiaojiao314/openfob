export type ToolName = 'observe' | 'act' | 'stop';
export class WhitelistError extends Error { constructor(public code: string, message: string) { super(message); } }
export interface ActRequest { lines?: unknown; line?: unknown; }
export class SkydiveWhitelist {
  private stopped = false;
  private observedAfterStop = false;
  observe() { this.observedAfterStop = true; return true; }
  stop() { this.stopped = true; this.observedAfterStop = false; return true; }
  authorize(name: string, request?: ActRequest) {
    if (name === 'observe') return this.observe();
    if (name === 'stop') return this.stop();
    if (name !== 'act') throw new WhitelistError('TOOL_NOT_ALLOWED', `tool ${name} is not allowed`);
    if (this.stopped && !this.observedAfterStop) throw new WhitelistError('REOBSERVE_REQUIRED', 'observe is required after stop');
    const lines = request?.lines;
    if (Array.isArray(lines)) {
      if (lines.length !== 1) throw new WhitelistError('BATCH_REJECTED', 'act accepts exactly one line');
      if (typeof lines[0] !== 'string') throw new WhitelistError('INVALID_ACT', 'act line must be a string');
      return this.checkLine(lines[0]);
    }
    if (typeof request?.line === 'string') return this.checkLine(request.line);
    throw new WhitelistError('INVALID_ACT', 'single-step act line is required');
  }
  private checkLine(line: string) { if (!line.trim() || /[\r\n]/.test(line)) throw new WhitelistError('BATCH_REJECTED', 'multi-line act is forbidden'); this.stopped = false; return true; }
}
