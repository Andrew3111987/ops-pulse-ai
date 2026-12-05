/**
 * OpsPulse AI — Google Apps Script cầu nối Zalo -> Google Sheet -> Render
 *
 * LƯU Ý: Google Apps Script không thể tự đăng nhập Zalo cá nhân (chat.zalo.me),
 * nhưng có thể dùng kèm 1 Google Sheet trung gian (nhân sự/Shortcut dán tin Zalo vào Sheet)
 * và chạy Trigger tự động mỗi 15 phút đẩy về OpsPulse AI.
 *
 * Cấu trúc cột trên Sheet "Zalo_Log" (hàng 1 là tiêu đề):
 * A: Thời gian | B: Tên nhóm Zalo | C: Dự án | D: Người gửi | E: Nội dung tin nhắn | F: Trạng thái đồng bộ
 */

const ZALO_CONFIG = {
  OPSPULSE_URL: 'https://ops-pulse-ai.onrender.com',
  SHEET_NAME: 'Zalo_Log',
  WEBHOOK_SECRET: '', // Để trống nếu không đặt ZALO_WEBHOOK_SECRET
};

function syncZaloSheetToOpsPulse() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(ZALO_CONFIG.SHEET_NAME) || ss.getSheets()[0];
  const data = sheet.getDataRange().getValues();
  if (data.length <= 1) return;

  const grouped = {};
  const rowIndexesToMark = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const occurredAt = row[0] ? new Date(row[0]).toISOString().slice(0, 19) : new Date().toISOString().slice(0, 19);
    const groupName = String(row[1] || 'Nhóm Zalo Dự án').trim();
    const projectName = String(row[2] || '').trim();
    const sender = String(row[3] || 'Thành viên Zalo').trim();
    const content = String(row[4] || '').trim();
    const syncedFlag = String(row[5] || '').trim();

    if (!content || syncedFlag === 'DONE') continue;

    const key = groupName + '||' + projectName;
    if (!grouped[key]) grouped[key] = { group_name: groupName, project_name: projectName, messages: [] };
    grouped[key].messages.push({
      sender: sender,
      content: content,
      occurred_at: occurredAt,
    });
    rowIndexesToMark.push(i + 1);
  }

  const keys = Object.keys(grouped);
  if (!keys.length) return;

  const baseUrl = ZALO_CONFIG.OPSPULSE_URL.replace(/\/+$/, '');
  const headers = {};
  if (ZALO_CONFIG.WEBHOOK_SECRET) headers['X-Webhook-Secret'] = ZALO_CONFIG.WEBHOOK_SECRET;

  for (let k = 0; k < keys.length; k++) {
    const batch = grouped[keys[k]];
    const res = UrlFetchApp.fetch(baseUrl + '/api/integrations/zalo/batch', {
      method: 'post',
      contentType: 'application/json',
      headers: headers,
      payload: JSON.stringify({
        group_name: batch.group_name,
        project_name: batch.project_name,
        messages: batch.messages,
        skip_analyze: k < keys.length - 1,
      }),
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
      throw new Error('Đồng bộ Zalo Sheet lỗi HTTP ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
    }
  }

  for (let idx = 0; idx < rowIndexesToMark.length; idx++) {
    sheet.getRange(rowIndexesToMark[idx], 6).setValue('DONE');
  }
  Logger.log('Đã đẩy ' + rowIndexesToMark.length + ' tin nhắn Zalo từ Sheet lên OpsPulse AI.');
}
