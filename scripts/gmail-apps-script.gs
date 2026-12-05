/**
 * OpsPulse AI — Google Apps Script đồng bộ ĐẦY ĐỦ Gmail -> Render 24/7
 *
 * BẢN NÂNG CẤP v2:
 * - Quét toàn bộ Hộp thư đến + Thư mục/Nhãn dự án + Thư đã gửi (bỏ giới hạn in:inbox)
 * - Mở rộng 45 ngày gần nhất (thay vì 14 ngày), tối đa 80 luồng, 5 thư mới nhất/luồng
 * - Chia lô 30 email/lượt gửi để không bị timeout trên Render và không bỏ sót email nào
 */

const CONFIG = {
  // 👇 THAY ĐÚNG LINK RENDER CỦA BẠN VÀO ĐÂY (không có dấu / ở cuối)
  OPSPULSE_URL: 'https://ops-pulse-ai.onrender.com',

  // Quét 45 ngày gần nhất trên toàn bộ hộp thư (Inbox + Nhãn dự án + Đã gửi + Lưu trữ)
  // Bỏ Thùng rác, Spam, Quảng cáo, Mạng xã hội và mail tự động hệ thống
  GMAIL_QUERY:
    '-in:trash -in:spam -category:promotions -category:social -from:noreply -from:no-reply -from:google.com -from:render.com -from:github.com newer_than:45d',

  MAX_THREADS: 80,
  MAX_MSGS_PER_THREAD: 5,
  CHUNK_SIZE: 30,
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

  // 2. Quét toàn bộ luồng email công việc (hỗ trợ phân trang nếu nhiều hơn 50 luồng)
  const threads = [];
  let start = 0;
  while (threads.length < CONFIG.MAX_THREADS) {
    const batchLen = Math.min(50, CONFIG.MAX_THREADS - threads.length);
    const page = GmailApp.search(CONFIG.GMAIL_QUERY, start, batchLen);
    if (!page || !page.length) break;
    for (let k = 0; k < page.length; k++) threads.push(page[k]);
    if (page.length < batchLen) break;
    start += batchLen;
  }

  const emails = [];
  const seenIds = {};

  for (let i = 0; i < threads.length; i++) {
    const msgs = threads[i].getMessages();
    const recentMsgs = msgs.slice(-CONFIG.MAX_MSGS_PER_THREAD);

    for (let j = 0; j < recentMsgs.length; j++) {
      const m = recentMsgs[j];
      const msgId = m.getId();
      if (seenIds[msgId]) continue;
      seenIds[msgId] = true;

      const from = m.getFrom() || '';
      if (/noreply@|no-reply@|mailer-daemon|google\.com|render\.com|github\.com|linkedin\.com|facebookmail/i.test(from)) {
        continue;
      }

      const labels = threads[i].getLabels().map(function (l) { return l.getName(); }).join(', ');
      emails.push({
        external_id: 'gmail_' + msgId,
        sender: from,
        subject: m.getSubject() || '(Không có tiêu đề)',
        date: m.getDate().toISOString(),
        body: (m.getPlainBody() || '').slice(0, 3500),
        group_or_thread: labels ? 'Gmail [' + labels + ']' : 'Gmail (' + accountEmail + ')',
      });
    }
  }

  Logger.log('Quét được ' + threads.length + ' luồng -> ' + emails.length + ' email công việc.');
  if (!emails.length) return;

  // 3. Chia từng lô 30 email gửi về OpsPulse AI để đảm bảo đủ 100% không bị quá tải
  let totalIngested = 0;
  for (let offset = 0; offset < emails.length; offset += CONFIG.CHUNK_SIZE) {
    const chunk = emails.slice(offset, offset + CONFIG.CHUNK_SIZE);
    const isLastChunk = offset + CONFIG.CHUNK_SIZE >= emails.length;

    const payload = {
      connected_email: accountEmail,
      mode: 'apps_script',
      replace_demo: false,
      skip_analyze: !isLastChunk,
      emails: chunk,
    };

    const res = UrlFetchApp.fetch(baseUrl + '/api/integrations/gmail/import-batch', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });

    const code = res.getResponseCode();
    const text = res.getContentText();
    Logger.log('Lô ' + (Math.floor(offset / CONFIG.CHUNK_SIZE) + 1) + ' HTTP ' + code + ': ' + text.slice(0, 260));

    if (code < 200 || code >= 300) {
      throw new Error('Gửi lô email thất bại (HTTP ' + code + '): ' + text.slice(0, 260));
    }
    try {
      const parsed = JSON.parse(text);
      totalIngested += Number(parsed.ingested || 0);
    } catch (e) {}
  }

  Logger.log('HOÀN TẤT: Tổng ' + emails.length + ' email đã quét, nạp mới ' + totalIngested + ' email.');
}
