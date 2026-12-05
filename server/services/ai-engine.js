'use strict';

const crypto = require('node:crypto');
const { getSetting, dateOffset } = require('../db');
const { getRelevantPtcContext } = require('../knowledge/ptc-procedures');

const ISSUE_CATEGORIES = [
  'Tiến độ',
  'Chi phí',
  'Chất lượng',
  'Nhà thầu phụ',
  'Nhà máy',
  'Nhà cung cấp',
];

const GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3.8-flash',
];

async function callGeminiJson(db, systemPrompt, userPrompt) {
  const apiKey = getSetting(db, 'gemini_api_key');
  const preferred = getSetting(db, 'gemini_model', 'gemini-3.5-flash') || 'gemini-3.5-flash';
  if (!apiKey) return null;

  const candidates = Array.from(new Set([preferred, ...GEMINI_FALLBACK_MODELS]));
  let lastErr = null;

  for (const model of candidates) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      lastErr = new Error(`Gemini (${model}) lỗi ${res.status}: ${errText.slice(0, 220)}`);
      // Retry next candidate model on 404 / 400 / 429 (free-tier quota exceeded on a specific model)
      if (res.status === 404 || res.status === 400 || res.status === 429) continue;
      throw lastErr;
    }

    const data = await res.json();
    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!rawText) throw new Error('Gemini API không trả về nội dung JSON');

    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    return JSON.parse(cleaned);
  }

  throw lastErr || new Error('Không gọi được Gemini API');
}

async function testGeminiConnection(db) {
  const apiKey = getSetting(db, 'gemini_api_key');
  const preferred = getSetting(db, 'gemini_model', 'gemini-3.5-flash') || 'gemini-3.5-flash';
  if (!apiKey) {
    return { ok: false, error: 'Chưa nhập Gemini API Key.' };
  }
  const candidates = Array.from(new Set([preferred, ...GEMINI_FALLBACK_MODELS]));
  const errors = [];
  for (const model of candidates) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Trả lời đúng 1 từ: OK' }] }],
      }),
    });
    if (res.ok) {
      return {
        ok: true,
        active_model: model,
        switched_from: model !== preferred ? preferred : undefined,
      };
    }
    const errText = await res.text().catch(() => '');
    errors.push(`${model} (${res.status}): ${errText.slice(0, 140)}`);
    if (res.status === 401 || res.status === 403) break;
  }
  return { ok: false, error: errors.join(' | ') };
}

