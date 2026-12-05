'use strict';

const crypto = require('node:crypto');
const { getSetting } = require('../db');

function verifyZaloWebhook(db, rawBody, headers, payload) {
  const oaSecret = getSetting(db, 'zalo_oa_secret');
  const webhookSecret = getSetting(db, 'zalo_webhook_secret');

  if (webhookSecret) {
    const provided = headers['x-webhook-secret'] || headers['x-zalo-secret'] || '';
    if (provided && provided === webhookSecret) return true;
  }

  const sigHeader = headers['x-zevent-signature'] || '';
  if (oaSecret && sigHeader) {
    const appId = payload.app_id || getSetting(db, 'zalo_app_id');
    const timestamp = String(payload.timestamp || '');
    const expected =
      'mac=' +
      crypto
        .createHash('sha256')
        .update(`${appId}${rawBody}${timestamp}${oaSecret}`)
        .digest('hex');
    if (sigHeader === expected) return true;
    return false;
  }

  if (!oaSecret && !webhookSecret) return true;
  return false;
}

function inferProject(text, fallback = 'Chung') {
  const s = String(text || '');
  if (/westin|26\.074/i.test(s)) return 'WESTIN-MUR (26.074)';
  if (/sonasea|sns\s*nt|26041|26036|26\.036/i.test(s)) return 'Sonasea Nha Trang (26036/26041)';
  if (/sailing|da23328/i.test(s)) return 'Sailing HL (DA23328)';
  if (/(?:^|[^a-z0-9])odc(?:$|[^a-z0-9_])|odc_|đồng khởi|dong khoi|brg/i.test(s)) return 'ODC Đồng Khởi (BRG)';
  if (/ballroom|vina\s*[-–]\s*vn/i.test(s)) return 'Sonasea Nha Trang (Ballroom)';
  if (/sunny/i.test(s)) return 'Dự án SUNNY';
  if (/ptc\b/i.test(s)) return 'Nội bộ PTC / Ban QLDA';
  const m = s.match(/(?:dự án|gói thầu)\s*[:\-]?\s*([A-Za-zÀ-ỹ0-9 \-]{3,35})/i);
  if (m) return m[1].trim().replace(/[.,;!?]+$/, '');
  return fallback;
}

function normalizeZaloPayload(payload) {
  // Format A: Official Zalo OA Webhook event
  if (payload.event_name && payload.message) {
    const text =
      payload.message.text ||
      (payload.message.attachments ? '[Đính kèm hình ảnh/tệp Zalo]' : '');
    const ts = payload.timestamp
      ? new Date(Number(payload.timestamp)).toISOString().slice(0, 19)
      : new Date().toISOString().slice(0, 19);
    const senderName =
      payload.sender?.display_name ||
      payload.sender?.name ||
      `Zalo User ${payload.sender?.id || 'unknown'}`;
    const groupName = payload.group_name || `Zalo OA (${payload.event_name})`;
    const project = payload.project_name || inferProject(`${groupName} ${text}`);

    return {
      external_id: `zalo_${payload.message.msg_id || crypto.randomUUID()}`,
      sender: senderName,
      group_or_thread: groupName,
      project_name: project,
      subject: text.slice(0, 76) + (text.length > 76 ? '…' : ''),
      content: text,
      occurred_at: ts,
    };
  }

  // Format B: Generic Zalo Bot / n8n / Make / Manual JSON webhook
  const content = String(payload.content || payload.text || payload.message || '').trim();
  if (!content) {
    throw Object.assign(new Error('Thiếu nội dung tin nhắn Zalo (content/text/message.text)'), {
      statusCode: 400,
    });
  }
  const ts = payload.occurred_at || payload.timestamp || new Date().toISOString().slice(0, 19);
  const normalizedTs = /^\d{10,13}$/.test(String(ts))
    ? new Date(Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts)).toISOString().slice(0, 19)
    : String(ts).slice(0, 19);
  const groupName = String(payload.group_or_thread || payload.group || 'Nhóm Zalo Công việc');

  return {
    external_id: `zalo_${payload.external_id || payload.message_id || crypto.randomUUID()}`,
    sender: String(payload.sender || payload.sender_name || 'Thành viên Zalo'),
    group_or_thread: groupName,
    project_name: String(payload.project_name || payload.project || inferProject(`${groupName} ${content}`)),
    subject: String(payload.subject || content.slice(0, 76) + (content.length > 76 ? '…' : '')),
    content,
    occurred_at: normalizedTs,
  };
}

