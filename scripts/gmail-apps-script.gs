/**
 * OpsPulse AI — Google Apps Script tự động đồng bộ Gmail -> Render 24/7
 * Không cần Google Cloud Console OAuth, không hết hạn sau 7 ngày!
 *
 * HƯỚNG DẪN NHANH:
 * 1. Vào https://script.google.com (đăng nhập andrew3111987@gmail.com) -> Dự án mới (New project).
 * 2. Dán toàn bộ code này vào file Code.gs, sửa OPSPULSE_URL thành link Render của bạn.
 * 3. Bấm Lưu (Cmd+S) -> chọn hàm `syncGmailToOpsPulse` -> bấm Chạy (Run) lần đầu để cấp quyền Gmail.
 * 4. Vào mục Kích hoạt (Triggers - biểu tượng đồng hồ bên trái) -> Thêm trình kích hoạt:
 *    Hàm: syncGmailToOpsPulse | Nguồn: Theo thời gian (Time-driven) | Mỗi 10 hoặc 15 phút -> Lưu!
 */

const CONFIG = {
  // 👇 THAY ĐÚNG LINK RENDER CỦA BẠN VÀO ĐÂY (không có dấu / ở cuối)
  OPSPULSE_URL: 'https://ops-pulse-ai.onrender.com',

  // Bộ lọc Gmail: lấy email hộp thư đến 14 ngày gần nhất, bỏ quảng cáo & email hệ thống tự động
  GMAIL_QUERY: 'in:inbox -category:promotions -category:social -from:noreply -from:no-reply -from:google.com -from:render.com -from:github.com newer_than:14d',

  // Số luồng email tối đa mỗi lần quét (tối đa 30 để chạy nhanh)
  MAX_THREADS: 25,
};

function syncGmailToOpsPulse() {
  const baseUrl = CONFIG.OPSPULSE_URL.replace(/\/+$/, '');
  const accountEmail = Session.getActiveUser().getEmail() || 'andrew3111987@gmail.com';

  // 1. Đánh thức Render (nếu gói Free đang ngủ)
  try {
    UrlFetchApp.fetch(baseUrl + '/api/health', { muteHttpExceptions: true });
  } catch (e) {
    Logger.log('Health ping note: ' + e);
  }

  // 2. Quét email công việc theo bộ lọc
  const threads = GmailApp.search(CONFIG.GMAIL_QUERY, 0, CONFIG.MAX_THREADS);
  const emails = [];

  for (let i = 0; i < threads.length; i++) {
    const thread = threads[i];
    const msgs = thread.getMessages();
    // Lấy 2 email mới nhất trong mỗi luồng để đảm bảo có đủ nội dung trao đổi thực tế
    const recentMsgs = msgs.slice(-2);

    for (let j = 0; j < recentMsgs.length; j++) {
      const m = recentMsgs[j];
      const from = m.getFrom() || '';
      if (/noreply@|no-reply@|mailer-daemon|google\.com|render\.com|github\.com/i.test(from)) {
        continue;
      }

      emails.push({
        external_id: 'gmail_' + m.getId(),
        sender: from,
        subject: m.getSubject() || '(Không có tiêu đề)',
        date: m.getDate().toISOString(),
        body: (m.getPlainBody() || '').slice(0, 3500),
        group_or_thread: 'Gmail (' + accountEmail + ')',
      });
    }
  }

  if (!emails.length) {
    Logger.log('Không có email công việc mới khớp bộ lọc.');
    return;
  }

  // 3. Đẩy dữ liệu về OpsPulse AI (server tự chống trùng lặp & chạy phân tích 6 nhóm vướng mắc)
  const payload = {
    connected_email: accountEmail,
    mode: 'apps_script',
    replace_demo: false,
    emails: emails,
  };

  const res = UrlFetchApp.fetch(baseUrl + '/api/integrations/gmail/import-batch', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  const text = res.getContentText();
  Logger.log('HTTP ' + code + ': ' + text);

  if (code < 200 || code >= 300) {
    throw new Error('Gửi về OpsPulse AI thất bại (HTTP ' + code + '): ' + text.slice(0, 300));
  }
}