function normalizeAscii(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

function makeFingerprint(project, title) {
  const norm = normalizeAscii(`${project}|${title}`)
    .replace(/[^a-z0-9]+/g, '_')
    .slice(0, 80);
  return 'fp_' + crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

/**
 * Strip greeting/boilerplate lines from Vietnamese emails/Zalo messages
 * so the recorded root cause shows the ACTUAL project issue clearly.
 */
function extractCleanIssueSummary(rawText, subject = '') {
  const lines = String(rawText || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const meaningful = [];
  for (const line of lines) {
    if (/^(dear|kính gửi|chào|gửi\s+(anh|chị|em|team|nhà thầu)|em cảm ơn|chị cảm ơn|cảm ơn|trân trọng|thanks|warm regards|best regards|safety\s*[–-]\s*environment)/i.test(line)) {
      continue;
    }
    if (/^(mobile|email|website|tel|office|m:|e:|c:|a\s+tầng)\s*[:.]?/i.test(line)) continue;
    if (/^(material sourcing|project manager|project director|project coordinate|site supervisor|site secretary|tender executive|construction director|purchasing executive|accountant|nhân viên kế hoạch|trưởng ban)/i.test(line)) {
      continue;
    }
    if (/^(dạ em nhận thông tin|chị nhận thông tin|em nhận thông tin|ok anh|ok chị|em đã nhận|xem phản hồi bên dưới)/i.test(line)) {
      continue;
    }
    // Strip inline greeting prefix on same line
    let cleaned = line
      .replace(/^dear[^,.\n]{0,60}[,.:]\s*/i, '')
      .replace(/^gửi\s+(?:anh|chị|em|nhà thầu)[^,.\n]{0,45}[,.:]\s*/i, '')
      .replace(/^căn cứ\s+hợp đồng[^,.\n]{0,160}[,.]\s*/i, '')
      .trim();
    if (cleaned.length >= 12) {
      meaningful.push(cleaned);
    }
    if (meaningful.join(' ').length >= 340) break;
  }

  // Deduplicate accidental repeated phrases from nested DOM copy
  const uniqueLines = Array.from(new Set(meaningful));
  const joined = uniqueLines.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length >= 20) return joined.slice(0, 380);
  return String(subject || rawText || '').replace(/\s+/g, ' ').trim().slice(0, 320);
}

/**
 * Detect ALL matching categories among the 6 exact user-requested groups:
 * Tiến độ | Chi phí | Chất lượng | Nhà thầu phụ | Nhà máy | Nhà cung cấp
 */
function classifyIssueCategories(text) {
  const t = String(text || '').toLowerCase();
  const cats = [];

  if (/nhà máy|\bbmd\b|pc nm|gđnm|sản xuất|xưởng|đặt.*erp|gia công tại xưởng/.test(t)) {
    cats.push('Nhà máy');
  }
  if (/nhà thầu phụ|\bntp\b|nt\s+vina|vina\s*[–-]\s*vn|song cát|nhà thầu|nhóm thợ|đội sơn|thuê ngoài|thiếu nhân lực|5\s*cn/.test(t)) {
    cats.push('Nhà thầu phụ');
  }
  if (/nhà cung cấp|\bncc\b|\bdpa\b|cung ứng|vật tư|giao hàng|đơn hàng|po\d|vải|gạch|sàn gỗ|thảm|sơn pu|vật tư phụ|ccdc/.test(t)) {
    cats.push('Nhà cung cấp');
  }
  if (/chất lượng|mẫu|artwork|bom màu|spec|mã duyệt|ve\b|defect|lỗi|nghiệm thu|co\/cq|shopdrawing|chưa chính xác|sửa lỗi/.test(t)) {
    cats.push('Chất lượng');
  }
  if (/chi phí|tạm ứng|thanh toán|giải ngân|đơn giá|báo giá|lương|công nợ|hóa đơn|ngân sách|trừ vào thanh toán|phát sinh.*tiền|400k|420\.000|470\.000/.test(t)) {
    cats.push('Chi phí');
  }
  if (/tiến độ|chậm|trễ|quá hạn|gấp|bàn giao|lùi lịch|chậm nhất|lần 3|phát sinh|22 ngày|chưa nhận được đủ|chưa tăng thêm/.test(t)) {
    cats.push('Tiến độ');
  }

  if (cats.length === 0) cats.push('Tiến độ');
  return Array.from(new Set(cats));
}

function pickPrimaryCategory(cats, subject = '') {
  const s = String(subject || '').toLowerCase();
  if (/nhà máy|\bbmd\b|sản xuất/.test(s) && cats.includes('Nhà máy')) return 'Nhà máy';
  if (/nhà thầu|thiếu nhân lực|song cát|vina/.test(s) && cats.includes('Nhà thầu phụ')) return 'Nhà thầu phụ';
  if (/tạm ứng|thanh toán|lương|đơn giá|chi phí/.test(s) && cats.includes('Chi phí')) return 'Chi phí';
  if (/mẫu|artwork|bom màu|chất lượng|defect|spec/.test(s) && cats.includes('Chất lượng')) return 'Chất lượng';
  if (/vật tư|giao hàng|thảm|gạch|ncc|po/.test(s) && cats.includes('Nhà cung cấp')) return 'Nhà cung cấp';
  if (/tiến độ|chậm|trễ|phát sinh/.test(s) && cats.includes('Tiến độ')) return 'Tiến độ';
  return cats[0] || 'Tiến độ';
}

function extractDelayDays(text, fallback = 0) {
  if (fallback > 0) return fallback;
  const direct = text.match(/(?:chậm|trễ|quá hạn|lùi|treo)\s*(?:khoảng|thêm|đến|tới)?\s*(\d{1,2})\s*(?:ngày|ngay)/i);
  if (direct) return Number(direct[1]);
  const bridged = text.match(/(?:chậm|trễ|quá hạn|lùi|treo)[^.!?\n]{0,55}?(\d{1,2})\s*(?:ngày|ngay)/i);
  if (bridged) return Number(bridged[1]);
  const w = text.match(/(?:chậm|trễ|lùi)[^.!?\n]{0,35}?(\d)\s*(?:tuần|tuan)/i);
  if (w) return Number(w[1]) * 7;
  const dl = text.match(/(?:chậm nhất|dự kiến|hạn)\s*[:\-]?\s*(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{2,4})/i);
  if (dl) {
    const yr = dl[3].length === 2 ? Number('20' + dl[3]) : Number(dl[3]);
    const target = new Date(yr, Number(dl[2]) - 1, Number(dl[1]));
    const today = new Date();
    const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const diff = Math.floor((todayMidnight.getTime() - target.getTime()) / 86_400_000);
    if (diff > 0 && diff < 120) return diff;
  }
  return 0;
}

/**
 * Determine whether a message reports a real project issue across ANY of the 6 dimensions
 * (Tiến độ, Chi phí, Chất lượng, Nhà thầu phụ, Nhà máy, Nhà cung cấp),
 * while ignoring pure one-line acknowledgements ("Dạ em nhận thông tin ạ") or HR nomination emails.
 */
function isProjectIssueSignal(subject, content) {
  const cleanBody = extractCleanIssueSummary(content, '');
  const combined = `${subject} ${cleanBody}`;

  // Ignore pure short acknowledgements or internal HR nomination/staff list threads
  if (/^(dạ em nhận thông tin|chị nhận thông tin|em nhận thông tin|ok anh|ok chị|cảm ơn)/i.test(content.trim()) && content.trim().length < 180) {
    return false;
  }
  if (/danh sach gs|đề cử pm|bô sung làm cht|bổ sung làm cht|đào tạo trong đợt này/i.test(combined)) {
    return false;
  }

  return /(chậm|trễ|quá hạn|lùi tiến độ|lùi lịch|chưa về|chưa duyệt|chưa ký|chưa chính xác|chưa nhận được đủ|chưa tăng thêm|treo hồ sơ|tắc|vướng mắc|thiếu vật tư|thiếu thợ|thiếu nhân|cần gấp|gấp bàn giao|tạm dừng|chờ việc|hải quan|chưa giải ngân|nguy cơ|cảnh báo|chậm nhất|phát sinh|đề xuất vật tư|đề nghị tạm ứng|hồ sơ tạm ứng|trình duyệt|artwork|bom màu|đơn giá|lịch gửi lần|nhà máy.*giao|defect|overdue|delayed)/i.test(
    combined
  );
}

function determineSeverity(delayDays, text, cats) {
  const t = text.toLowerCase();
  if (
    delayDays >= 4 ||
    /đường găng|cpm|dừng thi công|chờ việc|khẩn cấp|nghiêm trọng|tắc dòng tiền|hải quan giữ|thiếu nhân lực|lần 3|chưa nhận được đủ|cảnh báo chậm tiến độ/.test(t)
  ) {
    return 'critical';
  }
  if (
    delayDays >= 2 ||
    /cần gấp|gấp bàn giao|phát sinh.*tầng|nhà máy.*30\/12|tạm ứng.*lương|chưa chính xác|trừ vào thanh toán/.test(t)
  ) {
    return 'high';
  }
  if (delayDays >= 1 || cats.includes('Nhà cung cấp') || cats.includes('Chất lượng') || cats.includes('Chi phí')) {
    return 'medium';
  }
  return 'low';
}

/**
 * Extract strong domain entity tokens for cross-channel (Gmail <-> Zalo <-> ERP) issue matching.
 */
function extractEntityTokens(text) {
  const norm = normalizeAscii(text);
  const entities = [];
  const patterns = [
    ['bmd', /\bbmd\b|nha may bmd|13 hang muc|14 hang muc/],
    ['vai', /\bvai\b|vai boc/],
    ['tham_dpa', /\bdpa\b|tham phong|tham hanh lang|bom mau|artwork/],
    ['gach_sango', /ct-01|ct-02|wd-01|san go|gach va san|sf-03/],
    ['tang1_phatsinh', /tang 1|tu ruou|ban an|ghe an|nha hang/],
    ['vina_ballroom', /vina|ballroom|thach cao|5\s*cn|thieu nhan luc/],
    ['songcat_villa', /song cat|villa a|da thach anh/],
    ['luong_son_cuong', /le duy cuong|luong tuan|cn pu|son nuoc/],
    ['vattuphu_pu', /vat tu phu|khu public|chu quyt|do go.*pu/],
    ['tamung_sailing', /ho so tam ung|tam ung cac nha thau|cot uu tien/],
    ['po_gach_bungalow', /po26-3117|bugalow|bungalow|bu-tl-03/],
  ];
  for (const [key, rx] of patterns) {
    if (rx.test(norm)) entities.push(key);
  }
  return entities;
}

function extractKeywordSet(text) {
  const stop = new Set([
    'du', 'an', 'cong', 'trinh', 'cua', 'cho', 'voi', 'cac', 'nay', 'nha', 've', 'va', 'la', 'co', 'da',
    'khong', 'duoc', 'trong', 'theo', 'gui', 'anh', 'chi', 'em', 'ngay', 'thang', 'nam', '2026', 're', 'tl', 'fw',
    'canh', 'bao', 'cham', 'tre', 'tien', 'do', 'thong', 'tin', 'de', 'nghi', 'phieu', 'ho', 'so', 'ptc', 'pm',
  ]);
  const words = normalizeAscii(text)
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stop.has(w));
  return new Set(words);
}

/**
 * Find an existing alert representing the SAME real-world issue across Gmail, Zalo, or ERP
 * so both channels stay synchronized into ONE unified issue record.
 */
function findMatchingAlert(db, projectName, title, text) {
  const newEntities = extractEntityTokens(`${title} ${text}`);
  const newWords = extractKeywordSet(`${title} ${text}`);
  const normProj = normalizeAscii(projectName);

  const candidates = db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT 80').all();
  let best = null;
  let bestScore = 0;

  for (const al of candidates) {
    const alProj = normalizeAscii(al.project_name);
    const sameProject =
      normProj === alProj ||
      (normProj.includes('sonasea') && alProj.includes('sonasea')) ||
      (normProj.includes('odc') && alProj.includes('odc')) ||
      (normProj.includes('westin') && alProj.includes('westin')) ||
      (normProj.includes('sailing') && alProj.includes('sailing'));

    const alEntities = extractEntityTokens(`${al.title} ${al.root_cause}`);
    const sharedEntities = newEntities.filter((e) => alEntities.includes(e));

    // Strong entity match (even if Zalo group didn't repeat exact project code)
    if (sharedEntities.length >= 1 && (sameProject || normProj === 'chung' || alProj === 'chung')) {
      const score = sharedEntities.length * 10 + (sameProject ? 5 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = al;
      }
      continue;
    }

    // Do not merge two different explicit entities (e.g. BMD 22-day delay vs Tầng 1 phát sinh)
    if (newEntities.length > 0 && alEntities.length > 0 && sharedEntities.length === 0) {
      continue;
    }

    // Same project + strong keyword overlap
    if (sameProject && normProj !== 'chung') {
      const alWords = extractKeywordSet(`${al.title} ${al.root_cause}`);
      let overlap = 0;
      for (const w of newWords) {
        if (alWords.has(w)) overlap++;
      }
      if (overlap >= 3 && overlap > bestScore) {
        bestScore = overlap;
        best = al;
      }
    }
  }

  return best;
}

function cleanAlertTitle(rawTitle, delayDays) {
  let t = String(rawTitle || '')
    .replace(/^(?:(?:RE|FW|FWD|TL)\s*:\s*)+/i, '')
    .replace(/^\[ERP[^\]]*\]\s*/i, '')
    .replace(/^\[[^\]]+\]\s*/, '')
    .trim();
  if (delayDays > 0 && !new RegExp(`\\b${delayDays}\\s*ngày`, 'i').test(t)) {
    t = `${t} (Chậm ${delayDays} ngày)`;
  }
  return t.slice(0, 180);
}

