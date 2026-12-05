'use strict';

const crypto = require('node:crypto');
const { getSetting, setSetting } = require('../db');
const { extractAttachmentText } = require('../utils/attachment-parser');

const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

function getGmailStatus(db) {
  const clientId = getSetting(db, 'gmail_client_id');
  const clientSecret = getSetting(db, 'gmail_client_secret');
  const refreshToken = getSetting(db, 'gmail_refresh_token');
  const connectedEmail = getSetting(db, 'gmail_connected_email');
  const mode = refreshToken ? 'oauth' : connectedEmail ? 'plugin_bridge' : 'disconnected';
  return {
    configured: Boolean(clientId && clientSecret) || Boolean(connectedEmail),
    connected: Boolean(refreshToken || connectedEmail),
    connection_mode: mode,
    connected_email: connectedEmail || '',
    redirect_uri: getSetting(db, 'gmail_redirect_uri'),
    query: getSetting(db, 'gmail_query', 'newer_than:7d'),
  };
}

function getGmailAuthUrl(db) {
  const clientId = getSetting(db, 'gmail_client_id');
  const redirectUri = getSetting(db, 'gmail_redirect_uri');
  if (!clientId) {
    throw Object.assign(
      new Error('Chưa cấu hình Gmail Client ID. Vui lòng nhập thông tin OAuth 2.0 trong mục Kết nối.'),
      { statusCode: 400 }
    );
  }
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GMAIL_SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function handleGmailCallback(db, code) {
  const clientId = getSetting(db, 'gmail_client_id');
  const clientSecret = getSetting(db, 'gmail_client_secret');
  const redirectUri = getSetting(db, 'gmail_redirect_uri');

  if (!clientId || !clientSecret) {
    throw new Error('Thiếu Gmail Client ID hoặc Client Secret');
  }

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });

  const tokenData = await tokenRes.json();
  if (!tokenRes.ok || tokenData.error) {
    throw new Error(tokenData.error_description || tokenData.error || 'Trao đổi OAuth token thất bại');
  }

  setSetting(db, 'gmail_access_token', tokenData.access_token || '');
  if (tokenData.refresh_token) {
    setSetting(db, 'gmail_refresh_token', tokenData.refresh_token);
  }
  const expiresAt = Date.now() + Number(tokenData.expires_in || 3500) * 1000;
  setSetting(db, 'gmail_token_expiry', String(expiresAt));

  // Fetch connected email
  let email = '';
  try {
    const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (userRes.ok) {
      const profile = await userRes.json();
      email = profile.email || '';
      setSetting(db, 'gmail_connected_email', email);
    }
  } catch {
    // Non-fatal
  }

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('gmail', 'oauth', 'success', 0, 0, ?)
  `).run(`Kết nối Gmail OAuth thành công (${email || 'tài khoản Google'})`);

  return { email };
}

async function ensureFreshAccessToken(db) {
  const accessToken = getSetting(db, 'gmail_access_token');
  const refreshToken = getSetting(db, 'gmail_refresh_token');
  const expiry = Number(getSetting(db, 'gmail_token_expiry', '0'));

  if (accessToken && expiry > Date.now() + 60_000) {
    return accessToken;
  }
  if (!refreshToken) {
    throw Object.assign(new Error('Chưa kết nối tài khoản Gmail OAuth.'), { statusCode: 400 });
  }

  const clientId = getSetting(db, 'gmail_client_id');
  const clientSecret = getSetting(db, 'gmail_client_secret');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || 'Không thể làm mới Gmail access token');
  }
  setSetting(db, 'gmail_access_token', data.access_token);
  setSetting(db, 'gmail_token_expiry', String(Date.now() + Number(data.expires_in || 3500) * 1000));
  return data.access_token;
}

function decodeBase64UrlBuffer(str) {
  if (!str) return Buffer.alloc(0);
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(base64, 'base64');
}

function decodeBase64Url(str) {
  if (!str) return '';
  return decodeBase64UrlBuffer(str).toString('utf8');
}

const NOISE_SENDER_RX =
  /noreply@|no-reply@|donotreply@|mailer-daemon|newsletter@|marketing@|promo@|notifications@|updates@|google\.com|accounts\.google|render\.com|github\.com|linkedin\.com|facebookmail|tiktok|shopee|lazada|tiki\.vn|grab\.com|agoda|booking\.com|vietjet|canva\.com|udemy|coursera|figma\.com|notion\.so|slack\.com|zoom\.us|apple\.com|microsoft\.com/i;

const NOISE_SUBJECT_RX =
  /khuyến mãi|giảm giá|ưu đãi|voucher|flash sale|mã xác thực|verification code|security alert|cảnh báo bảo mật|đăng nhập mới|new sign-?in|newsletter|unsubscribe|hóa đơn điện tử grab|shopee|lazada/i;

const ALLIANCE_OR_PROJECT_RX =
  /alliancevn\.com|alliance\s*erp|\bodc\b|odc_|đồng khởi|dong khoi|brg|westin|26\.074|sailing|25\.328|25328|da23328|sonasea|sns\s*nt|26041|26\.041|26036|26\.036|ballroom|vina\s*[-–]\s*vn|oriental\s*q1|25\.447|da\.?2447|cityland|25\.191|cam\s*ranh|\bqnsv\b|sunny|da23100|greensmart|\bptc\b|\bbch\b|\bbmd\b/i;

const WORK_KEYWORDS_RX =
  /dự án|tiến độ|vướng mắc|chậm|trễ|quá hạn|nghiệm thu|bản vẽ|shop\s*drawing|\bsd\b|trình mẫu|mẫu vật|vật tư|nhà máy|xưởng|nhà thầu|thầu phụ|\bntp\b|nhà cung cấp|\bncc\b|\bboq\b|\bvo\b|\bipc\b|\beot\b|quyết toán|tạm ứng|thanh toán|giải ngân|hợp đồng|\bpo\d|\bpo\b|giao hàng|xuất xưởng|sản xuất|chất lượng|punch\s*list|snag|defect|biên bản|báo cáo|thi công|lắp đặt|bàn giao|công trình|công trường|tvgs|chủ đầu tư|\bcđt\b|báo giá|đơn giá|phát sinh|nhân lực|artwork|bom màu|mẫu gạch|sàn gỗ|vải bọc|thảm|sơn pu|fidic|hồ sơ|kế hoạch|cảnh báo|khắc phục|lịch họp|biên bản họp/i;

const WORK_ATTACHMENT_EXT_RX = /\.(xlsx|xls|xlsm|docx|doc|pdf|csv|tsv|dwg|dxf|mpp|pptx|ppt|txt)$/i;

/**
 * Filter out non-project noise (ads, newsletters, OTPs, personal unrelated emails)
 * while strictly keeping ALL Alliance, ERP, project, vendor, factory & document emails.
 */
function shouldKeepProjectEmail({ sender = '', subject = '', body = '', attachments = [] }) {
  const from = String(sender || '');
  const subj = String(subject || '');
  const text = String(body || '');
  const attNames = (Array.isArray(attachments) ? attachments : [])
    .map((a) => String(a?.name || a?.filename || ''))
    .filter(Boolean);

  // Always keep Alliance internal / ERP emails
  if (/alliancevn\.com|alliance\s*erp/i.test(`${from} ${subj}`)) {
    return { keep: true, reason: 'alliance_domain' };
  }

  // Reject automated marketing, OTP, social, dev platform alerts
  if (NOISE_SENDER_RX.test(from) || NOISE_SUBJECT_RX.test(subj)) {
    return { keep: false, reason: 'noise_sender_or_subject' };
  }

  const combined = `${from} ${subj} ${text.slice(0, 1500)} ${attNames.join(' ')}`;
  if (ALLIANCE_OR_PROJECT_RX.test(combined)) {
    return { keep: true, reason: 'project_match' };
  }
  if (WORK_KEYWORDS_RX.test(combined)) {
    return { keep: true, reason: 'work_keyword_match' };
  }
  if (attNames.some((n) => WORK_ATTACHMENT_EXT_RX.test(n))) {
    return { keep: true, reason: 'work_attachment_match' };
  }

  return { keep: false, reason: 'unrelated_email' };
}

/**
 * Normalize & parse attachment list from Apps Script or OAuth Gmail API.
 */
function processEmailAttachments(rawAttachments = []) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const results = [];
  for (const att of rawAttachments.slice(0, 8)) {
    if (!att) continue;
    const name = String(att.name || att.filename || 'file_dinh_kem').trim();
    const contentType = String(att.content_type || att.contentType || att.mimeType || '').trim();
    let size = Number(att.size || 0);
    let extractedText = String(att.extracted_text || att.text || '').trim();

    if (!extractedText && att.content_base64) {
      try {
        const buf = Buffer.from(String(att.content_base64), 'base64');
        if (!size) size = buf.length;
        extractedText = extractAttachmentText(name, buf, contentType);
      } catch {
        extractedText = '';
      }
    } else if (!extractedText && Buffer.isBuffer(att.buffer)) {
      if (!size) size = att.buffer.length;
      extractedText = extractAttachmentText(name, att.buffer, contentType);
    }

    extractedText = extractedText.replace(/\s+/g, ' ').trim().slice(0, 1400);
    results.push({
      name,
      content_type: contentType,
      size,
      has_text: Boolean(extractedText),
      extracted_text: extractedText,
    });
  }
  return results;
}

function formatAttachmentsBlock(attachments = []) {
  if (!attachments.length) return '';
  const lines = [`📎 FILE ĐÍNH KÈM (${attachments.length}):`];
  for (const att of attachments) {
    const sizeLabel = att.size > 0 ? ` (${Math.max(1, Math.round(att.size / 1024))} KB)` : '';
    if (att.extracted_text) {
      lines.push(`• ${att.name}${sizeLabel}: ${att.extracted_text.slice(0, 900)}`);
    } else {
      lines.push(`• ${att.name}${sizeLabel} [Đã ghi nhận file đính kèm]`);
    }
  }
  return lines.join('\n').slice(0, 3200);
}

function collectAttachmentParts(payload, out = []) {
  if (!payload) return out;
  if (payload.filename && (payload.body?.attachmentId || payload.body?.data)) {
    out.push({
      filename: payload.filename,
      mimeType: payload.mimeType || '',
      size: Number(payload.body?.size || 0),
      attachmentId: payload.body?.attachmentId || '',
      inlineData: payload.body?.data || '',
    });
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      collectAttachmentParts(part, out);
    }
  }
  return out;
}

function extractBodyFromPayload(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractBodyFromPayload(part);
      if (nested) return nested;
    }
  }
  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return '';
}

function inferProjectFromText(text) {
  const s = String(text || '');
  if (/westin|26\.074/i.test(s)) return 'WESTIN-MUR (26.074)';
  if (/oriental\s*q1|25\.447|da\.?2447/i.test(s)) return 'Oriental Q1 (25.447)';
  if (/cityland|25\.191/i.test(s)) return 'Villa Cityland (25.191)';
  if (/cam\s*ranh/i.test(s)) return 'Sonasea Cam Ranh';
  if (/ballroom|vina\s*[-–]\s*vn/i.test(s)) return 'Sonasea Nha Trang (Ballroom)';
  if (/sonasea|sns\s*nt|26041|26\.041|26036|26\.036/i.test(s)) return 'Sonasea Nha Trang (26036/26041)';
  if (/sailing|25\.328|25328|da23328/i.test(s)) return 'Sailing Hạ Long (25.328)';
  if (/(?:^|[^a-z0-9])odc(?:$|[^a-z0-9_])|odc_|đồng khởi|dong khoi|brg/i.test(s)) return 'ODC Đồng Khởi (BRG)';
  if (/\bqnsv\b/i.test(s)) return 'Dự án QNSV';
  if (/sunny/i.test(s)) return 'Dự án SUNNY';
  if (/da23100/i.test(s)) return 'Dự án DA23100';
  if (/greensmart/i.test(s)) return 'Alliance - GreenSmart';
  if (/ptc\b/i.test(s)) return 'Nội bộ PTC / Ban QLDA';
  const m = s.match(/(?:dự án|gói thầu)\s*[:\-]?\s*([A-Za-zÀ-ỹ0-9 \-]{3,35})/i);
  if (m) return m[1].trim().replace(/[.,;!?]+$/, '');
  return 'Chung';
}

function cleanEmailBody(raw) {
  let text = String(raw || '').replace(/\r/g, '');
  // Trim repetitive email signature & deep forwarded chain after first reply separator
  const splitters = [
    /\nFrom:\s.+\nSent:/i,
    /\nNgười gửi:\s.+\nĐã gửi:/i,
    /\nThanks and [Bb]est [Rr]egards,?/i,
    /\nWarm regards,?/i,
  ];
  for (const rx of splitters) {
    const idx = text.search(rx);
    if (idx > 80) {
      text = text.slice(0, idx);
    }
  }
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3000);
}

function ingestGmailBatch(
  db,
  emails = [],
  { connectedEmail = '', replaceDemo = false, mode = 'plugin_bridge', skipFilter = false } = {}
) {
  if (connectedEmail) {
    setSetting(db, 'gmail_connected_email', connectedEmail);
  }
  if (replaceDemo) {
    db.prepare("DELETE FROM messages WHERE channel = 'gmail' AND external_id LIKE 'gmail_demo_%'").run();
  }

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO messages
      (external_id, channel, sender, group_or_thread, project_name, subject, content, occurred_at, raw_json, analyzed)
    VALUES (?, 'gmail', ?, ?, ?, ?, ?, ?, ?, 0)
  `);
  const selectExistingStmt = db.prepare('SELECT id, content, raw_json FROM messages WHERE external_id = ?');
  const upgradeAttStmt = db.prepare(
    'UPDATE messages SET content = ?, project_name = ?, raw_json = ?, analyzed = 0 WHERE id = ?'
  );

  let ingested = 0;
  let filteredOut = 0;
  let updatedWithAttachments = 0;
  let attachmentsParsed = 0;

  for (const e of emails) {
    const subject = String(e.subject || '(Không có tiêu đề)').trim();
    const sender = String(e.sender || e.from || 'Unknown').trim();
    const rawBody = cleanEmailBody(e.content || e.body || '');
    const rawAtts = Array.isArray(e.attachments) ? e.attachments : [];
    if (!rawBody && !subject && !rawAtts.length) continue;

    if (!skipFilter) {
      const check = shouldKeepProjectEmail({
        sender,
        subject,
        body: rawBody,
        attachments: rawAtts,
      });
      if (!check.keep) {
        filteredOut++;
        continue;
      }
    }

    const parsedAtts = processEmailAttachments(rawAtts);
    attachmentsParsed += parsedAtts.length;
    const attBlock = formatAttachmentsBlock(parsedAtts);
    const fullContent = [rawBody, attBlock].filter(Boolean).join('\n\n').slice(0, 6200);

    let occurredAt = e.occurred_at || '';
    if (!occurredAt && e.date) {
      const parsed = new Date(e.date);
      if (!Number.isNaN(parsed.getTime())) {
        const pad = (n) => String(n).padStart(2, '0');
        occurredAt = `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`;
      }
    }
    if (!occurredAt) occurredAt = new Date().toISOString().slice(0, 19);

    const extId =
      e.external_id ||
      `gmail_sync_${crypto.createHash('sha1').update(`${sender}|${subject}|${occurredAt}`).digest('hex').slice(0, 20)}`;
    const project = e.project_name || inferProjectFromText(`${subject} ${fullContent}`);
    const thread = e.group_or_thread || `Gmail (${connectedEmail || 'inbox'})`;

    const attMeta = parsedAtts.map((a) => ({
      name: a.name,
      content_type: a.content_type,
      size: a.size,
      has_text: a.has_text,
      excerpt: a.extracted_text.slice(0, 220),
    }));
    const rawJson = JSON.stringify({
      from: sender,
      date: e.date || occurredAt,
      account: connectedEmail,
      attachments: attMeta,
    });

    const existing = selectExistingStmt.get(extId);
    if (existing) {
      // Upgrade previously synced email if it now includes attachment details
      if (parsedAtts.length > 0 && !String(existing.content || '').includes('📎 FILE ĐÍNH KÈM')) {
        upgradeAttStmt.run(fullContent, project, rawJson, existing.id);
        updatedWithAttachments++;
      }
      continue;
    }

    const info = insertStmt.run(
      extId,
      sender,
      thread,
      project,
      subject,
      fullContent,
      occurredAt,
      rawJson
    );
    if (info.changes > 0) ingested++;
  }

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('gmail', ?, 'success', ?, 0, ?)
  `).run(
    mode,
    ingested + updatedWithAttachments,
    `Đồng bộ Gmail (${connectedEmail || 'tài khoản đã kết nối'}): +${ingested} email dự án mới, bỏ lọc ${filteredOut} mail ngoài lề, trích xuất ${attachmentsParsed} file đính kèm${updatedWithAttachments ? ` (cập nhật đính kèm cho ${updatedWithAttachments} mail cũ)` : ''}.`
  );

  return {
    connected_email: connectedEmail,
    received: emails.length,
    filtered_out: filteredOut,
    ingested,
    updated_with_attachments: updatedWithAttachments,
    attachments_parsed: attachmentsParsed,
  };
}

async function syncGmailMessages(db, { maxResults = 30, queryOverride = '' } = {}) {
  const accessToken = await ensureFreshAccessToken(db);
  const query = queryOverride || getSetting(db, 'gmail_query', '-in:trash -in:spam -category:promotions -category:social newer_than:30d');

  const listUrl = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  listUrl.searchParams.set('maxResults', String(Math.min(50, Math.max(1, maxResults))));
  if (query) listUrl.searchParams.set('q', query);

  const listRes = await fetch(listUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const listData = await listRes.json();
  if (!listRes.ok) {
    throw new Error(listData.error?.message || 'Lỗi truy vấn danh sách email từ Gmail API');
  }

  const msgRefs = listData.messages || [];
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO messages
      (external_id, channel, sender, group_or_thread, project_name, subject, content, occurred_at, raw_json, analyzed)
    VALUES (?, 'gmail', ?, ?, ?, ?, ?, ?, ?, 0)
  `);
  const upgradeAttStmt = db.prepare(
    'UPDATE messages SET content = ?, project_name = ?, raw_json = ?, analyzed = 0 WHERE id = ?'
  );

  let ingested = 0;
  let filteredOut = 0;
  let attachmentsParsed = 0;
  let updatedWithAttachments = 0;

  for (const ref of msgRefs) {
    const extId = `gmail_${ref.id}`;
    const existing = db.prepare('SELECT id, content FROM messages WHERE external_id = ?').get(extId);
    if (existing && String(existing.content || '').includes('📎 FILE ĐÍNH KÈM')) continue;

    const detailRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${ref.id}?format=full`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!detailRes.ok) continue;
    const msg = await detailRes.json();

    const headers = {};
    for (const h of msg.payload?.headers || []) {
      headers[h.name.toLowerCase()] = h.value;
    }
    const sender = headers.from || 'Unknown Sender';
    const subject = headers.subject || '(Không có tiêu đề)';
    const bodyText = cleanEmailBody(extractBodyFromPayload(msg.payload) || msg.snippet || '');
    const attParts = collectAttachmentParts(msg.payload);

    // Filter non-project noise BEFORE downloading attachments
    const check = shouldKeepProjectEmail({
      sender,
      subject,
      body: bodyText,
      attachments: attParts,
    });
    if (!check.keep) {
      filteredOut++;
      continue;
    }

    // Download & extract readable text from attachments (<= 5MB each)
    const rawAttachments = [];
    for (const part of attParts.slice(0, 6)) {
      let buf = null;
      if (part.size <= 5 * 1024 * 1024 && WORK_ATTACHMENT_EXT_RX.test(part.filename)) {
        if (part.inlineData) {
          buf = decodeBase64UrlBuffer(part.inlineData);
        } else if (part.attachmentId) {
          try {
            const attRes = await fetch(
              `https://gmail.googleapis.com/gmail/v1/users/me/messages/${ref.id}/attachments/${part.attachmentId}`,
              { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            if (attRes.ok) {
              const attJson = await attRes.json();
              if (attJson.data) buf = decodeBase64UrlBuffer(attJson.data);
            }
          } catch {
            // Keep metadata even if download fails
          }
        }
      }
      rawAttachments.push({
        name: part.filename,
        content_type: part.mimeType,
        size: part.size,
        buffer: buf,
      });
    }

    const parsedAtts = processEmailAttachments(rawAttachments);
    attachmentsParsed += parsedAtts.length;
    const attBlock = formatAttachmentsBlock(parsedAtts);
    const fullContent = [bodyText, attBlock].filter(Boolean).join('\n\n').slice(0, 6200);

    const occurredAt = msg.internalDate
      ? new Date(Number(msg.internalDate)).toISOString().slice(0, 19)
      : new Date().toISOString().slice(0, 19);
    const project = inferProjectFromText(`${subject} ${fullContent}`);
    const rawJson = JSON.stringify({
      id: msg.id,
      threadId: msg.threadId,
      snippet: msg.snippet,
      attachments: parsedAtts.map((a) => ({
        name: a.name,
        content_type: a.content_type,
        size: a.size,
        has_text: a.has_text,
        excerpt: a.extracted_text.slice(0, 220),
      })),
    });

    if (existing) {
      if (parsedAtts.length > 0) {
        upgradeAttStmt.run(fullContent, project, rawJson, existing.id);
        updatedWithAttachments++;
      }
      continue;
    }

    const info = insertStmt.run(
      extId,
      sender,
      `Thread ${msg.threadId || ref.id}`,
      project,
      subject,
      fullContent,
      occurredAt,
      rawJson
    );
    if (info.changes > 0) ingested++;
  }

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('gmail', 'oauth', 'success', ?, 0, ?)
  `).run(
    ingested + updatedWithAttachments,
    `Đồng bộ Gmail API: +${ingested} email dự án mới, bỏ lọc ${filteredOut} mail ngoài lề, đọc ${attachmentsParsed} file đính kèm (query: ${query})`
  );

  return {
    fetched: msgRefs.length,
    filtered_out: filteredOut,
    ingested,
    updated_with_attachments: updatedWithAttachments,
    attachments_parsed: attachmentsParsed,
  };
}

function disconnectGmail(db) {
  setSetting(db, 'gmail_access_token', '');
  setSetting(db, 'gmail_refresh_token', '');
  setSetting(db, 'gmail_token_expiry', '');
  setSetting(db, 'gmail_connected_email', '');
}

module.exports = {
  getGmailStatus,
  getGmailAuthUrl,
  handleGmailCallback,
  syncGmailMessages,
  ingestGmailBatch,
  shouldKeepProjectEmail,
  disconnectGmail,
};
