'use strict';

const crypto = require('node:crypto');
const { getSetting } = require('../db');
const { parseCsv, parseXlsxBuffer } = require('../utils/xlsx-parser');
const { toCsvWithBom } = require('../utils/http');

function pickField(obj, candidates) {
  const keys = Object.keys(obj);
  for (const cand of candidates) {
    const regex = new RegExp(`^${cand}$`, 'i');
    const found = keys.find((k) => regex.test(k.trim()));
    if (found !== undefined && obj[found] !== '' && obj[found] != null) {
      return String(obj[found]).trim();
    }
  }
  for (const cand of candidates) {
    const regex = new RegExp(cand, 'i');
    const found = keys.find((k) => regex.test(k.trim()));
    if (found !== undefined && obj[found] !== '' && obj[found] != null) {
      return String(obj[found]).trim();
    }
  }
  return '';
}

function normalizeDateStr(val) {
  if (!val) return '';
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return '';
}

function calcDelayDays(plannedEndDate, actualEndDate, progressPct) {
  if (!plannedEndDate) return 0;
  const planned = new Date(`${plannedEndDate}T00:00:00`);
  if (Number.isNaN(planned.getTime())) return 0;

  let compareDate;
  if (progressPct >= 100 && actualEndDate) {
    compareDate = new Date(`${actualEndDate}T00:00:00`);
  } else if (progressPct >= 100) {
    return 0;
  } else {
    const now = new Date();
    compareDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  const diff = Math.floor((compareDate.getTime() - planned.getTime()) / 86_400_000);
  return Math.max(0, diff);
}

function normalizeStatus(rawStatus, progressPct, delayDays, plannedEndDate) {
  const s = String(rawStatus || '').toLowerCase();
  if (progressPct >= 100 || /hoàn thành|done|completed|finish/.test(s)) return 'completed';
  if (delayDays > 0 || /chậm|trễ|quá hạn|delayed|overdue|late/.test(s)) return 'delayed';
  if (/nguy cơ|cảnh báo|rủi ro|at_risk|risk|warning/.test(s)) return 'at_risk';

  if (plannedEndDate) {
    const today = new Date();
    const planned = new Date(`${plannedEndDate}T00:00:00`);
    const daysLeft = Math.ceil((planned.getTime() - today.getTime()) / 86_400_000);
    if (daysLeft <= 2 && progressPct < 80) return 'at_risk';
  }
  return 'on_track';
}

function inferProjectFromErp(text, fallback = 'Chung') {
  const s = String(text || '');
  if (/westin|26\.074/i.test(s)) return 'WESTIN-MUR (26.074)';
  if (/sonasea|sns\s*nt|26041|26036|26\.036/i.test(s)) return 'Sonasea Nha Trang (26036/26041)';
  if (/sailing|da23328/i.test(s)) return 'Sailing HL (DA23328)';
  if (/(?:^|[^a-z0-9])odc(?:$|[^a-z0-9_])|odc_|đồng khởi|dong khoi|brg/i.test(s)) return 'ODC Đồng Khởi (BRG)';
  if (/ballroom|vina\s*[-–]\s*vn/i.test(s)) return 'Sonasea Nha Trang (Ballroom)';
  if (/sunny/i.test(s)) return 'Dự án SUNNY';
  if (/ptc\b/i.test(s)) return 'Nội bộ PTC / Ban QLDA';
  return fallback;
}

function normalizeErpRow(row, idx = 0, defaults = {}) {
  const code =
    pickField(row, [
      'code',
      'mã',
      'ma_hang_muc',
      'mã đơn',
      'số po',
      'số đơn',
      'task_code',
      'order',
      'reference',
      'ref',
      'wbs',
      'id',
    ]) || `ERP-${crypto.createHash('sha1').update(`${defaults.pageTitle || ''}|${JSON.stringify(row)}`).digest('hex').slice(0, 8).toUpperCase()}`;

  let title = pickField(row, [
    'title',
    'hạng mục',
    'hang_muc',
    'tên công việc',
    'ten_cong_viec',
    'công việc',
    'nội dung',
    'diễn giải',
    'mô tả',
    'sản phẩm',
    'tên',
    'task',
    'name',
    'subject',
    'description',
    'item',
  ]);

  // Fallback for custom ERP tables: pick longest non-date/non-number text column as title
  if (!title) {
    const vals = Object.entries(row)
      .filter(([k, v]) => v && String(v).trim().length >= 4 && !/^(stt|#|id|no\.?)$/i.test(k.trim()))
      .map(([, v]) => String(v).trim());
    vals.sort((a, b) => b.length - a.length);
    title = vals[0] || '';
  }
  if (!title) return null;

  const rowJoined = Object.values(row).join(' ');
  const explicitProject = defaults.projectName && defaults.projectName !== 'Tự nhận diện' ? defaults.projectName : '';
  const projectName =
    pickField(row, ['project_name', 'dự án', 'du_an', 'công trình', 'project', 'khách hàng', 'gói thầu']) ||
    explicitProject ||
    inferProjectFromErp(`${defaults.pageTitle || ''} ${rowJoined}`, 'Chung');

  const department = pickField(row, ['department', 'phòng ban', 'phong_ban', 'bộ phận', 'team', 'khối']) || '';
  const owner =
    pickField(row, [
      'owner',
      'phụ trách',
      'phu_trach',
      'assignee',
      'người thực hiện',
      'nhân viên',
      'người tạo',
      'nhà cung cấp',
      'ncc',
      'nhà thầu',
      'vendor',
      'supplier',
    ]) || '';

  const plannedEndDate = normalizeDateStr(
    pickField(row, [
      'planned_end_date',
      'hạn hoàn thành',
      'han_hoan_thanh',
      'hạn giao',
      'ngày giao',
      'hạn',
      'deadline',
      'due_date',
      'delivery',
      'eta',
      'kết thúc',
      'end_date',
    ])
  );
  const actualEndDate = normalizeDateStr(
    pickField(row, ['actual_end_date', 'ngày hoàn thành', 'ngay_hoan_thanh', 'ngày thực tế', 'completed_at'])
  );
  const rawPct = pickField(row, ['progress_pct', 'tiến độ', 'tien_do', 'progress', 'hoàn thành', '%']);
  let progressPct = Number(String(rawPct).replace(/[%\s,]/g, ''));
  if (!Number.isFinite(progressPct)) progressPct = 0;
  if (progressPct > 0 && progressPct <= 1 && String(rawPct).includes('.')) {
    progressPct = Math.round(progressPct * 100);
  }
  progressPct = Math.min(100, Math.max(0, progressPct));

  const explicitDelay = Number(pickField(row, ['delay_days', 'số ngày chậm', 'so_ngay_cham', 'trễ', 'delay']));
  const delayDays =
    Number.isFinite(explicitDelay) && explicitDelay > 0
      ? Math.round(explicitDelay)
      : calcDelayDays(plannedEndDate, actualEndDate, progressPct);

  const rawStatus = pickField(row, ['status', 'trạng thái', 'trang_thai', 'tình trạng', 'state', 'stage']);
  const status = normalizeStatus(rawStatus, progressPct, delayDays, plannedEndDate);
  const budgetImpact = pickField(row, ['budget_impact', 'tác động chi phí', 'giá trị', 'tổng tiền', 'thành tiền', 'amount', 'total', 'chi phí', 'impact']) || '';

  const explicitNotes = pickField(row, ['notes', 'ghi chú', 'ghi_chu', 'vướng mắc', 'remark', 'comment']) || '';
  // Preserve extra columns concisely in notes if explicit notes is empty
  const summaryExtras =
    explicitNotes ||
    Object.entries(row)
      .filter(([, v]) => v && String(v).trim() && String(v).trim() !== title && String(v).trim() !== code)
      .slice(0, 6)
      .map(([k, v]) => `${k}: ${String(v).trim()}`)
      .join(' | ')
      .slice(0, 400);

  return {
    code,
    title: title.slice(0, 220),
    project_name: projectName,
    department,
    owner,
    planned_end_date: plannedEndDate,
    actual_end_date: actualEndDate,
    progress_pct: progressPct,
    status,
    delay_days: delayDays,
    budget_impact: budgetImpact,
    notes: summaryExtras,
  };
}

function ingestErpRecords(db, rawRows, source = 'import', mode = 'import', defaults = {}) {
  const upsertItem = db.prepare(`
    INSERT INTO erp_items
      (code, title, project_name, department, owner, planned_end_date, actual_end_date, progress_pct, status, delay_days, budget_impact, notes, source, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(code) DO UPDATE SET
      title = excluded.title,
      project_name = excluded.project_name,
      department = excluded.department,
      owner = excluded.owner,
      planned_end_date = excluded.planned_end_date,
      actual_end_date = excluded.actual_end_date,
      progress_pct = excluded.progress_pct,
      status = excluded.status,
      delay_days = excluded.delay_days,
      budget_impact = excluded.budget_impact,
      notes = excluded.notes,
      source = excluded.source,
      updated_at = datetime('now')
  `);

  const insertMsg = db.prepare(`
    INSERT OR REPLACE INTO messages
      (external_id, channel, sender, group_or_thread, project_name, subject, content, occurred_at, raw_json, analyzed, urgency)
    VALUES (?, 'erp', ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);

  let ingested = 0;
  let delayedCount = 0;
  const nowIso = new Date().toISOString().slice(0, 19);

  rawRows.forEach((raw, idx) => {
    const item = normalizeErpRow(raw, idx, defaults);
    if (!item) return;

    upsertItem.run(
      item.code,
      item.title,
      item.project_name,
      item.department,
      item.owner,
      item.planned_end_date,
      item.actual_end_date,
      item.progress_pct,
      item.status,
      item.delay_days,
      item.budget_impact,
      item.notes,
      source
    );
    ingested++;

    if (item.status === 'delayed' || item.status === 'at_risk') {
      delayedCount++;
      const statusLabel = item.status === 'delayed' ? `Quá hạn ${item.delay_days} ngày` : 'Nguy cơ chậm';
      const urgency = item.delay_days >= 4 ? 'critical' : item.delay_days >= 2 ? 'urgent' : 'attention';
      const content = [
        `Mã hạng mục ${item.code}: ${item.title}.`,
        item.department ? `Phòng ban: ${item.department}.` : '',
        item.owner ? `Phụ trách: ${item.owner}.` : '',
        item.planned_end_date ? `Hạn kế hoạch: ${item.planned_end_date}.` : '',
        `Tiến độ: ${item.progress_pct}%. Trạng thái: ${statusLabel}.`,
        item.budget_impact ? `Tác động: ${item.budget_impact}.` : '',
        item.notes ? `Ghi chú ERP: ${item.notes}` : '',
      ]
        .filter(Boolean)
        .join(' ');

      insertMsg.run(
        `erp_item_${item.code}_${item.status}_${item.delay_days}`,
        `ERP ${item.department || 'Tiến độ'}`,
        `ERP Sync · ${item.code}`,
        item.project_name,
        `[ERP ${statusLabel}] ${item.title}`,
        content,
        nowIso,
        JSON.stringify(item),
        urgency
      );
    }
  });

  db.prepare(`
    INSERT INTO sync_logs (channel, mode, status, items_ingested, alerts_created, message)
    VALUES ('erp', ?, 'success', ?, 0, ?)
  `).run(
    mode,
    ingested,
    `Nhập dữ liệu ERP (${source}): ${ingested} hạng mục (${delayedCount} hạng mục chậm/nguy cơ)`
  );

  return { ingested, delayedCount };
}

function importErpFile(db, { filename = 'erp.csv', format = '', contentBase64 = '', contentText = '' }) {
  const ext = (format || filename.split('.').pop() || 'csv').toLowerCase();
  let rows = [];

  if (ext === 'xlsx') {
    if (!contentBase64) {
      throw Object.assign(new Error('Thiếu dữ liệu base64 cho file .xlsx'), { statusCode: 400 });
    }
    const buf = Buffer.from(contentBase64, 'base64');
    rows = parseXlsxBuffer(buf);
  } else if (ext === 'json') {
    const text = contentText || Buffer.from(contentBase64, 'base64').toString('utf8');
    const parsed = JSON.parse(text);
    rows = Array.isArray(parsed) ? parsed : parsed.items || parsed.data || parsed.records || [];
  } else {
    const text = contentText || Buffer.from(contentBase64, 'base64').toString('utf8');
    rows = parseCsv(text);
  }

  if (!rows.length) {
    throw Object.assign(new Error('Không tìm thấy dòng dữ liệu hợp lệ trong tệp tải lên'), {
      statusCode: 400,
    });
  }

  return ingestErpRecords(db, rows, `file:${filename}`, 'import');
}

function ingestErpWebhook(db, payload, headers = {}) {
  const secret = getSetting(db, 'erp_webhook_secret');
  if (secret) {
    const provided = headers['x-erp-secret'] || headers['x-webhook-secret'] || '';
    if (provided !== secret) {
      throw Object.assign(new Error('ERP Webhook secret không hợp lệ'), { statusCode: 401 });
    }
  }
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload.items)
      ? payload.items
      : Array.isArray(payload.data)
        ? payload.data
        : [payload];

  return ingestErpRecords(db, rows, 'webhook', 'webhook');
}

async function syncErpApi(db) {
  const baseUrl = getSetting(db, 'erp_base_url').replace(/\/+$/, '');
  const endpoint = getSetting(db, 'erp_tasks_endpoint', '/api/tasks');
  const apiKey = getSetting(db, 'erp_api_key');
  const authHeader = getSetting(db, 'erp_auth_header', 'Authorization');

  if (!baseUrl) {
    throw Object.assign(
      new Error('Chưa cấu hình ERP Base URL. Bạn có thể import file Excel/CSV hoặc cấu hình REST API trong mục Kết nối.'),
      { statusCode: 400 }
    );
  }

  const url = `${baseUrl}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
  const headers = { Accept: 'application/json' };
  if (apiKey) {
    headers[authHeader] =
      authHeader.toLowerCase() === 'authorization' && !/^(Bearer|Basic|Token)\s/i.test(apiKey)
        ? `Bearer ${apiKey}`
        : apiKey;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`ERP API trả về lỗi ${res.status}: ${txt.slice(0, 200)}`);
  }
  const data = await res.json();
  const rows = Array.isArray(data) ? data : data.items || data.data || data.records || data.results || [];
  return ingestErpRecords(db, rows, 'erp_api', 'api_poll');
}

function getErpCsvTemplate() {
  const today = new Date();
  const fmt = (offset) => {
    const d = new Date(today);
    d.setDate(d.getDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const headers = [
    'Mã',
    'Hạng mục',
    'Dự án',
    'Phòng ban',
    'Phụ trách',
    'Hạn hoàn thành',
    'Tiến độ %',
    'Trạng thái',
    'Tác động chi phí',
    'Ghi chú',
  ];
  const rows = [
    [
      'ODC-001',
      'Sản xuất & giao hàng 14 hạng mục đồ gỗ/vải BMD',
      'ODC Đồng Khởi (BRG)',
      'Cung ứng & Nhà máy',
      'Phan Minh Trung',
      fmt(-22),
      '40',
      'Chậm tiến độ',
      'Ảnh hưởng mốc bàn giao CĐT BRG',
      '13/14 hạng mục còn chờ đủ vải về nhà máy BMD',
    ],
    [
      'WESTIN-001',
      'Trình duyệt Artwork, bom màu & mẫu thảm phòng/hành lang (DPA)',
      'WESTIN-MUR (26.074)',
      'Cung ứng Vật tư',
      'Lại Thị Thu',
      fmt(-5),
      '60',
      'Chậm tiến độ',
      'Ảnh hưởng lịch đặt sản xuất 45-60 ngày',
      'Chờ DPA gửi mẫu thật & bom màu sau mốc 30/11',
    ],
    [
      'SNS-001',
      'Thi công trần & vách thạch cao khu Ballroom (NT VINA-VN)',
      'Sonasea Nha Trang (26036/26041)',
      'Ban Chỉ Huy',
      'Đinh Văn Hà',
      fmt(-2),
      '55',
      'Chậm tiến độ',
      'Phát sinh chi phí nhân công hỗ trợ trừ thanh toán NTP',
      'NT VINA-VN chỉ duy trì 5 công nhân trên 100% mặt bằng',
    ],
  ];
  return toCsvWithBom(headers, rows);
}

function ingestErpBrowserSync(db, payload, headers = {}) {
  const secret = getSetting(db, 'erp_webhook_secret');
  if (secret) {
    const provided = headers['x-erp-secret'] || headers['x-webhook-secret'] || '';
    if (provided && provided !== secret) {
      throw Object.assign(new Error('ERP Secret không khớp cấu hình trên OpsPulse AI'), { statusCode: 401 });
    }
  }

  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  if (!rows.length) {
    throw Object.assign(new Error('Không đọc được dòng dữ liệu nào trên trang ERP'), { statusCode: 400 });
  }

  const pageTitle = String(payload.page_title || 'Alliance ERP').trim();
  const sourceUrl = String(payload.source_url || 'alliancevn.company').trim();
  const projectName = String(payload.project_name || '').trim();

  const res = ingestErpRecords(db, rows, `browser:${sourceUrl.slice(0, 80)}`, 'chrome_extension', {
    pageTitle,
    projectName,
  });

  return {
    ...res,
    page_title: pageTitle,
    source_url: sourceUrl,
  };
}

module.exports = {
  importErpFile,
  ingestErpWebhook,
  ingestErpBrowserSync,
  syncErpApi,
  getErpCsvTemplate,
  ingestErpRecords,
};
