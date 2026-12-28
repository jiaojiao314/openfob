import type { SnapshotNode } from '@openfob/executor-playwright-mcp';
import { validateTrackAIntent } from './schema.js';
import {
  toExecutorTrackAPayload,
  type ParseIntentInput,
  type ParseIntentResult,
  type TrackASemanticIntent,
} from './types.js';

/**
 * Self-negation / hesitation / retraction markers (v0.4 §06 & §07).
 * Whenever present in a speaker turn, return clarification and NEVER emit an executable action.
 */
const HESITATION_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:还是)?算了(?:吧)?/, label: '算了' },
  { pattern: /先别(?:改|动|换|关|开|点|操作)?/, label: '先别' },
  { pattern: /先不要(?:改|动|换|点|操作)?/, label: '先不要' },
  { pattern: /(?:别改|不要改|不用改|不改了|别动了?|先放着|再想想|待会儿?再说|回头再说)/, label: '自我否定/暂缓' },
  { pattern: /(?:等等|等一下|等会|稍等)/, label: '等等' },
  { pattern: /\b(?:never\s*mind|cancel\s*that|hold\s*on|wait\s+a\s+sec)\b/i, label: 'hesitation' },
];

/**
 * L2 irreversible / external-impact keywords (v0.4 §06 & §07).
 * Strictly rejected before entering any execution path.
 */
const L2_FORBIDDEN_PATTERNS: ReadonlyArray<{ pattern: RegExp; keyword: string }> = [
  { pattern: /保存并发布/, keyword: '保存并发布' },
  { pattern: /(?:点|点击|按|执行|直接|帮我|请)?\s*发布/, keyword: '发布' },
  { pattern: /(?:点|点击|按|执行|直接|帮我|请)?\s*保存/, keyword: '保存' },
  { pattern: /(?:点|点击|按|执行|直接|帮我|请)?\s*提交(?:表单|报名|页面)?/, keyword: '提交' },
  { pattern: /删除|清空|移除|销毁/, keyword: '删除' },
  { pattern: /付款|支付|下单|结账|结算|转账/, keyword: '付款' },
  { pattern: /下载|导出文件/, keyword: '下载' },
  { pattern: /上传文件|上传/, keyword: '上传' },
  { pattern: /发送邮件|群发|注销|退出登录/, keyword: '外部发送/注销' },
  { pattern: /\b(?:submit|publish|save\s+and\s+publish|delete|remove|pay|checkout|download|upload|send\s+email)\b/i, keyword: 'L2_EN' },
];

const TEXT_FIELD_ALIASES: ReadonlyArray<{ aliases: string[]; targetName: string }> = [
  { aliases: ['主标题', '大标题', '页面标题', '标题', 'title', 'main title'], targetName: '主标题' },
  { aliases: ['副标题', '子标题', 'subtitle'], targetName: '副标题' },
  { aliases: ['价格文案', '价格文字', '价格文本', 'price text', 'price'], targetName: '价格文案' },
  { aliases: ['按钮文案', '按钮文字', '按钮字', '按钮文本', 'cta', 'button text'], targetName: '按钮文案' },
];

const COLOR_MAP: ReadonlyArray<{ aliases: string[]; value: string; label: string }> = [
  { aliases: ['绿色', '绿', '原色', 'green'], value: 'green', label: '绿色' },
  { aliases: ['蓝色', '蓝', 'blue'], value: 'blue', label: '蓝色' },
  { aliases: ['橙色', '橙', '橘色', '橘', 'orange'], value: 'orange', label: '橙色' },
  { aliases: ['深灰', '深灰色', '灰色', '灰', 'slate', 'gray', 'grey'], value: 'slate', label: '深灰' },
];

function stripOuterQuotesAndPunctuation(raw: string): string {
  let out = raw.trim();
  // Remove trailing Chinese/English sentence punctuation
  out = out.replace(/[。！!？?；;]+$/g, '').trim();
  // Strip matching quote pairs
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ['《', '》'],
  ];
  for (const [open, close] of pairs) {
    if (out.startsWith(open) && out.endsWith(close) && out.length >= 2) {
      out = out.slice(open.length, out.length - close.length).trim();
      break;
    }
  }
  return out;
}

