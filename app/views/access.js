import { state, getActiveWorkspace } from '../store.js';

const ROLE_LABELS = {
  owner: '擁有者',
  admin: '管理員',
  editor: '編輯者',
  member: '成員',
  commenter: '留言者',
  viewer: '僅檢視',
  guest: '訪客',
};

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTime(ts) {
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

export function renderAccessView(container, handlers) {
  const board = state.board;
  const ws = getActiveWorkspace();
  if (!board || !ws) {
    container.innerHTML = '<div class="empty-state">請先選擇專案。</div>';
    return;
  }

  const project = board.project;
  const canManage = Boolean(board.canManage);
  const canManageWs = ws.myRole === 'owner' || ws.myRole === 'admin';
  const ent = ws.entitlement;

  const grid = document.createElement('div');
  grid.className = 'access-grid';

  // 1. Project Visibility & RBAC card
  const rbacCard = document.createElement('section');
  rbacCard.className = 'panel-card';
  rbacCard.innerHTML = `
    <div>
      <h2>專案層級權限（RBAC）</h2>
      <p class="panel-card__sub">
        設為「私密專案」後，只有明確名列專案角色的成員看得到此專案與變更紀錄，該藏的資料不會出現在錯的人畫面上。
      </p>
    </div>
  `;

  if (canManage) {
    const visRow = document.createElement('div');
    visRow.className = 'inline-form';
    visRow.innerHTML = `
      <select id="visSelect" aria-label="專案可見性">
        <option value="workspace" ${project.visibility === 'workspace' ? 'selected' : ''}>工作區皆可見</option>
        <option value="private" ${project.visibility === 'private' ? 'selected' : ''}>私密專案（僅限授權成員）</option>
      </select>
      <button id="btnSaveVis" class="btn btn--solid btn--sm" type="button">更新可見性</button>
    `;
    visRow.querySelector('#btnSaveVis').addEventListener('click', () => {
      const nextVis = visRow.querySelector('#visSelect').value;
      handlers.onUpdateProjectVisibility(nextVis);
    });
    rbacCard.appendChild(visRow);
  }

  const memList = document.createElement('ul');
  memList.className = 'member-list';
  for (const m of board.members || []) {
    const li = document.createElement('li');
    li.className = 'member-row';
    const currentRole = m.projectRole || (project.visibility === 'workspace' ? '繼承工作區' : '未授權');

    li.innerHTML = `
      <div class="member-row__meta">
        <strong>${esc(m.name)}</strong>
        <span>${esc(m.email)} · 工作區${ROLE_LABELS[m.wsRole] || m.wsRole}</span>
      </div>
    `;

    if (canManage) {
      const ctrl = document.createElement('div');
      ctrl.style.display = 'flex';
      ctrl.style.gap = '6px';
      ctrl.style.alignItems = 'center';

      const sel = document.createElement('select');
      sel.style.minHeight = '32px';
      sel.style.borderRadius = '6px';
      sel.style.border = '1px solid #5EEAD4';
      sel.style.padding = '0 8px';
      sel.innerHTML = `
        ${!m.projectRole ? `<option value="" selected>（${esc(currentRole)}）</option>` : ''}
        <option value="owner" ${m.projectRole === 'owner' ? 'selected' : ''}>專案擁有者</option>
        <option value="editor" ${m.projectRole === 'editor' ? 'selected' : ''}>編輯者</option>
        <option value="commenter" ${m.projectRole === 'commenter' ? 'selected' : ''}>留言者</option>
        <option value="viewer" ${m.projectRole === 'viewer' ? 'selected' : ''}>僅檢視</option>
        <option value="remove">移除專案授權</option>
      `;
      sel.addEventListener('change', () => {
        if (!sel.value) return;
        handlers.onSetProjectMember(m.id, sel.value);
      });
      ctrl.appendChild(sel);
      li.appendChild(ctrl);
    } else {
      const tag = document.createElement('span');
      tag.className = 'badge badge--soft';
      tag.textContent = ROLE_LABELS[m.projectRole] || currentRole;
      li.appendChild(tag);
    }

    memList.appendChild(li);
  }
  rbacCard.appendChild(memList);

  if (canManageWs) {
    const addBox = document.createElement('form');
    addBox.className = 'inline-form';
    const limitNote =
      ent.limits.maxMembers !== null
        ? `Starter 上限 ${ent.usage.members}/${ent.limits.maxMembers} 人`
        : `目前 ${ent.usage.members} 位成員（Team 試用不限人數）`;

    addBox.innerHTML = `
      <div style="width:100%;font-size:0.8125rem;font-weight:700;color:#4B6360">
        邀請已註冊成員加入工作區（${esc(limitNote)}）
      </div>
      <input type="email" id="inviteEmail" required placeholder="成員的 Cadence 註冊 Email">
      <select id="inviteRole" aria-label="工作區角色">
        <option value="member">成員</option>
        <option value="admin">管理員</option>
        <option value="guest">訪客</option>
      </select>
      <button class="btn btn--primary btn--sm" type="submit">加入工作區</button>
    `;
    addBox.addEventListener('submit', (e) => {
      e.preventDefault();
      const email = addBox.querySelector('#inviteEmail').value.trim();
      const role = addBox.querySelector('#inviteRole').value;
      if (email) handlers.onInviteWorkspaceMember(email, role);
    });
    rbacCard.appendChild(addBox);
  }

  // 2. Audit Log card
  const auditCard = document.createElement('section');
  auditCard.className = 'panel-card';
  auditCard.innerHTML = `
    <div>
      <h2>專案變更稽核紀錄</h2>
      <p class="panel-card__sub">記錄每一次欄位變更、相依排程順延與權限異動的時間戳與操作者。</p>
    </div>
  `;

  const logs = board.recentLogs || [];
  if (logs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '尚無變更紀錄。';
    auditCard.appendChild(empty);
  } else {
    const ul = document.createElement('ul');
    ul.className = 'audit-list';
    for (const log of logs) {
      const li = document.createElement('li');
      li.className = 'audit-item';
      li.innerHTML = `
        <div><strong>${esc(log.actor_name)}</strong> ${esc(log.summary)}</div>
        <div class="audit-item__meta">${esc(formatTime(log.created_at))} · ${esc(log.entity_type)}:${esc(log.action)}</div>
      `;
      ul.appendChild(li);
    }
    auditCard.appendChild(ul);
  }

  grid.appendChild(rbacCard);
  grid.appendChild(auditCard);

  container.innerHTML = '';
  container.appendChild(grid);
}
