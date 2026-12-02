import { state } from '../store.js';

const STATUS_META = {
  proposed: { label: '待拍板', cls: 'dec-status--proposed' },
  decided: { label: '已拍板', cls: 'dec-status--decided' },
  superseded: { label: '已更新取代', cls: 'dec-status--superseded' },
};

const FILTERS = [
  { key: 'all', label: '全部決策' },
  { key: 'proposed', label: '待拍板' },
  { key: 'decided', label: '已拍板' },
  { key: 'superseded', label: '已更新取代' },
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
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function renderDecisionsView(container, handlers) {
  const board = state.board;
  if (!board) {
    container.innerHTML = '<div class="empty-state">請先選擇或建立一個專案。</div>';
    return;
  }

  const allDecisions = board.decisions || [];
  const tasksById = new Map((board.tasks || []).map((t) => [t.id, t]));
  const canEdit = Boolean(board.canEdit);
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = allDecisions.filter((d) => {
    if (state.decisionFilter !== 'all' && d.status !== state.decisionFilter) return false;
    if (!q) return true;
    const taskTitle = d.taskId ? tasksById.get(d.taskId)?.title || '' : '';
    const hay = [d.title, d.conclusion, d.rationale, d.decidedByName, taskTitle].join(' ').toLowerCase();
    return hay.includes(q);
  });

  const wrap = document.createElement('div');
  wrap.className = 'phase2-stack';

  // Toolbar
  const bar = document.createElement('div');
  bar.className = 'phase2-bar';

  const pills = document.createElement('div');
  pills.className = 'filter-pills';
  for (const f of FILTERS) {
    const count =
      f.key === 'all'
        ? allDecisions.length
        : allDecisions.filter((d) => d.status === f.key).length;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `filter-pill${state.decisionFilter === f.key ? ' filter-pill--active' : ''}`;
    btn.textContent = `${f.label}（${count}）`;
    btn.addEventListener('click', () => handlers.onChangeDecisionFilter(f.key));
    pills.appendChild(btn);
  }
  bar.appendChild(pills);

  if (canEdit) {
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.id = 'btnNewDecision';
    addBtn.className = 'btn btn--primary btn--sm';
    addBtn.textContent = '+ 新增決策紀錄';
    addBtn.addEventListener('click', () => handlers.onOpenDecision(null));
    bar.appendChild(addBtn);
  }
  wrap.appendChild(bar);

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent =
      allDecisions.length === 0
        ? '目前尚未建立決策紀錄。每個拍板都可以掛在對應任務上，事後隨時查誰拍板、為什麼與修改歷程。'
        : '沒有符合目前篩選條件的決策紀錄。';
    wrap.appendChild(empty);
    container.innerHTML = '';
    container.appendChild(wrap);
    return;
  }

  const list = document.createElement('div');
  list.className = 'decision-list';

  for (const dec of filtered) {
    const meta = STATUS_META[dec.status] || STATUS_META.proposed;
    const linkedTask = dec.taskId ? tasksById.get(dec.taskId) : null;

    const card = document.createElement('article');
    card.className = 'panel-card decision-card';

    const deciderLine =
      dec.status === 'decided' && dec.decidedByName
        ? `拍板人：${esc(dec.decidedByName)} · ${esc(formatTime(dec.decidedAt || dec.updatedAt))}`
        : `最後更新：${esc(formatTime(dec.updatedAt))}`;

    card.innerHTML = `
      <div class="decision-card__head">
        <div class="decision-card__badges">
          <span class="dec-status ${meta.cls}">${meta.label}</span>
          <span class="badge badge--soft">v${dec.version || 1}</span>
          ${linkedTask ? `<button type="button" class="task-anchor-pill" data-open-task="${esc(linkedTask.id)}">關聯任務：${esc(linkedTask.title)}</button>` : ''}
        </div>
        <div class="decision-card__actions"></div>
      </div>

      <h3 class="decision-card__title">${esc(dec.title)}</h3>
      <div class="decision-card__meta">${deciderLine}</div>

      ${dec.conclusion ? `<div class="decision-block"><strong>結論／方案</strong><p>${esc(dec.conclusion)}</p></div>` : ''}
      ${dec.rationale ? `<div class="decision-block"><strong>原因與背景</strong><p>${esc(dec.rationale)}</p></div>` : ''}
    `;

    const anchorBtn = card.querySelector('[data-open-task]');
    if (anchorBtn && linkedTask) {
      anchorBtn.addEventListener('click', () => handlers.onOpenTask(linkedTask));
    }

    const actionsEl = card.querySelector('.decision-card__actions');
    if (canEdit) {
      if (dec.status === 'proposed') {
        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'btn btn--solid btn--sm';
        approveBtn.textContent = '拍板定案';
        approveBtn.addEventListener('click', () => handlers.onApproveDecision(dec));
        actionsEl.appendChild(approveBtn);
      }
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn--ghost btn--sm';
      editBtn.textContent = '編輯／修訂';
      editBtn.addEventListener('click', () => handlers.onOpenDecision(dec));
      actionsEl.appendChild(editBtn);
    }

    // Revision history collapsible
    const revs = dec.revisions || [];
    const details = document.createElement('details');
    details.className = 'rev-details';
    details.innerHTML = `
      <summary>修訂歷史（共 ${revs.length} 版）</summary>
      <ol class="rev-list">
        ${revs
          .map((r) => {
            const rm = STATUS_META[r.status] || STATUS_META.proposed;
            return `
              <li class="rev-item">
                <div class="rev-item__top">
                  <strong>v${r.version} · ${rm.label}</strong>
                  <span>${esc(r.changedByName)} · ${esc(formatTime(r.createdAt))}</span>
                </div>
                ${r.changeNote ? `<div class="rev-item__note">異動說明：${esc(r.changeNote)}</div>` : ''}
                ${r.conclusion ? `<div class="rev-item__body">結論：${esc(r.conclusion)}</div>` : ''}
              </li>
            `;
          })
          .join('')}
      </ol>
    `;
    card.appendChild(details);
    list.appendChild(card);
  }

  wrap.appendChild(list);
  container.innerHTML = '';
  container.appendChild(wrap);
}
