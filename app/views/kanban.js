import { state, getFilteredTasks } from '../store.js';

const COLUMNS = [
  { key: 'todo', label: '待辦' },
  { key: 'in_progress', label: '進行中' },
  { key: 'done', label: '完成' },
];

const PRIO_LABELS = {
  low: '低',
  normal: '一般',
  high: '高',
  urgent: '緊急',
};

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function shortDate(iso) {
  if (!iso || iso.length < 10) return '';
  return `${iso.slice(5, 7)}/${iso.slice(8, 10)}`;
}

export function renderKanban(container, handlers) {
  const board = state.board;
  if (!board) {
    container.innerHTML = '<div class="empty-state">請先選擇或建立一個專案。</div>';
    return;
  }

  const tasks = getFilteredTasks();
  const deps = board.dependencies || [];
  const decisions = board.decisions || [];
  const canEdit = Boolean(board.canEdit);

  const predCount = new Map();
  const succCount = new Map();
  for (const d of deps) {
    predCount.set(d.successorId, (predCount.get(d.successorId) || 0) + 1);
    succCount.set(d.predecessorId, (succCount.get(d.predecessorId) || 0) + 1);
  }

  const decsByTask = new Map();
  for (const dec of decisions) {
    if (!dec.taskId) continue;
    if (!decsByTask.has(dec.taskId)) decsByTask.set(dec.taskId, []);
    decsByTask.get(dec.taskId).push(dec);
  }

  const grid = document.createElement('div');
  grid.className = 'kanban-grid';

  for (const col of COLUMNS) {
    const colTasks = tasks.filter((t) => t.statusCol === col.key);
    const colEl = document.createElement('section');
    colEl.className = 'kanban-col';
    colEl.dataset.col = col.key;
    colEl.setAttribute('aria-label', `${col.label}欄位`);

    colEl.innerHTML = `
      <div class="kanban-col__head">
        <span class="kanban-col__title">
          <span class="col-dot col-dot--${col.key}" aria-hidden="true"></span>
          ${col.label}
        </span>
        <span class="kanban-col__count">${colTasks.length}</span>
      </div>
    `;

    if (canEdit) {
      colEl.addEventListener('dragover', (e) => {
        e.preventDefault();
        colEl.classList.add('kanban-col--over');
      });
      colEl.addEventListener('dragleave', (e) => {
        if (!colEl.contains(e.relatedTarget)) colEl.classList.remove('kanban-col--over');
      });
      colEl.addEventListener('drop', (e) => {
        e.preventDefault();
        colEl.classList.remove('kanban-col--over');
        const taskId = e.dataTransfer.getData('text/plain');
        if (taskId) handlers.onMoveStatus(taskId, col.key);
      });
    }

    if (colTasks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = canEdit ? '拖曳卡片至此，或點擊右上角新增任務' : '目前沒有任務';
      colEl.appendChild(empty);
    }

    for (const task of colTasks) {
      const card = document.createElement('article');
      card.className = `task-card${task.statusCol === 'in_progress' ? ' task-card--active' : ''}`;
      card.dataset.taskId = task.id;
      if (canEdit) card.draggable = true;

      const labelsHtml = (task.labels || [])
        .map((l) => `<span class="label-chip">${esc(l)}</span>`)
        .join('');

      const pCnt = predCount.get(task.id) || 0;
      const sCnt = succCount.get(task.id) || 0;
      const depHtml =
        pCnt || sCnt
          ? `<span class="pill-dep" title="前置 ${pCnt} 項 / 後續 ${sCnt} 項">相依 ${pCnt}→${sCnt}</span>`
          : '';

      const linkedDecs = decsByTask.get(task.id) || [];
      const pendingDecCount = linkedDecs.filter((d) => d.status === 'proposed').length;
      const decHtml =
        linkedDecs.length > 0
          ? `<span class="pill-dec${pendingDecCount > 0 ? ' pill-dec--pending' : ''}" title="此任務掛載 ${linkedDecs.length} 筆決策紀錄">${pendingDecCount > 0 ? `待拍板 ${pendingDecCount}` : `決策 ${linkedDecs.length}`}</span>`
          : '';

      const dateText =
        task.startDate || task.dueDate
          ? `${shortDate(task.startDate)}–${shortDate(task.dueDate)}`
          : '';

      const avatarChar = (task.assigneeName || '未').trim().charAt(0).toUpperCase();

      card.innerHTML = `
        <div class="task-card__top">
          <div class="task-card__title">${esc(task.title)}</div>
          <span class="prio-tag prio-tag--${esc(task.priority)}">${PRIO_LABELS[task.priority] || '一般'}</span>
        </div>
        ${labelsHtml ? `<div class="task-card__labels">${labelsHtml}</div>` : ''}
        ${task.blockerNote ? `<div class="task-card__blocker">卡關：${esc(task.blockerNote)}</div>` : ''}
        <div class="task-card__foot">
          <span class="task-card__assignee">
            <span class="mini-avatar" aria-hidden="true">${esc(avatarChar)}</span>
            ${esc(task.assigneeName || '未指派')}
          </span>
          <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center">
            ${decHtml}
            ${depHtml}
            ${dateText ? `<span class="pill-date">${esc(dateText)}</span>` : ''}
            ${task.accepted ? '<span class="pill-ok">已驗收</span>' : ''}
          </div>
        </div>
      `;

      if (canEdit) {
        const quick = document.createElement('div');
        quick.className = 'task-card__quick';
        for (const target of COLUMNS) {
          if (target.key === task.statusCol) continue;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'quick-btn';
          btn.textContent = `移至${target.label}`;
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            handlers.onMoveStatus(task.id, target.key);
          });
          quick.appendChild(btn);
        }
        if (task.statusCol === 'done') {
          const accBtn = document.createElement('button');
          accBtn.type = 'button';
          accBtn.className = 'quick-btn';
          accBtn.textContent = task.accepted ? '取消驗收' : '標記已驗收';
          accBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            handlers.onToggleAccepted(task.id, !task.accepted);
          });
          quick.appendChild(accBtn);
        }
        card.appendChild(quick);

        card.addEventListener('dragstart', (e) => {
          card.classList.add('task-card--dragging');
          e.dataTransfer.setData('text/plain', task.id);
          e.dataTransfer.effectAllowed = 'move';
        });
        card.addEventListener('dragend', () => {
          card.classList.remove('task-card--dragging');
        });
      }

      card.addEventListener('click', () => handlers.onOpenTask(task));
      colEl.appendChild(card);
    }

    grid.appendChild(colEl);
  }

  container.innerHTML = '';
  container.appendChild(grid);
}
