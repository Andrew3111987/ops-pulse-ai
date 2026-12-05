/**
 * OpsPulse AI — Google Apps Script đồng bộ Gmail (LỌC DỰ ÁN + ĐỌC FILE ĐÍNH KÈM) -> Render 24/7
 *
 * BẢN NÂNG CẤP v3:
 * 1. Lọc chặt email dự án: tự động bỏ quảng cáo, OTP, newsletter, mạng xã hội & mail cá nhân ngoài lề;
 *    giữ 100% email @alliancevn.com, ALLIANCE ERP, các dự án đang chạy & mail có tài liệu đính kèm.
 * 2. Đọc cả FILE ĐÍNH KÈM:
 *    - Tự giải nén & trích nội dung .xlsx, .docx trực tiếp bằng Utilities.unzip (không cần bật Drive API)
 *    - Tự đọc trực tiếp .csv, .tsv, .txt, .json, .xml
 *    - Gửi kèm dữ liệu .pdf (≤ 1,2 MB) để server OpsPulse AI trích xuất văn bản tự động
 *    - Cập nhật bổ sung nội dung đính kèm cho cả những email đã từng đồng bộ trước đó!
 * 3. Chia lô 15 email/lượt gửi để an toàn tuyệt đối với giới hạn kích thước & timeout trên Render.
 */

const CONFIG = {
  // 👇 THAY ĐÚNG LINK RENDER CỦA BẠN VÀO ĐÂY (không có dấu / ở cuối)
  OPSPULSE_URL: 'https://ops-pulse-ai.onrender.com',

  // Quét 45 ngày gần nhất trên toàn bộ hộp thư (Inbox + Nhãn dự án + Đã gửi + Lưu trữ)
  GMAIL_QUERY:
    '-in:trash -in:spam -category:promotions -category:social -category:forums newer_than:45d',

  MAX_THREADS: 80,
  MAX_MSGS_PER_THREAD: 5,
  CHUNK_SIZE: 15,

  // Giới hạn đọc file đính kèm
  MAX_ATTACHMENTS_PER_MSG: 5,
  MAX_EXTRACT_BYTES: 3 * 1024 * 1024, // 3 MB cho .xlsx/.docx/.csv/.txt
  MAX_PDF_BASE64_BYTES: 1200 * 1024,  // 1,2 MB cho .pdf gửi lên server giải mã
};

const NOISE_SENDER_RX =
  /noreply@|no-reply@|donotreply@|mailer-daemon|newsletter@|marketing@|promo@|notifications@|google\.com|accounts\.google|render\.com|github\.com|linkedin\.com|facebookmail|tiktok|shopee|lazada|tiki\.vn|grab\.com|agoda|booking\.com|vietjet|canva\.com|udemy|coursera|figma\.com|notion\.so|slack\.com|zoom\.us/i;

const NOISE_SUBJECT_RX =
  /khuyến mãi|giảm giá|ưu đãi|voucher|flash sale|mã xác thực|verification code|security alert|cảnh báo bảo mật|đăng nhập mới|new sign-?in|newsletter|unsubscribe/i;

const PROJECT_OR_ALLIANCE_RX =
  /alliancevn\.com|alliance\s*erp|\bodc\b|odc_|đồng khởi|dong khoi|brg|westin|26\.074|sailing|25\.328|25328|da23328|sonasea|sns\s*nt|26041|26\.041|26036|26\.036|ballroom|vina\s*[-–]\s*vn|oriental\s*q1|25\.447|da\.?2447|cityland|25\.191|cam\s*ranh|\bqnsv\b|sunny|da23100|greensmart|\bptc\b|\bbch\b|\bbmd\b/i;

const WORK_KEYWORDS_RX =
  /dự án|tiến độ|vướng mắc|chậm|trễ|quá hạn|nghiệm thu|bản vẽ|shop\s*drawing|trình mẫu|mẫu vật|vật tư|nhà máy|xưởng|nhà thầu|thầu phụ|\bntp\b|nhà cung cấp|\bncc\b|\bboq\b|\bvo\b|\bipc\b|\beot\b|quyết toán|tạm ứng|thanh toán|giải ngân|hợp đồng|\bpo\d|\bpo\b|giao hàng|xuất xưởng|sản xuất|chất lượng|punch\s*list|snag|defect|biên bản|báo cáo|thi công|lắp đặt|bàn giao|công trình|công trường|tvgs|chủ đầu tư|\bcđt\b|báo giá|đơn giá|phát sinh|nhân lực|artwork|bom màu|mẫu gạch|sàn gỗ|vải bọc|thảm|sơn pu|fidic|hồ sơ|kế hoạch|cảnh báo|khắc phục/i;

