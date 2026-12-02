import { state, getActiveWorkspace } from '../store.js';

const WEEKDAYS = [
  { value: 1, label: '每週一' },
  { value: 2, label: '每週二' },
  { value: 3, label: '每週三' },
  { value: 4, label: '每週四' },
  { value: 5, label: '每週五' },
  { value: 6, label: '每週六' },
  { value: 7, label: '每週日' },
];

const TIMEZONES = [
  { value: 'Asia/Taipei', label: 'Asia/Taipei (UTC+8 台北)' },
  { value: 'Asia/Singapore', label: 'Asia/Singapore (UTC+8 新加坡)' },
  { value: 'Asia/Tokyo', label: 'Asia/Tokyo (UTC+9 東京)' },
  { value: 'UTC', label: 'UTC (協調世界時)' },
  { value: 'Europe/London', label: 'Europe/London (倫敦)' },
  { value: 'America/Los_Angeles', label: 'America/Los_Angeles (美西)' },
];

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

export function renderDigestsView(container, handlers) {
  const ws = getActiveWorkspace();
  const ds = state.digestState;

  if (!ws) {
    container.innerHTML = '<div class="empty-state">請先選擇工作區。</div>';
    return;
  }

  if (!ds) {
    container.innerHTML = '<div class="empty-state">正在載入非同步進度廣播設定與即時摘要…</div>';
    return;
  }

  const { config, entitlement, canManage, mailProvider, members, runs, preview } = ds;
  const isStarter = entitlement?.effectivePlan === 'starter';

  const providerLabel =
    mailProvider === 'gas'
      ? 'Google Apps Script（Gmail 通道已就緒）'
      : mailProvider === 'resend'
        ? 'Resend 寄信通道已就緒'
        : '尚未設定寄信通道（需設定 GAS 或 Resend）';

  const grid = document.createElement('div');
  grid.className = 'digest-grid';

  /* ===== Left Column: Schedule Form + Runs History ===== */
  const leftCol = document.createElement('div');
  leftCol.className = 'phase2-stack';

  const cfgCard = document.createElement('section');
  cfgCard.className = 'panel-card';
  cfgCard.innerHTML = `
    <div>
      <h2>非同步進度廣播排程</h2>
      <p class="panel-card__sub">
        系統會依團隊時區每小時自動掃描，準點送出昨日完成、卡關項目與待拍板決策摘要，減少同步開會。
      </p>
    </div>
    <div class="mail-status-pill ${mailProvider === 'none' ? 'mail-status-pill--warn' : ''}">
      寄信服務：${esc(providerLabel)}
    </div>
  `;

  const form = document.createElement('form');
  form.className = 'form-grid';
  form.id = 'digestConfigForm';

  const hoursOptions = Array.from({ length: 24 }, (_, h) => {
    const label = `${String(h).padStart(2, '0')}:00`;
    return `<option value="${h}" ${config.sendHour === h ? 'selected' : ''}>${label}</option>`;
  }).join('');

  form.innerHTML = `
    <label class="checkbox-row">
      <input id="dgEnabled" type="checkbox" ${config.enabled ? 'checked' : ''} ${!canManage ? 'disabled' : ''}>
      <span>啟用自動定時摘要廣播（Cloudflare Cron）</span>
    </label>

    <div class="field-row">
      <div class="field">
        <label for="dgCadence">廣播頻率</label>
        <select id="dgCadence" ${!canManage ? 'disabled' : ''}>
          <option value="daily" ${config.cadence === 'daily' ? 'selected' : ''} ${isStarter ? 'disabled' : ''}>每日摘要（Team 方案／試用）</option>
          <option value="weekly" ${config.cadence === 'weekly' ? 'selected' : ''}>每週摘要（全方案皆含）</option>
        </select>
      </div>
      <div class="field" id="dgWeekdayWrap" ${config.cadence !== 'weekly' ? 'hidden' : ''}>
        <label for="dgWeekday">每週發送日</label>
        <select id="dgWeekday" ${!canManage ? 'disabled' : ''}>
          ${WEEKDAYS.map((w) => `<option value="${w.value}" ${config.weekday === w.value ? 'selected' : ''}>${w.label}</option>`).join('')}
        </select>
      </div>
    </div>

    <div class="field-row">
      <div class="field">
        <label for="dgHour">發送時間（當地整點）</label>
        <select id="dgHour" ${!canManage ? 'disabled' : ''}>
          ${hoursOptions}
        </select>
      </div>
      <div class="field">
        <label for="dgTimezone">團隊時區</label>
        <select id="dgTimezone" ${!canManage ? 'disabled' : ''}>
          ${TIMEZONES.map((t) => `<option value="${t.value}" ${config.timezone === t.value ? 'selected' : ''}>${t.label}</option>`).join('')}
        </select>
      </div>
    </div>

    <div class="field">
      <label for="dgRecipientMode">收件對象</label>
      <select id="dgRecipientMode" ${!canManage ? 'disabled' : ''}>
        <option value="all" ${config.recipientMode === 'all' ? 'selected' : ''}>全體工作區成員（目前 ${(members || []).length} 位）</option>
        <option value="custom" ${config.recipientMode === 'custom' ? 'selected' : ''}>自訂 Email 收件清單</option>
      </select>
    </div>

    <div class="field" id="dgCustomWrap" ${config.recipientMode !== 'custom' ? 'hidden' : ''}>
      <label for="dgCustomRecipients">自訂收件人（以逗號或換行分隔）</label>
      <textarea id="dgCustomRecipients" rows="2" placeholder="pm@company.com, lead@company.com" ${!canManage ? 'disabled' : ''}>${esc((config.customRecipients || []).join(', '))}</textarea>
    </div>

    ${
      canManage
        ? '<button id="btnSaveDigestConfig" class="btn btn--solid btn--sm" type="submit">儲存廣播排程</button>'
        : '<p class="field__hint">僅工作區擁有者或管理員可調整排程；你仍可預覽摘要並寄給自己測試。</p>'
    }
  `;

  const cadenceSel = form.querySelector('#dgCadence');
  const weekdayWrap = form.querySelector('#dgWeekdayWrap');
  cadenceSel.addEventListener('change', () => {
    weekdayWrap.hidden = cadenceSel.value !== 'weekly';
  });

  const recModeSel = form.querySelector('#dgRecipientMode');
  const customWrap = form.querySelector('#dgCustomWrap');
  recModeSel.addEventListener('change', () => {
    customWrap.hidden = recModeSel.value !== 'custom';
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const customRaw = form.querySelector('#dgCustomRecipients').value;
    const customRecipients = customRaw
      .split(/[\n,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    handlers.onSaveDigestConfig({
      enabled: form.querySelector('#dgEnabled').checked,
      cadence: cadenceSel.value,
      weekday: Number(form.querySelector('#dgWeekday').value),
      sendHour: Number(form.querySelector('#dgHour').value),
      timezone: form.querySelector('#dgTimezone').value,
      recipientMode: recModeSel.value,
      customRecipients,
    });
  });

  cfgCard.appendChild(form);
  leftCol.appendChild(cfgCard);

  // Delivery history card
  const runsCard = document.createElement('section');
  runsCard.className = 'panel-card';
  runsCard.innerHTML = `
    <div>
      <h2>最近廣播紀錄</h2>
      <p class="panel-card__sub">記錄每次手動測試與 Cron 自動排程的發送狀態。</p>
    </div>
  `;

  if (!runs || runs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '尚未有廣播寄送紀錄，可點擊右側按鈕寄一封測試信給自己。';
    runsCard.appendChild(empty);
  } else {
    const ul = document.createElement('ul');
    ul.className = 'audit-list';
    for (const r of runs) {
      const li = document.createElement('li');
      li.className = 'audit-item';
      const triggerLabel = r.triggerType === 'cron' ? '自動排程' : '手動寄送';
      const statusLabel = r.status === 'sent' ? '已寄出' : r.status === 'partial' ? '部分成功' : '失敗';
      li.innerHTML = `
        <div><strong>${esc(r.subject)}</strong></div>
        <div class="audit-item__meta">
          ${esc(formatTime(r.createdAt))} · ${triggerLabel} · ${statusLabel}（${r.recipientCount} 位收件人）
        </div>
        ${r.errorMessage ? `<div style="font-size:0.75rem;color:#9A3412;margin-top:4px">${esc(r.errorMessage)}</div>` : ''}
      `;
      ul.appendChild(li);
    }
    runsCard.appendChild(ul);
  }
  leftCol.appendChild(runsCard);

  /* ===== Right Column: Live Digest Preview + Send Actions ===== */
  const previewCard = document.createElement('section');
  previewCard.className = 'panel-card';

  if (!preview) {
    previewCard.innerHTML = '<div class="empty-state">無法載入即時摘要預覽。</div>';
  } else {
    const { counts, sections } = preview;
    previewCard.innerHTML = `
      <div class="digest-preview__head">
        <div>
          <h2>即時摘要預覽</h2>
          <p class="panel-card__sub">${esc(preview.subject)}</p>
        </div>
        <div class="digest-preview__actions">
          <button id="btnSendDigestMe" class="btn btn--primary btn--sm" type="button">寄給自己測試</button>
          ${canManage ? '<button id="btnSendDigestAll" class="btn btn--ghost btn--sm" type="button">立即廣播全體</button>' : ''}
        </div>
      </div>

      <div class="digest-kpis">
        <div class="digest-kpi"><strong class="digest-kpi__num">${counts.completed}</strong><span>近期完成</span></div>
        <div class="digest-kpi digest-kpi--warn"><strong class="digest-kpi__num">${counts.blocked}</strong><span>卡關中</span></div>
        <div class="digest-kpi"><strong class="digest-kpi__num">${counts.pendingDecisions}</strong><span>待拍板決策</span></div>
        <div class="digest-kpi"><strong class="digest-kpi__num">${counts.dueSoon}</strong><span>近期到期</span></div>
      </div>

      <div class="digest-sections">
        <div class="digest-sec digest-sec--warn">
          <h3>卡關中（需優先排除）</h3>
          ${
            sections.blockedTasks.length
              ? `<ul>${sections.blockedTasks
                  .map(
                    (t) =>
                      `<li><strong>${esc(t.title)}</strong>（${esc(t.projectName)} · ${esc(t.assigneeName)}）— <span class="digest-blocker">${esc(t.blockerNote)}</span></li>`
                  )
                  .join('')}</ul>`
              : '<p class="digest-empty">目前沒有卡關項目。</p>'
          }
        </div>

        <div class="digest-sec">
          <h3>待拍板決策（需要誰回覆）</h3>
          ${
            sections.pendingDecisions.length
              ? `<ul>${sections.pendingDecisions
                  .map(
                    (d) =>
                      `<li><strong>${esc(d.title)}</strong>（${esc(d.projectName)}）${d.conclusion ? `<br><span class="digest-muted">草案：${esc(d.conclusion)}</span>` : ''}</li>`
                  )
                  .join('')}</ul>`
              : '<p class="digest-empty">目前沒有待拍板決策。</p>'
          }
        </div>

        <div class="digest-sec">
          <h3>近期完成</h3>
          ${
            sections.completedTasks.length
              ? `<ul>${sections.completedTasks
                  .map(
                    (t) =>
                      `<li><strong>${esc(t.title)}</strong>（${esc(t.projectName)} · ${esc(t.assigneeName)}${t.accepted ? ' · 已驗收' : ''}）</li>`
                  )
                  .join('')}</ul>`
              : '<p class="digest-empty">近期尚無完成項目。</p>'
          }
        </div>

        <div class="digest-sec">
          <h3>未來 3 天到期／逾期任務</h3>
          ${
            sections.dueSoonTasks.length
              ? `<ul>${sections.dueSoonTasks
                  .map(
                    (t) =>
                      `<li><strong>${esc(t.title)}</strong>（${esc(t.projectName)} · ${esc(t.assigneeName)} · ${esc(t.dueDate)}${t.overdue ? ' <strong style="color:#C2410C">已逾期</strong>' : ''}）</li>`
                  )
                  .join('')}</ul>`
              : '<p class="digest-empty">未來 3 天內沒有即將到期任務。</p>'
          }
        </div>
      </div>

      <p class="field__hint">※ 依專案層級權限規則，私密專案（private）內容不會納入全工作區進度廣播。</p>
    `;

    previewCard.querySelector('#btnSendDigestMe').addEventListener('click', (e) => {
      handlers.onSendDigest(true, e.currentTarget);
    });
    const allBtn = previewCard.querySelector('#btnSendDigestAll');
    if (allBtn) {
      allBtn.addEventListener('click', (e) => {
        handlers.onSendDigest(false, e.currentTarget);
      });
    }
  }

  grid.appendChild(leftCol);
  grid.appendChild(previewCard);

  container.innerHTML = '';
  container.appendChild(grid);
}
