'use strict';

const crypto = require('node:crypto');
const { getSetting, setSetting } = require('../db');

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

function decodeBase64Url(str) {
  if (!str) return '';
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(base64, 'base64').toString('utf8');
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

function ingestGmailBatch(db, emails = [], { connectedEmail = '', replaceDemo = false, mode = 'plugin_bridge' } = {}) {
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

  let ingested = 0;
  for (const e of emails) {
    const subject = String(e.subject || '(Không có tiêu đề)').trim();
    const sender = String(e.sender || e.from || 'Unknown').trim();
    const content = cleanEmailBody(e.content || e.body || '');
    if (!content && !subject) continue;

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
    const project = e.project_name || inferProjectFromText(`${subject} ${content}`);
    const thread = e.group_or_thread || `Gmail (${connectedEmail || 'inbox'})`;

    const info = insertStmt.run(
      extId,
      sender,
      thread,
      project,
      subject,
      content,
      occurredAt,
      JSON.stringify({ from: sender, date: e.date || occurredAt, account: connectedEmail })
    );
    if (info.changes > 0) ingested++;
  }

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('gmail', ?, 'success', ?, 0, ?)
  `).run(
    mode,
    ingested,
    `Đồng bộ Gmail (${connectedEmail || 'tài khoản đã kết nối'}): +${ingested} email công việc mới`
  );

  return { connected_email: connectedEmail, received: emails.length, ingested };
}

async function syncGmailMessages(db, { maxResults = 20, queryOverride = '' } = {}) {
  const accessToken = await ensureFreshAccessToken(db);
  const query = queryOverride || getSetting(db, 'gmail_query', 'newer_than:7d');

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

  let ingested = 0;
  for (const ref of msgRefs) {
    const extId = `gmail_${ref.id}`;
    const existing = db.prepare('SELECT id FROM messages WHERE external_id = ?').get(extId);
    if (existing) continue;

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
    const bodyText = (extractBodyFromPayload(msg.payload) || msg.snippet || '').slice(0, 4000);
    const occurredAt = msg.internalDate
      ? new Date(Number(msg.internalDate)).toISOString().slice(0, 19)
      : new Date().toISOString().slice(0, 19);
    const project = inferProjectFromText(`${subject} ${bodyText}`);

    const info = insertStmt.run(
      extId,
      sender,
      `Thread ${msg.threadId || ref.id}`,
      project,
      subject,
      bodyText,
      occurredAt,
      JSON.stringify({ id: msg.id, threadId: msg.threadId, snippet: msg.snippet })
    );
    if (info.changes > 0) ingested++;
  }

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('gmail', 'oauth', 'success', ?, 0, ?)
  `).run(ingested, `Đồng bộ Gmail API thành công (${ingested} email mới, query: ${query})`);

  return { fetched: msgRefs.length, ingested };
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
  disconnectGmail,
};
