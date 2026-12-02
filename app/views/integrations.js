import { API_BASE } from '../api.js';
import { state, getActiveWorkspace } from '../store.js';

const PROVIDER_LABELS = {
  slack: 'Slack',
  teams: 'Microsoft Teams',
  github: 'GitHub',
};

const NOTIFY_MODE_LABELS = {
  decisions_only: '僅推送「需要你決定」的待拍板決策（降噪預設）',
  decisions_and_blockers: '待拍板決策 + 任務卡關項目',
  all: '全部決策與關鍵異動',
};

let newProvider = 'slack';

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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

export function renderIntegrationsPanel(container, handlers) {
  const ws = getActiveWorkspace();
  const intState = state.integrationsState;

  if (!ws) {
    container.innerHTML = '<div class="empty-state">請先選擇工作區。</div>';
    return;
  }

  if (!intState) {
    container.innerHTML = '<div class="empty-state">正在載入外部整合設定…</div>';
    return;
  }

  const { integrations, events, canManage } = intState;
  const baseOrigin = API_BASE || location.origin;

  const grid = document.createElement('div');
  grid.className = 'digest-grid';

  /* ===== Left: Add Integration Form ===== */
  const addCard = document.createElement('section');
  addCard.className = 'panel-card';
  addCard.innerHTML = `
    <div>
      <h2>新增外部整合（Slack / Teams / GitHub）</h2>
      <p class="panel-card__sub">
        Slack 與 Teams 預設只跳出「需要你決定」的待拍板通知，其餘進度留在 Cadence；GitHub 支援 Webhook 自動同步 Issue 與 PR 至看板。
      </p>
    </div>
  `;

  const pills = document.createElement('div');
  pills.className = 'filter-pills';
  for (const key of ['slack', 'teams', 'github']) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `filter-pill${newProvider === key ? ' filter-pill--active' : ''}`;
    btn.textContent = PROVIDER_LABELS[key];
    btn.addEventListener('click', () => {
      newProvider = key;
      renderIntegrationsPanel(container, handlers);
    });
    pills.appendChild(btn);
  }
  addCard.appendChild(pills);

  const form = document.createElement('form');
  form.className = 'form-grid';
  form.id = 'integrationCreateForm';

  const projOptions = (state.projects || [])
    .map((p) => `<option value="${esc(p.id)}" ${p.id === state.activeProjectId ? 'selected' : ''}>${esc(p.name)}</option>`)
    .join('');

  if (newProvider === 'github') {
    form.innerHTML = `
      <div class="field">
        <label for="intName">整合名稱 *</label>
        <input id="intName" type="text" required value="GitHub PR／Issue 自動同步" maxlength="80">
      </div>
      <div class="field-row">
        <div class="field">
          <label for="intRepo">GitHub 倉庫（owner/repo）</label>
          <input id="intRepo" type="text" placeholder="Amos888tang/cadence" value="Amos888tang/cadence" maxlength="120">
        </div>
        <div class="field">
          <label for="intProj">同步至目標專案</label>
          <select id="intProj">${projOptions}</select>
        </div>
      </div>
      <div class="field">
        <label for="intSecret">Webhook Secret（選填，用於 HMAC-SHA256 驗簽）</label>
        <input id="intSecret" type="password" autocomplete="new-password" placeholder="留空則不強制簽章，正式環境建議設定">
      </div>
      <button id="btnCreateIntegration" class="btn btn--primary" type="submit" ${!canManage ? 'disabled' : ''}>建立 GitHub Webhook 整合</button>
    `;
  } else {
    const placeholderUrl =
      newProvider === 'slack'
        ? 'https://hooks.slack.com/services/T000/B000/XXXX（可留空先模擬測試）'
        : 'https://outlook.office.com/webhook/...（可留空先模擬測試）';
    form.innerHTML = `
      <div class="field-row">
        <div class="field">
          <label for="intName">整合名稱 *</label>
          <input id="intName" type="text" required value="${PROVIDER_LABELS[newProvider]} 決策通知頻道" maxlength="80">
        </div>
        <div class="field">
          <label for="intChannel">頻道名稱（標記用）</label>
          <input id="intChannel" type="text" value="#product-decisions" maxlength="80">
        </div>
      </div>
      <div class="field">
        <label for="intWebhookUrl">Incoming Webhook URL（選填，留空可先驗證降噪過濾器）</label>
        <input id="intWebhookUrl" type="url" placeholder="${placeholderUrl}">
      </div>
      <div class="field">
        <label for="intNotifyMode">通知降噪過濾規則</label>
        <select id="intNotifyMode">
          <option value="decisions_only" selected>僅推送「需要你決定」的待拍板決策（推薦）</option>
          <option value="decisions_and_blockers">待拍板決策 + 卡關任務</option>
          <option value="all">全部決策與關鍵異動</option>
        </select>
      </div>
      <button id="btnCreateIntegration" class="btn btn--primary" type="submit" ${!canManage ? 'disabled' : ''}>建立 ${PROVIDER_LABELS[newProvider]} 整合</button>
    `;
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const payload = {
      provider: newProvider,
      name: form.querySelector('#intName').value.trim(),
    };
    if (newProvider === 'github') {
      payload.repoFullName = form.querySelector('#intRepo').value.trim();
      payload.projectId = form.querySelector('#intProj')?.value || null;
      payload.webhookSecret = form.querySelector('#intSecret').value.trim();
    } else {
      payload.channelLabel = form.querySelector('#intChannel').value.trim();
      payload.webhookUrl = form.querySelector('#intWebhookUrl').value.trim();
      payload.notifyMode = form.querySelector('#intNotifyMode').value;
    }
    handlers.onCreateIntegration(payload);
  });

  addCard.appendChild(form);
  grid.appendChild(addCard);

  /* ===== Right: Connected Integrations + Event Log ===== */
  const rightCol = document.createElement('div');
  rightCol.className = 'phase2-stack';

  const listCard = document.createElement('section');
  listCard.className = 'panel-card';
  listCard.innerHTML = `
    <div>
      <h2>已連線整合（${(integrations || []).length}）</h2>
      <p class="panel-card__sub">管理各頻道的過濾規則、即時發送測試通知或模擬接收 GitHub 事件。</p>
    </div>
  `;

  if (!integrations || integrations.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '尚未建立任何外部整合。可從左側新增 Slack、Teams 或 GitHub 連線。';
    listCard.appendChild(empty);
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'phase2-stack';
    for (const integ of integrations) {
      const card = document.createElement('div');
      card.className = 'rev-item';
      const ghEndpoint = `${baseOrigin}/api/webhooks/github/${integ.id}`;
      card.innerHTML = `
        <div class="rev-item__top">
          <strong>${esc(PROVIDER_LABELS[integ.provider] || integ.provider)} · ${esc(integ.name)}</strong>
          <span class="dec-status ${integ.enabled ? 'dec-status--decided' : 'dec-status--superseded'}">${integ.enabled ? '啟用中' : '已停用'}</span>
        </div>
        <div style="margin-top:4px;color:#4B6360">
          ${
            integ.provider === 'github'
              ? `倉庫：${esc(integ.repoFullName || '未指定')} · 簽章：${integ.hasSecret ? '已啟用 HMAC' : '未設定'}<br><span style="font-size:0.75rem;word-break:break-all">Webhook 接收網址：<code>${esc(ghEndpoint)}</code></span>`
              : `頻道：${esc(integ.channelLabel || '-')} · ${esc(NOTIFY_MODE_LABELS[integ.notifyMode] || integ.notifyMode)}<br>Webhook：${integ.hasWebhookUrl ? esc(integ.webhookUrlMasked) : '尚未填寫（模擬過濾模式）'}`
          }
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">
          ${
            integ.provider === 'github'
              ? `<button type="button" class="btn btn--solid btn--sm" data-sim-gh="${esc(integ.id)}">模擬接收 GitHub PR</button>
                 <button type="button" class="btn btn--ghost btn--sm" data-sim-issue="${esc(integ.id)}">模擬接收 Issue</button>`
              : `<button type="button" class="btn btn--solid btn--sm" data-test-int="${esc(integ.id)}">發送測試通知</button>`
          }
          ${
            canManage
              ? `<button type="button" class="btn btn--ghost btn--sm" data-toggle-int="${esc(integ.id)}">${integ.enabled ? '停用' : '啟用'}</button>
                 <button type="button" class="btn btn--ghost btn--sm" data-del-int="${esc(integ.id)}">移除</button>`
              : ''
          }
        </div>
      `;

      const testBtn = card.querySelector('[data-test-int]');
      if (testBtn) testBtn.addEventListener('click', () => handlers.onTestIntegration(integ.id));
      const simPrBtn = card.querySelector('[data-sim-gh]');
      if (simPrBtn) simPrBtn.addEventListener('click', () => handlers.onSimulateGithub(integ.id, 'pr'));
      const simIssBtn = card.querySelector('[data-sim-issue]');
      if (simIssBtn) simIssBtn.addEventListener('click', () => handlers.onSimulateGithub(integ.id, 'issue'));
      const togBtn = card.querySelector('[data-toggle-int]');
      if (togBtn) togBtn.addEventListener('click', () => handlers.onToggleIntegration(integ));
      const delBtn = card.querySelector('[data-del-int]');
      if (delBtn) delBtn.addEventListener('click', () => handlers.onDeleteIntegration(integ.id));

      wrap.appendChild(card);
    }
    listCard.appendChild(wrap);
  }
  rightCol.appendChild(listCard);

  // Events & Filtering Log
  const evCard = document.createElement('section');
  evCard.className = 'panel-card';
  evCard.innerHTML = `
    <div>
      <h2>通知推送與降噪過濾紀錄</h2>
      <p class="panel-card__sub">即時查看哪些「需要你決定」事件已推送、哪些雜訊已被自動過濾，以及 GitHub 同步紀錄。</p>
    </div>
  `;

  if (!events || events.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '尚無整合事件紀錄。建立整合後可點「發送測試通知」、「模擬接收 GitHub PR」，或到「決策留痕」新增待拍板決策觸發！';
    evCard.appendChild(empty);
  } else {
    const ul = document.createElement('ul');
    ul.className = 'audit-list';
    for (const ev of events) {
      const li = document.createElement('li');
      li.className = 'audit-item';
      const stLabel =
        ev.status === 'sent'
          ? '已推送'
          : ev.status === 'filtered'
            ? '已過濾降噪'
            : ev.status === 'received'
              ? '已接收同步'
              : '失敗';
      li.innerHTML = `
        <div><strong>[${esc(ev.provider.toUpperCase())} · ${stLabel}]</strong> ${esc(ev.summary)}</div>
        <div class="audit-item__meta">${esc(formatTime(ev.createdAt))} · ${esc(ev.eventType)}${ev.detail ? ` · ${esc(ev.detail)}` : ''}</div>
      `;
      ul.appendChild(li);
    }
    evCard.appendChild(ul);
  }
  rightCol.appendChild(evCard);

  grid.appendChild(rightCol);
  container.innerHTML = '';
  container.appendChild(grid);
}