const WORK_EXT_RX = /\.(xlsx|xls|xlsm|docx|doc|pdf|csv|tsv|txt|dwg|pptx|ppt)$/i;

function syncGmailToOpsPulse() {
  const baseUrl = CONFIG.OPSPULSE_URL.replace(/\/+$/, '');
  const accountEmail = Session.getActiveUser().getEmail() || 'andrew3111987@gmail.com';

  // 1. Đánh thức Render (nếu gói Free đang ngủ)
  try {
    UrlFetchApp.fetch(baseUrl + '/api/health', { muteHttpExceptions: true });
  } catch (e) {
    Logger.log('Health ping note: ' + e);
  }

  // 2. Quét danh sách luồng email (hỗ trợ phân trang)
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
  let filteredOut = 0;
  let totalAttachments = 0;

  for (let i = 0; i < threads.length; i++) {
    const msgs = threads[i].getMessages();
    const recentMsgs = msgs.slice(-CONFIG.MAX_MSGS_PER_THREAD);
    const labels = threads[i].getLabels().map(function (l) { return l.getName(); }).join(', ');

    for (let j = 0; j < recentMsgs.length; j++) {
      const m = recentMsgs[j];
      const msgId = m.getId();
      if (seenIds[msgId]) continue;
      seenIds[msgId] = true;

      const from = m.getFrom() || '';
      const subject = m.getSubject() || '(Không có tiêu đề)';
      const plainBody = (m.getPlainBody() || '').slice(0, 3200);
      const rawAtts = m.getAttachments({ includeInlineImages: false, includeAttachments: true }) || [];
      const attNames = rawAtts.map(function (a) { return a.getName() || ''; });

      if (!isProjectEmail_(from, subject, plainBody, attNames)) {
        filteredOut++;
        continue;
      }

      const attachments = extractAttachmentsFromMessage_(rawAtts);
      totalAttachments += attachments.length;

      emails.push({
        external_id: 'gmail_' + msgId,
        sender: from,
        subject: subject,
        date: m.getDate().toISOString(),
        body: plainBody,
        group_or_thread: labels ? 'Gmail [' + labels + ']' : 'Gmail (' + accountEmail + ')',
        attachments: attachments,
      });
    }
  }

  Logger.log(
    'Quét ' + threads.length + ' luồng -> Giữ ' + emails.length + ' email dự án (lọc bỏ ' + filteredOut + ' mail ngoài lề), đọc ' + totalAttachments + ' file đính kèm.'
  );
  if (!emails.length) return;

  // 3. Chia từng lô gửi về OpsPulse AI
  let totalIngested = 0;
  let totalUpdatedAtt = 0;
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
    Logger.log('Lô ' + (Math.floor(offset / CONFIG.CHUNK_SIZE) + 1) + ' HTTP ' + code + ': ' + text.slice(0, 280));

    if (code < 200 || code >= 300) {
      throw new Error('Gửi lô email thất bại (HTTP ' + code + '): ' + text.slice(0, 280));
    }
    try {
      const parsed = JSON.parse(text);
      totalIngested += Number(parsed.ingested || 0);
      totalUpdatedAtt += Number(parsed.updated_with_attachments || 0);
    } catch (e) {}
  }

  Logger.log(
    'HOÀN TẤT: ' + emails.length + ' email dự án, nạp mới ' + totalIngested + ', bổ sung đính kèm ' + totalUpdatedAtt + ' mail cũ.'
  );
}

function isProjectEmail_(from, subject, body, attNames) {
  if (/alliancevn\.com|alliance\s*erp/i.test(from + ' ' + subject)) return true;
  if (NOISE_SENDER_RX.test(from) || NOISE_SUBJECT_RX.test(subject)) return false;

  const combined = from + ' ' + subject + ' ' + body.slice(0, 1400) + ' ' + attNames.join(' ');
  if (PROJECT_OR_ALLIANCE_RX.test(combined)) return true;
  if (WORK_KEYWORDS_RX.test(combined)) return true;
  for (let i = 0; i < attNames.length; i++) {
    if (WORK_EXT_RX.test(attNames[i])) return true;
  }
  return false;
}

