import { state, getFilteredTasks } from '../store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_WIDTH = 44;
const ROW_HEIGHT = 52;
const LEFT_WIDTH = 260;

function todayIso() {
  const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function addDays(iso, delta) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function diffDays(a, b) {
  return Math.round(
    (new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()) / DAY_MS
  );
}

function isWeekend(iso) {
  const day = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderTimeline(container, handlers) {
  const board = state.board;
  if (!board) {
    container.innerHTML = '<div class="empty-state">請先選擇或建立一個專案。</div>';
    return;
  }

  const tasks = getFilteredTasks();
  const deps = board.dependencies || [];
  const canEdit = Boolean(board.canEdit);
  const today = todayIso();

  if (tasks.length === 0) {
    container.innerHTML =
      '<div class="empty-state">目前沒有符合條件的任務。新增任務並填寫起訖日期後，會自動出現在時間軸。</div>';
    return;
  }

  // Compute timeline window
  let minDate = addDays(today, -5);
  let maxDate = addDays(today, 14);
  for (const t of tasks) {
    if (t.startDate && t.startDate < minDate) minDate = addDays(t.startDate, -2);
    if (t.dueDate && t.dueDate > maxDate) maxDate = addDays(t.dueDate, 3);
  }
  const totalDays = Math.max(18, diffDays(minDate, maxDate) + 1);
  const days = [];
  for (let i = 0; i < totalDays; i++) {
    days.push(addDays(minDate, i));
  }

  const trackWidth = totalDays * DAY_WIDTH;
  const totalHeight = tasks.length * ROW_HEIGHT;

  const card = document.createElement('div');
  card.className = 'timeline-card';

  const toolbar = document.createElement('div');
  toolbar.className = 'timeline-toolbar';
  toolbar.innerHTML = `
    <span class="timeline-toolbar__hint">
      時間軸與看板共用同一份工作資料：水平拖曳任務條或點 -1 / +1 天調整排程，前置延期時將自動順延相依任務。
    </span>
    <span style="font-size:0.8125rem;font-weight:700;color:#115E59">
      共 ${tasks.length} 項任務 · ${deps.length} 條相依線
    </span>
  `;
  card.appendChild(toolbar);

  const scroll = document.createElement('div');
  scroll.className = 'timeline-scroll';

  const grid = document.createElement('div');
  grid.className = 'timeline-grid';
  grid.style.width = `${LEFT_WIDTH + trackWidth}px`;

  // Header row
  const header = document.createElement('div');
  header.className = 'tl-header';
  header.style.gridTemplateColumns = `${LEFT_WIDTH}px ${trackWidth}px`;
  header.innerHTML = `
    <div class="tl-left-head">任務（點擊編輯／設相依）</div>
    <div class="tl-days">
      ${days
        .map((d) => {
          const cls = [
            'tl-day',
            d === today ? 'tl-day--today' : '',
            isWeekend(d) ? 'tl-day--weekend' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return `<div class="${cls}" title="${d}">${d.slice(5, 7)}/${d.slice(8, 10)}</div>`;
        })
        .join('')}
    </div>
  `;
  grid.appendChild(header);

  const body = document.createElement('div');
  body.className = 'tl-body';

  // Track bar coordinates for SVG dependency arrows
  const barCoords = new Map();

  tasks.forEach((task, rowIdx) => {
    const start = task.startDate || today;
    const due = task.dueDate && task.dueDate >= start ? task.dueDate : start;
    const startOffset = diffDays(minDate, start);
    const spanDays = Math.max(1, diffDays(start, due) + 1);
    const leftPx = startOffset * DAY_WIDTH + 3;
    const widthPx = Math.max(DAY_WIDTH - 6, spanDays * DAY_WIDTH - 6);

    barCoords.set(task.id, {
      rowIdx,
      left: LEFT_WIDTH + leftPx,
      right: LEFT_WIDTH + leftPx + widthPx,
      centerY: rowIdx * ROW_HEIGHT + ROW_HEIGHT / 2,
    });

    const row = document.createElement('div');
    row.className = 'tl-row';
    row.style.gridTemplateColumns = `${LEFT_WIDTH}px ${trackWidth}px`;

    const info = document.createElement('div');
    info.className = 'tl-row__info';

    const titleBtn = document.createElement('button');
    titleBtn.type = 'button';
    titleBtn.className = 'tl-row__title';
    titleBtn.textContent = task.title;
    titleBtn.title = task.title;
    titleBtn.addEventListener('click', () => handlers.onOpenTask(task));
    info.appendChild(titleBtn);

    if (canEdit) {
      const nudge = document.createElement('div');
      nudge.className = 'tl-nudge';
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.textContent = '-1天';
      prevBtn.title = '提前 1 天';
      prevBtn.addEventListener('click', () =>
        handlers.onShiftDates(task.id, addDays(start, -1), addDays(due, -1))
      );

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.textContent = '+1天';
      nextBtn.title = '延後 1 天（會自動順延相依任務）';
      nextBtn.addEventListener('click', () =>
        handlers.onShiftDates(task.id, addDays(start, 1), addDays(due, 1))
      );

      nudge.appendChild(prevBtn);
      nudge.appendChild(nextBtn);
      info.appendChild(nudge);
    }

    const track = document.createElement('div');
    track.className = 'tl-track';
    track.innerHTML = days
      .map((d) => {
        const cls = [
          'tl-cell',
          d === today ? 'tl-cell--today' : '',
          isWeekend(d) ? 'tl-cell--weekend' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return `<div class="${cls}"></div>`;
      })
      .join('');

    const bar = document.createElement('div');
    bar.className = [
      'tl-bar',
      `tl-bar--${task.statusCol}`,
      task.blockerNote ? 'tl-bar--blocked' : '',
    ]
      .filter(Boolean)
      .join(' ');
    bar.style.left = `${leftPx}px`;
    bar.style.width = `${widthPx}px`;
    bar.title = `${task.title}（${start} ～ ${due}）${task.blockerNote ? '｜卡關：' + task.blockerNote : ''}`;
    bar.innerHTML = `<span>${esc(task.title)}</span>`;

    if (canEdit) {
      let dragStartX = 0;
      let moved = false;
      let deltaDays = 0;

      const onPointerMove = (e) => {
        const dx = e.clientX - dragStartX;
        if (Math.abs(dx) > 6) moved = true;
        deltaDays = Math.round(dx / DAY_WIDTH);
        bar.style.left = `${leftPx + deltaDays * DAY_WIDTH}px`;
      };

      const onPointerUp = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        if (moved && deltaDays !== 0) {
          handlers.onShiftDates(task.id, addDays(start, deltaDays), addDays(due, deltaDays));
        } else if (!moved) {
          handlers.onOpenTask(task);
        } else {
          bar.style.left = `${leftPx}px`;
        }
      };

      bar.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        dragStartX = e.clientX;
        moved = false;
        deltaDays = 0;
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
      });
    } else {
      bar.style.cursor = 'pointer';
      bar.addEventListener('click', () => handlers.onOpenTask(task));
    }

    track.appendChild(bar);
    row.appendChild(info);
    row.appendChild(track);
    body.appendChild(row);
  });

  // Render SVG dependency arrows overlay
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'tl-svg');
  svg.setAttribute('width', String(LEFT_WIDTH + trackWidth));
  svg.setAttribute('height', String(totalHeight));
  svg.innerHTML = `
    <defs>
      <marker id="cadenceArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#EA580C"></path>
      </marker>
    </defs>
  `;

  for (const dep of deps) {
    const from = barCoords.get(dep.predecessorId);
    const to = barCoords.get(dep.successorId);
    if (!from || !to) continue;

    const x1 = from.right;
    const y1 = from.centerY;
    const x2 = to.left - 3;
    const y2 = to.centerY;
    const midX = x2 >= x1 + 16 ? (x1 + x2) / 2 : x1 + 14;

    const path = document.createElementNS(svgNS, 'path');
    const d =
      x2 >= x1 + 16
        ? `M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`
        : `M ${x1} ${y1} H ${x1 + 12} V ${(y1 + y2) / 2} H ${x2 - 12} V ${y2} H ${x2}`;

    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', '#EA580C');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('marker-end', 'url(#cadenceArrow)');
    svg.appendChild(path);
  }

  body.appendChild(svg);
  grid.appendChild(body);
  scroll.appendChild(grid);
  card.appendChild(scroll);

  container.innerHTML = '';
  container.appendChild(card);
}
