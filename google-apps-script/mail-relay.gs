/**
 * Cadence 免費寄信通道（Google Apps Script Web App）
 *
 * 用途：
 *   透過你的 Google / Gmail 帳號免費寄送 Cadence 忘記密碼 6 位數驗證碼給「任意外部 Email」，
 *   不需要購買自有網域，且由 Google 官方伺服器簽章寄出（通過 SPF/DKIM/DMARC）。
 *
 * 部署步驟（約 2 分鐘）：
 *   1. 前往 https://script.google.com/ 點選「新專案」，將此檔案內容完整貼入 Code.gs 並儲存。
 *   2. 點選左側「專案設定（齒輪圖示）」→ 下方「指令碼屬性」→「新增指令碼屬性」：
 *        屬性名稱：MAIL_SECRET
 *        值：自訂一組高強度隨機字串（例如 32 字元以上的英數亂碼，稍後需填到 Cloudflare Worker 與 .env）
 *   3. 回到「編輯器」，在上方函式選單選擇 `authorizeMailScope` 並點「執行」，完成 Google 寄信授權。
 *   4. 點選右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」：
 *        - 執行身分：我（你的 Gmail）
 *        - 誰可以存取：所有人
 *      點選「部署」後，複製產生的網頁應用程式網址（格式為 https://script.google.com/macros/s/.../exec）。
 *   5. 將網址與密鑰設定到 Cloudflare Worker：
 *        cd cloudflare-worker
 *        npx wrangler secret put GAS_MAIL_URL
 *        npx wrangler secret put GAS_MAIL_SECRET
 */

function authorizeMailScope() {
  var quota = MailApp.getRemainingDailyQuota();
  Logger.log('Gmail 寄信授權成功！今日剩餘免費寄信額度：' + quota);
}

function doGet() {
  return jsonResponse({
    ok: true,
    service: 'cadence-gas-mail-relay',
    remainingDailyQuota: MailApp.getRemainingDailyQuota(),
  });
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ ok: false, error: '請求內容為空。' });
    }

    var payload = JSON.parse(e.postData.contents);
    var expectedSecret = String(
      PropertiesService.getScriptProperties().getProperty('MAIL_SECRET') || ''
    ).trim();

    if (!expectedSecret) {
      return jsonResponse({
        ok: false,
        error: 'Apps Script 尚未設定指令碼屬性 MAIL_SECRET。',
      });
    }

    var providedSecret = String(payload.secret || '').trim();
    if (!constantTimeEqual(providedSecret, expectedSecret)) {
      return jsonResponse({ ok: false, error: '驗證金鑰不正確。' });
    }

    var to = String(payload.to || '').trim();
    var subject = String(payload.subject || '').trim();
    var text = String(payload.text || '');
    var html = String(payload.html || '');
    var senderName = String(payload.senderName || 'Cadence').trim() || 'Cadence';

    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to) || to.length > 254) {
      return jsonResponse({ ok: false, error: '收件者 Email 格式不正確。' });
    }
    if (!subject || subject.length > 200) {
      return jsonResponse({ ok: false, error: '信件主旨無效。' });
    }
    if (!text && !html) {
      return jsonResponse({ ok: false, error: '信件內容不可為空。' });
    }

    var remaining = MailApp.getRemainingDailyQuota();
    if (remaining <= 0) {
      return jsonResponse({
        ok: false,
        error: 'Gmail 今日免費寄信額度已用完，請明天再試。',
      });
    }

    var options = {
      to: to,
      subject: subject,
      body: text || '請使用支援 HTML 的郵件用戶端檢視此信件。',
      name: senderName,
    };
    if (html) {
      options.htmlBody = html;
    }

    MailApp.sendEmail(options);

    return jsonResponse({
      ok: true,
      remainingDailyQuota: MailApp.getRemainingDailyQuota(),
    });
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: (err && err.message) || 'Google Apps Script 寄信發生未預期錯誤。',
    });
  }
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}
