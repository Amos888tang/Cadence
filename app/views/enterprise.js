import { state, getActiveWorkspace } from '../store.js';

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTime(ts) {
  if (!ts) return '尚未使用';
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

export function renderEnterprisePanel(container, handlers) {
  const ws = getActiveWorkspace();
  const entData = state.enterpriseState;

  if (!ws) {
    container.innerHTML = '<div class="empty-state">請先選擇工作區。</div>';
    return;
  }

  if (!entData) {
    container.innerHTML = '<div class="empty-state">正在載入企業安全與資料落地設定…</div>';
    return;
  }

  const { workspace, entitlement, canManage, isOwner, ssoConfig, scimTokens, scimBaseUrl, regions, sla } = entData;

  const grid = document.createElement('div');
  grid.className = 'digest-grid';

  /* ===== Left Column: SSO (SAML/OIDC) + Data Residency & SLA ===== */
  const leftCol = document.createElement('div');
  leftCol.className = 'phase2-stack';

  // 1. SSO Card
  const ssoCard = document.createElement('section');
  ssoCard.className = 'panel-card';
  ssoCard.innerHTML = `
    <div class="digest-preview__head">
      <div>
        <h2>企業單一登入（SSO · SAML 2.0 / OIDC）</h2>
        <p class="panel-card__sub">整合 Okta、Microsoft Entra ID 或 Google Workspace，支援網域自動導向與強制 SSO 登入。</p>
      </div>
      <span class="dec-status ${ssoConfig.enabled ? 'dec-status--decided' : 'dec-status--superseded'}">
        ${ssoConfig.enabled ? '已啟用' : '未啟用'}
      </span>
    </div>
  `;

  const ssoForm = document.createElement('form');
  ssoForm.className = 'form-grid';
  ssoForm.id = 'ssoConfigForm';
  ssoForm.innerHTML = `
    <label class="checkbox-row">
      <input id="ssoEnabled" type="checkbox" ${ssoConfig.enabled ? 'checked' : ''} ${!canManage ? 'disabled' : ''}>
      <span>啟用此工作區的企業 SSO 身份驗證</span>
    </label>

    <div class="field-row">
      <div class="field">
        <label for="ssoProvider">身份提供者（IdP）</label>
        <select id="ssoProvider" ${!canManage ? 'disabled' : ''}>
          ${['Okta', 'Microsoft Entra ID', 'Google Workspace', 'Auth0', 'Custom IdP']
            .map((p) => `<option value="${esc(p)}" ${ssoConfig.providerName === p ? 'selected' : ''}>${esc(p)}</option>`)
            .join('')}
        </select>
      </div>
      <div class="field">
        <label for="ssoProtocol">驗證協定</label>
        <select id="ssoProtocol" ${!canManage ? 'disabled' : ''}>
          <option value="oidc" ${ssoConfig.protocol === 'oidc' ? 'selected' : ''}>OIDC (OpenID Connect)</option>
          <option value="saml" ${ssoConfig.protocol === 'saml' ? 'selected' : ''}>SAML 2.0</option>
        </select>
      </div>
    </div>

    <div class="field-row">
      <div class="field">
        <label for="ssoDomain">企業信箱網域</label>
        <input id="ssoDomain" type="text" placeholder="company.com" value="${esc(ssoConfig.emailDomain)}" ${!canManage ? 'disabled' : ''}>
      </div>
      <div class="field">
        <label for="ssoClientId">Client ID / Entity ID</label>
        <input id="ssoClientId" type="text" placeholder="0oa1b2c3d4e5..." value="${esc(ssoConfig.clientId)}" ${!canManage ? 'disabled' : ''}>
      </div>
    </div>

    <div class="field">
      <label for="ssoIssuer">Issuer URL / Metadata URL</label>
      <input id="ssoIssuer" type="url" placeholder="https://your-org.okta.com/oauth2/default" value="${esc(ssoConfig.issuerUrl)}" ${!canManage ? 'disabled' : ''}>
    </div>

    <div class="field">
      <label for="ssoLoginUrl">SSO 登入端點 URL（選填）</label>
      <input id="ssoLoginUrl" type="url" placeholder="https://your-org.okta.com/app/cadence/sso/saml" value="${esc(ssoConfig.ssoLoginUrl)}" ${!canManage ? 'disabled' : ''}>
    </div>

    <label class="checkbox-row">
      <input id="ssoEnforce" type="checkbox" ${ssoConfig.enforceSso ? 'checked' : ''} ${!canManage ? 'disabled' : ''}>
      <span>強制該網域成員僅能透過 SSO 登入（停用密碼登入）</span>
    </label>

    ${canManage ? '<button id="btnSaveSso" class="btn btn--solid btn--sm" type="submit">儲存 SSO 設定</button>' : ''}
  `;

  ssoForm.addEventListener('submit', (e) => {
    e.preventDefault();
    handlers.onSaveSso({
      enabled: ssoForm.querySelector('#ssoEnabled').checked,
      providerName: ssoForm.querySelector('#ssoProvider').value,
      protocol: ssoForm.querySelector('#ssoProtocol').value,
      emailDomain: ssoForm.querySelector('#ssoDomain').value.trim(),
      clientId: ssoForm.querySelector('#ssoClientId').value.trim(),
      issuerUrl: ssoForm.querySelector('#ssoIssuer').value.trim(),
      ssoLoginUrl: ssoForm.querySelector('#ssoLoginUrl').value.trim(),
      enforceSso: ssoForm.querySelector('#ssoEnforce').checked,
    });
  });

  ssoCard.appendChild(ssoForm);
  leftCol.appendChild(ssoCard);

  // 2. Data Residency & SLA Card
  const regCard = document.createElement('section');
  regCard.className = 'panel-card';
  regCard.innerHTML = `
    <div>
      <h2>多區資料落地與 99.9% SLA 治理</h2>
      <p class="panel-card__sub">預設存放於新加坡區，Enterprise 可切換日本或歐洲區以符合當地法遵要求。</p>
    </div>

    <div class="digest-kpis" style="grid-template-columns:repeat(3,minmax(0,1fr))">
      <div class="digest-kpi"><strong class="digest-kpi__num">${esc(sla.target)}</strong><span>可用性 SLA</span></div>
      <div class="digest-kpi"><strong class="digest-kpi__num">${esc((workspace.region || 'sg').toUpperCase())}</strong><span>目前資料落地</span></div>
      <div class="digest-kpi"><strong class="digest-kpi__num">${esc((entitlement.effectivePlan || 'team').toUpperCase())}</strong><span>現行方案層級</span></div>
    </div>

    <div class="rev-item">
      <strong>目前區域規格：${esc(workspace.regionInfo?.label || workspace.region)}</strong>
      <div style="margin-top:4px;color:#4B6360">
        叢集代號：${esc(workspace.regionInfo?.cluster || 'APAC-SG-01')} · 合規標準：${esc(workspace.regionInfo?.compliance || 'ISO 27001')}<br>
        架構：${esc(sla.architecture)}
      </div>
    </div>
  `;

  if (canManage) {
    const regRow = document.createElement('div');
    regRow.className = 'inline-form';
    regRow.innerHTML = `
      <select id="entRegionSelect" aria-label="資料落地區域">
        ${(regions || [])
          .map((r) => `<option value="${esc(r.code)}" ${workspace.region === r.code ? 'selected' : ''}>${esc(r.label)} · ${esc(r.compliance)}</option>`)
          .join('')}
      </select>
      <button id="btnSaveRegion" class="btn btn--solid btn--sm" type="button">切換資料落地</button>
    `;
    regRow.querySelector('#btnSaveRegion').addEventListener('click', () => {
      handlers.onUpdateRegion(regRow.querySelector('#entRegionSelect').value);
    });
    regCard.appendChild(regRow);
  }

  if (isOwner) {
    const planRow = document.createElement('div');
    planRow.className = 'inline-form';
    const currPlanVal = entitlement.status === 'trialing' ? 'trialing' : entitlement.effectivePlan;
    planRow.innerHTML = `
      <select id="entPlanSelect" aria-label="切換展示方案層級">
        <option value="trialing" ${currPlanVal === 'trialing' ? 'selected' : ''}>Team 14 天試用（預設）</option>
        <option value="starter" ${currPlanVal === 'starter' ? 'selected' : ''}>Starter 免費方案（上限 5 人／3 專案）</option>
        <option value="team" ${currPlanVal === 'team' ? 'selected' : ''}>Team 方案（不限人數與專案）</option>
        <option value="enterprise" ${currPlanVal === 'enterprise' ? 'selected' : ''}>Enterprise 企業版（SSO／SCIM／多區落地）</option>
      </select>
      <button id="btnSavePlan" class="btn btn--ghost btn--sm" type="button">切換方案（測試用）</button>
    `;
    planRow.querySelector('#btnSavePlan').addEventListener('click', () => {
      handlers.onUpdatePlan(planRow.querySelector('#entPlanSelect').value);
    });
    regCard.appendChild(planRow);
  }

  leftCol.appendChild(regCard);

  /* ===== Right Column: SCIM v2 Provisioning ===== */
  const scimCard = document.createElement('section');
  scimCard.className = 'panel-card';
  scimCard.innerHTML = `
    <div>
      <h2>SCIM v2 自動帳號同步（RFC 7644）</h2>
      <p class="panel-card__sub">將下方 SCIM 端點與 Bearer Token 填入 Okta 或 Microsoft Entra ID，新進員工報到與離職權限將自動同步。</p>
    </div>

    <div class="rev-item">
      <strong>SCIM 2.0 Base URL</strong>
      <div style="margin-top:4px;word-break:break-all;font-size:0.8125rem">
        <code id="scimBaseUrlCode">${esc(scimBaseUrl)}</code>
      </div>
      <div style="margin-top:6px;font-size:0.75rem;color:#4B6360">
        支援標準端點：<code>GET /Users</code> · <code>POST /Users</code> · <code>PATCH /Users/:id</code> · <code>DELETE /Users/:id</code>
      </div>
    </div>
  `;

  if (state.latestScimToken) {
    const tokBanner = document.createElement('div');
    tokBanner.className = 'digest-sec digest-sec--warn';
    tokBanner.innerHTML = `
      <h3>新簽發的 SCIM Bearer Token（僅顯示一次，請立即保存）</h3>
      <div style="word-break:break-all;font-family:ui-monospace,Consolas,monospace;font-size:0.8125rem;background:#fff;padding:8px;border-radius:6px;border:1px solid #FDBA74">
        ${esc(state.latestScimToken)}
      </div>
    `;
    scimCard.appendChild(tokBanner);
  }

  if (canManage) {
    const tokForm = document.createElement('form');
    tokForm.className = 'inline-form';
    tokForm.id = 'scimTokenForm';
    tokForm.innerHTML = `
      <input id="scimTokenLabel" type="text" required value="Okta Production SCIM" maxlength="60" placeholder="Token 名稱（例如：Okta SCIM）">
      <button id="btnIssueScimToken" class="btn btn--primary btn--sm" type="submit">簽發 SCIM Token</button>
    `;
    tokForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const label = tokForm.querySelector('#scimTokenLabel').value.trim();
      if (label) handlers.onCreateScimToken(label);
    });
    scimCard.appendChild(tokForm);

    const simRow = document.createElement('div');
    simRow.style.display = 'flex';
    simRow.style.flexWrap = 'wrap';
    simRow.style.gap = '8px';
    simRow.innerHTML = `
      <button id="btnSimScim" class="btn btn--ghost btn--sm" type="button">模擬 IdP（SCIM）自動佈建一名員工</button>
    `;
    simRow.querySelector('#btnSimScim').addEventListener('click', () => handlers.onSimulateScim());
    scimCard.appendChild(simRow);
  }

  // Token list
  const tokHead = document.createElement('div');
  tokHead.style.fontWeight = '800';
  tokHead.style.fontSize = '0.875rem';
  tokHead.textContent = `已簽發的 SCIM Tokens（${(scimTokens || []).length}）`;
  scimCard.appendChild(tokHead);

  if (!scimTokens || scimTokens.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '尚未簽發 SCIM Provisioning Token。';
    scimCard.appendChild(empty);
  } else {
    const ul = document.createElement('ul');
    ul.className = 'audit-list';
    for (const t of scimTokens) {
      const li = document.createElement('li');
      li.className = 'audit-item';
      li.style.display = 'flex';
      li.style.justifyContent = 'space-between';
      li.style.alignItems = 'center';
      li.style.gap = '8px';
      li.innerHTML = `
        <div>
          <div><strong>${esc(t.label)}</strong> · <code>${esc(t.tokenPrefix)}•••</code></div>
          <div class="audit-item__meta">建立：${esc(formatTime(t.createdAt))} · 最後使用：${esc(formatTime(t.lastUsedAt))}</div>
        </div>
        ${canManage ? `<button type="button" class="btn btn--ghost btn--sm" data-revoke-scim="${esc(t.id)}">撤銷</button>` : ''}
      `;
      const revBtn = li.querySelector('[data-revoke-scim]');
      if (revBtn) revBtn.addEventListener('click', () => handlers.onRevokeScimToken(t.id));
      ul.appendChild(li);
    }
    scimCard.appendChild(ul);
  }

  grid.appendChild(leftCol);
  grid.appendChild(scimCard);
  container.innerHTML = '';
  container.appendChild(grid);
}