function mergeChannelEvidence(existingJson, channel, entry) {
  let ev = {};
  try {
    ev = JSON.parse(existingJson || '{}');
  } catch {
    ev = {};
  }
  if (!Array.isArray(ev[channel])) ev[channel] = [];
  const exists = ev[channel].some(
    (e) => (entry.ref && e.ref === entry.ref) || (e.excerpt === entry.excerpt && e.sender === entry.sender)
  );
  if (!exists && entry) {
    ev[channel].unshift(entry);
    ev[channel] = ev[channel].slice(0, 6);
  }
  return ev;
}

/**
 * Save or merge an issue alert WITHOUT auto-generating action plans.
 * Action plans are strictly on-demand when the user clicks "Chạy AI đề xuất phương án".
 */
function saveAlertRecord(db, alertData, engineUsed) {
  const cats =
    Array.isArray(alertData.categories) && alertData.categories.length
      ? alertData.categories.filter((c) => ISSUE_CATEGORIES.includes(c))
      : classifyIssueCategories(`${alertData.title} ${alertData.root_cause}`);
  const primaryCat = ISSUE_CATEGORIES.includes(alertData.category)
    ? alertData.category
    : pickPrimaryCategory(cats, alertData.title);
  if (!cats.includes(primaryCat)) cats.unshift(primaryCat);

  const projectName = alertData.project_name || 'Chung';
  const delayDays = Math.max(0, Number(alertData.delay_days || 0));
  const title = cleanAlertTitle(alertData.title, delayDays);
  const fp = alertData.fingerprint || makeFingerprint(projectName, title);

  const byFp = db.prepare('SELECT * FROM alerts WHERE fingerprint = ?').get(fp);
  const existing = byFp || findMatchingAlert(db, projectName, title, alertData.root_cause || '');

  if (existing) {
    let channels = [];
    let refs = [];
    let existingCats = [];
    try { channels = JSON.parse(existing.source_channels || '[]'); } catch {}
    try { refs = JSON.parse(existing.source_refs || '[]'); } catch {}
    try { existingCats = JSON.parse(existing.categories_json || '[]'); } catch {}

    const mergedChannels = Array.from(new Set([...channels, ...(alertData.source_channels || [])]));
    const mergedRefs = Array.from(new Set([...refs, ...(alertData.source_refs || [])]));
    const mergedCats = Array.from(new Set([...existingCats, ...cats]));
    const maxDelay = Math.max(Number(existing.delay_days || 0), delayDays);

    const sevOrder = { critical: 1, high: 2, medium: 3, low: 4 };
    const nextSev =
      (sevOrder[alertData.severity] || 4) < (sevOrder[existing.severity] || 4)
        ? alertData.severity
        : existing.severity;

    let evidence = {};
    try { evidence = JSON.parse(existing.channel_evidence_json || '{}'); } catch {}
    if (alertData.evidence_entry && alertData.evidence_channel) {
      evidence = mergeChannelEvidence(
        JSON.stringify(evidence),
        alertData.evidence_channel,
        alertData.evidence_entry
      );
    }

    // Prefer specific project name over 'Chung'
    const bestProject = existing.project_name === 'Chung' && projectName !== 'Chung' ? projectName : existing.project_name;

    // Prefer the richer, cleaner root_cause description when merging
    const nextRootCause =
      (alertData.root_cause || '').length > (existing.root_cause || '').length
        ? alertData.root_cause
        : existing.root_cause || alertData.root_cause;

    db.prepare(`
      UPDATE alerts
      SET project_name = ?,
          categories_json = ?,
          source_channels = ?,
          source_refs = ?,
          channel_evidence_json = ?,
          delay_days = ?,
          severity = ?,
          root_cause = ?
      WHERE id = ?
    `).run(
      bestProject,
      JSON.stringify(mergedCats),
      JSON.stringify(mergedChannels),
      JSON.stringify(mergedRefs),
      JSON.stringify(evidence),
      maxDelay,
      nextSev,
      nextRootCause,
      existing.id
    );
    return { alertId: existing.id, created: false, merged: true };
  }

  let evidence = {};
  if (alertData.evidence_entry && alertData.evidence_channel) {
    evidence = mergeChannelEvidence('{}', alertData.evidence_channel, alertData.evidence_entry);
  }

  const info = db
    .prepare(`
      INSERT INTO alerts
        (fingerprint, title, project_name, category, categories_json, severity, delay_days, deadline, owner, source_channels, source_refs, channel_evidence_json, root_cause, impact, status, ai_engine, detected_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
    `)
    .run(
      fp,
      title,
      projectName,
      primaryCat,
      JSON.stringify(cats),
      ['critical', 'high', 'medium', 'low'].includes(alertData.severity) ? alertData.severity : 'medium',
      delayDays,
      alertData.deadline || '',
      alertData.owner || '',
      JSON.stringify(alertData.source_channels || []),
      JSON.stringify(alertData.source_refs || []),
      JSON.stringify(evidence),
      alertData.root_cause || '',
      alertData.impact || '',
      engineUsed,
      alertData.detected_at || new Date().toISOString().slice(0, 19)
    );

  return { alertId: Number(info.lastInsertRowid), created: true, merged: false };
}

