import { state, getActiveWorkspace } from '../store.js';

const SOURCES = [
  { key: 'jira', label: 'Jira (CSV)', accept: '.csv,.txt' },
  { key: 'asana', label: 'Asana (CSV)', accept: '.csv,.txt' },
  { key: 'trello', label: 'Trello (JSON)', accept: '.json' },
  { key: 'csv', label: 'CSV 試算表', accept: '.csv,.txt' },
];

const SAMPLES = {
  jira: `Issue key,Summary,Status,Assignee,Priority,Labels,Due date,Description,Comment
CAD-101,重構結帳 API 錯誤重試機制,In Progress,林宏儒,High,"後端,金流",2026-12-08,統一 5xx 指數退避與冪等鍵,2026/12/01 林宏儒：已補上 idempotency-key 規格
CAD-102,新版看板鍵盤無障礙聚焦檢查,To Do,陳怡君,Normal,"前端,A11y",2026-12-10,驗證 Tab 與 Esc 操作順序,2026/12/01 陳怡君：比照 Modern Web Guidance 檢核
CAD-103,完成新加坡區資料庫備份演練,Done,吳姵瑄,Urgent,"SRE,資安",2026-12-03,RPO < 5 分鐘驗證完成,2026/12/01 吳姵瑄：演練通過並留存稽核紀錄`,

  asana: `Task ID,Name,Section/Column,Assignee,Due Date,Tags,Notes
AS-8801,Q4 客戶案例頁面文案定稿,Doing,陳怡君,2026-12-07,"行銷,文案",補上北極光設計與海線物流實測數據
AS-8802,設計團隊非同步週報範本,To Do,吳姵瑄,2026-12-11,"營運,摘要",統整昨日完成、卡關項與待拍板清單
AS-8803,導入客戶名單欄位清理,Completed,林宏儒,2026-12-02,"資料",已完成去重與格式標準化`,

  trello: JSON.stringify(
    {
      name: '產品改版 Trello 看板',
      lists: [
        { id: 'l1', name: 'To Do' },
        { id: 'l2', name: 'Doing' },
        { id: 'l3', name: 'Done' },
      ],
      cards: [
        {
          shortLink: 'trA12',
          idList: 'l2',
          name: '優化行動版漢堡選單動畫與點擊熱區',
          desc: '確保觸控目標不小於 48px',
          due: '2026-12-09T10:00:00.000Z',
          labels: [{ name: '行動端' }, { name: 'UI' }],
        },
        {
          shortLink: 'trB34',
          idList: 'l1',
          name: '整理 Slack 通知降噪規則文件',
          desc: '僅推送待拍板決策至 #product-decisions',
          due: '2026-12-12T10:00:00.000Z',
          labels: [{ name: '整合' }],
        },
        {
          shortLink: 'trC56',
          idList: 'l3',
          name: '建立 14 天試用自動降級 Starter 規格',
          desc: '期滿不扣款且保留 90 天資料',
          due: '2026-12-01T10:00:00.000Z',
          labels: [{ name: '計費' }],
        },
      ],
      actions: [
        {
          type: 'commentCard',
          memberCreator: { fullName: '陳怡君' },
          data: { card: { shortLink: 'trA12' }, text: '已於 iOS Safari 實機驗證過點擊區域' },
        },
      ],
    },
    null,
    2
  ),

  csv: `外部編號,標題,狀態,負責人,標籤,開始日,截止日,優先級,留言
CSV-01,確認企業版日本區資料落地架構,進行中,林宏儒,"企業版,架構",2026-12-02,2026-12-09,高,需確認法遵稽核匯出格式
CSV-02,製作新團隊 10 分鐘導入引導卡,待辦,陳怡君,"成長,產品",2026-12-04,2026-12-12,一般,保留 30 天原系統對照說明
CSV-03,盤點現有週會清單並轉為非同步摘要,完成,吳姵瑄,"營運",2026-11-28,2026-12-01,一般,已取消每週一早上 40 分鐘例會`,
};

