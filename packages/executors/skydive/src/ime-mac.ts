import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
export interface AccessibilityWriter { setValue(value: string): Promise<void>; }
export interface ClipboardBridge { read(): Promise<string>; write(value: string): Promise<void>; paste(): Promise<void>; }
export class MacImeAdapter {
  constructor(private ax: AccessibilityWriter, private clipboard?: ClipboardBridge) {}
  async setText(text: string): Promise<'ax'|'clipboard'> {
    try { await this.ax.setValue(text); return 'ax'; } catch (error) {
      if (!this.clipboard) throw error;
      const original = await this.clipboard.read();
      try { await this.clipboard.write(text); await this.clipboard.paste(); return 'clipboard'; }
      finally { await this.clipboard.write(original); }
    }
  }
}
export function osascriptAccessibilityWriter(script: string): AccessibilityWriter {
  return { async setValue(value: string) { await run('/usr/bin/osascript', ['-l','JavaScript','-e', script, value]); } };
}