function buildHeuristicPlans(alert) {
  const cat = alert.category || 'Tiến độ';
  const delay = Number(alert.delay_days || 0);
  const ptc = getRelevantPtcContext(alert);
  const escLevel = ptc.escalation;
  const owner = alert.owner || 'PM / Chỉ huy trưởng (SM)';
  const isRepeat3 = /lần 3|22 ngày|bỏ ngang|chưa tăng thêm/i.test(`${alert.title} ${alert.root_cause}`);

  if (cat === 'Nhà máy') {
    return [
      {
        title: `[QT-QLDA-01 ${escLevel.level}] Chốt tải xưởng (1 ngày), tách lô đủ vật tư xuất cuốn chiếu & cập nhật ERP (${alert.project_name})`,
        strategy_type: 'Khắc phục tức thời',
        steps: [
          `Ghi nhận ngay vào Nhật ký vướng mắc BM-QLDA-09 & Báo cáo đặt hàng NM (16h). Yêu cầu FM xác nhận tải xưởng trong 01 ngày theo Mục 6.4e QT-QLDA-01 và cập nhật trạng thái lên hệ thống ERP + 05 PRODUCTION TRACKING.`,
          `Tách riêng nhóm hạng mục đã đủ vật tư/vải để xưởng sản xuất & xuất kho cuốn chiếu trước (kiểm QC 100% theo BM-QLDA-04); với phần vượt tải hoặc trễ > 3 ngày, PM lập Recovery Plan trong 48h và giao Phòng Mua hàng thuê xưởng vệ tinh / gia công ngoài.`,
          `Đặt lịch xe vận chuyển trước ≥ 48h, kiểm nhận tại công trường theo BM-QLDA-15 (lập biên bản thiếu/lỗi trong 24h) và đối chiếu mặt bằng sẵn sàng của SM trước khi xuất xưởng.`,
        ],
        assignee: `PM (${owner}) & Quản lý Sản xuất (FM) · PC theo dõi`,
        target_date: dateOffset(1),
        expected_impact: `Mở khóa xuất xưởng cuốn chiếu trong 48h theo QT-QLDA-01 (${escLevel.level}), bảo vệ mốc giao hàng CĐT.`,
        priority: 'P1',
      },
      {
        title: '[TC/QT-01 & QT Đặt hàng NM Rev.03] Khóa hồ sơ VO/mẫu vật liệu thay thế & báo cáo BGĐ (nếu trễ > 5 ngày)',
        strategy_type: delay > 5 ? 'Leo thang lãnh đạo' : 'Điều chỉnh nguồn lực',
        steps: [
          `Kiểm tra đủ 4 điều kiện sản xuất (Bản vẽ A/B BM-QLDA-13, Mẫu duyệt BM-QLDA-03, QS xác nhận KL, VO đã ký BM-QLDA-06) — tuân thủ "Không chữ ký – Không sản xuất" đối với hạng mục phát sinh.`,
          `Nếu kẹt vải/vật tư đầu vào dài ngày, NM & PVT báo ngay PM/PD trình CĐT phương án vật liệu tương đương có sẵn (kèm bảng so sánh thông số) hoặc bảo lưu quyền gia hạn EOT (gửi văn bản CĐT trong 03 ngày theo BM-QLDA-11).`,
          delay > 5
            ? 'Do trễ > 5 ngày (Cảnh báo Mức 3 QT-QLDA-01), PM báo cáo trực tiếp GĐTC/BGĐ trong 24h để điều phối nguồn lực cấp Công ty và làm việc trực tiếp với CĐT.'
            : 'Cập nhật lịch xuất xưởng mới vào Kế hoạch cuốn chiếu 2 tuần (Look-ahead thứ Sáu) và BM-QLDA-05 hằng ngày trước 17h30.',
        ],
        assignee: 'PM, FM, PVT & GĐTC (khi Mức 3)',
        target_date: dateOffset(2),
        expected_impact: 'Đảm bảo đúng pháp lý hồ sơ VO/EOT và chấm dứt rủi ro dừng dây chuyền tại nhà máy.',
        priority: 'P2',
      },
    ];
  }

  if (cat === 'Nhà thầu phụ') {
    return [
      {
        title: `[QT-QLDA-01 Mục 6.5 & QT-2026 QTT] Lập BM-01 ghi nhận vi phạm & phát hành công văn cảnh báo ${isRepeat3 ? 'lần 3 (BM-03)' : 'lần 1–2 (BM-02)'} (${alert.project_name})`,
        strategy_type: 'Khắc phục tức thời',
        steps: [
          `Bước 1 (BM-01): SM/BCH lập Biên bản hiện trường ghi nhận chính xác quân số thực tế (< 80% cam kết) / tỷ lệ hoàn thành kế hoạch tuần PPC (< 80%), tập hợp đầy đủ chứng cứ (ảnh hiện trường có dấu ngày, nhật ký công trường, PO/HĐ, tiến độ cam kết).`,
          `Bước 2–3 (${isRepeat3 ? 'BM-03' : 'BM-02'}): BCH gửi email/công văn cảnh báo chính thức cho Thầu phụ (Cc: PHĐ, P.KSCP/PVT, P.GĐTC/GĐTC) yêu cầu tăng đủ nhân lực trong 48 giờ; nếu PPC < 80% 2 tuần liên tiếp thì PM tạm giữ thanh toán đợt kế tiếp (BM-QLDA-18).`,
          `Nếu BCH phải bố trí nhân công hỗ trợ giữ đường găng: lập biên bản xác nhận khối lượng & chi phí nhân công hỗ trợ hằng ngày có chữ ký xác nhận để khấu trừ trực tiếp vào thanh toán của TP theo TC/QT-01.`,
        ],
        assignee: `PM & CHT/SM (${owner}) · Cc: PHĐ, P.KSCP, P.GĐTC/GĐTC`,
        target_date: dateOffset(1),
        expected_impact: 'Tạo đủ hồ sơ pháp lý chuẩn Alliance (BM-01/02/03), buộc TP tăng quân trong 48h và bảo vệ tiến độ công trường.',
        priority: 'P1',
      },
      {
        title: '[BCH-PHĐ-P.KSCP/QT/2026 Bước 2.2 → Bước 9] Chuẩn bị Quyết toán tạm & Cắt giảm khối lượng giao TP mới / BCH tự thực hiện',
        strategy_type: 'Leo thang lãnh đạo',
        steps: [
          `Gửi ngay Đơn hàng khối lượng dang dở dự kiến (BM-06) về P.KSCP (Cc: PHĐ, P.GĐTC/GĐTC) sau cảnh báo lần 2 để P.KSCP chuẩn bị sẵn danh sách 3 TP thay thế trong 04 PROCUREMENT TRACKING.`,
          `PM/CHT + QS phối hợp P.KSCP & PHĐ lập Bảng KL Quyết toán tạm (BM-05), kiểm tra giá trị còn lại của TP có đủ chịu phạt vi phạm HĐ (12% giá trị QTT) + chi phí phát sinh thay thế, rồi trình P.GĐTC/GĐTC phê duyệt (Bước 4–5).`,
          `Sau khi duyệt: BCH gửi thông báo cắt KL ấn định hạn phản hồi & bàn giao mặt bằng (Bước 6); PHĐ phát hành công văn chính thức và P.KSCP ký PO cho TP mới hoặc bàn giao ngân sách cho BCH tự thi công (Bước 8–9).`,
        ],
        assignee: 'PM, QS, P.KSCP, PHĐ → Trình P.GĐTC/GĐTC phê duyệt',
        target_date: dateOffset(3),
        expected_impact: 'Chủ động cắt khối lượng đúng quy trình 9 bước, thu hồi đủ chi phí phát sinh & phạt 12%, không vỡ mốc bàn giao.',
        priority: isRepeat3 ? 'P1' : 'P2',
      },
    ];
  }

  if (cat === 'Nhà cung cấp') {
    return [
      {
        title: `[QT-QLDA-01 Mục 6.4e & TC-QT-02] Đôn đốc giao hàng cuốn chiếu trên BM-QLDA-14 & phát hành cảnh báo NCC (${alert.project_name})`,
        strategy_type: 'Khắc phục tức thời',
        steps: [
          `PVT/Phòng Mua hàng cập nhật ngay trạng thái đơn hàng vào BM-QLDA-14 & 03 MATERIAL PROCUREMENT PLAN, báo PC ghi vào Nhật ký vướng mắc BM-QLDA-09 (mục cần xử lý trong 24h).`,
          `Làm việc trực tiếp với quản lý NCC chốt lịch giao cuốn chiếu ưu tiên trước các mã hàng đang chặn đường găng thi công/sản xuất (đảm bảo vật tư về kho trước ngày cần ≥ 03 ngày và đặt dự phòng 3–5% cùng lô).`,
          `Nếu NCC chậm quá mốc cam kết (lần 2–3): phát hành công văn cảnh báo theo BM-02/BM-03 (Cc: PHĐ, PVT, P.GĐTC/GĐTC) và đối chiếu điều khoản phạt chậm giao trên PO; khi hàng về kiểm nhận ngay theo BM-QLDA-15 (lập biên bản thiếu/lỗi trong 24h).`,
        ],
        assignee: `PVT / Mua hàng (${owner}) · PC theo dõi BM-QLDA-14`,
        target_date: dateOffset(1),
        expected_impact: 'Giải phóng vật tư đường găng ngay trong 24–48h, đưa tỷ lệ giao đúng hạn về KPI ≥ 95%.',
        priority: 'P1',
      },
      {
        title: '[BCH-PHĐ-P.KSCP/QT/2026 & TC-QT-02] Kích hoạt NCC dự phòng từ danh sách 3 báo giá & chốt vật liệu tương đương (VE)',
        strategy_type: 'Điều chỉnh nguồn lực',
        steps: [
          `Gửi biểu mẫu BM-06 (khối lượng còn thiếu) về PVT để kích hoạt NCC cấp 2 từ danh sách NCC đã duyệt / 3 báo giá cạnh tranh.`,
          `Với vật tư nhập khẩu/long-lead bị trễ ngoài kiểm soát: lập bảng so sánh thông số kỹ thuật + đơn giá vật liệu tương đương (BM-QLDA-03) trình CĐT duyệt chuyển đổi, đồng thời phát hành thông báo bảo lưu EOT nếu CĐT chậm duyệt mẫu > 10 ngày.`,
        ],
        assignee: 'Trưởng phòng Vật tư (PVT) & PM',
        target_date: dateOffset(3),
        expected_impact: 'Loại bỏ rủi ro đứt gãy nguồn cung đơn lẻ, giữ vững tiến độ Look-ahead 2 tuần.',
        priority: 'P2',
      },
    ];
  }

  if (cat === 'Chất lượng') {
    return [
      {
        title: `[QT-QLDA-01 Mục 6.2/6.3/Bước 6 & SD/MVL-QT-2026] Chốt hồ sơ trình duyệt (SD/Mẫu) hoặc xử lý Defect 100% trong 48–72h (${alert.project_name})`,
        strategy_type: 'Khắc phục tức thời',
        steps: [
          `Với Shop Drawing / Mẫu vật liệu: cập nhật ngay trạng thái vào BM-QLDA-13 (01 MA TRACKING / 02 SD TRACKING); kiểm tra 3 lớp nội bộ (SD → Trưởng nhóm KT → PM), sửa trình lại trong 02 ngày (trạng thái B) hoặc 03 ngày (trạng thái C) kèm bảng so sánh VE & đơn giá tham chiếu nếu CĐT hỏi giá.`,
          `Với Mẫu duyệt: chuẩn bị đủ 03 bộ mẫu đối chứng có tem & chữ ký (CĐT – Công trường – Xưởng/NCC) theo BM-QLDA-03; nếu CĐT chậm phản hồi quá 05 ngày (SD) hoặc 10 ngày (Mẫu) → gửi văn bản nhắc ngay & ghi BM-QLDA-09 để làm căn cứ EOT.`,
          `Với Defect / Punch List tại công trường: QA/QC & SM lập danh mục lỗi theo BM-QLDA-07 / TC/QT-01/M25, cử đội thợ chuyên trách khắc phục dứt điểm 100% trong 48–72h, nghiệm thu cuốn chiếu từng căn theo BM-QLDA-17 & khóa phòng bảo vệ thành phẩm.`,
        ],
        assignee: `QA/QC, PTK & SM (${owner})`,
        target_date: dateOffset(2),
        expected_impact: 'Mở khóa duyệt SD/Mẫu đúng SLA (2–3 ngày) và đóng 100% Punch List/Defect trong 72 giờ theo KPI QT-QLDA-01.',
        priority: 'P1',
      },
    ];
  }

  if (cat === 'Chi phí') {
    return [
      {
        title: `[QT-QLDA-01 Bước 5 & TC-QT-QS] Chốt hồ sơ VO/EOT trong 24–48h & sắp xếp thứ tự ưu tiên tạm ứng 1–2–3 (${alert.project_name})`,
        strategy_type: 'Khắc phục tức thời',
        steps: [
          `Đối với Phát sinh (VO): PM & QS lập ngay Phiếu BM-QLDA-06, đánh giá đủ 02 yếu tố Chi phí + Thời gian gia hạn (EOT) trong 24–48h, cập nhật lên hệ thống ERP (TC-QT-QS) & 07 VO SUMMARY; tuân thủ "Không chữ ký – Không thi công" trừ khi có chỉ đạo văn bản của GĐTC.`,
          `Đối với Hồ sơ Tạm ứng / Thanh toán (FORM ĐNTU-GIAI CHI-ĐNTT & 08 IPC REGISTER): bổ sung cột thứ tự ưu tiên 1–2–3 (1: lương công nhân/tổ đội đường găng, 2: vật tư gấp, 3: nhà thầu khác) gửi PKT & trình ký bản scan khẩn nếu liên quan lương tuần.`,
          `Đảm bảo tạm ứng không vượt tiến độ thực tế đã nghiệm thu; các VO chờ CĐT duyệt quá 05 ngày đưa ngay vào BM-QLDA-09 và Báo cáo vướng mắc 16h Thứ 5.`,
        ],
        assignee: `PM, QS (${owner}) · Phối hợp P.KSCP & PKT`,
        target_date: dateOffset(1),
        expected_impact: 'Giải phóng dòng tiền đúng thứ tự ưu tiên, bảo vệ pháp lý chi phí phát sinh & EOT với CĐT.',
        priority: 'P1',
      },
    ];
  }

  return [
    {
      title: `[QT-QLDA-01 ${escLevel.level}] Kích hoạt cơ chế xử lý lệch tiến độ & lập Recovery Plan (${alert.project_name})`,
      strategy_type: delay > 5 ? 'Leo thang lãnh đạo' : 'Khắc phục tức thời',
      steps: [
        `Ghi nhận ngay vào Nhật ký vướng mắc BM-QLDA-09 (có người xử lý & hạn trong 24h) và cập nhật Ma trận căn/phòng BM-QLDA-10; đưa vào Báo cáo tổng hợp ngày trước 08h30 sáng (BM-QLDA-05).`,
        delay > 5
          ? 'Áp dụng Cảnh báo Mức 3 (trễ > 5 ngày): PM báo cáo trực tiếp BGĐ/GĐTC trong 24h để huy động nguồn lực cấp Công ty, phê duyệt Recovery Plan (tăng ca đêm, 2–3 ca, bổ sung TP/xưởng vệ tinh) và làm việc với CĐT.'
          : delay >= 3
            ? 'Áp dụng Cảnh báo Mức 2 (trễ 3–5 ngày): PM phát hành Thông báo cảnh báo tiến độ, họp khẩn các bộ phận trong 24h và lập Recovery Plan hoàn chỉnh trong 48h; PC theo dõi hằng ngày.'
            : 'Áp dụng Cảnh báo Mức 1 (trễ 1–2 ngày): SM/FM tự điều phối tăng ca, bổ sung nhân sự trong quyền hạn và bù xong tiến độ ngay trong tuần.',
        `Nếu có yếu tố chậm trễ từ CĐT/TVGS/nhà thầu khác: tập hợp bằng chứng ảnh/email và gửi văn bản thông báo CĐT trong vòng 03 ngày để bảo lưu quyền gia hạn EOT (BM-QLDA-11); chỉ Re-baseline (Rev.01+) khi được phê duyệt chính thức.`,
      ],
      assignee: escLevel.owner,
      target_date: dateOffset(delay >= 3 ? 2 : 1),
      expected_impact: `Thực hiện đúng thang cảnh báo ${escLevel.level} của QT-QLDA-01, kéo SPI về mục tiêu ≥ 0,95.`,
      priority: 'P1',
    },
  ];
}