function ingestZaloWebhook(db, payload, headers = {}, rawBody = '', mode = 'webhook') {
  if (mode === 'webhook' && !verifyZaloWebhook(db, rawBody, headers, payload)) {
    throw Object.assign(new Error('Chữ ký xác thực Zalo Webhook không hợp lệ'), { statusCode: 401 });
  }

  const normalized = normalizeZaloPayload(payload);
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO messages
        (external_id, channel, sender, group_or_thread, project_name, subject, content, occurred_at, raw_json, analyzed)
       VALUES (?, 'zalo', ?, ?, ?, ?, ?, ?, ?, 0)`
    )
    .run(
      normalized.external_id,
      normalized.sender,
      normalized.group_or_thread,
      normalized.project_name,
      normalized.subject,
      normalized.content,
      normalized.occurred_at,
      JSON.stringify(payload)
    );

  const inserted = info.changes > 0;
  const row = db.prepare('SELECT * FROM messages WHERE external_id = ?').get(normalized.external_id);

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('zalo', ?, 'success', ?, 0, ?)
  `).run(
    mode,
    inserted ? 1 : 0,
    inserted
      ? `Nhận tin nhắn Zalo từ ${normalized.sender} (${normalized.group_or_thread})`
      : `Bỏ qua tin nhắn Zalo trùng lặp (${normalized.external_id})`
  );

  return { inserted, message: row };
}

function buildOccurredAt(timeText, fallbackDate) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const today = fallbackDate || `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

  if (timeText) {
    const s = String(timeText).trim();
    // Full ISO already
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return s.slice(0, 19);
    // DD/MM/YYYY HH:MM or HH:MM DD/MM/YYYY
    const dmyHm = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4}).*?(\d{1,2}):(\d{2})/);
    if (dmyHm) {
      const yr = dmyHm[3].length === 2 ? `20${dmyHm[3]}` : dmyHm[3];
      return `${yr}-${pad(dmyHm[2])}-${pad(dmyHm[1])}T${pad(dmyHm[4])}:${dmyHm[5]}:00`;
    }
    const hmDmy = s.match(/(\d{1,2}):(\d{2}).*?(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (hmDmy) {
      const yr = hmDmy[5].length === 2 ? `20${hmDmy[5]}` : hmDmy[5];
      return `${yr}-${pad(hmDmy[4])}-${pad(hmDmy[3])}T${pad(hmDmy[1])}:${hmDmy[2]}:00`;
    }
    const hm = s.match(/^(\d{1,2}):(\d{2})$/);
    if (hm) {
      return `${today}T${pad(hm[1])}:${hm[2]}:00`;
    }
  }
  return `${today}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

/**
 * Parse raw pasted Zalo PC / Zalo Web group chat transcript into structured messages.
 * Handles common formats:
 *   - "[10:25] Nguyễn Văn A: Nội dung..."
 *   - "Nguyễn Văn A (10:25): Nội dung..."
 *   - "Nguyễn Văn A\nNội dung...\n10:25"
 *   - Plain paragraphs (treated as 1 message if no sender markers found)
 */
function parsePastedZaloText(rawText, defaultSender = 'Thành viên nhóm Zalo') {
  const lines = String(rawText || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim());

  const messages = [];
  let current = null;

  const pushCurrent = () => {
    if (current && current.content.trim()) {
      messages.push({
        sender: current.sender || defaultSender,
        time_text: current.time_text || '',
        content: current.content.trim(),
      });
    }
    current = null;
  };

  for (const line of lines) {
    if (!line) continue;

    // Pattern 1: [10:25] Name: Content  OR  [10:25 05/12/2026] Name: Content
    const p1 = line.match(/^\[(\d{1,2}:\d{2}(?:\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)?)\]\s*([^:]{2,48}):\s*(.+)$/);
    if (p1) {
      pushCurrent();
      current = { time_text: p1[1], sender: p1[2].trim(), content: p1[3].trim() };
      continue;
    }

    // Pattern 2: Name (10:25): Content  OR  Name - 10:25: Content
    const p2 = line.match(/^([^:\n]{2,45}?)\s*(?:\((\d{1,2}:\d{2})\)|-\s*(\d{1,2}:\d{2}))\s*:\s*(.+)$/);
    if (p2) {
      pushCurrent();
      current = { sender: p2[1].trim(), time_text: p2[2] || p2[3] || '', content: p2[4].trim() };
      continue;
    }

    // Pattern 3: Standalone time marker "10:25" right after a message in Zalo Web copy-paste
    const pTimeOnly = line.match(/^(\d{1,2}:\d{2})(?:\s*(?:Hôm nay|Hôm qua|\d{1,2}\/\d{1,2}\/\d{2,4}))?$/i);
    if (pTimeOnly && current) {
      current.time_text = pTimeOnly[1];
      pushCurrent();
      continue;
    }

    // Pattern 4: "Name: Content" (when Name is short, no URLs)
    const p4 = line.match(/^([A-ZÀ-Ỹ][A-Za-zÀ-ỹ0-9 .\-()]{1,38}):\s+(.{3,})$/);
    if (p4 && !/^(http|https|lưu ý|ghi chú|tiến độ|dự án|hạng mục|cảnh báo|báo cáo|kính gửi)/i.test(p4[1])) {
      pushCurrent();
      current = { sender: p4[1].trim(), time_text: '', content: p4[2].trim() };
      continue;
    }

    if (current) {
      current.content += '\n' + line;
    } else {
      current = { sender: defaultSender, time_text: '', content: line };
    }
  }
  pushCurrent();

  return messages;
}

