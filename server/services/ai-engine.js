'use strict';

const crypto = require('node:crypto');
const { getSetting, setSetting, dateOffset } = require('../db');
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
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.8-flash',
  'gemini-3-pro-preview',
  'gemini-2.5-flash',
];

/**
 * Build endpoint candidates automatically based on API key format:
 * - "AQ...." keys are Google Cloud Vertex AI Express Mode keys -> aiplatform.googleapis.com
 * - "AIza..." keys are Google AI Studio keys -> generativelanguage.googleapis.com
 */
function buildGeminiEndpoints(apiKey) {
  const key = String(apiKey || '').trim();
  const vertexEndpoint = {
    id: 'vertex_express',
    label: 'Vertex AI Express (aiplatform.googleapis.com)',
    buildUrl: (model) =>
      `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': key,
    },
  };
  const studioEndpoint = {
    id: 'ai_studio',
    label: 'Google AI Studio (generativelanguage.googleapis.com)',
    buildUrl: (model) =>
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
    headers: {
      'Content-Type': 'application/json',
    },
  };

  if (key.startsWith('AQ.')) {
    return [vertexEndpoint, studioEndpoint];
  }
  return [studioEndpoint, vertexEndpoint];
}

async function discoverStudioModels(apiKey) {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((name) => /gemini/i.test(name) && !/embedding|tts|image|veo|lyria|aqa/i.test(name))
      .slice(0, 6);
  } catch {
    return [];
  }
}

async function callGeminiRaw(db, payloadBuilder, { autoSaveWorkingModel = false } = {}) {
  const apiKey = String(getSetting(db, 'gemini_api_key') || '').trim();
  const preferred = getSetting(db, 'gemini_model', 'gemini-3.6-flash') || 'gemini-3.6-flash';
  if (!apiKey) return null;

  const endpoints = buildGeminiEndpoints(apiKey);
  const candidates = Array.from(new Set([preferred, ...GEMINI_FALLBACK_MODELS]));
  const errors = [];

  const tryList = async (endpoint, models) => {
    for (const model of models) {
      const url = endpoint.buildUrl(model);
      const res = await fetch(url, {
        method: 'POST',
        headers: endpoint.headers,
        body: JSON.stringify(payloadBuilder(model, endpoint)),
      });

      if (res.ok) {
        const data = await res.json();
        if (autoSaveWorkingModel && model !== preferred) {
          setSetting(db, 'gemini_model', model);
        }
        return {
          data,
          model,
          endpointId: endpoint.id,
          endpointLabel: endpoint.label,
          switchedFrom: model !== preferred ? preferred : undefined,
        };
      }

      const errText = await res.text().catch(() => '');
      errors.push(`${endpoint.id}/${model} (${res.status}): ${errText.slice(0, 140)}`);
      if (res.status === 401 || res.status === 403) {
        // Invalid key on this endpoint -> move to next endpoint immediately
        break;
      }
      if (res.status === 404 || res.status === 400 || res.status === 429) {
        continue;
      }
      throw new Error(`Gemini (${model}) lỗi ${res.status}: ${errText.slice(0, 200)}`);
    }
    return null;
  };

  for (const ep of endpoints) {
    const hit = await tryList(ep, candidates);
    if (hit) return hit;

    // For AI Studio keys, dynamically query ListModels if preset candidates all failed
    if (ep.id === 'ai_studio' && !apiKey.startsWith('AQ.')) {
      const discovered = (await discoverStudioModels(apiKey)).filter((m) => !candidates.includes(m));
      if (discovered.length) {
        const discoveredHit = await tryList(ep, discovered);
        if (discoveredHit) return discoveredHit;
      }
    }
  }

  const combinedErr = errors.join(' | ');
  if (/User location is not supported/i.test(combinedErr) && !apiKey.startsWith('AQ.')) {
    throw new Error(
      `Vùng máy chủ chưa được Google AI Studio miễn phí hỗ trợ cho model đã chọn. Gợi ý: dùng API Key từ Vertex AI Express (bắt đầu bằng AQ.) hoặc đổi Region Render sang Oregon (US). Chi tiết: ${combinedErr.slice(0, 260)}`
    );
  }
  if (/exceeded your current quota|RESOURCE_EXHAUSTED/i.test(combinedErr)) {
    throw new Error(
      `API Key đã hết hạn mức (Quota 429) trên các model khả dụng. Vui lòng kiểm tra hạn mức/Billing trên Google AI Studio hoặc Vertex AI. Chi tiết: ${combinedErr.slice(0, 260)}`
    );
  }
  throw new Error(combinedErr.slice(0, 380) || 'Không gọi được Gemini API');
}

async function callGeminiJson(db, systemPrompt, userPrompt) {
  const result = await callGeminiRaw(db, () => ({
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
    },
  }));
  if (!result) return null;

  const rawText = result.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!rawText) throw new Error('Gemini API không trả về nội dung JSON');

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  return JSON.parse(cleaned);
}

async function testGeminiConnection(db) {
  const apiKey = String(getSetting(db, 'gemini_api_key') || '').trim();
  if (!apiKey) {
    return { ok: false, error: 'Chưa nhập Gemini API Key.' };
  }
  try {
    const hit = await callGeminiRaw(
      db,
      () => ({
        contents: [{ role: 'user', parts: [{ text: 'Trả lời đúng 1 từ: OK' }] }],
      }),
      { autoSaveWorkingModel: true }
    );
    return {
      ok: true,
      active_model: hit.model,
      endpoint: hit.endpointLabel,
      switched_from: hit.switchedFrom,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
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
  let joined = uniqueLines.join(' ').replace(/\s+/g, ' ').trim();

  // Preserve key details from extracted email attachments when present
  const attIdx = String(rawText || '').indexOf('📎 FILE ĐÍNH KÈM');
  if (attIdx !== -1) {
    const attSnippet = String(rawText).slice(attIdx).replace(/\s+/g, ' ').trim().slice(0, 240);
    if (attSnippet && !joined.includes('📎 FILE ĐÍNH KÈM')) {
      joined = joined ? `${joined.slice(0, 260)} | ${attSnippet}` : attSnippet;
    }
  }

  if (joined.length >= 20) return joined.slice(0, 480);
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

function buildFidicAndPmpPlans(alert) {
  const cat = alert.category || 'Tiến độ';
  const delay = Number(alert.delay_days || 0);
  const proj = alert.project_name || 'Dự án';
  const owner = alert.owner || 'PM / Phòng Hợp đồng (PHĐ)';

  const fidicByCat = {
    'Tiến độ': {
      title: `[FIDIC Sub-Clause 8.4, 8.6 & 20.1] Bảo lưu quyền gia hạn EOT (Notice of Claim 28 ngày) & Kiểm soát rủi ro Delay Damages (${proj})`,
      strategy_type: 'Leo thang lãnh đạo',
      steps: [
        'Phát hành Early Warning Notice (FIDIC 2017 Sub-Clause 8.4) và Notice of Claim bằng văn bản trong vòng 28 ngày kể từ khi phát sinh sự kiện chậm trễ (đồng bộ thông báo 03 ngày theo QT-QLDA-01) để tuyệt đối tránh mất quyền khiếu nại (Time-Bar theo Sub-Clause 20.1/20.2).',
        'Tập hợp Contemporary Records (biên bản bàn giao mặt bằng muộn, email chờ duyệt mẫu/SD, nhật ký thời tiết, ảnh dấu ngày) và chạy Time Impact Analysis (TIA) trên Baseline Schedule để tách bạch Excusable Delay (được EOT) với Concurrent Delay.',
        'Nếu chậm thuộc trách nhiệm nhà thầu: phát hành Revised Programme (Sub-Clause 8.3 & 8.6) kèm biện pháp Acceleration nhằm ngăn CĐT áp dụng phạt chậm tiến độ Delay Damages (Sub-Clause 8.7).',
      ],
      assignee: `PM (${owner}) & Phòng Hợp đồng (PHĐ)`,
      target_date: dateOffset(2),
      expected_impact: 'Bảo vệ pháp lý quyền EOT theo FIDIC, không bị Time-Bar và giảm thiểu nguy cơ phạt Delay Damages.',
      priority: delay >= 3 ? 'P1' : 'P2',
    },
    'Nhà thầu phụ': {
      title: `[FIDIC Sub-Clause 4.4, 15.1–15.3 & 2.5] Notice to Correct, Chốt chứng cứ Contemporary Records & Khấu trừ Back-charge hợp lệ (${proj})`,
      strategy_type: 'Leo thang lãnh đạo',
      steps: [
        'Phát hành Notice to Correct (FIDIC Sub-Clause 15.1) nêu rõ lỗi vi phạm hợp đồng/PO và ấn định thời hạn khắc phục hợp lý làm căn cứ pháp lý chặt chẽ trước khi cắt khối lượng (Sub-Clause 15.2).',
        'Lập hồ sơ Contemporary Records đầy đủ: biên bản điểm danh quân số hằng ngày, ảnh hiện trường, xác nhận khối lượng hoàn thành đến thời điểm cắt (Valuation at Date of Termination — Sub-Clause 15.3) có chữ ký hoặc chứng kiến 3 bên.',
        'Tổng hợp toàn bộ chi phí nhân công BCH hỗ trợ và chênh lệch đơn giá thuê TP thay thế để thực hiện quyền Set-off / Back-charge (Sub-Clause 2.5 / 20.2) hợp lệ khi quyết toán tạm.',
      ],
      assignee: 'PM, QS & Phòng Hợp đồng (PHĐ)',
      target_date: dateOffset(2),
      expected_impact: 'Đảm bảo toàn bộ quy trình phạt, khấu trừ Back-charge và thay thế TP vững chắc về pháp lý hợp đồng FIDIC.',
      priority: 'P1',
    },
    'Nhà máy': {
      title: `[FIDIC Sub-Clause 7.3, 13.2 & 14.5] Kiểm soát FAT tại xưởng, Value Engineering vật liệu thay thế & Vesting Certificate (${proj})`,
      strategy_type: 'Điều chỉnh nguồn lực',
      steps: [
        'Áp dụng FIDIC Sub-Clause 13.2 (Value Engineering): trình CĐT đề xuất chuyển đổi vật liệu đầu vào (vải/ván/phụ kiện) sang mã tương đương có sẵn bằng văn bản để rút ngắn thời gian sản xuất tại nhà máy.',
        'Tổ chức Factory Acceptance Test — FAT (Sub-Clause 7.3) và lưu biên bản kiểm tra chất lượng trước khi xuất xưởng để triệt tiêu hàng lỗi trả ngược.',
        'Với lô hàng sản xuất giá trị lớn tại xưởng chưa kịp lắp do mặt bằng CĐT: lập hồ sơ Vesting Certificate (Sub-Clause 14.5 — định danh hàng, chứng từ sở hữu & bảo hiểm) để đủ điều kiện thanh toán đợt cho hàng tại xưởng.',
      ],
      assignee: 'PM, FM & Phòng Hợp đồng (PHĐ)',
      target_date: dateOffset(3),
      expected_impact: 'Tháo gỡ nút thắt vật tư theo điều khoản VE và bảo vệ dòng tiền hàng sản xuất tại xưởng theo Sub-Clause 14.5.',
      priority: 'P2',
    },
    'Nhà cung cấp': {
      title: `[FIDIC Sub-Clause 7.2, 7.5, 8.4(d) & 13.2] Rejection Notice 24h, Value Engineering & Bảo lưu EOT hàng nhập khẩu (${proj})`,
      strategy_type: 'Khắc phục tức thời',
      steps: [
        'Đối chiếu hàng giao với mẫu duyệt (Sub-Clause 7.2) & CO/CQ; phát hành Rejection Notice (Sub-Clause 7.5) trong 24h nếu sai quy cách và kích hoạt điều khoản phạt chậm giao trên PO.',
        'Trình phương án Value Engineering (Sub-Clause 13.2) đề xuất vật tư thay thế tương đương có sẵn khi NCC gốc trượt lead-time ảnh hưởng đường găng.',
        'Nếu chậm cung ứng xuất phát từ CĐT chậm duyệt mẫu hoặc sự kiện bất khả kháng/hải quan (Sub-Clause 8.4): lưu thư xác nhận của hãng/NCC và gửi Notice of Claim trong 28 ngày (Sub-Clause 20.1) để bảo lưu EOT.',
      ],
      assignee: 'PVT / Mua hàng, PM & PHĐ',
      target_date: dateOffset(2),
      expected_impact: 'Chuyển giao trách nhiệm pháp lý đúng bên gây chậm và giữ quyền gia hạn EOT hợp lệ.',
      priority: 'P2',
    },
    'Chất lượng': {
      title: `[FIDIC Clause 7 & Sub-Clause 10.1] Quản lý Samples/Hold Point & Tách Minor Punch List để cấp Chứng chỉ Bàn giao đúng hạn (${proj})`,
      strategy_type: 'Khắc phục tức thời',
      steps: [
        'Kiểm soát chặt hồ sơ trình mẫu (Sub-Clause 7.2) và yêu cầu nghiệm thu Hold Point (Sub-Clause 7.3); phát hành văn bản nhắc CĐT/TVGS khi quá hạn duyệt để bảo lưu EOT theo Sub-Clause 8.4 & 20.1.',
        'Với các lỗi hoàn thiện cần sửa (Sub-Clause 7.6 Remedial Work): phân loại rõ tiêu chuẩn kỹ thuật (Spec/Dung sai) để xử lý đúng phạm vi hợp đồng, tránh yêu cầu ngoài Spec không có VO.',
        'Áp dụng Sub-Clause 10.1 (Taking-Over Certificate): đề nghị tách nhóm lỗi thẩm mỹ nhỏ không ảnh hưởng công năng (Minor Outstanding Work) sang danh mục khắc phục sau bàn giao để ký Chứng chỉ Bàn giao đúng mốc HĐ, chặn phạt LD.',
      ],
      assignee: 'PM, QA/QC & PHĐ',
      target_date: dateOffset(2),
      expected_impact: 'Chốt mốc Taking-Over đúng hạn theo FIDIC Sub-Clause 10.1, ngăn phạt chậm tiến độ do các lỗi snag nhỏ.',
      priority: 'P2',
    },
    'Chi phí': {
      title: `[FIDIC Clause 12.3, 13 & 14.3–14.8] Chuẩn hóa Variation Order, Star Rate & Tách dòng tiền IPC không bị treo (${proj})`,
      strategy_type: 'Leo thang lãnh đạo',
      steps: [
        'Yêu cầu Engineer’s Instruction / Variation Order bằng văn bản theo Sub-Clause 13.1 & 13.3 trước khi triển khai phát sinh (tránh Constructive Change bị từ chối thanh toán khi quyết toán).',
        'Lập hồ sơ định giá theo đúng Sub-Clause 12.3: ưu tiên đơn giá BOQ HĐ, đơn giá tương tự hoặc thuyết minh Star Rate (chi phí thực tế + overhead/markup + báo giá NCC chứng minh).',
        'Áp dụng Sub-Clause 14.3 & 14.6: tách riêng phần khối lượng đã xác nhận để phát hành IPC thanh toán trước (không để phần VO chưa chốt giữ lại toàn bộ đợt thanh toán), theo dõi mốc giải ngân 28 ngày & quyền Financing Charges (Sub-Clause 14.8).',
      ],
      assignee: 'PM, QS & PHĐ',
      target_date: dateOffset(2),
      expected_impact: 'Bảo vệ 100% giá trị phát sinh hợp lệ và giữ dòng tiền IPC thông suốt theo chuẩn FIDIC.',
      priority: 'P1',
    },
  };

  const pmpByCat = {
    'Tiến độ': {
      title: `[PMP / PMBOK®] Nén tiến độ (Fast-Tracking & Crashing CPM) + Kiểm soát EVM (SPI/EAC) (${proj})`,
      strategy_type: 'Điều chỉnh nguồn lực',
      steps: [
        'Xác định chính xác chuỗi công việc có Total Float ≤ 0 trên Critical Path (CPM); chỉ áp dụng Crashing (tăng ca/bổ sung nhân lực) vào các hạng mục đường găng có tỷ số chi phí/ngày rút ngắn (Cost Slope) thấp nhất.',
        'Áp dụng Fast-Tracking: tổ chức thi công cuốn chiếu song song các khu/căn đã đủ điều kiện mặt bằng thay vì chờ toàn khu, đi kèm kiểm soát rủi ro Rework bằng Hold Point.',
        'Đo lường SPI = EV/PV và dự báo EAC(t) hằng tuần; cập nhật Risk Register (Trigger Condition, Risk Owner) và kích hoạt Contingency/Schedule Reserve (buffer 10%).',
      ],
      assignee: `PM & PC (${proj})`,
      target_date: dateOffset(2),
      expected_impact: 'Tối ưu chi phí nén tiến độ theo chuẩn PMP, đưa SPI tiến về ≥ 0,95 mà không gây phát sinh chi phí dàn trải.',
      priority: 'P2',
    },
    'Nhà thầu phụ': {
      title: `[PMP / PMBOK®] Phân tích Make-or-Buy & Kiểm soát hiệu suất Procurement (PPC / Risk Transfer) (${proj})`,
      strategy_type: 'Điều chỉnh nguồn lực',
      steps: [
        'Thực hiện Make-or-Buy Analysis định lượng: so sánh tổng chi phí, thời gian huy động và rủi ro chất lượng giữa (A) ký PO thầu phụ mới vs (B) BCH tự tổ chức nhân công thực hiện.',
        'Chạy Procurement Performance Review hằng tuần đo PPC (≥ 80%), năng suất thực tế/định mức và gắn giải ngân theo Milestone đã nghiệm thu (Risk Transfer).',
        'Ghi nhận nguyên nhân yếu kém & bài học kiểm soát thầu phụ vào Lessons Learned Register để loại khỏi danh sách thầu phụ ưu tiên cho các dự án sau.',
      ],
      assignee: 'PM, QS & P.KSCP',
      target_date: dateOffset(3),
      expected_impact: 'Ra quyết định thay thế hay tự làm dựa trên số liệu định lượng chuẩn PMP, kiểm soát chặt chi phí & tiến độ.',
      priority: 'P2',
    },
    'Nhà máy': {
      title: `[PMP / PMBOK®] Resource Leveling tải xưởng, Batch Splitting & Đồng bộ Kanban Off-site/On-site (${proj})`,
      strategy_type: 'Điều chỉnh nguồn lực',
      steps: [
        'Thực hiện Resource Leveling & Smoothing trên biểu đồ tải xưởng theo tuần; chia nhỏ lô sản xuất (Batch Splitting) theo thứ tự ưu tiên căn/khu của công trường.',
        'Áp dụng Make-or-Buy để thuê gia công ngoài (Outsourcing) các cấu kiện tiêu chuẩn nhằm giải tỏa nút cổ chai (Bottleneck) tại xưởng nội bộ.',
        'Đồng bộ Pull System giữa lịch hoàn thiện mặt bằng (On-site) và lịch xuất xưởng (Off-site) qua Look-ahead 2 tuần để giảm tồn kho & hư hỏng.',
      ],
      assignee: 'FM, PM & PC',
      target_date: dateOffset(2),
      expected_impact: 'Cân bằng tải sản xuất chuẩn PMP, tăng tốc độ giao hàng cuốn chiếu và giảm lãng phí chờ đợi.',
      priority: 'P2',
    },
    'Nhà cung cấp': {
      title: `[PMP / PMBOK®] Quản trị rủi ro chuỗi cung ứng (Dual-Sourcing & Backward Pass Expediting) (${proj})`,
      strategy_type: 'Phòng ngừa tái diễn',
      steps: [
        'Thiết lập Dual-Sourcing (NCC chính + NCC dự phòng cấp 2) cho mọi hạng mục Long-lead nằm trên đường găng CPM để loại bỏ điểm lỗi đơn (Single Point of Failure).',
        'Áp dụng Expediting theo mốc trung gian lập ngược (PO → Nguyên liệu → Sản xuất → QC → Vận chuyển → Thông quan → Công trường) thay vì chỉ kiểm tra ngày giao cuối.',
        'Cập nhật Risk Register cho chuỗi cung ứng (Xác suất × Tác động) và dự phòng 3–5% vật tư cùng lô tránh rủi ro lệch màu/thiếu hụt khi sửa Defect.',
      ],
      assignee: 'PVT / Mua hàng & PC',
      target_date: dateOffset(3),
      expected_impact: 'Chủ động phát hiện trễ chuỗi cung ứng sớm trước 7–14 ngày và luôn có nguồn thay thế sẵn sàng.',
      priority: 'P2',
    },
    'Chất lượng': {
      title: `[PMP / PMBOK®] Phân tích nguyên nhân gốc (5 Whys / Pareto 80-20) & Tối ưu Cost of Quality (${proj})`,
      strategy_type: 'Phòng ngừa tái diễn',
      steps: [
        'Áp dụng biểu đồ Pareto 80/20 và phân tích 5 Whys / Fishbone để tìm 20% nguyên nhân gốc gây ra 80% lỗi Defect / vướng duyệt mẫu lặp lại (thiết kế, vật tư hay tay nghề).',
        'Áp dụng Cost of Quality (CoQ): chuyển dịch từ chi phí sửa lỗi (Failure Cost) sang kiểm tra phòng ngừa tại nguồn (ITP, Mock-up, Hold Point, Checklist nghiệm thu từng bước).',
        'Cập nhật bảng tiêu chuẩn phòng ngừa vào Lessons Learned Register và huấn luyện nhanh 15 phút đầu ca (Toolbox Talk) cho tổ đội trước khi triển khai đại trà.',
      ],
      assignee: 'QA/QC, SM & PM',
      target_date: dateOffset(3),
      expected_impact: 'Giảm mạnh tỷ lệ lỗi lặp lại và chi phí Rework, nâng First-Time Pass Rate ≥ 90%.',
      priority: 'P2',
    },
    'Chi phí': {
      title: `[PMP / PMBOK®] Integrated Change Control (CCB) & Quản trị dòng tiền EVM (CPI / TCPI) (${proj})`,
      strategy_type: 'Phòng ngừa tái diễn',
      steps: [
        'Đưa mọi thay đổi khối lượng/đơn giá qua quy trình Perform Integrated Change Control: đánh giá đủ 4 chiều (Scope – Schedule – Cost – Quality) trước khi trình duyệt & cập nhật Cost Baseline.',
        'Tính toán CPI = EV/AC và TCPI cho từng gói thầu để phát hiện sớm hạng mục vượt dự toán (Cost Overrun) và điều chỉnh biện pháp thi công/vật liệu kịp thời.',
        'Phân bổ ngân sách & thứ tự thanh toán theo nguyên tắc ưu tiên đường găng (Critical Path Cash Flow), cập nhật Change Log & Cost Forecast hằng tuần.',
      ],
      assignee: 'PM, QS & P.KSCP',
      target_date: dateOffset(3),
      expected_impact: 'Kiểm soát chặt CPI ≥ 1,0, ngăn trượt ngân sách và minh bạch toàn bộ hồ sơ thay đổi dự án.',
      priority: 'P2',
    },
  };

  return [
    fidicByCat[cat] || fidicByCat['Tiến độ'],
    pmpByCat[cat] || pmpByCat['Tiến độ'],
  ];
}

function buildAiTacticalPlan(alert, relatedMessages = []) {
  const proj = alert.project_name || 'Dự án';
  const cat = alert.category || 'Tiến độ';
  const delay = Number(alert.delay_days || 0);
  const owner = alert.owner || 'PM / CHT';
  const shortTitle = String(alert.title || '').slice(0, 95);
  const hasAttachmentEvidence = relatedMessages.some((m) => String(m.content || '').includes('📎 FILE ĐÍNH KÈM'));
  const hasZaloEvidence = relatedMessages.some((m) => m.channel === 'zalo');

  const tacticalMoveByCat = {
    'Nhà máy': `Tách ngay danh mục "${shortTitle}" thành 2 nhóm: (A) cấu kiện đã đủ vật tư đẩy chạy tăng ca xuất xưởng trong 24–48h để công trường có việc ngay; (B) cấu kiện kẹt nguyên liệu chốt phương án gia công ngoài/đổi mã tương đương ngay trong cuộc gọi 15 phút với FM & PVT.`,
    'Nhà thầu phụ': `Gọi điện & họp nóng trực tiếp 15 phút với Giám đốc Nhà thầu phụ ngay hôm nay: đặt "tối hậu thư mềm" — giữ nguyên khối lượng nếu bổ sung đủ quân trong 24h, ngược lại BCH kích hoạt đội thợ dự phòng vào làm song song ngay sáng mai để không mất thêm ngày đường găng.`,
    'Nhà cung cấp': `Tách đơn hàng theo mức ưu tiên lắp đặt: yêu cầu NCC giao gấp phần hàng đang có sẵn tại kho ngay trong 24h (hoặc Alliance tự điều xe lấy trực tiếp), đồng thời hỏi giá song song 02 NCC dự phòng để chốt ngay phương án thay thế nếu lô nhập khẩu trượt lịch.`,
    'Chất lượng': `Tổ chức buổi chốt trực tiếp 1-1 tại hiện trường/mock-up với TVGS & CĐT thay vì chờ luân chuyển email qua lại; mang sẵn 02 phương án mẫu/biện pháp để ký duyệt tại chỗ, giải tỏa ngay nút thắt thi công.`,
    'Chi phí': `Áp dụng chiến thuật "tách đôi hồ sơ": tách riêng phần khối lượng/hạng mục đã rõ ràng gửi đề nghị giải ngân ngay trong ngày để giữ dòng tiền cho tổ đội đường găng, phần đơn giá/VO còn tranh luận đưa vào phiên họp thương lượng riêng cuối tuần.`,
    'Tiến độ': `Rà soát nhanh đường găng trong 30 phút để tìm "lối đi vòng" (workaround): đảo trình tự thi công các khu/phòng đã sạch mặt bằng cho tổ đội vào làm cuốn chiếu ngay trong khi chờ gỡ vướng mắc "${shortTitle}".`,
  };

  const quickMessageTemplate = `Soạn sẵn tin nhắn Zalo/Email chốt hạn gửi ${owner} & các bên liên quan: "[${proj}] Vướng mắc: ${shortTitle}${delay ? ` (đang trễ ${delay} ngày)` : ''}. Đề nghị xác nhận phương án xử lý & mốc hoàn thành cụ thể trước 17h00 hôm nay để BCH điều phối mặt bằng/nguồn lực."`;

  const syncStep =
    hasAttachmentEvidence || hasZaloEvidence
      ? `Đối chiếu chéo dữ liệu thực tế từ ${hasAttachmentEvidence ? 'file đính kèm email' : 'email gốc'}${hasZaloEvidence ? ' + tin nhắn Zalo hiện trường' : ''} và cập nhật chốt kết quả trực tiếp vào OpsPulse AI (qua khung Chat AI) lúc 17h30 hằng ngày để Ban Lãnh đạo theo dõi.`
      : `Mở nhóm trao đổi nhanh 15 phút giữa PM – ${cat === 'Nhà máy' ? 'FM' : cat === 'Nhà cung cấp' ? 'PVT' : 'SM/QS'}, chốt 01 đầu mối chịu trách nhiệm duy nhất và cập nhật tiến độ gỡ vướng vào 17h30 mỗi ngày cho đến khi đóng dứt điểm.`;

  return {
    title: `[AI Đề xuất Thực chiến] Giải pháp xử lý nhanh & kịch bản điều phối trực tiếp (${proj})`,
    strategy_type: delay >= 3 ? 'Khắc phục tức thời' : 'Điều chỉnh nguồn lực',
    steps: [
      tacticalMoveByCat[cat] || tacticalMoveByCat['Tiến độ'],
      quickMessageTemplate,
      syncStep,
    ],
    assignee: `PM & ${owner} (Điều phối trực tiếp)`,
    target_date: dateOffset(1),
    expected_impact: `Gỡ nút thắt thực tế ngay trong 24–48h bằng giải pháp linh hoạt ngoài khuôn mẫu, giảm tối đa thời gian chờ đợi qua lại (${proj}).`,
    priority: 'P1',
  };
}

function buildHeuristicPlans(alert, relatedMessages = [], mode = 'all') {
  const cat = alert.category || 'Tiến độ';
  const delay = Number(alert.delay_days || 0);
  const ptc = getRelevantPtcContext(alert);
  const escLevel = ptc.escalation;
  const owner = alert.owner || 'PM / Chỉ huy trưởng (SM)';
  const isRepeat3 = /lần 3|22 ngày|bỏ ngang|chưa tăng thêm/i.test(`${alert.title} ${alert.root_cause}`);
  const [fidicPlan, pmpPlan] = buildFidicAndPmpPlans(alert);
  const aiTacticalPlan = buildAiTacticalPlan(alert, relatedMessages);

  let ptcPrimaryPlan;
  if (cat === 'Nhà máy') {
    ptcPrimaryPlan = {
      title: `[Quy trình PTC · QT-QLDA-01 ${escLevel.level}] Chốt tải xưởng (1 ngày), tách lô đủ vật tư xuất cuốn chiếu & cập nhật ERP (${alert.project_name})`,
      strategy_type: 'Khắc phục tức thời',
      steps: [
        'Ghi nhận ngay vào Nhật ký vướng mắc BM-QLDA-09 & Báo cáo đặt hàng NM (16h). Yêu cầu FM xác nhận tải xưởng trong 01 ngày theo Mục 6.4e QT-QLDA-01 và cập nhật trạng thái lên ERP + 05 PRODUCTION TRACKING.',
        'Tách riêng nhóm hạng mục đã đủ vật tư/vải để xưởng sản xuất & xuất kho cuốn chiếu trước (kiểm QC 100% theo BM-QLDA-04); với phần vượt tải hoặc trễ > 3 ngày, PM lập Recovery Plan trong 48h và thuê xưởng vệ tinh.',
        'Đặt lịch xe vận chuyển trước ≥ 48h, kiểm nhận tại công trường theo BM-QLDA-15 (lập biên bản thiếu/lỗi trong 24h) và đối chiếu mặt bằng sẵn sàng của SM trước khi xuất xưởng.',
      ],
      assignee: `PM (${owner}) & Quản lý Sản xuất (FM) · PC theo dõi`,
      target_date: dateOffset(1),
      expected_impact: `Mở khóa xuất xưởng cuốn chiếu trong 48h đúng quy trình PTC (${escLevel.level}), bảo vệ mốc giao hàng CĐT.`,
      priority: 'P1',
    };
  } else if (cat === 'Nhà thầu phụ') {
    ptcPrimaryPlan = {
      title: `[Quy trình PTC · QT-QLDA-01 Mục 6.5 & QT-2026 QTT] Lập BM-01, cảnh báo ${isRepeat3 ? 'lần 3 (BM-03)' : 'lần 1–2 (BM-02)'} & chuẩn bị BM-06 cắt khối lượng (${alert.project_name})`,
      strategy_type: 'Khắc phục tức thời',
      steps: [
        'Bước 1 (BM-01): SM/BCH lập Biên bản hiện trường ghi nhận quân số thực tế (< 80% cam kết) / PPC (< 80%), tập hợp đầy đủ ảnh dấu ngày, nhật ký công trường, PO/HĐ và tiến độ cam kết.',
        `Bước 2–3 (${isRepeat3 ? 'BM-03' : 'BM-02'}): BCH gửi công văn cảnh báo TP (Cc: PHĐ, P.KSCP/PVT, P.GĐTC/GĐTC) yêu cầu tăng quân trong 48h; gửi ngay BM-06 (ĐH KL dang dở dự kiến) về P.KSCP sau lần 2 và tạm giữ thanh toán đợt kế tiếp (BM-QLDA-18).`,
        'Nếu TP vẫn không đáp ứng: PM/CHT + QS phối hợp P.KSCP & PHĐ chốt Bảng KL Quyết toán tạm (BM-05), kiểm tra đủ phạt 12% giá trị QTT + chi phí thay thế, trình P.GĐTC/GĐTC duyệt cắt KL (Bước 4–9 BCH-PHĐ-P.KSCP/QT/2026).',
      ],
      assignee: `PM & CHT/SM (${owner}) · Cc: PHĐ, P.KSCP, P.GĐTC/GĐTC`,
      target_date: dateOffset(1),
      expected_impact: 'Đủ bộ hồ sơ pháp lý PTC (BM-01→BM-06), buộc TP tăng quân trong 48h hoặc chủ động cắt KL không vỡ tiến độ.',
      priority: 'P1',
    };
  } else if (cat === 'Nhà cung cấp') {
    ptcPrimaryPlan = {
      title: `[Quy trình PTC · QT-QLDA-01 Mục 6.4e & TC-QT-02] Đôn đốc giao hàng cuốn chiếu trên BM-QLDA-14 & kích hoạt NCC dự phòng (${alert.project_name})`,
      strategy_type: 'Khắc phục tức thời',
      steps: [
        'PVT/Mua hàng cập nhật trạng thái đơn hàng vào BM-QLDA-14 & 03 MATERIAL PROCUREMENT PLAN, báo PC ghi vào BM-QLDA-09 và chốt lịch giao cuốn chiếu ưu tiên các mã vật tư đường găng (về kho trước ≥ 03 ngày).',
        'Nếu NCC chậm lặp lại (lần 2–3): phát hành công văn cảnh báo BM-02/BM-03 (Cc: PHĐ, PVT, P.GĐTC/GĐTC) và gửi BM-06 về PVT kích hoạt NCC cấp 2 từ danh sách 3 báo giá đã duyệt.',
        'Kiểm nhận hàng ngay khi giao theo BM-QLDA-15 đối chiếu mẫu đối chứng + CO/CQ, lập biên bản thiếu/lỗi trong 24h và đặt dự phòng 3–5% cùng lô.',
      ],
      assignee: `PVT / Mua hàng (${owner}) · PC theo dõi BM-QLDA-14`,
      target_date: dateOffset(1),
      expected_impact: 'Giải phóng vật tư đường găng trong 24–48h, đưa tỷ lệ giao đúng hạn đạt KPI ≥ 95%.',
      priority: 'P1',
    };
  } else if (cat === 'Chất lượng') {
    ptcPrimaryPlan = {
      title: `[Quy trình PTC · QT-QLDA-01 & SD/MVL-QT-2026] Chốt hồ sơ trình duyệt (BM-QLDA-03/13) hoặc đóng 100% Defect trong 48–72h (${alert.project_name})`,
      strategy_type: 'Khắc phục tức thời',
      steps: [
        'Với SD/Mẫu vật liệu: cập nhật BM-QLDA-13 (01 MA / 02 SD TRACKING), kiểm tra 3 lớp nội bộ, sửa trình lại trong 02 ngày (trạng thái B) / 03 ngày (trạng thái C) kèm 03 bộ mẫu đối chứng (BM-QLDA-03); nhắc văn bản CĐT nếu quá 05 ngày (SD) / 10 ngày (Mẫu).',
        'Với Defect / Punch List công trường: QA/QC & SM lập BM-QLDA-07 / TC/QT-01/M25, cử đội chuyên trách xử lý dứt điểm 100% trong 48–72h, hoàn thiện dứt điểm từng căn (BM-QLDA-17) rồi mới chuyển tổ đội.',
        'Nghiệm thu cuốn chiếu từng khu vực (gửi BM-QLDA-16 cho TVGS trước 24h), khóa phòng & ghi sổ ra vào bảo vệ thành phẩm.',
      ],
      assignee: `QA/QC, PTK & SM (${owner})`,
      target_date: dateOffset(2),
      expected_impact: 'Đạt KPI duyệt SD/Mẫu đúng hạn và đóng 100% Punch List trong 72h theo QT-QLDA-01.',
      priority: 'P1',
    };
  } else if (cat === 'Chi phí') {
    ptcPrimaryPlan = {
      title: `[Quy trình PTC · QT-QLDA-01 Bước 5 & TC-QT-QS] Lập VO/EOT trong 24–48h (BM-QLDA-06) & gắn ưu tiên 1–2–3 tạm ứng (${alert.project_name})`,
      strategy_type: 'Khắc phục tức thời',
      steps: [
        'Với Phát sinh (VO): PM & QS lập Phiếu BM-QLDA-06 đánh giá đủ Chi phí + EOT trong 24–48h, cập nhật ERP (TC-QT-QS) & 07 VO SUMMARY; tuân thủ "Không chữ ký – Không thi công" trừ khi có chỉ đạo văn bản của GĐTC.',
        'Với Tạm ứng / Thanh toán (FORM ĐNTU-GIAI CHI-ĐNTT & 08 IPC REGISTER): bổ sung cột thứ tự ưu tiên 1–2–3 (1: lương công nhân/tổ đội đường găng, 2: vật tư gấp, 3: nhà thầu khác) gửi PKT trình ký khẩn.',
        'Đảm bảo tạm ứng không vượt tiến độ thực tế đã nghiệm thu; VO chờ CĐT > 05 ngày đưa vào BM-QLDA-09 & Báo cáo vướng mắc 16h Thứ 5.',
      ],
      assignee: `PM, QS (${owner}) · Phối hợp P.KSCP & PKT`,
      target_date: dateOffset(1),
      expected_impact: 'Giải ngân đúng ưu tiên, giữ dòng tiền công trường và bảo vệ pháp lý chi phí phát sinh.',
      priority: 'P1',
    };
  } else {
    ptcPrimaryPlan = {
      title: `[Quy trình PTC · QT-QLDA-01 ${escLevel.level}] Kích hoạt cơ chế xử lý lệch tiến độ & lập Recovery Plan (${alert.project_name})`,
      strategy_type: delay > 5 ? 'Leo thang lãnh đạo' : 'Khắc phục tức thời',
      steps: [
        'Ghi nhận ngay vào Nhật ký vướng mắc BM-QLDA-09 (có người xử lý & hạn trong 24h) và Ma trận căn/phòng BM-QLDA-10; đưa vào Báo cáo ngày trước 08h30 sáng (BM-QLDA-05).',
        delay > 5
          ? 'Áp dụng Mức 3 (trễ > 5 ngày): PM báo cáo trực tiếp BGĐ/GĐTC trong 24h để can thiệp nguồn lực cấp Công ty, duyệt Recovery Plan và làm việc với CĐT.'
          : delay >= 3
            ? 'Áp dụng Mức 2 (trễ 3–5 ngày): PM phát hành cảnh báo tiến độ, họp khẩn trong 24h và lập Recovery Plan hoàn chỉnh trong 48h; PC theo dõi hằng ngày.'
            : 'Áp dụng Mức 1 (trễ 1–2 ngày): SM/FM tự điều phối tăng ca, bổ sung nhân sự trong quyền hạn và bù xong trong tuần.',
        'Nếu chậm không do Alliance: gửi văn bản thông báo CĐT trong 03 ngày kèm bằng chứng để bảo lưu EOT (BM-QLDA-11); chỉ Re-baseline (Rev.01+) khi có phê duyệt chính thức.',
      ],
      assignee: escLevel.owner,
      target_date: dateOffset(delay >= 3 ? 2 : 1),
      expected_impact: `Xử lý đúng thang cảnh báo ${escLevel.level} của QT-QLDA-01, kéo SPI về ≥ 0,95.`,
      priority: 'P1',
    };
  }

  if (mode === 'ptc') return [ptcPrimaryPlan];
  if (mode === 'fidic') return [fidicPlan];
  if (mode === 'pmp') return [pmpPlan];
  if (mode === 'ai') return [aiTacticalPlan];
  return [ptcPrimaryPlan, fidicPlan, pmpPlan, aiTacticalPlan];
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
async function generatePlansForAlert(db, alertId, { mode = 'all' } = {}) {
  const normalizedMode = ['all', 'ptc', 'fidic', 'pmp', 'ai'].includes(String(mode || '').toLowerCase())
    ? String(mode).toLowerCase()
    : 'all';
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
      const modeInstructions = {
        all: `BẮT BUỘC đề xuất đúng 4 phương án xử lý KHẢ THI, CỤ THỂ bằng tiếng Việt tương ứng 4 góc nhìn:
- Phương án 1 (P1): Chuẩn Quy trình nội bộ PTC Alliance (trích rõ [Quy trình PTC · QT-QLDA-01 / TC/QT-01 / BCH-PHĐ-P.KSCP/QT/2026], đúng biểu mẫu BM-01..06, BM-QLDA-03..18, đúng thang Mức 1/2/3 & RACI).
- Phương án 2 (P1/P2): Chuẩn Quản lý Hợp đồng FIDIC (trích rõ [FIDIC Sub-Clause ...]: bảo lưu EOT & Notice of Claim 28 ngày / Time-Bar, Contemporary Records, TIA, Notice to Correct 15.1, Back-charge 2.5, Variation 13.1–13.3, VE 13.2, Vesting Certificate 14.5, Taking-Over 10.1...).
- Phương án 3 (P2): Chuẩn Quản lý Dự án PMP / PMBOK® (trích rõ [PMP / PMBOK®]: Crashing vs Fast-Tracking trên đường găng CPM, EVM SPI/CPI, Make-or-Buy Analysis, Integrated Change Control, 5 Whys / Pareto 80-20, Cost of Quality, Risk Register).
- Phương án 4 (P1): Phương án AI Đề xuất Thực chiến & Linh hoạt (bắt đầu bằng [AI Đề xuất Thực chiến]): tổng hợp sắc bén từ dữ liệu thực tế của sự vụ (email, file đính kèm, Zalo, con số/hạn chót cụ thể), đưa ra lối đi vòng (workaround) nhanh gọn, chiến thuật đàm phán trực tiếp và mẫu tin nhắn/email chốt hạn có thể dùng ngay.`,
        ptc: `BẮT BUỘC đề xuất đúng 1 phương án chuyên sâu theo Chuẩn Quy trình nội bộ PTC Alliance (bắt đầu bằng [Quy trình PTC ...], trích rõ QT-QLDA-01 / TC/QT-01 / QT-2026, biểu mẫu BM-01..06 / BM-QLDA-03..18 và thang Mức 1/2/3).`,
        fidic: `BẮT BUỘC đề xuất đúng 1 phương án chuyên sâu theo Quản lý Hợp đồng FIDIC (bắt đầu bằng [FIDIC Sub-Clause ...], bảo vệ pháp lý EOT/Time-Bar 28 ngày, Notice to Correct, Back-charge, Variation, Value Engineering, IPC).`,
        pmp: `BẮT BUỘC đề xuất đúng 1 phương án chuyên sâu theo Tiêu chuẩn Quản lý Dự án PMP / PMBOK® (bắt đầu bằng [PMP / PMBOK®], áp dụng CPM Crashing/Fast-Tracking, EVM, Make-or-Buy, CCB, 5 Whys/Pareto, Risk Register).`,
        ai: `BẮT BUỘC đề xuất đúng 1 phương án thực chiến & sáng tạo riêng của AI (bắt đầu bằng [AI Đề xuất Thực chiến]): phân tích thẳng vào dữ liệu thực tế từ email, file đính kèm và Zalo của vướng mắc này để đưa ra giải pháp gỡ nút thắt nhanh nhất trong 24–48h, chiến thuật đàm phán thực tế và mẫu thông điệp chốt hạn có thể gửi ngay (không bị rập khuôn vào biểu mẫu cứng).`,
      };

      const systemPrompt = `Bạn là Phó Phòng Thi công / Chuyên gia Quản lý Hợp đồng FIDIC & PMP (PMI PMBOK®) và Cố vấn Điều hành Dự án của Công ty TNHH Xây Dựng và Nội Thất Cao Cấp Alliance.
${modeInstructions[normalizedMode]}

Trả về DUY NHẤT JSON theo schema:
{
  "action_plans": [
    {
      "title": "string (bắt đầu bằng [Quy trình PTC ...], [FIDIC ...], [PMP / PMBOK®], hoặc [AI Đề xuất Thực chiến])",
      "strategy_type": "Khắc phục tức thời"|"Điều chỉnh nguồn lực"|"Leo thang lãnh đạo"|"Phòng ngừa tái diễn",
      "steps": ["bước 1 cụ thể", "bước 2 cụ thể", "bước 3 cụ thể"],
      "assignee": "string (vai trò RACI Alliance: PM/SM/PC/FM/PVT/P.KSCP/PHĐ/GĐTC)",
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
          mode: normalizedMode,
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
    plans = buildHeuristicPlans(alert, relatedMessages, normalizedMode);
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
  buildGeminiEndpoints,
  callGeminiJson,
  testGeminiConnection,
  analyzePendingData,
  reconcileAllChannels,
  generatePlansForAlert,
  synthesizeReportNarrative,
  classifyIssueCategories,
  extractCleanIssueSummary,
};