/**
 * Analyze unanalyzed messages (or reconcile ALL messages across Gmail, Zalo, ERP)
 * into clean, deduplicated, cross-channel synchronized project issues.
 * Does NOT auto-generate action plans (plans are generated strictly on demand).
 */
async function analyzePendingData(db, { forceReanalyzeRecent = false, reconcileAll = false } = {}) {
  const pendingMessages = reconcileAll
    ? db.prepare('SELECT * FROM messages ORDER BY occurred_at ASC').all()
    : forceReanalyzeRecent
      ? db.prepare('SELECT * FROM messages ORDER BY occurred_at DESC LIMIT 120').all()
      : db.prepare('SELECT * FROM messages WHERE analyzed = 0 ORDER BY occurred_at ASC LIMIT 300').all();

  const delayedErp = db
    .prepare("SELECT * FROM erp_items WHERE status IN ('delayed', 'at_risk') ORDER BY delay_days DESC LIMIT 40")
    .all();

  const existingOpenAlerts = db
    .prepare("SELECT id, title, project_name, category, severity, delay_days, source_channels FROM alerts WHERE status IN ('open', 'in_progress') ORDER BY detected_at DESC LIMIT 30")
    .all();

  if (pendingMessages.length === 0 && delayedErp.length === 0) {
    return {
      engine: getSetting(db, 'gemini_api_key') ? 'gemini' : 'heuristic',
      analyzed_messages: 0,
      alerts_created: 0,
      alerts_merged: 0,
      message: 'Không có thông tin mới cần phân tích.',
    };
  }

  let engineUsed = 'heuristic';
  let alertsCreated = 0;
  let alertsMerged = 0;
  let geminiError = '';

  const hasKey = Boolean(getSetting(db, 'gemini_api_key'));
  if (hasKey && pendingMessages.length > 0 && !reconcileAll) {
    try {
      const systemPrompt = `Bạn là Giám đốc PMO quản lý dự án xây dựng & nội thất.
Nhiệm vụ: Đọc tin nhắn đa kênh (Gmail, Zalo, ERP) và đối chiếu với danh sách vướng mắc đang mở để:
1. Tóm tắt ngắn gọn và gán mức khẩn cấp (normal | attention | urgent | critical) cho từng tin.
2. Liệt kê TOÀN BỘ vướng mắc thực tế liên quan đến dự án thuộc đúng 6 nhóm:
   "Tiến độ", "Chi phí", "Chất lượng", "Nhà thầu phụ", "Nhà máy", "Nhà cung cấp".
3. Nếu tin Zalo và Gmail nói về CÙNG 1 vướng mắc thực tế, phải GỘP chung thành 1 đầu mục (source_channels chứa cả ["gmail","zalo"]).
4. KHÔNG cần sinh phương án đề xuất ở bước này (phương án chỉ sinh khi người dùng yêu cầu). Nội dung root_cause phải súc tích, bỏ lời chào "Dear/Kính gửi".

Trả về DUY NHẤT JSON:
{
  "message_updates": [
    { "id": number, "urgency": "normal"|"attention"|"urgent"|"critical", "ai_summary": "string" }
  ],
  "detected_alerts": [
    {
      "title": "string",
      "project_name": "string",
      "category": "Tiến độ"|"Chi phí"|"Chất lượng"|"Nhà thầu phụ"|"Nhà máy"|"Nhà cung cấp",
      "categories": ["Tiến độ"|"Chi phí"|"Chất lượng"|"Nhà thầu phụ"|"Nhà máy"|"Nhà cung cấp"],
      "severity": "critical"|"high"|"medium"|"low",
      "delay_days": number,
      "deadline": "YYYY-MM-DD hoặc rỗng",
      "owner": "string",
      "source_channels": ["zalo"|"gmail"|"erp"],
      "source_refs": ["string"],
      "root_cause": "string (tóm tắt thẳng vướng mắc thực tế, không có lời chào)",
      "impact": "string"
    }
  ]
}`;

      const userPrompt = JSON.stringify({
        today: dateOffset(0),
        pending_messages: pendingMessages.map((m) => ({
          id: m.id,
          external_id: m.external_id,
          channel: m.channel,
          sender: m.sender,
          group_or_thread: m.group_or_thread,
          project_name: m.project_name,
          subject: m.subject,
          content: extractCleanIssueSummary(m.content, m.subject),
          occurred_at: m.occurred_at,
        })),
        delayed_erp_items: delayedErp,
        existing_open_alerts: existingOpenAlerts,
      });

      const result = await callGeminiJson(db, systemPrompt, userPrompt);
      if (result) {
        engineUsed = 'gemini';
        const updMsg = db.prepare('UPDATE messages SET analyzed = 1, urgency = ?, ai_summary = ? WHERE id = ?');
        const updatedIds = new Set();
        for (const mu of result.message_updates || []) {
          const urg = ['normal', 'attention', 'urgent', 'critical'].includes(mu.urgency)
            ? mu.urgency
            : 'normal';
          updMsg.run(urg, String(mu.ai_summary || '').slice(0, 400), Number(mu.id));
          updatedIds.add(Number(mu.id));
        }
        for (const m of pendingMessages) {
          if (!updatedIds.has(m.id)) {
            db.prepare('UPDATE messages SET analyzed = 1 WHERE id = ?').run(m.id);
          }
        }
        for (const al of result.detected_alerts || []) {
          if (!al.title) continue;
          const firstChan = (al.source_channels || ['gmail'])[0];
          const saved = saveAlertRecord(
            db,
            {
              ...al,
              evidence_channel: firstChan,
              evidence_entry: {
                ref: (al.source_refs || [])[0] || '',
                sender: al.owner || '',
                date: dateOffset(0),
                excerpt: al.root_cause || al.title,
              },
            },
            'gemini'
          );
          if (saved.created) alertsCreated++;
          else if (saved.merged) alertsMerged++;
        }
      }
    } catch (err) {
      geminiError = err.message;
      engineUsed = 'heuristic';
    }
  }

  if (engineUsed === 'heuristic') {
    const updMsg = db.prepare('UPDATE messages SET analyzed = 1, urgency = ?, ai_summary = ? WHERE id = ?');
    for (const m of pendingMessages) {
      const cleanIssue = extractCleanIssueSummary(m.content, m.subject);
      const combined = `${m.subject} ${cleanIssue}`;
      const isIssue = isProjectIssueSignal(m.subject, m.content);
      const delayDays = extractDelayDays(combined, 0);
      const cats = classifyIssueCategories(combined);
      const primaryCat = pickPrimaryCategory(cats, m.subject);
      const severity = isIssue ? determineSeverity(delayDays, combined, cats) : 'low';
      const urgency = !isIssue
        ? 'normal'
        : severity === 'critical'
          ? 'critical'
          : severity === 'high'
            ? 'urgent'
            : 'attention';
      const summary = isIssue
        ? `[${cats.join(' · ')}] ${cleanIssue.slice(0, 220)}`
        : `Thông tin cập nhật (${m.channel.toUpperCase()}): ${cleanIssue.slice(0, 140)}`;

      updMsg.run(urgency, summary, m.id);

      if (isIssue) {
        const impactText =
          severity === 'critical'
            ? `Ảnh hưởng trực tiếp tiến độ/bàn giao dự án ${m.project_name}${delayDays ? ` (trễ ${delayDays} ngày)` : ''}; cần xử lý ưu tiên.`
            : cats.includes('Chi phí')
              ? `Ảnh hưởng dòng tiền thanh toán / đơn giá tại dự án ${m.project_name}.`
              : cats.includes('Chất lượng')
                ? `Chặn bước duyệt mẫu/kỹ thuật trước khi sản xuất & thi công tại ${m.project_name}.`
                : `Nguy cơ ảnh hưởng tiến độ & phối hợp ${primaryCat.toLowerCase()} tại ${m.project_name}.`;

        const saved = saveAlertRecord(
          db,
          {
            title: m.subject || `Vướng mắc ${primaryCat} tại ${m.project_name}`,
            project_name: m.project_name || 'Chung',
            category: primaryCat,
            categories: cats,
            severity,
            delay_days: delayDays,
            deadline: delayDays ? dateOffset(-delayDays) : '',
            owner: m.sender,
            source_channels: [m.channel],
            source_refs: [m.external_id || `msg_${m.id}`],
            evidence_channel: m.channel,
            evidence_entry: {
              ref: m.external_id || `msg_${m.id}`,
              sender: m.sender,
              group: m.group_or_thread,
              date: m.occurred_at,
              excerpt: cleanIssue.slice(0, 260),
            },
            root_cause: cleanIssue,
            impact: impactText,
            detected_at: m.occurred_at,
          },
          'heuristic'
        );
        if (saved.created) alertsCreated++;
        else if (saved.merged) alertsMerged++;
      }
    }

    for (const item of delayedErp) {
      if (item.status !== 'delayed' && item.status !== 'at_risk') continue;
      const combined = `${item.title} ${item.notes} ${item.budget_impact}`;
      const cats = classifyIssueCategories(combined);
      const primaryCat = pickPrimaryCategory(cats, item.title);
      const severity = determineSeverity(item.delay_days, combined, cats);
      const excerpt = item.notes || `ERP ghi nhận tiến độ ${item.progress_pct}%, hạn ${item.planned_end_date}.`;
      const saved = saveAlertRecord(
        db,
        {
          fingerprint: `erp_alert_${item.code}`,
          title: item.title,
          project_name: item.project_name || 'Chung',
          category: primaryCat,
          categories: cats,
          severity,
          delay_days: item.delay_days || 0,
          deadline: item.planned_end_date || '',
          owner: item.owner || item.department || '',
          source_channels: ['erp'],
          source_refs: [item.code],
          evidence_channel: 'erp',
          evidence_entry: {
            ref: item.code,
            sender: item.owner || 'ERP',
            group: item.department || 'ERP',
            date: item.updated_at,
            excerpt,
          },
          root_cause: excerpt,
          impact: item.budget_impact || `Ảnh hưởng tiến độ dự án ${item.project_name}.`,
        },
        'heuristic'
      );
      if (saved.created) alertsCreated++;
      else if (saved.merged) alertsMerged++;
    }
  }

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('ai_batch', ?, ?, ?, ?, ?)
  `).run(
    reconcileAll ? 'reconcile' : engineUsed,
    geminiError ? 'warning' : 'success',
    pendingMessages.length,
    alertsCreated,
    geminiError
      ? `Gemini lỗi tạm thời (${geminiError.slice(0, 120)}), đã chuyển sang đối chiếu thông minh nội bộ.`
      : `Đối chiếu ${pendingMessages.length} tín hiệu Gmail/Zalo/ERP: ghi nhận ${alertsCreated} vướng mắc mới, gộp đối chiếu ${alertsMerged} tín hiệu đa kênh.`
  );

  return {
    engine: engineUsed,
    analyzed_messages: pendingMessages.length,
    erp_checked: delayedErp.length,
    alerts_created: alertsCreated,
    alerts_merged: alertsMerged,
    warning: geminiError || undefined,
  };
}

/**
 * Rebuild & reconcile ALL alerts strictly from current Gmail + Zalo + ERP messages
 * (preserving any manually approved/completed action plans on matching alerts where possible).
 */
async function reconcileAllChannels(db) {
  // Re-run clean reconciliation across all messages & ERP items
  db.prepare('DELETE FROM alerts WHERE status = ?').run('open');
  db.prepare('UPDATE messages SET analyzed = 0').run();
  return analyzePendingData(db, { reconcileAll: true });
}

/**
 * ON-DEMAND AI Action Plan generation — called ONLY when the user explicitly clicks
 * "Chạy AI đề xuất phương án" for a specific issue!
 */
async function generatePlansForAlert(db, alertId) {
  const alert = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alertId);
  if (!alert) {
    throw Object.assign(new Error('Không tìm thấy vướng mắc'), { statusCode: 404 });
  }

  const relatedMessages = db
    .prepare('SELECT channel, sender, group_or_thread, subject, content, occurred_at FROM messages WHERE project_name = ? ORDER BY occurred_at DESC LIMIT 10')
    .all(alert.project_name);

  let plans = null;
  let engineUsed = 'heuristic';

  const ptcContext = getRelevantPtcContext({
    ...alert,
    categories: JSON.parse(alert.categories_json || '[]'),
  });

  if (getSetting(db, 'gemini_api_key')) {
    try {
      const systemPrompt = `Bạn là Phó Phòng Thi công / Giám đốc Dự án của Công ty TNHH Xây Dựng và Nội Thất Cao Cấp Alliance.
BẮT BUỘC đề xuất 2 phương án xử lý KHẢ THI, CỤ THỂ bằng tiếng Việt TUÂN THỦ CHẶT CHẼ Quy trình Phòng Thi công (PTC) của Alliance được cung cấp trong trường "alliance_ptc_procedures" (trích dẫn đúng mã quy trình QT-QLDA-01, TC/QT-01, BCH-PHĐ-P.KSCP/QT/2026, đúng mã biểu mẫu BM-01..BM-06, BM-QLDA-03..18, đúng thang cảnh báo Mức 1/2/3, đúng bộ phận chủ trì & Cc PHĐ/P.KSCP/PVT/P.GĐTC/GĐTC, đúng thời hạn 24h/48h/72h/03 ngày).
Trả về DUY NHẤT JSON theo schema:
{
  "action_plans": [
    {
      "title": "string (ghi rõ [Mã Quy trình PTC] ở đầu tiêu đề)",
      "strategy_type": "Khắc phục tức thời"|"Điều chỉnh nguồn lực"|"Leo thang lãnh đạo"|"Phòng ngừa tái diễn",
      "steps": ["bước 1 nêu rõ biểu mẫu & bộ phận", "bước 2", "bước 3"],
      "assignee": "string (đúng vai trò RACI Alliance: PM/SM/PC/FM/PVT/P.KSCP/PHĐ/GĐTC)",
      "target_days_from_now": number,
      "expected_impact": "string",
      "priority": "P1"|"P2"|"P3"
    }
  ]
}`;
      const res = await callGeminiJson(
        db,
        systemPrompt,
        JSON.stringify({
          alert,
          alliance_ptc_procedures: ptcContext,
          related_messages: relatedMessages,
        })
      );
      if (Array.isArray(res?.action_plans) && res.action_plans.length) {
        plans = res.action_plans;
        engineUsed = 'gemini';
      }
    } catch {
      engineUsed = 'heuristic';
    }
  }

  if (!plans) {
    plans = buildHeuristicPlans(alert);
  }

  const stmt = db.prepare(`
    INSERT INTO action_plans
      (alert_id, title, strategy_type, steps_json, assignee, target_date, expected_impact, priority, status, ai_generated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'proposed', 1)
  `);

  const inserted = [];
  for (const p of plans) {
    const targetDate =
      p.target_date ||
      (Number.isFinite(Number(p.target_days_from_now)) ? dateOffset(Number(p.target_days_from_now)) : dateOffset(2));
    const info = stmt.run(
      alert.id,
      p.title,
      p.strategy_type || 'Khắc phục tức thời',
      JSON.stringify(Array.isArray(p.steps) ? p.steps : [String(p.steps || '')]),
      p.assignee || alert.owner || 'Quản lý dự án',
      targetDate,
      p.expected_impact || 'Khắc phục vướng mắc & bảo vệ tiến độ',
      ['P1', 'P2', 'P3'].includes(p.priority) ? p.priority : 'P1'
    );
    const row = db.prepare('SELECT * FROM action_plans WHERE id = ?').get(Number(info.lastInsertRowid));
    inserted.push({ ...row, steps: JSON.parse(row.steps_json || '[]') });
  }

  return { engine: engineUsed, plans: inserted };
}

async function synthesizeReportNarrative(db, { reportType, periodStart, periodEnd, metrics, alerts, messages, erpItems }) {
  if (getSetting(db, 'gemini_api_key')) {
    try {
      const periodLabel = reportType === 'daily' ? `Ngày ${periodStart}` : `Tuần (${periodStart} đến ${periodEnd})`;
      const systemPrompt = `Bạn là trợ lý điều hành PMO cho Ban Giám đốc. Hãy viết báo cáo tổng hợp vướng mắc dự án ${periodLabel} bằng tiếng Việt súc tích, sắc bén, phân theo 6 nhóm (Tiến độ, Chi phí, Chất lượng, Nhà thầu phụ, Nhà máy, Nhà cung cấp) dựa trên dữ liệu thực tế đã đối chiếu giữa Gmail, Zalo và ERP.
Trả về JSON theo schema:
{
  "executive_summary": "1 đoạn tóm tắt điều hành 3-4 câu nêu bức tranh chung và các điểm nóng lớn nhất.",
  "highlights": ["3-5 gạch đầu dòng điểm nổi bật / đối chiếu đa kênh"],
  "delays_summary": [
    { "project": "string", "item": "string", "severity": "critical|high|medium|low", "delay_days": number, "root_cause": "string", "status": "string" }
  ],
  "recommendations": [
    { "priority": "P1|P2|P3", "action": "string", "owner": "string", "deadline": "string", "expected_result": "string" }
  ]
}`;
      const payload = {
        report_type: reportType,
        period: { start: periodStart, end: periodEnd },
        metrics,
        alerts: alerts.slice(0, 20).map((a) => ({
          title: a.title,
          project: a.project_name,
          category: a.category,
          severity: a.severity,
          delay_days: a.delay_days,
          owner: a.owner,
          status: a.status,
          source_channels: a.source_channels,
          root_cause: a.root_cause,
        })),
        recent_messages: messages.slice(0, 20).map((m) => ({
          channel: m.channel,
          project: m.project_name,
          sender: m.sender,
          subject: m.subject,
          urgency: m.urgency,
          summary: m.ai_summary || m.content.slice(0, 140),
        })),
        erp_delayed: erpItems.filter((e) => e.status !== 'completed').slice(0, 15),
      };

      const res = await callGeminiJson(db, systemPrompt, JSON.stringify(payload));
      if (res && res.executive_summary) {
        return { generated_by: 'gemini', ...res };
      }
    } catch {
      // Fallback below
    }
  }

  const periodLabel = reportType === 'daily' ? `ngày ${periodStart}` : `tuần ${periodStart} – ${periodEnd}`;
  const openAlerts = alerts.filter((a) => a.status === 'open' || a.status === 'in_progress');
  const critCount = openAlerts.filter((a) => a.severity === 'critical').length;
  const highCount = openAlerts.filter((a) => a.severity === 'high').length;
  const topAlert = openAlerts[0];

  const executiveSummary =
    openAlerts.length > 0
      ? `Trong ${periodLabel}, hệ thống đã tổng hợp ${metrics.total_messages} tín hiệu đa kênh (Zalo: ${metrics.by_channel.zalo}, Gmail: ${metrics.by_channel.gmail}, ERP: ${metrics.by_channel.erp}) và ghi nhận ${openAlerts.length} vướng mắc dự án đang mở (${critCount} Nghiêm trọng, ${highCount} Cao). Điểm nóng ưu tiên số 1: "${topAlert.title}" thuộc dự án ${topAlert.project_name} (${topAlert.category}).`
      : `Trong ${periodLabel}, hệ thống đã tổng hợp ${metrics.total_messages} tín hiệu từ Zalo, Gmail và ERP. Không ghi nhận vướng mắc tồn đọng nghiêm trọng.`;

  const catCounts = {};
  for (const a of openAlerts) {
    catCounts[a.category] = (catCounts[a.category] || 0) + 1;
  }
  const catBreakdownStr = Object.entries(catCounts)
    .map(([k, v]) => `${k}: ${v}`)
    .join(' · ');

  const highlights = [
    `Tổng hợp đa kênh: ${metrics.by_channel.gmail} Gmail · ${metrics.by_channel.zalo} tin Zalo · ${metrics.by_channel.erp} mục ERP.`,
    `Phân bổ vướng mắc theo 6 nhóm: ${catBreakdownStr || 'Chưa có vướng mắc mở'}.`,
    `Mức độ tồn đọng: ${openAlerts.length} vướng mắc đang mở (${critCount} Nghiêm trọng, ${highCount} Cao), độ trễ trung bình ${metrics.avg_delay_days} ngày.`,
  ];

  if (metrics.top_delayed_projects.length > 0) {
    const topProj = metrics.top_delayed_projects[0];
    highlights.push(
      `Dự án có áp lực lớn nhất: ${topProj.project} (${topProj.count} vướng mắc, tổng trễ ${topProj.total_delay_days} ngày).`
    );
  }

  const delaysSummary = openAlerts.slice(0, 12).map((a) => ({
    project: a.project_name,
    item: `[${a.category}] ${a.title}`,
    severity: a.severity,
    delay_days: a.delay_days,
    root_cause: a.root_cause || 'Đang cập nhật chi tiết.',
    status: a.status,
  }));

  const recommendations = [];
  for (const a of openAlerts.slice(0, 6)) {
    const existingPlan = (a.action_plans || [])[0];
    if (existingPlan) {
      recommendations.push({
        priority: existingPlan.priority || 'P1',
        action: existingPlan.title,
        owner: existingPlan.assignee || a.owner || 'Quản lý dự án',
        deadline: existingPlan.target_date || dateOffset(1),
        expected_result: existingPlan.expected_impact || 'Khắc phục vướng mắc',
      });
    } else {
      recommendations.push({
        priority: a.severity === 'critical' ? 'P1' : 'P2',
        action: `[${a.category}] Theo dõi & xử lý vướng mắc "${a.title.slice(0, 90)}"`,
        owner: a.owner || 'Ban QLDA',
        deadline: dateOffset(1),
        expected_result: 'Bấm "Chạy AI đề xuất phương án" trong mục Vướng mắc khi cần kế hoạch chi tiết.',
      });
    }
  }

  return {
    generated_by: 'heuristic',
    executive_summary: executiveSummary,
    highlights,
    delays_summary: delaysSummary,
    recommendations,
  };
}

module.exports = {
  ISSUE_CATEGORIES,
  GEMINI_FALLBACK_MODELS,
  testGeminiConnection,
  analyzePendingData,
  reconcileAllChannels,
  generatePlansForAlert,
  synthesizeReportNarrative,
  classifyIssueCategories,
  extractCleanIssueSummary,
};