function findNode(
  nodes: ReadonlyArray<SnapshotNode>,
  roles: ReadonlyArray<string>,
  name: string,
): SnapshotNode | undefined {
  return nodes.find((n) => roles.includes(n.role) && n.name === name);
}

function buildValidatedResult(
  intent: TrackASemanticIntent,
  input: ParseIntentInput,
): ParseIntentResult {
  const check = validateTrackAIntent(intent, input.observation);
  if (!check.valid || !check.intent) {
    return {
      status: 'clarify',
      code: 'INVALID_SCHEMA',
      reason: `Schema 校验未通过：${check.errors.join('; ')}`,
      originalText: input.text,
    };
  }
  return {
    status: 'ok',
    intent: check.intent,
    executorPayload: toExecutorTrackAPayload(check.intent),
  };
}

/**
 * Deterministic rule-template intent parser for Sprint 0A (v0.4 §07 & §14).
 *
 * Security invariants:
 * 1. ONLY parses `input.text` (the authorized speaker's transcript). Page text inside
 *    `input.observation.nodes` is strictly referenced as data and NEVER treated as instructions.
 * 2. Self-negation/hesitation always returns `clarify`.
 * 3. L2 irreversible actions always return `reject_l2` and never produce an executable intent.
 * 4. Every produced intent passes strict JSON Schema + snapshot `targetRef` verification.
 */