function extractAttachmentsFromMessage_(rawAtts) {
  const out = [];
  const limit = Math.min(rawAtts.length, CONFIG.MAX_ATTACHMENTS_PER_MSG);

  for (let i = 0; i < limit; i++) {
    const att = rawAtts[i];
    const name = att.getName() || 'file_' + (i + 1);
    const contentType = att.getContentType() || '';
    const size = att.getSize() || 0;
    const lower = name.toLowerCase();

    const item = {
      name: name,
      content_type: contentType,
      size: size,
      extracted_text: '',
    };

    try {
      if (size > 0 && size <= CONFIG.MAX_EXTRACT_BYTES) {
        if (/\.(txt|csv|tsv|json|xml|md)$/i.test(lower) || contentType.indexOf('text/') === 0) {
          item.extracted_text = (att.getDataAsString('UTF-8') || '').replace(/\s+/g, ' ').trim().slice(0, 1400);
        } else if (/\.docx$/i.test(lower)) {
          item.extracted_text = extractDocxBlob_(att);
        } else if (/\.xlsx$/i.test(lower)) {
          item.extracted_text = extractXlsxBlob_(att);
        } else if (/\.pdf$/i.test(lower) && size <= CONFIG.MAX_PDF_BASE64_BYTES) {
          // Gửi base64 về server OpsPulse AI giải mã văn bản PDF tự động
          item.content_base64 = Utilities.base64Encode(att.getBytes());
        }
      }
    } catch (e) {
      Logger.log('Không đọc được đính kèm ' + name + ': ' + e);
    }

    out.push(item);
  }
  return out;
}

function decodeXml_(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractDocxBlob_(blob) {
  const zipBlob = blob.copyBlob().setContentType('application/zip');
  const files = Utilities.unzip(zipBlob);
  for (let i = 0; i < files.length; i++) {
    if (files[i].getName() === 'word/document.xml') {
      const xml = files[i].getDataAsString('UTF-8');
      const matches = xml.match(/<w:t\b[^>]*>[\s\S]*?<\/w:t>/g) || [];
      const parts = [];
      for (let j = 0; j < matches.length; j++) {
        parts.push(decodeXml_(matches[j].replace(/<w:t\b[^>]*>|<\/w:t>/g, '')));
      }
      return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 1400);
    }
  }
  return '';
}

function extractXlsxBlob_(blob) {
  const zipBlob = blob.copyBlob().setContentType('application/zip');
  const files = Utilities.unzip(zipBlob);
  const sharedStrings = [];
  let sheetXml = '';

  for (let i = 0; i < files.length; i++) {
    const fname = files[i].getName();
    if (fname === 'xl/sharedStrings.xml') {
      const ssXml = files[i].getDataAsString('UTF-8');
      const sis = ssXml.match(/<si>[\s\S]*?<\/si>/g) || [];
      for (let j = 0; j < sis.length && j < 400; j++) {
        const ts = sis[j].match(/<t\b[^>]*>[\s\S]*?<\/t>/g) || [];
        const txt = ts.map(function (t) { return decodeXml_(t.replace(/<t\b[^>]*>|<\/t>/g, '')); }).join('');
        sharedStrings.push(txt.replace(/\s+/g, ' ').trim());
      }
    } else if (!sheetXml && /^xl\/worksheets\/sheet1\.xml$/i.test(fname)) {
      sheetXml = files[i].getDataAsString('UTF-8');
    }
  }

  if (sheetXml) {
    const rows = sheetXml.match(/<row\b[\s\S]*?<\/row>/g) || [];
    const lines = [];
    for (let r = 0; r < rows.length && r < 25; r++) {
      const cells = rows[r].match(/<c\b([^>]*)>([\s\S]*?)<\/c>/g) || [];
      const rowVals = [];
      for (let c = 0; c < cells.length && c < 10; c++) {
        const typeM = cells[c].match(/\bt="([^"]+)"/);
        const vM = cells[c].match(/<v>([\s\S]*?)<\/v>/);
        let val = '';
        if (typeM && typeM[1] === 's' && vM) {
          val = sharedStrings[Number(vM[1])] || '';
        } else if (vM) {
          val = decodeXml_(vM[1]);
        }
        if (val) rowVals.push(val);
      }
      if (rowVals.length) lines.push(rowVals.join(' | '));
      if (lines.join('\n').length >= 1400) break;
    }
    if (lines.length) return lines.join('\n').slice(0, 1400);
  }

  return sharedStrings.filter(Boolean).slice(0, 60).join(' | ').slice(0, 1400);
}