let draftSource = 'jira';
let draftRaw = SAMPLES.jira;
let draftSourceName = 'Jira 匯入批次';

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      continue;
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function findColIdx(headers, patterns) {
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i].toLowerCase().trim();
    if (patterns.some((p) => p.test(h))) return i;
  }
  return -1;
}

function parseSourcePayload(sourceType, rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return { items: [], mapping: {}, error: '' };

  if (sourceType === 'trello' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const json = JSON.parse(trimmed);
      if (Array.isArray(json.cards)) {
        const listMap = new Map((json.lists || []).map((l) => [l.id, l.name]));
        const commentsByCard = new Map();
        for (const act of json.actions || []) {
          if (act.type === 'commentCard' && act.data?.card?.shortLink && act.data?.text) {
            const k = act.data.card.shortLink;
            if (!commentsByCard.has(k)) commentsByCard.set(k, []);
            commentsByCard.get(k).push(`${act.memberCreator?.fullName || '成員'}：${act.data.text}`);
          }
        }
        const items = json.cards.map((c, idx) => ({
          externalKey: c.shortLink || `TRELLO-${idx + 1}`,
          title: c.name || '',
          status: listMap.get(c.idList) || 'todo',
          assignee: '',
          priority: 'normal',
          labels: (c.labels || []).map((l) => l.name || l).filter(Boolean),
          dueDate: c.due ? String(c.due).slice(0, 10) : '',
          description: c.desc || '',
          comments: commentsByCard.get(c.shortLink) || [],
        }));
        return {
          items,
          mapping: { source: 'Trello JSON', title: 'cards[].name', status: 'lists[].name', labels: 'cards[].labels', comments: 'actions[commentCard]' },
          error: '',
        };
      }
      if (Array.isArray(json)) {
        const items = json.map((r, idx) => ({
          externalKey: r.key || r.id || `${sourceType.toUpperCase()}-${idx + 1}`,
          title: r.title || r.summary || r.name || '',
          status: r.status || r.column || 'todo',
          assignee: r.assignee || r.owner || '',
          priority: r.priority || 'normal',
          labels: Array.isArray(r.labels) ? r.labels : String(r.labels || '').split(/[,，]+/).filter(Boolean),
          dueDate: r.dueDate || r.due || '',
          description: r.description || r.notes || '',
          comments: r.comments || [],
        }));
        return { items, mapping: { source: 'JSON Array' }, error: '' };
      }
      return { items: [], mapping: {}, error: 'JSON 格式需為 Trello 匯出檔（含 cards 陣列）或任務陣列。' };
    } catch {
      if (sourceType === 'trello') {
        return { items: [], mapping: {}, error: 'Trello 匯入請貼上或上傳有效的 JSON 檔案。' };
      }
    }
  }

  const rows = parseCsvRows(trimmed);
  if (rows.length < 2) {
    return { items: [], mapping: {}, error: 'CSV 至少需要標題列與 1 筆資料列。' };
  }

  const headers = rows[0];
  const idxTitle = findColIdx(headers, [/^(title|summary|name|task|標題|任務|名稱)/]);
  const idxKey = findColIdx(headers, [/^(issue key|key|task id|id|外部編號|編號)/]);
  const idxStatus = findColIdx(headers, [/^(status|section|column|list|狀態|欄位)/]);
  const idxAssignee = findColIdx(headers, [/^(assignee|owner|負責人|指派)/]);
  const idxPriority = findColIdx(headers, [/^(priority|優先)/]);
  const idxLabels = findColIdx(headers, [/^(labels?|tags?|標籤)/]);
  const idxStart = findColIdx(headers, [/^(start|開始)/]);
  const idxDue = findColIdx(headers, [/^(due|deadline|截止|到期)/]);
  const idxDesc = findColIdx(headers, [/^(desc|notes?|說明|描述)/]);
  const idxComment = findColIdx(headers, [/^(comment|留言|備註)/]);

  const titleCol = idxTitle >= 0 ? idxTitle : 0;
  const mapping = {
    title: headers[titleCol] || '第 1 欄',
    status: idxStatus >= 0 ? headers[idxStatus] : '預設（待辦）',
    assignee: idxAssignee >= 0 ? headers[idxAssignee] : '未對應',
    labels: idxLabels >= 0 ? headers[idxLabels] : '未對應',
    dueDate: idxDue >= 0 ? headers[idxDue] : '自動排程',
    comments: idxComment >= 0 ? headers[idxComment] : '未對應',
  };

  const items = rows.slice(1).map((r, i) => ({
    externalKey: idxKey >= 0 ? r[idxKey] || '' : `${sourceType.toUpperCase()}-${i + 1}`,
    title: r[titleCol] || '',
    status: idxStatus >= 0 ? r[idxStatus] || 'todo' : 'todo',
    assignee: idxAssignee >= 0 ? r[idxAssignee] || '' : '',
    priority: idxPriority >= 0 ? r[idxPriority] || 'normal' : 'normal',
    labels: idxLabels >= 0 ? String(r[idxLabels] || '').split(/[,，;；]+/).map((x) => x.trim()).filter(Boolean) : [],
    startDate: idxStart >= 0 ? r[idxStart] || '' : '',
    dueDate: idxDue >= 0 ? r[idxDue] || '' : '',
    description: idxDesc >= 0 ? r[idxDesc] || '' : '',
    comments: idxComment >= 0 && r[idxComment] ? [r[idxComment]] : [],
  }));

  return { items: items.filter((it) => it.title), mapping, error: '' };
}

function formatTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString('zh-TW', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function renderImportsPanel(container, handlers) {
  const ws = getActiveWorkspace();
  const impState = state.importsState;
  const rec = state.reconcileDetail;

  if (!ws) {
    container.innerHTML = '<div class="empty-state">請先選擇工作區。</div>';
    return;
  }

  const parsed = parseSourcePayload(draftSource, draftRaw);

  const grid = document.createElement('div');
  grid.className = 'digest-grid';

  /* ===== Left: Import Wizard ===== */
  const wizCard = document.createElement('section');
  wizCard.className = 'panel-card';
  wizCard.innerHTML = `
    <div>
      <h2>匯入精靈（Jira / Asana / Trello / CSV）</h2>
      <p class="panel-card__sub">
        自動套用欄位對應規則，保留負責人、標籤、截止日與留言。匯入後自動開啟 30 天原系統對照期，確認無漏資料再正式切換。
      </p>
    </div>
  `;

  // Source pills
  const srcRow = document.createElement('div');
  srcRow.className = 'filter-pills';
  for (const s of SOURCES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `filter-pill${draftSource === s.key ? ' filter-pill--active' : ''}`;
    btn.textContent = s.label;
    btn.addEventListener('click', () => {
      draftSource = s.key;
      draftSourceName = `${s.key.toUpperCase()} 匯入批次`;
      draftRaw = SAMPLES[s.key];
      renderImportsPanel(container, handlers);
    });
    srcRow.appendChild(btn);
  }
  wizCard.appendChild(srcRow);

  const form = document.createElement('form');
  form.className = 'form-grid';
  form.id = 'importWizardForm';

  const projOptions = [
    `<option value="${esc(state.activeProjectId || '')}">匯入至目前專案（${esc(state.board?.project?.name || '目前專案')}）</option>`,
    '<option value="__new__">+ 建立新專案來承接這批匯入資料</option>',
    ...(state.projects || [])
      .filter((p) => p.id !== state.activeProjectId)
      .map((p) => `<option value="${esc(p.id)}">匯入至：${esc(p.name)}</option>`),
  ].join('');

  form.innerHTML = `
    <div class="field-row">
      <div class="field">
        <label for="impTargetProj">匯入目標專案</label>
        <select id="impTargetProj">${projOptions}</select>
      </div>
      <div class="field">
        <label for="impSourceName">本次匯入批次名稱</label>
        <input id="impSourceName" type="text" value="${esc(draftSourceName)}" maxlength="100" required>
      </div>
    </div>

    <div class="field">
      <div class="field__head" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <label for="impRawText">貼上匯出內容或上傳檔案</label>
        <div style="display:flex;gap:8px;align-items:center">
          <button type="button" id="btnLoadSample" class="text-btn">重新載入 ${esc(draftSource.toUpperCase())} 範例</button>
          <label class="text-btn" style="cursor:pointer">
            上傳本機檔案
            <input id="impFileInput" type="file" accept=".csv,.json,.txt" hidden>
          </label>
        </div>
      </div>
      <textarea id="impRawText" rows="6" style="font-family:ui-monospace,Consolas,monospace;font-size:0.8125rem">${esc(draftRaw)}</textarea>
    </div>

    ${
      parsed.error
        ? `<div class="auth-notice auth-notice--error" style="padding:10px 12px;border-radius:10px;border:2px solid #EA580C;background:#FFF7ED;color:#9A3412;font-size:0.875rem;font-weight:700">${esc(parsed.error)}</div>`
        : `
          <div class="mapping-box">
            <div class="mapping-box__head">
              <strong>自動欄位對應預覽（偵測到 ${parsed.items.length} 筆任務）</strong>
              <span class="field__hint">標題：${esc(parsed.mapping.title || '-')} · 狀態：${esc(parsed.mapping.status || '-')} · 截止日：${esc(parsed.mapping.dueDate || '-')}</span>
            </div>
            <div class="preview-table-wrap">
              <table class="preview-table">
                <thead><tr><th>編號</th><th>任務標題</th><th>狀態</th><th>負責人</th><th>截止日</th><th>留言</th></tr></thead>
                <tbody>
                  ${parsed.items
                    .slice(0, 5)
                    .map(
                      (it) => `<tr>
                        <td>${esc(it.externalKey)}</td>
                        <td>${esc(it.title)}</td>
                        <td>${esc(it.status)}</td>
                        <td>${esc(it.assignee || '-')}</td>
                        <td>${esc(it.dueDate || '自動')}</td>
                        <td>${it.comments?.length || 0}</td>
                      </tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>
        `
    }

    <button id="btnRunImport" class="btn btn--primary" type="submit" ${parsed.items.length === 0 || !impState?.canImport ? 'disabled' : ''}>
      匯入 ${parsed.items.length} 筆任務並啟動 30 天對照期
    </button>
  `;

  form.querySelector('#btnLoadSample').addEventListener('click', () => {
    draftRaw = SAMPLES[draftSource];
    renderImportsPanel(container, handlers);
  });

  form.querySelector('#impRawText').addEventListener('input', (e) => {
    draftRaw = e.target.value;
  });
  form.querySelector('#impRawText').addEventListener('blur', () => {
    renderImportsPanel(container, handlers);
  });

  form.querySelector('#impSourceName').addEventListener('input', (e) => {
    draftSourceName = e.target.value;
  });

  form.querySelector('#impFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    draftSourceName = file.name.replace(/\.[^.]+$/, '');
    const reader = new FileReader();
    reader.onload = () => {
      draftRaw = String(reader.result || '');
      renderImportsPanel(container, handlers);
    };
    reader.readAsText(file);
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const latest = parseSourcePayload(draftSource, form.querySelector('#impRawText').value);
    if (latest.items.length === 0) return;
    const targetProj = form.querySelector('#impTargetProj').value;
    handlers.onRunImport(
      {
        sourceType: draftSource,
        sourceName: form.querySelector('#impSourceName').value.trim() || `${draftSource.toUpperCase()} 匯入`,
        projectId: targetProj,
        newProjectName:
          targetProj === '__new__'
            ? `${form.querySelector('#impSourceName').value.trim() || draftSource.toUpperCase()} 專案`
            : undefined,
        fieldMapping: latest.mapping,
        items: latest.items,
      },
      form.querySelector('#btnRunImport')
    );
  });

  wizCard.appendChild(form);
  grid.appendChild(wizCard);

  /* ===== Right: 30-Day Shadow-Sync Reconciliation Jobs ===== */
  const rightCol = document.createElement('div');
  rightCol.className = 'phase2-stack';

  const jobsCard = document.createElement('section');
  jobsCard.className = 'panel-card';
  jobsCard.innerHTML = `
    <div>
      <h2>30 天原系統對照期</h2>
      <p class="panel-card__sub">即時比對匯入快照與 Cadence 現行任務，確認沒有遺漏後即可正式切換，或一鍵還原。</p>
    </div>
  `;

  const jobs = impState?.jobs || [];
  if (jobs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '尚無匯入紀錄。可在左側一鍵載入 Jira／Asana／Trello／CSV 範例立即體驗。';
    jobsCard.appendChild(empty);
  } else {
    const list = document.createElement('div');
    list.className = 'phase2-stack';
    for (const j of jobs) {
      const statusBadge =
        j.status === 'reconciling'
          ? `<span class="dec-status dec-status--proposed">對照中 · 剩 ${j.reconcileDaysLeft} 天</span>`
          : j.status === 'completed'
            ? '<span class="dec-status dec-status--decided">已確認切換</span>'
            : '<span class="dec-status dec-status--superseded">已還原</span>';

      const item = document.createElement('div');
      item.className = 'rev-item';
      item.innerHTML = `
        <div class="rev-item__top">
          <strong>${esc(j.sourceName)}（${esc(j.sourceType.toUpperCase())}）</strong>
          ${statusBadge}
        </div>
        <div style="margin-top:4px;color:#4B6360">
          目標專案：${esc(j.projectName || j.projectId)} · 已匯入 ${j.importedCount} 筆 · ${esc(formatTime(j.createdAt))}
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">
          <button type="button" class="btn btn--ghost btn--sm" data-reconcile="${esc(j.id)}">檢視對照清單</button>
          ${j.status === 'reconciling' ? `<button type="button" class="btn btn--solid btn--sm" data-complete="${esc(j.id)}">確認無漏資料，完成切換</button>` : ''}
          ${j.status === 'reconciling' ? `<button type="button" class="btn btn--ghost btn--sm" data-rollback="${esc(j.id)}">還原此次匯入</button>` : ''}
        </div>
      `;

      item.querySelector('[data-reconcile]').addEventListener('click', () => handlers.onReconcileImport(j.id));
      const compBtn = item.querySelector('[data-complete]');
      if (compBtn) compBtn.addEventListener('click', () => handlers.onCompleteImport(j.id));
      const rbBtn = item.querySelector('[data-rollback]');
      if (rbBtn) rbBtn.addEventListener('click', () => handlers.onRollbackImport(j.id));

      list.appendChild(item);
    }
    jobsCard.appendChild(list);
  }
  rightCol.appendChild(jobsCard);

  // Live Reconciliation Diff Table (when selected)
  if (rec) {
    const diffCard = document.createElement('section');
    diffCard.className = 'panel-card';
    diffCard.innerHTML = `
      <div>
        <h2>對照明細：${esc(rec.job.sourceName)}</h2>
        <p class="panel-card__sub">
          共 ${rec.stats.total} 筆｜完全一致 ${rec.stats.matched} · Cadence 已更新 ${rec.stats.drifted} · 已刪除 ${rec.stats.missing}
        </p>
      </div>
      <div class="preview-table-wrap">
        <table class="preview-table">
          <thead><tr><th>原編號</th><th>原系統標題</th><th>留言</th><th>對照狀態</th><th>差異說明</th></tr></thead>
          <tbody>
            ${(rec.items || [])
              .map((it) => {
                const badge =
                  it.state === 'matched'
                    ? '<span class="dec-status dec-status--decided">一致</span>'
                    : it.state === 'drifted'
                      ? '<span class="dec-status dec-status--proposed">已更新</span>'
                      : '<span class="dec-status dec-status--superseded">已刪除</span>';
                return `<tr>
                  <td>${esc(it.externalKey)}</td>
                  <td>${esc(it.externalTitle)}</td>
                  <td>${it.commentsCount}</td>
                  <td>${badge}</td>
                  <td>${esc((it.diffs || []).join('；') || '無差異')}</td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    `;
    rightCol.appendChild(diffCard);
  }

  grid.appendChild(rightCol);
  container.innerHTML = '';
  container.appendChild(grid);
}