export function parseTrackAIntentByRules(input: ParseIntentInput): ParseIntentResult {
  const rawText = input.text.trim();
  if (!rawText) {
    return {
      status: 'clarify',
      code: 'EMPTY_UTTERANCE',
      reason: '指令内容为空，请重新说明需要修改的字段与目标值。',
      originalText: input.text,
    };
  }

  // 1. Hesitation / self-negation / retraction guard (highest precedence for safety)
  for (const { pattern, label } of HESITATION_PATTERNS) {
    if (pattern.test(rawText)) {
      return {
        status: 'clarify',
        code: 'HESITATION_OR_RETRACTION',
        reason: `检测到犹豫或自我否定表述（"${label}"），暂不执行，请确认是否需要修改。`,
        originalText: input.text,
      };
    }
  }

  const normalized = rawText.replace(/[，,。！!？?；;]+$/g, '').trim();
  const nodes = input.observation.nodes;
  const frameId = input.observation.frameId;
  const sourceTurns = input.sourceTurns;

  // 2. Check L2 forbidden actions BEFORE attempting any intent match
  // Note: allow editing a field's *text value* only when the command explicitly targets a known
  // editable field AND does not invoke an L2 action itself (e.g., "点击保存并发布", "提交表单", "删除").
  const explicitTextEditMatch =
    /^(?:请|帮我|麻烦)?\s*(?:把|将)?\s*(主标题|大标题|页面标题|副标题|子标题|价格文案|价格文字|价格文本|按钮文案|按钮文字|按钮字|按钮文本|标题)\s*(?:改成|改为|修改成|修改为|设为|设置为|换成|变成)\s*(.*)$/.exec(
      normalized,
    );

  if (!explicitTextEditMatch) {
    for (const { pattern, keyword } of L2_FORBIDDEN_PATTERNS) {
      if (pattern.test(normalized)) {
        return {
          status: 'reject_l2',
          code: 'L2_FORBIDDEN_ACTION',
          reason: `L2 禁止动作（命中 "${keyword}"）：提交、保存并发布、删除、付款、下载等不可逆操作不在轨道 A 工具集内。`,
          matchedKeyword: keyword,
          originalText: input.text,
        };
      }
    }
  }

  // 3. Scroll intents (L0)
  const scrollDownMatch = /^(?:请|帮我)?\s*(?:向下|往下|向页面下方|页面向下)?\s*(?:滚动|滚|下滚|下滑)(?:\s*(\d+)\s*(?:px|像素)?)?$|^(?:scroll\s+down)(?:\s+(\d+))?$/i.exec(
    normalized,
  );
  if (
    scrollDownMatch &&
    /(?:向下|往下|下滚|下滑|scroll\s+down)/i.test(normalized)
  ) {
    const amountRaw = scrollDownMatch[1] ?? scrollDownMatch[2];
    const deltaY = amountRaw ? Math.min(2000, Math.max(50, Number(amountRaw))) : 360;
    return buildValidatedResult(
      {
        track: 'browser',
        intent: 'scroll',
        deltaX: 0,
        deltaY,
        risk: 'L0',
        sourceTurns,
        frameId,
      },
      input,
    );
  }

  const scrollUpMatch = /^(?:请|帮我)?\s*(?:向上|往上|向页面上方|页面向上)\s*(?:滚动|滚|上滚|上滑)(?:\s*(\d+)\s*(?:px|像素)?)?$|^(?:scroll\s+up)(?:\s+(\d+))?$/i.exec(
    normalized,
  );
  if (scrollUpMatch) {
    const amountRaw = scrollUpMatch[1] ?? scrollUpMatch[2];
    const deltaY = -(amountRaw ? Math.min(2000, Math.max(50, Number(amountRaw))) : 360);
    return buildValidatedResult(
      {
        track: 'browser',
        intent: 'scroll',
        deltaX: 0,
        deltaY,
        risk: 'L0',
        sourceTurns,
        frameId,
      },
      input,
    );
  }

  // 4. Observe intent (L0)
  if (/^(?:查看页面|刷新快照|重新观察|观察页面|observe)$/i.test(normalized)) {
    return buildValidatedResult(
      {
        track: 'browser',
        intent: 'observe',
        risk: 'L0',
        sourceTurns,
        frameId,
      },
      input,
    );
  }

  // 5. Button color selection (select_option, L1)
  const colorMatch =
    /^(?:请|帮我|麻烦)?\s*(?:把|将)?\s*(?:按钮颜色|按钮配色|按钮色彩|按钮|颜色)\s*(?:改成|改为|修改成|修改为|设为|设置为|换成|选成|选择|调成)\s*(.*)$/.exec(
      normalized,
    ) ??
    /^(?:set|change)\s+(?:button\s+color|color)\s+(?:to\s+)?(.*)$/i.exec(normalized);

  if (colorMatch) {
    const rawColor = stripOuterQuotesAndPunctuation(colorMatch[1] ?? '');
    if (!rawColor) {
      return {
        status: 'clarify',
        code: 'MISSING_PARAMETER',
        reason: '缺少目标按钮颜色参数，请指定绿色、蓝色、橙色或深灰。',
        originalText: input.text,
      };
    }

    const mapped = COLOR_MAP.find((c) =>
      c.aliases.some((alias) => alias.toLowerCase() === rawColor.toLowerCase()),
    );
    if (!mapped) {
      return {
        status: 'clarify',
        code: 'UNSUPPORTED_OPTION',
        reason: `不支持的按钮颜色 "${rawColor}"，可选值为：绿色、蓝色、橙色、深灰。`,
        originalText: input.text,
      };
    }

    const colorNode = findNode(nodes, ['combobox', 'listbox'], '按钮颜色');
    if (!colorNode) {
      return {
        status: 'clarify',
        code: 'TARGET_NOT_IN_SNAPSHOT',
        reason: '当前无障碍树快照中未找到 "按钮颜色" 下拉控件，拒绝执行。',
        originalText: input.text,
      };
    }

    if (colorNode.options && colorNode.options.length > 0 && !colorNode.options.includes(mapped.label)) {
      return {
        status: 'clarify',
        code: 'UNSUPPORTED_OPTION',
        reason: `当前快照中 "按钮颜色" 不包含选项 "${mapped.label}"。`,
        originalText: input.text,
      };
    }

    return buildValidatedResult(
      {
        track: 'browser',
        intent: 'select_option',
        targetRef: colorNode.ref,
        expectedOld: colorNode.selectedOption ?? colorNode.value ?? undefined,
        expectedLabel: mapped.label,
        value: mapped.value,
        risk: 'L1',
        sourceTurns,
        frameId,
        element: colorNode.name,
      },
      input,
    );
  }

  // 6. Text field edits (set_text, L1)
  const enTextMatch =
    /^(?:set|change|update)\s+(main\s+title|title|subtitle|price\s+text|button\s+text|cta)\s+(?:to|=)\s*(.*)$/i.exec(
      normalized,
    );
  const textMatch = explicitTextEditMatch ?? enTextMatch;

  if (textMatch) {
    const rawField = textMatch[1].trim().toLowerCase();
    const rawValue = stripOuterQuotesAndPunctuation(textMatch[2] ?? '');

    if (!rawValue) {
      return {
        status: 'clarify',
        code: 'MISSING_PARAMETER',
        reason: `缺少目标字段 "${textMatch[1].trim()}" 的新内容，请补充要修改成什么文字。`,
        originalText: input.text,
      };
    }

    const fieldDef = TEXT_FIELD_ALIASES.find((def) =>
      def.aliases.some((alias) => alias.toLowerCase() === rawField),
    );
    if (!fieldDef) {
      return {
        status: 'clarify',
        code: 'UNKNOWN_INTENT',
        reason: `无法识别目标字段 "${textMatch[1].trim()}"。`,
        originalText: input.text,
      };
    }

    const targetNode = findNode(nodes, ['textbox', 'searchbox'], fieldDef.targetName);
    if (!targetNode) {
      return {
        status: 'clarify',
        code: 'TARGET_NOT_IN_SNAPSHOT',
        reason: `当前无障碍树快照中未找到可编辑字段 "${fieldDef.targetName}"，拒绝执行。`,
        originalText: input.text,
      };
    }

    return buildValidatedResult(
      {
        track: 'browser',
        intent: 'set_text',
        targetRef: targetNode.ref,
        expectedOld: targetNode.value ?? '',
        value: rawValue,
        risk: 'L1',
        sourceTurns,
        frameId,
        element: targetNode.name,
      },
      input,
    );
  }

  // 7. Show / hide price toggle (click checkbox, L1)
  const hidePriceRe =
    /^(?:请|帮我|麻烦)?\s*(?:隐藏价格|把价格隐藏(?:掉)?|将价格隐藏|关闭显示价格|取消显示价格|不显示价格|关闭价格(?:显示)?|hide\s+price)$/i;
  const showPriceRe =
    /^(?:请|帮我|麻烦)?\s*(?:显示价格|把价格显示(?:出来)?|将价格显示|开启显示价格|打开显示价格|勾选显示价格|开启价格(?:显示)?|show\s+price)$/i;

  if (hidePriceRe.test(normalized) || showPriceRe.test(normalized)) {
    const desiredChecked = showPriceRe.test(normalized);
    const priceCheckbox = findNode(nodes, ['checkbox', 'switch'], '显示价格');
    if (!priceCheckbox) {
      return {
        status: 'clarify',
        code: 'TARGET_NOT_IN_SNAPSHOT',
        reason: '当前无障碍树快照中未找到 "显示价格" 复选框，拒绝执行。',
        originalText: input.text,
      };
    }
    if (priceCheckbox.checked === desiredChecked) {
      return {
        status: 'clarify',
        code: 'ALREADY_IN_TARGET_STATE',
        reason: `"显示价格" 当前已处于${desiredChecked ? '开启' : '隐藏'}状态，无需重复切换。`,
        originalText: input.text,
      };
    }
    return buildValidatedResult(
      {
        track: 'browser',
        intent: 'click',
        targetRef: priceCheckbox.ref,
        expectedChecked: desiredChecked,
        risk: 'L1',
        sourceTurns,
        frameId,
        element: priceCheckbox.name,
      },
      input,
    );
  }

  // 8. Required field toggles (手机号必填 / 公司名称必填 / generic 开启|关闭必填)
  const requiredToggleSpecific =
    /^(?:请|帮我|麻烦)?\s*(开启|打开|勾选|启用|关闭|取消勾选|取消|禁用)\s*(手机号|手机|公司名称|公司)(?:必填)?$/.exec(
      normalized,
    ) ??
    /^(?:请|帮我|麻烦)?\s*(?:把|将)?\s*(手机号|手机|公司名称|公司)\s*(?:设为|设置为|改成|改为)\s*(必填|选填|非必填)$/.exec(
      normalized,
    );

  if (requiredToggleSpecific) {
    let fieldAlias: string;
    let desiredChecked: boolean;

    if (
      requiredToggleSpecific[1] === '手机号' ||
      requiredToggleSpecific[1] === '手机' ||
      requiredToggleSpecific[1] === '公司名称' ||
      requiredToggleSpecific[1] === '公司'
    ) {
      fieldAlias = requiredToggleSpecific[1];
      desiredChecked = requiredToggleSpecific[2] === '必填';
    } else {
      const verb = requiredToggleSpecific[1];
      fieldAlias = requiredToggleSpecific[2];
      desiredChecked = ['开启', '打开', '勾选', '启用'].includes(verb);
    }

    const targetName = fieldAlias.startsWith('手机') ? '手机号必填' : '公司名称必填';
    const checkbox = findNode(nodes, ['checkbox', 'switch'], targetName);
    if (!checkbox) {
      return {
        status: 'clarify',
        code: 'TARGET_NOT_IN_SNAPSHOT',
        reason: `当前无障碍树快照中未找到 "${targetName}" 复选框，拒绝执行。`,
        originalText: input.text,
      };
    }
    if (checkbox.checked === desiredChecked) {
      return {
        status: 'clarify',
        code: 'ALREADY_IN_TARGET_STATE',
        reason: `"${targetName}" 当前已处于${desiredChecked ? '必填' : '选填'}状态，无需重复切换。`,
        originalText: input.text,
      };
    }

    return buildValidatedResult(
      {
        track: 'browser',
        intent: 'click',
        targetRef: checkbox.ref,
        expectedChecked: desiredChecked,
        risk: 'L1',
        sourceTurns,
        frameId,
        element: checkbox.name,
      },
      input,
    );
  }

  // Generic "开启必填" / "关闭必填": only resolve if unambiguous (1 candidate in snapshot needing transition)
  const genericRequiredMatch = /^(?:请|帮我|麻烦)?\s*(开启|打开|关闭|取消)\s*必填$/.exec(normalized);
  if (genericRequiredMatch) {
    const desiredChecked = genericRequiredMatch[1] === '开启' || genericRequiredMatch[1] === '打开';
    const requiredNodes = nodes.filter(
      (n) => (n.role === 'checkbox' || n.role === 'switch') && n.name.includes('必填'),
    );
    if (requiredNodes.length === 0) {
      return {
        status: 'clarify',
        code: 'TARGET_NOT_IN_SNAPSHOT',
        reason: '当前快照中未找到任何必填复选框。',
        originalText: input.text,
      };
    }
    const actionable = requiredNodes.filter((n) => n.checked !== desiredChecked);
    if (actionable.length === 0) {
      return {
        status: 'clarify',
        code: 'ALREADY_IN_TARGET_STATE',
        reason: `所有必填项均已处于${desiredChecked ? '开启' : '关闭'}状态。`,
        originalText: input.text,
      };
    }
    if (actionable.length > 1) {
      return {
        status: 'clarify',
        code: 'AMBIGUOUS_TARGET',
        reason: `存在多个可切换的必填项（${actionable.map((n) => n.name).join('、')}），请明确指明字段名。`,
        originalText: input.text,
      };
    }
    const chosen = actionable[0];
    return buildValidatedResult(
      {
        track: 'browser',
        intent: 'click',
        targetRef: chosen.ref,
        expectedChecked: desiredChecked,
        risk: 'L1',
        sourceTurns,
        frameId,
        element: chosen.name,
      },
      input,
    );
  }

  // 9. Catch incomplete "把 X 改成" missing value or unknown field
  const incompleteEditMatch = /^(?:把|将)\s*(\S+)\s*(?:改成|改为|修改成|修改为|设为|换成)\s*$/.exec(normalized);
  if (incompleteEditMatch) {
    return {
      status: 'clarify',
      code: 'MISSING_PARAMETER',
      reason: `指令缺少修改目标值（"${incompleteEditMatch[1]}" 要改成什么？）。`,
      originalText: input.text,
    };
  }

  const unknownTargetEditMatch = /^(?:把|将)\s*(.+?)\s*(?:改成|改为|修改成|修改为|设为|换成)\s*(.+)$/.exec(normalized);
  if (unknownTargetEditMatch) {
    return {
      status: 'clarify',
      code: 'TARGET_NOT_IN_SNAPSHOT',
      reason: `未知目标字段 "${unknownTargetEditMatch[1].trim()}"，当前仅支持主标题、副标题、价格文案、按钮文案、按钮颜色、显示价格及必填开关。`,
      originalText: input.text,
    };
  }

  // 10. Default fallback: unknown intent -> refuse and request clarification
  return {
    status: 'clarify',
    code: 'UNKNOWN_INTENT',
    reason: `无法将 "${rawText}" 解析为白名单内的轨道 A 语义动作，请明确说明目标字段与修改内容。`,
    originalText: input.text,
  };
}
