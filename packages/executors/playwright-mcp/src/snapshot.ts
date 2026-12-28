export interface SnapshotNode {
  ref: string;
  role: string;
  name: string;
  value: string | null;
  checked?: boolean;
  disabled?: boolean;
  selectedOption?: string;
  options?: string[];
  indent: number;
  rawLine: string;
}

export interface ParsedSnapshot {
  pageUrl: string | null;
  pageTitle: string | null;
  snapshotRev: string | null;
  rawText: string;
  nodes: SnapshotNode[];
  byRef: Map<string, SnapshotNode>;
}

const LINE_RE = /^(\s*)-\s+([a-zA-Z0-9_-]+)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/;
const REF_RE = /\[ref=(e\d+)\]/;

function unescapeQuoted(input: string): string {
  return input.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return unescapeQuoted(trimmed.slice(1, -1));
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

export function parseSnapshot(rawText: string): ParsedSnapshot {
  const urlMatch = rawText.match(/^- Page URL:\s*(.+)$/m);
  const titleMatch = rawText.match(/^- Page Title:\s*(.+)$/m);
  const revMatch = rawText.match(/^### Snapshot\s+(\S+)/m);

  const yamlMatch = rawText.match(/```yaml\r?\n([\s\S]*?)```/);
  const yamlBody = yamlMatch ? yamlMatch[1] : rawText;

  const nodes: SnapshotNode[] = [];
  const byRef = new Map<string, SnapshotNode>();

  const lines = yamlBody.split(/\r?\n/);
  let activeCombobox: SnapshotNode | null = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    const match = line.match(LINE_RE);
    if (!match) continue;

    const indent = match[1].length;
    const role = match[2];
    const name = match[3] !== undefined ? unescapeQuoted(match[3]) : '';
    const tail = match[4] ?? '';

    // Close combobox option collection once indentation returns to combobox level or shallower
    if (activeCombobox && indent <= activeCombobox.indent) {
      activeCombobox = null;
    }

    // Handle <option> children under combobox (which often don't carry a [ref=...])
    if (role === 'option' && activeCombobox) {
      if (!activeCombobox.options) activeCombobox.options = [];
      activeCombobox.options.push(name);
      if (tail.includes('[selected]')) {
        activeCombobox.selectedOption = name;
        activeCombobox.value = name;
      }
    }

    const refMatch = tail.match(REF_RE);
    if (!refMatch) continue;

    const ref = refMatch[1];
    const checked = tail.includes('[checked]');
    const disabled = tail.includes('[disabled]');

    // Extract inline trailing value after `:` (outside bracket tokens)
    let value: string | null = null;
    const colonIdx = tail.indexOf(':');
    if (colonIdx !== -1) {
      const afterColon = tail.slice(colonIdx + 1).trim();
      value = afterColon.length > 0 ? parseYamlScalar(afterColon) : '';
    } else if (role === 'textbox' || role === 'searchbox') {
      value = '';
    } else if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      value = checked ? 'true' : 'false';
    }

    const node: SnapshotNode = {
      ref,
      role,
      name,
      value,
      checked: role === 'checkbox' || role === 'switch' || role === 'radio' ? checked : undefined,
      disabled: disabled || undefined,
      indent,
      rawLine: line,
    };

    nodes.push(node);
    byRef.set(ref, node);

    if (role === 'combobox' || role === 'listbox') {
      activeCombobox = node;
    }
  }

  return {
    pageUrl: urlMatch ? urlMatch[1].trim() : null,
    pageTitle: titleMatch ? titleMatch[1].trim() : null,
    snapshotRev: revMatch ? revMatch[1].trim() : null,
    rawText,
    nodes,
    byRef,
  };
}

export function findNodeByRoleAndName(
  snapshot: ParsedSnapshot,
  role: string,
  name: string,
): SnapshotNode | undefined {
  return snapshot.nodes.find((n) => n.role === role && n.name === name);
}