/**
 * Ingest a batch of Zalo group messages from the Chrome Extension or Bulk Paste UI.
 */
function ingestZaloBatch(db, payload, headers = {}) {
  const webhookSecret = getSetting(db, 'zalo_webhook_secret');
  const source = payload.source || 'chrome_extension';
  if (source === 'chrome_extension' && webhookSecret) {
    const provided = headers['x-webhook-secret'] || headers['x-zalo-secret'] || '';
    if (provided && provided !== webhookSecret) {
      throw Object.assign(new Error('Webhook Secret không khớp với cấu hình trên OpsPulse AI'), {
        statusCode: 401,
      });
    }
  }

  const groupName = String(payload.group_name || payload.group || 'Nhóm Zalo Dự án').trim();
  const explicitProject = String(payload.project_name || '').trim();
  const rawList = Array.isArray(payload.messages) && payload.messages.length
    ? payload.messages
    : payload.raw_text
      ? parsePastedZaloText(payload.raw_text, payload.default_sender || 'Thành viên nhóm Zalo')
      : [];

  if (!rawList.length) {
    throw Object.assign(new Error('Không tìm thấy tin nhắn hợp lệ để đồng bộ'), { statusCode: 400 });
  }

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO messages
      (external_id, channel, sender, group_or_thread, project_name, subject, content, occurred_at, raw_json, analyzed)
    VALUES (?, 'zalo', ?, ?, ?, ?, ?, ?, ?, 0)
  `);

  let ingested = 0;
  let skipped = 0;
  const datePart = new Date().toISOString().slice(0, 10);

  for (const item of rawList) {
    const content = String(item.content || item.text || '').trim();
    if (!content || content.length < 2) continue;

    const sender = String(item.sender || 'Thành viên Zalo').trim();
    const occurredAt = item.occurred_at
      ? String(item.occurred_at).slice(0, 19)
      : buildOccurredAt(item.time_text, datePart);
    const project =
      explicitProject && explicitProject !== 'Tự nhận diện'
        ? explicitProject
        : inferProject(`${groupName} ${content}`, 'Chung');

    const dedupSeed = item.message_id
      ? `id:${item.message_id}`
      : `${groupName}|${sender}|${content.slice(0, 180)}|${occurredAt.slice(0, 13)}`;
    const extId = `zalo_grp_${crypto.createHash('sha1').update(dedupSeed).digest('hex').slice(0, 20)}`;
    const subject = `[${groupName}] ${content.replace(/\s+/g, ' ').slice(0, 68)}${content.length > 68 ? '…' : ''}`;

    const info = insertStmt.run(
      extId,
      sender,
      groupName,
      project,
      subject,
      content,
      occurredAt,
      JSON.stringify({ source, group: groupName, sender, time_text: item.time_text || '' })
    );
    if (info.changes > 0) ingested++;
    else skipped++;
  }

  const detectedProject =
    explicitProject && explicitProject !== 'Tự nhận diện'
      ? explicitProject
      : inferProject(groupName, 'Chung');

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('zalo', ?, 'success', ?, 0, ?)
  `).run(
    source,
    ingested,
    `Đồng bộ nhóm Zalo "${groupName}" (${source === 'chrome_extension' ? 'Chrome Extension' : 'Dán đoạn chat'}): +${ingested} tin mới${skipped ? `, bỏ qua ${skipped} tin trùng` : ''}`
  );

  return {
    group_name: groupName,
    project_name: detectedProject,
    received: rawList.length,
    ingested,
    skipped_duplicates: skipped,
  };
}

async function sendZaloOaNotification(db, recipientUserId, text) {
  const token = getSetting(db, 'zalo_access_token');
  if (!token) {
    throw Object.assign(new Error('Chưa cấu hình Zalo OA Access Token'), { statusCode: 400 });
  }
  const res = await fetch('https://openapi.zalo.me/v3.0/oa/message/cs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      access_token: token,
    },
    body: JSON.stringify({
      recipient: { user_id: recipientUserId },
      message: { text: String(text).slice(0, 1900) },
    }),
  });
  const data = await res.json();
  if (!res.ok || (data.error && data.error !== 0)) {
    throw new Error(data.message || 'Gửi tin nhắn Zalo OA thất bại');
  }
  return data;
}

module.exports = {
  verifyZaloWebhook,
  ingestZaloWebhook,
  ingestZaloBatch,
  parsePastedZaloText,
  sendZaloOaNotification,
};
