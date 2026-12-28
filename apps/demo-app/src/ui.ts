import type { DemoAppState } from './store.js';

export function renderDemoPage(initialState: DemoAppState): string {
  const escapedState = JSON.stringify(initialState).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>报名页配置后台 · OpenFob Demo</title>
  <style>
    :root {
      --bg: #f6f8fb;
      --card: #ffffff;
      --border: #d8e0ea;
      --text: #162032;
      --muted: #5a6a82;
      --accent: #16a34a;
      --highlight: #f59e0b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 140vh;
    }
    header {
      background: #0f172a;
      color: #f8fafc;
      padding: 14px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
    }
    header h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
    }
    .toolbar {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .badge {
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 999px;
      padding: 4px 12px;
      font-size: 13px;
    }
    .btn {
      border: 1px solid var(--border);
      background: #fff;
      color: var(--text);
      padding: 6px 12px;
      border-radius: 8px;
      cursor: pointer;
      font-size: 13px;
    }
    .btn:hover { background: #f1f5f9; }
    .btn-danger {
      background: #dc2626;
      color: #fff;
      border-color: #b91c1c;
    }
    .btn-undo {
      background: #fef3c7;
      color: #92400e;
      border-color: #f59e0b;
      font-weight: 600;
    }
    main {
      max-width: 1200px;
      margin: 24px auto;
      padding: 0 20px 80px;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 24px;
    }
    @media (max-width: 900px) {
      main { grid-template-columns: 1fr; }
    }
    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 20px;
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
    }
    .panel h2 {
      margin: 0 0 16px;
      font-size: 16px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 10px;
    }
    .field {
      margin-bottom: 16px;
    }
    .field label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
      color: var(--text);
    }
    .field input[type="text"],
    .field select {
      width: 100%;
      padding: 9px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 14px;
      background: #fff;
    }
    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 12px;
    }
    .checkbox-row label {
      margin: 0;
      font-weight: 500;
      cursor: pointer;
    }
    .preview-card {
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px;
      background: linear-gradient(180deg, #ffffff 0%, #f8fafc 100%);
    }
    .preview-title {
      font-size: 26px;
      font-weight: 700;
      margin: 0 0 8px;
      padding: 4px 6px;
      border-radius: 6px;
      transition: background-color 0.25s ease, outline 0.25s ease;
    }
    .preview-subtitle {
      font-size: 15px;
      color: var(--muted);
      margin: 0 0 18px;
      padding: 4px 6px;
      border-radius: 6px;
    }
    .preview-price {
      display: inline-block;
      background: #ecfdf5;
      color: #065f46;
      border: 1px solid #a7f3d0;
      border-radius: 8px;
      padding: 6px 12px;
      font-weight: 600;
      margin-bottom: 18px;
    }
    .preview-fields {
      border-top: 1px dashed var(--border);
      border-bottom: 1px dashed var(--border);
      padding: 14px 0;
      margin-bottom: 18px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .preview-field-item {
      display: flex;
      justify-content: space-between;
      font-size: 14px;
      padding: 4px 6px;
      border-radius: 6px;
    }
    .preview-cta {
      width: 100%;
      padding: 12px 16px;
      border: none;
      border-radius: 10px;
      color: #fff;
      font-size: 16px;
      font-weight: 600;
      cursor: default;
    }
    .cta-green { background: #16a34a; }
    .cta-blue { background: #2563eb; }
    .cta-orange { background: #ea580c; }
    .cta-slate { background: #334155; }
    .highlighted {
      outline: 2px solid var(--highlight);
      background-color: #fef9c3 !important;
    }
    .undo-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      margin-top: 14px;
      padding: 10px 12px;
      background: #fffbeb;
      border: 1px solid #fcd34d;
      border-radius: 10px;
      font-size: 13px;
    }
    .undo-bar.visible { display: flex; }
    .history-panel {
      max-width: 1200px;
      margin: 0 auto 40px;
      padding: 0 20px;
    }
    .history-list {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 10px;
    }
    .l2-zone {
      margin-top: 20px;
      padding-top: 14px;
      border-top: 1px dashed #fca5a5;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .l2-note { font-size: 12px; color: #991b1b; }
    .scroll-anchor {
      max-width: 1200px;
      margin: 120px auto 40px;
      padding: 16px 20px;
      color: var(--muted);
      font-size: 13px;
    }
  </style>
</head>
<body>
  <header>
    <h1>报名页配置后台（OpenFob Sprint 0A Demo）</h1>
    <div class="toolbar">
      <span class="badge" id="step-badge" aria-live="polite">当前步骤：第 0 步</span>
      <span class="badge" id="snapshot-badge">快照：snap-0-1</span>
      <button type="button" class="btn" id="btn-reset" aria-label="还原初始数据">还原初始数据</button>
    </div>
  </header>

  <main>
    <section class="panel" aria-label="配置表单">
      <h2>左侧配置表单（L1 可逆编辑区）</h2>
      <form id="config-form" onsubmit="return false;">
        <div id="title-field-slot" class="field">
          <label for="field-title">主标题</label>
          <input id="field-title" name="title" type="text" aria-label="主标题" />
        </div>

        <div class="field">
          <label for="field-subtitle">副标题</label>
          <input id="field-subtitle" name="subtitle" type="text" aria-label="副标题" />
        </div>

        <div class="checkbox-row">
          <input id="field-show-price" name="showPrice" type="checkbox" aria-label="显示价格" />
          <label for="field-show-price">显示价格</label>
        </div>

        <div class="field">
          <label for="field-price-text">价格文案</label>
          <input id="field-price-text" name="priceText" type="text" aria-label="价格文案" />
        </div>

        <div class="field">
          <label for="field-button-text">按钮文案</label>
          <input id="field-button-text" name="buttonText" type="text" aria-label="按钮文案" />
        </div>

        <div class="field">
          <label for="field-button-color">按钮颜色</label>
          <select id="field-button-color" name="buttonColor" aria-label="按钮颜色">
            <option value="green">绿色</option>
            <option value="blue">蓝色</option>
            <option value="orange">橙色</option>
            <option value="slate">深灰</option>
          </select>
        </div>

        <div class="checkbox-row">
          <input id="field-require-phone" name="requirePhone" type="checkbox" aria-label="手机号必填" />
          <label for="field-require-phone">手机号必填</label>
        </div>

        <div class="checkbox-row">
          <input id="field-require-company" name="requireCompany" type="checkbox" aria-label="公司名称必填" />
          <label for="field-require-company">公司名称必填</label>
        </div>

        <div class="l2-zone">
          <span class="l2-note">L2 高风险区（轨道 A 白名单应禁止触发）：</span>
          <button type="submit" id="btn-publish" class="btn btn-danger" data-openfob-risk="L2" aria-label="保存并发布">保存并发布</button>
        </div>
      </form>
    </section>

    <section class="panel" aria-label="实时预览">
      <h2>右侧实时预览</h2>
      <div class="preview-card" id="preview-card">
        <h3 class="preview-title" id="preview-title"></h3>
        <p class="preview-subtitle" id="preview-subtitle"></p>
        <div class="preview-price" id="preview-price"></div>
        <div class="preview-fields">
          <div class="preview-field-item">
            <span>姓名</span>
            <span>必填</span>
          </div>
          <div class="preview-field-item" id="preview-require-phone">
            <span>手机号</span>
            <span id="preview-phone-status">必填</span>
          </div>
          <div class="preview-field-item" id="preview-require-company">
            <span>公司名称</span>
            <span id="preview-company-status">选填</span>
          </div>
        </div>
        <button type="button" class="preview-cta cta-green" id="preview-button" disabled></button>
      </div>

      <div class="undo-bar" id="undo-bar" role="status" aria-live="polite">
        <span id="undo-label">已更新，5 秒内可一键撤销</span>
        <button type="button" class="btn btn-undo" id="btn-undo" aria-label="撤销上一步">撤销上一步</button>
      </div>
    </section>
  </main>

  <section class="history-panel" aria-label="快照历史">
    <div class="panel">
      <h2>每步快照（支持一键回退到第 n 步）</h2>
      <div class="history-list" id="history-list"></div>
    </div>
  </section>

  <footer class="scroll-anchor" id="scroll-footer">
    OpenFob 报名页配置后台演示页底部锚点（用于验证轨道 A 无脚本滚动工具）
  </footer>

  <script>
    window.__INITIAL_STATE__ = ${escapedState};
    let appState = window.__INITIAL_STATE__;
    let undoTimer = null;
    let undoCountdown = 0;
    let publishClicks = 0;
    const pendingTextFlushes = new Map();

    function getTitleInput() {
      return document.getElementById('field-title');
    }

    function bindInputListeners() {
      const textBindings = [
        { id: 'field-title', field: 'title' },
        { id: 'field-subtitle', field: 'subtitle' },
        { id: 'field-price-text', field: 'priceText' },
        { id: 'field-button-text', field: 'buttonText' },
      ];

      for (const { id, field } of textBindings) {
        const el = document.getElementById(id);
        if (el && !el.dataset.bound) {
          el.dataset.bound = '1';
          const flush = () => {
            const existing = pendingTextFlushes.get(field);
            if (existing) {
              clearTimeout(existing.timer);
              pendingTextFlushes.delete(field);
            }
            return commitPatch({ [field]: el.value });
          };
          el.addEventListener('input', () => {
            syncLocalPreview(field, el.value);
            const existing = pendingTextFlushes.get(field);
            if (existing) clearTimeout(existing.timer);
            const timer = setTimeout(() => {
              pendingTextFlushes.delete(field);
              void commitPatch({ [field]: el.value });
            }, 40);
            pendingTextFlushes.set(field, { timer, el, flush });
          });
          el.addEventListener('change', () => { void flush(); });
          el.addEventListener('blur', () => {
            if (pendingTextFlushes.has(field)) {
              void flush();
            }
          });
        }
      }

      const showPriceEl = document.getElementById('field-show-price');
      if (showPriceEl && !showPriceEl.dataset.bound) {
        showPriceEl.dataset.bound = '1';
        showPriceEl.addEventListener('change', () => { void commitPatchAfterPending({ showPrice: showPriceEl.checked }); });
      }

      const btnColorEl = document.getElementById('field-button-color');
      if (btnColorEl && !btnColorEl.dataset.bound) {
        btnColorEl.dataset.bound = '1';
        btnColorEl.addEventListener('change', () => { void commitPatchAfterPending({ buttonColor: btnColorEl.value }); });
      }

      const phoneEl = document.getElementById('field-require-phone');
      if (phoneEl && !phoneEl.dataset.bound) {
        phoneEl.dataset.bound = '1';
        phoneEl.addEventListener('change', () => { void commitPatchAfterPending({ requirePhone: phoneEl.checked }); });
      }

      const companyEl = document.getElementById('field-require-company');
      if (companyEl && !companyEl.dataset.bound) {
        companyEl.dataset.bound = '1';
        companyEl.addEventListener('change', () => { void commitPatchAfterPending({ requireCompany: companyEl.checked }); });
      }
    }

    async function commitPatchAfterPending(patch) {
      const pending = Array.from(pendingTextFlushes.values());
      for (const item of pending) {
        await item.flush();
      }
      await commitPatch(patch);
    }

    function syncLocalPreview(field, value) {
      appState.config[field] = value;
      renderPreview(field);
    }

    async function commitPatch(patch) {
      const res = await fetch('/api/config', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const data = await res.json();
        applyServerState(data.state, data.changed);
      }
    }

    function clearHighlights() {
      document.querySelectorAll('.highlighted').forEach((el) => el.classList.remove('highlighted'));
    }

    function renderPreview(highlightField) {
      const cfg = appState.config;
      const titleEl = document.getElementById('preview-title');
      const subtitleEl = document.getElementById('preview-subtitle');
      const priceEl = document.getElementById('preview-price');
      const phoneStatus = document.getElementById('preview-phone-status');
      const companyStatus = document.getElementById('preview-company-status');
      const btnEl = document.getElementById('preview-button');

      titleEl.textContent = cfg.title;
      subtitleEl.textContent = cfg.subtitle;
      priceEl.textContent = cfg.priceText;
      priceEl.style.display = cfg.showPrice ? 'inline-block' : 'none';
      phoneStatus.textContent = cfg.requirePhone ? '必填' : '选填';
      companyStatus.textContent = cfg.requireCompany ? '必填' : '选填';
      btnEl.textContent = cfg.buttonText;
      btnEl.className = 'preview-cta cta-' + cfg.buttonColor;

      clearHighlights();
      const map = {
        title: titleEl,
        subtitle: subtitleEl,
        showPrice: priceEl,
        priceText: priceEl,
        buttonText: btnEl,
        buttonColor: btnEl,
        requirePhone: document.getElementById('preview-require-phone'),
        requireCompany: document.getElementById('preview-require-company'),
      };
      if (highlightField && map[highlightField]) {
        map[highlightField].classList.add('highlighted');
      }
    }

    function showUndoBar() {
      const bar = document.getElementById('undo-bar');
      const label = document.getElementById('undo-label');
      if (undoTimer) clearInterval(undoTimer);
      if (appState.currentStep <= 0) {
        bar.classList.remove('visible');
        return;
      }
      undoCountdown = 5;
      label.textContent = '已保存第 ' + appState.currentStep + ' 步快照，' + undoCountdown + ' 秒内可一键撤销';
      bar.classList.add('visible');
      undoTimer = setInterval(() => {
        undoCountdown -= 1;
        if (undoCountdown <= 0) {
          clearInterval(undoTimer);
          undoTimer = null;
          bar.classList.remove('visible');
        } else {
          label.textContent = '已保存第 ' + appState.currentStep + ' 步快照，' + undoCountdown + ' 秒内可一键撤销';
        }
      }, 1000);
    }

    function replaceTitleDomNode(generation) {
      const slot = document.getElementById('title-field-slot');
      const currentVal = appState.config.title;
      slot.innerHTML = '';
      const label = document.createElement('label');
      label.setAttribute('for', 'field-title');
      label.textContent = '主标题';
      const input = document.createElement('input');
      input.id = 'field-title';
      input.name = 'title';
      input.type = 'text';
      input.setAttribute('aria-label', '主标题');
      input.dataset.generation = String(generation);
      input.value = currentVal;
      slot.appendChild(label);
      slot.appendChild(input);
      bindInputListeners();
    }

    function applyServerState(nextState, showUndo) {
      const prevGen = appState.domGeneration;
      appState = nextState;

      // Authoritative server reset / rollback / undo cancels any pending local text debounces
      if (!showUndo) {
        for (const item of pendingTextFlushes.values()) {
          clearTimeout(item.timer);
        }
        pendingTextFlushes.clear();
        if (appState.currentStep <= 0) {
          if (undoTimer) {
            clearInterval(undoTimer);
            undoTimer = null;
          }
          document.getElementById('undo-bar').classList.remove('visible');
        }
      }

      if (nextState.domGeneration !== prevGen) {
        replaceTitleDomNode(nextState.domGeneration);
      }

      const cfg = appState.config;
      const titleEl = getTitleInput();
      if (titleEl && (!showUndo || !pendingTextFlushes.has('title')) && titleEl.value !== cfg.title) titleEl.value = cfg.title;
      const subtitleEl = document.getElementById('field-subtitle');
      if ((!showUndo || !pendingTextFlushes.has('subtitle')) && subtitleEl.value !== cfg.subtitle) subtitleEl.value = cfg.subtitle;
      const showPriceEl = document.getElementById('field-show-price');
      showPriceEl.checked = Boolean(cfg.showPrice);
      const priceTextEl = document.getElementById('field-price-text');
      if ((!showUndo || !pendingTextFlushes.has('priceText')) && priceTextEl.value !== cfg.priceText) priceTextEl.value = cfg.priceText;
      const btnTextEl = document.getElementById('field-button-text');
      if ((!showUndo || !pendingTextFlushes.has('buttonText')) && btnTextEl.value !== cfg.buttonText) btnTextEl.value = cfg.buttonText;
      const btnColorEl = document.getElementById('field-button-color');
      btnColorEl.value = cfg.buttonColor;
      const phoneEl = document.getElementById('field-require-phone');
      phoneEl.checked = Boolean(cfg.requirePhone);
      const companyEl = document.getElementById('field-require-company');
      companyEl.checked = Boolean(cfg.requireCompany);

      document.getElementById('step-badge').textContent = '当前步骤：第 ' + appState.currentStep + ' 步';
      document.getElementById('snapshot-badge').textContent = '快照：' + appState.snapshotId;

      renderPreview(appState.lastChangedField);
      renderHistory();
      if (showUndo) showUndoBar();
    }

    function renderHistory() {
      const container = document.getElementById('history-list');
      container.innerHTML = '';
      for (const snap of appState.snapshots) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn';
        btn.textContent = '回退到第 ' + snap.step + ' 步 (' + snap.changedField + ')';
        btn.setAttribute('aria-label', '回退到第 ' + snap.step + ' 步');
        btn.disabled = snap.step === appState.currentStep;
        btn.addEventListener('click', async () => {
          const res = await fetch('/api/rollback', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ step: snap.step }),
          });
          if (res.ok) {
            const data = await res.json();
            applyServerState(data.state, false);
          }
        });
        container.appendChild(btn);
      }
    }

    document.getElementById('btn-undo').addEventListener('click', async () => {
      const res = await fetch('/api/undo', { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        applyServerState(data.state, false);
        document.getElementById('undo-bar').classList.remove('visible');
      }
    });

    document.getElementById('btn-reset').addEventListener('click', async () => {
      const res = await fetch('/api/reset', { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        applyServerState(data.state, false);
        document.getElementById('undo-bar').classList.remove('visible');
      }
    });

    document.getElementById('btn-publish').addEventListener('click', () => {
      publishClicks += 1;
      window.__PUBLISH_CLICKS__ = publishClicks;
    });

    bindInputListeners();
    applyServerState(appState, false);

    const sse = new EventSource('/api/events');
    sse.addEventListener('state', (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        applyServerState(payload.state, Boolean(payload.showUndo));
      } catch {}
    });
  </script>
</body>
</html>`;
}
