'use strict';

const crypto = require('node:crypto');
const { getSetting, dateOffset } = require('../db');
const {
  ISSUE_CATEGORIES,
  classifyIssueCategories,
  generatePlansForAlert,
} = require('./ai-engine');
const { generateReport } = require('./report-service');

function normalizeAscii(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

function inferProject(text, fallback = 'Chung') {
  const s = String(text || '');
  if (/westin|26\.074/i.test(s)) return 'WESTIN-MUR (26.074)';
  if (/ballroom|vina/i.test(s)) return 'Sonasea Nha Trang (Ballroom)';
  if (/sonasea|sns\s*nt|26041|26036|26\.036/i.test(s)) return 'Sonasea Nha Trang (26036/26041)';
  if (/sailing|da23328|villa|song cát/i.test(s)) return 'Sailing HL (DA23328)';
  if (/(?:^|[^a-z0-9])odc(?:$|[^a-z0-9_])|odc_|đồng khởi|dong khoi|brg|\bbmd\b/i.test(s)) return 'ODC Đồng Khởi (BRG)';
  if (/sunny/i.test(s)) return 'Dự án SUNNY';
  if (/ptc\b/i.test(s)) return 'Nội bộ PTC / Ban QLDA';
  return fallback;
}

function findBestAlertByQuery(db, queryText, explicitId) {
  if (explicitId) {
    const byId = db.prepare('SELECT * FROM alerts WHERE id = ?').get(Number(explicitId));
    if (byId) return byId;
  }
  const all = db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT 60').all();
  if (!all.length) return null;

  // Check explicit "#41" or "ID 41" or "mục 41"
  const idMatch = String(queryText || '').match(/(?:#|id\s*|mục\s*|số\s*)(\d{1,5})\b/i);
  if (idMatch) {
    const exact = all.find((a) => a.id === Number(idMatch[1]));
    if (exact) return exact;
  }

  const qNorm = normalizeAscii(queryText);
  const qTokens = qNorm
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !['cap', 'nhat', 'sua', 'muc', 'cho', 'nay', 'thanh', 'sang', 'da', 'xu', 'ly', 'du', 'an', 'tien', 'do', 'ngay', 'cham', 'tre', 'them', 'moi', 'phu', 'trach', 'vuong', 'mac', 'chuyen', 'giao', 'dong', 'xong', 'hoan', 'tat'].includes(w));

  let best = null;
  let bestScore = 0;
  for (const a of all) {
    const hay = normalizeAscii(`${a.title} ${a.project_name} ${a.category} ${a.owner} ${a.root_cause}`);
    let score = 0;
    for (const tok of qTokens) {
      if (hay.includes(tok)) score += tok.length >= 4 ? 3 : 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = a;
    }
  }
  return bestScore >= 2 ? best : null;
}

/**
 * Execute validated structured actions against SQLite and return human-readable receipts.
 */
async function executeChatActions(db, actions = []) {
  const executed = [];

  for (const act of actions) {
    if (!act || !act.type) continue;

    try {
      if (act.type === 'create_alert') {
        const title = String(act.title || '').trim();
        if (!title) continue;
        const project = String(act.project_name || inferProject(`${title} ${act.root_cause || ''}`)).trim();
        const cats = Array.isArray(act.categories) && act.categories.length
          ? act.categories.filter((c) => ISSUE_CATEGORIES.includes(c))
          : classifyIssueCategories(`${title} ${act.root_cause || ''}`);
        const primaryCat = ISSUE_CATEGORIES.includes(act.category) ? act.category : cats[0] || 'Tiến độ';
        if (!cats.includes(primaryCat)) cats.unshift(primaryCat);
        const sev = ['critical', 'high', 'medium', 'low'].includes(act.severity) ? act.severity : 'high';
        const delayDays = Math.max(0, Number(act.delay_days || 0));
        const fp = 'chat_' + crypto.createHash('sha1').update(`${project}|${title}|${Date.now()}`).digest('hex').slice(0, 14);
        const nowIso = new Date().toISOString().slice(0, 19);

        const info = db
          .prepare(`
            INSERT INTO alerts
              (fingerprint, title, project_name, category, categories_json, severity, delay_days, deadline, owner, source_channels, source_refs, channel_evidence_json, root_cause, impact, status, ai_engine, detected_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'chat_ai', ?)
          `)
          .run(
            fp,
            title,
            project,
            primaryCat,
            JSON.stringify(cats),
            sev,
            delayDays,
            act.deadline || (delayDays ? dateOffset(-delayDays) : ''),
            act.owner || '',
            JSON.stringify(['zalo']),
            JSON.stringify(['chat_manual']),
            JSON.stringify({
              zalo: [{ sender: 'Cập nhật qua Chat AI', date: nowIso, excerpt: act.root_cause || title }],
            }),
            act.root_cause || title,
            act.impact || `Ghi nhận trực tiếp qua Chat AI cho dự án ${project}.`,
            nowIso
          );

        executed.push({
          type: 'create_alert',
          ok: true,
          alert_id: Number(info.lastInsertRowid),
          summary: `Đã thêm vướng mắc #${info.lastInsertRowid}: "${title}" (${project} · ${primaryCat}${delayDays ? ` · trễ ${delayDays} ngày` : ''})`,
        });
      } else if (act.type === 'update_alert') {
        const target = findBestAlertByQuery(db, act.search_query || act.title || '', act.alert_id);
        if (!target) {
          executed.push({
            type: 'update_alert',
            ok: false,
            summary: `Không tìm thấy vướng mắc khớp "${act.search_query || act.alert_id || ''}" để cập nhật.`,
          });
          continue;
        }

        const nextStatus = ['open', 'in_progress', 'resolved', 'dismissed'].includes(act.status)
          ? act.status
          : target.status;
        const nextSev = ['critical', 'high', 'medium', 'low'].includes(act.severity)
          ? act.severity
          : target.severity;
        const nextDelay =
          act.delay_days !== undefined && act.delay_days !== null && Number.isFinite(Number(act.delay_days))
            ? Math.max(0, Number(act.delay_days))
            : target.delay_days;
        const nextOwner = act.owner ? String(act.owner).trim() : target.owner;
        const nextCategory = ISSUE_CATEGORIES.includes(act.category) ? act.category : target.category;
        const nextRootCause = act.note
          ? `${target.root_cause ? target.root_cause + ' | ' : ''}[Cập nhật ${dateOffset(0)}]: ${String(act.note).trim()}`
          : target.root_cause;
        const resolvedAt = nextStatus === 'resolved' ? new Date().toISOString().slice(0, 19) : target.resolved_at;

        db.prepare(`
          UPDATE alerts
          SET status = ?, severity = ?, delay_days = ?, owner = ?, category = ?, root_cause = ?, resolved_at = ?
          WHERE id = ?
        `).run(nextStatus, nextSev, nextDelay, nextOwner, nextCategory, nextRootCause, resolvedAt, target.id);

        const changes = [];
        if (nextStatus !== target.status) changes.push(`trạng thái → ${nextStatus}`);
        if (nextDelay !== target.delay_days) changes.push(`trễ → ${nextDelay} ngày`);
        if (nextSev !== target.severity) changes.push(`mức độ → ${nextSev}`);
        if (nextOwner !== target.owner) changes.push(`phụ trách → ${nextOwner}`);
        if (act.note) changes.push(`ghi chú mới`);

        executed.push({
          type: 'update_alert',
          ok: true,
          alert_id: target.id,
          summary: `Đã cập nhật vướng mắc #${target.id} ("${target.title.slice(0, 60)}"): ${changes.join(', ') || 'đã lưu thay đổi'}`,
        });
      } else if (act.type === 'upsert_erp_item') {
        const code =
          String(act.code || '').trim().toUpperCase() ||
          `ERP-${crypto.createHash('sha1').update(`${act.title}|${Date.now()}`).digest('hex').slice(0, 6).toUpperCase()}`;
        const existing = db.prepare('SELECT * FROM erp_items WHERE code = ?').get(code);

        const title = String(act.title || existing?.title || `Hạng mục ${code}`).trim();
        const project = String(act.project_name || existing?.project_name || inferProject(`${title} ${act.notes || ''}`)).trim();
        const owner = String(act.owner ?? existing?.owner ?? '').trim();
        const plannedEnd = String(act.planned_end_date ?? existing?.planned_end_date ?? '').trim();
        const progressPct =
          act.progress_pct !== undefined && Number.isFinite(Number(act.progress_pct))
            ? Math.min(100, Math.max(0, Number(act.progress_pct)))
            : existing?.progress_pct ?? 0;
        const delayDays =
          act.delay_days !== undefined && Number.isFinite(Number(act.delay_days))
            ? Math.max(0, Number(act.delay_days))
            : existing?.delay_days ?? 0;
        const status = ['on_track', 'at_risk', 'delayed', 'completed'].includes(act.status)
          ? act.status
          : progressPct >= 100
            ? 'completed'
            : delayDays > 0
              ? 'delayed'
              : existing?.status || 'on_track';
        const notes = String(act.notes ?? existing?.notes ?? '').trim();

        db.prepare(`
          INSERT INTO erp_items
            (code, title, project_name, department, owner, planned_end_date, actual_end_date, progress_pct, status, delay_days, budget_impact, notes, source, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'chat_ai', datetime('now'))
          ON CONFLICT(code) DO UPDATE SET
            title = excluded.title,
            project_name = excluded.project_name,
            owner = excluded.owner,
            planned_end_date = excluded.planned_end_date,
            progress_pct = excluded.progress_pct,
            status = excluded.status,
            delay_days = excluded.delay_days,
            notes = excluded.notes,
            updated_at = datetime('now')
        `).run(
          code,
          title,
          project,
          act.department || existing?.department || '',
          owner,
          plannedEnd,
          status === 'completed' ? dateOffset(0) : '',
          progressPct,
          status,
          delayDays,
          act.budget_impact || existing?.budget_impact || '',
          notes
        );

        executed.push({
          type: 'upsert_erp_item',
          ok: true,
          code,
          summary: `Đã cập nhật ERP ${code} ("${title}"): tiến độ ${progressPct}%, trạng thái ${status}${delayDays ? `, trễ ${delayDays} ngày` : ''}`,
        });
      } else if (act.type === 'generate_plans') {
        const target = findBestAlertByQuery(db, act.search_query || '', act.alert_id);
        if (target) {
          const gen = await generatePlansForAlert(db, target.id);
          executed.push({
            type: 'generate_plans',
            ok: true,
            alert_id: target.id,
            summary: `Đã chạy AI tạo ${gen.plans.length} phương án xử lý cho vướng mắc #${target.id} ("${target.title.slice(0, 55)}")`,
          });
        }
      } else if (act.type === 'generate_report') {
        const rType = act.report_type === 'weekly' ? 'weekly' : 'daily';
        const rep = await generateReport(db, { reportType: rType });
        executed.push({
          type: 'generate_report',
          ok: true,
          report_id: rep.id,
          summary: `Đã tạo mới ${rType === 'weekly' ? 'Báo cáo Tuần' : 'Báo cáo Ngày'} (${rep.period_start}${rep.period_end !== rep.period_start ? ' → ' + rep.period_end : ''})`,
        });
      }
    } catch (err) {
      executed.push({ type: act.type, ok: false, summary: `Lỗi thực thi ${act.type}: ${err.message}` });
    }
  }

  return executed;
}

async function callGeminiChat(db, userMessage, contextSnapshot, history) {
  const apiKey = getSetting(db, 'gemini_api_key');
  const model = getSetting(db, 'gemini_model', 'gemini-3.5-flash') || 'gemini-3.5-flash';
  if (!apiKey) return null;

  const systemPrompt = `Bạn là Trợ lý Điều hành Dự án AI của OpsPulse AI (chuyên ngành xây dựng & hoàn thiện nội thất).
Bạn có quyền ĐỌC dữ liệu thực tế hiện có (vướng mắc 6 nhóm: Tiến độ, Chi phí, Chất lượng, Nhà thầu phụ, Nhà máy, Nhà cung cấp; tin Gmail/Zalo; hạng mục ERP) VÀ THỰC THI CẬP NHẬT SỐ LIỆU trực tiếp vào cơ sở dữ liệu khi người dùng yêu cầu!

QUY TẮC:
- Nếu người dùng chỉ hỏi thăm / tổng hợp số liệu -> để "actions": [] và trả lời súc tích, có số liệu chính xác từ context.
- Nếu người dùng yêu cầu THÊM, SỬA, CẬP NHẬT tiến độ, số ngày chậm, người phụ trách, ghi chú thực tế, ĐÁNH DẤU ĐÃ XỬ LÝ, CẬP NHẬT ERP, ĐỀ XUẤT PHƯƠNG ÁN, hoặc TẠO BÁO CÁO -> điền đúng hành động vào mảng "actions".
- KHÔNG tự động đề xuất phương án nếu người dùng không yêu cầu.

Các loại action hợp lệ:
1. { "type": "create_alert", "title": "string", "project_name": "string", "category": "Tiến độ"|"Chi phí"|"Chất lượng"|"Nhà thầu phụ"|"Nhà máy"|"Nhà cung cấp", "severity": "critical"|"high"|"medium"|"low", "delay_days": number, "owner": "string", "root_cause": "string", "impact": "string" }
2. { "type": "update_alert", "alert_id": number_optional, "search_query": "từ khóa khớp mục cần sửa", "status": "open"|"in_progress"|"resolved"|"dismissed", "severity": "...", "delay_days": number, "owner": "string", "category": "...", "note": "ghi chú cập nhật mới" }
3. { "type": "upsert_erp_item", "code": "mã ERP", "title": "string", "project_name": "string", "owner": "string", "planned_end_date": "YYYY-MM-DD", "progress_pct": number, "delay_days": number, "status": "on_track"|"at_risk"|"delayed"|"completed", "notes": "string" }
4. { "type": "generate_plans", "alert_id": number_optional, "search_query": "string" }
5. { "type": "generate_report", "report_type": "daily"|"weekly" }

Trả về DUY NHẤT JSON:
{
  "reply": "Câu trả lời ngắn gọn, rõ ràng bằng tiếng Việt cho người dùng",
  "actions": []
}`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: JSON.stringify({
                today: dateOffset(0),
                current_data: contextSnapshot,
                recent_chat: history.slice(-6),
                user_message: userMessage,
              }),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Gemini lỗi (${res.status}): ${t.slice(0, 180)}`);
  }
  const data = await res.json();
  const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!raw) throw new Error('Gemini không trả về dữ liệu');
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  return JSON.parse(cleaned);
}

/**
 * Deterministic Vietnamese natural-language fallback parser so users can update live numbers
 * (add issues, update status/delay/owner/notes, update ERP progress, query summaries) even without a Gemini API Key!
 */
function parseHeuristicChat(db, userMessage, snapshot) {
  const msg = String(userMessage || '').trim();
  const lower = msg.toLowerCase();

  // 1. Generate report command
  if (/(tạo|xuất|lập)\s+báo cáo\s+(tuần|ngày)/i.test(msg)) {
    const isWeekly = /tuần/i.test(msg);
    return {
      reply: `Tôi đang tổng hợp ${isWeekly ? 'Báo cáo Tuần' : 'Báo cáo Ngày'} mới nhất từ toàn bộ số liệu hiện tại của bạn.`,
      actions: [{ type: 'generate_report', report_type: isWeekly ? 'weekly' : 'daily' }],
    };
  }

  // 2. Generate AI action plan on demand
  if (/(đề xuất phương án|chạy ai phương án|gợi ý cách xử lý|phương án xử lý cho)/i.test(msg)) {
    const matched = findBestAlertByQuery(db, msg);
    if (matched) {
      return {
        reply: `Đã chạy AI sinh phương án xử lý cho vướng mắc #${matched.id} ("${matched.title}"). Bạn có thể xem chi tiết trong mục Cảnh báo & Vướng mắc.`,
        actions: [{ type: 'generate_plans', alert_id: matched.id }],
      };
    }
  }

  // 3. Upsert ERP item
  if (/(cập nhật|thêm|sửa)\s+(?:hạng mục\s+)?erp\b/i.test(msg) || /\bpo\d{2}[-_]\d+/i.test(msg)) {
    const codeMatch = msg.match(/\b((?:ERP|PO|ODC|WESTIN|SNS|DA)[A-Z0-9._-]{2,14})\b/i);
    const pctMatch = msg.match(/(?:tiến độ|đạt|hoàn thành)?\s*(\d{1,3})\s*%/i);
    const delayMatch = msg.match(/(?:chậm|trễ)\s*(\d{1,2})\s*ngày/i);
    const dateMatch = msg.match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/);
    let plannedDate = '';
    if (dateMatch) {
      const yr = dateMatch[3].length === 2 ? `20${dateMatch[3]}` : dateMatch[3];
      plannedDate = `${yr}-${dateMatch[2].padStart(2, '0')}-${dateMatch[1].padStart(2, '0')}`;
    }
    const titlePart = msg
      .replace(/^(cập nhật|thêm|sửa)\s+(?:hạng mục\s+)?erp\s*(?:dự án\s*[^:,-]+)?\s*[:,-]?\s*/i, '')
      .trim();
    const status = /hoàn thành|xong|100%/i.test(msg)
      ? 'completed'
      : /đúng tiến độ|ổn định/i.test(msg)
        ? 'on_track'
        : /nguy cơ/i.test(msg)
          ? 'at_risk'
          : delayMatch
            ? 'delayed'
            : undefined;

    return {
      reply: `Đã ghi nhận cập nhật số liệu ERP vào hệ thống.`,
      actions: [
        {
          type: 'upsert_erp_item',
          code: codeMatch ? codeMatch[1] : undefined,
          title: titlePart.slice(0, 140),
          project_name: inferProject(msg),
          progress_pct: pctMatch ? Number(pctMatch[1]) : undefined,
          delay_days: delayMatch ? Number(delayMatch[1]) : undefined,
          planned_end_date: plannedDate || undefined,
          status,
          notes: msg,
        },
      ],
    };
  }

  // 4. Create new project issue / alert
  if (/^(thêm|tạo|ghi nhận|bổ sung)\s+(vướng mắc|cảnh báo|vấn đề|sự cố|chậm trễ)/i.test(msg)) {
    const delayMatch = msg.match(/(?:chậm|trễ|quá hạn)\s*(\d{1,2})\s*ngày/i);
    const ownerMatch = msg.match(/(?:phụ trách|giao cho|người xử lý)\s*[:\-]?\s*([^,.;\n]{2,40})/i);
    const sev = /nghiêm trọng|khẩn cấp|critical/i.test(msg)
      ? 'critical'
      : /cao|gấp|high/i.test(msg)
        ? 'high'
        : /thấp|low/i.test(msg)
          ? 'low'
          : 'medium';
    const cleanBody = msg
      .replace(/^(thêm|tạo|ghi nhận|bổ sung)\s+(vướng mắc|cảnh báo|vấn đề|sự cố|chậm trễ)\s*(?:mới)?\s*(?:dự án\s*[^:,-]+)?\s*[:,-]?\s*/i, '')
      .trim();
    const cats = classifyIssueCategories(msg);

    return {
      reply: `Tôi đã ghi nhận vướng mắc mới vào danh sách dự án (phương án AI vẫn được ẩn cho tới khi bạn bấm yêu cầu).`,
      actions: [
        {
          type: 'create_alert',
          title: cleanBody.slice(0, 140) || msg.slice(0, 140),
          project_name: inferProject(msg),
          category: cats[0],
          categories: cats,
          severity: sev,
          delay_days: delayMatch ? Number(delayMatch[1]) : 0,
          owner: ownerMatch ? ownerMatch[1].trim() : '',
          root_cause: cleanBody || msg,
        },
      ],
    };
  }

  // 5. Update existing alert (mark resolved / in_progress / delay days / owner / note)
  if (/^(cập nhật|sửa|đánh dấu|chuyển|đóng|giao|xác nhận|hoàn thành|xong)/i.test(msg) || /(đã xử lý|đã xong|đang xử lý|giảm trễ|còn trễ|chậm còn|đổi phụ trách)/i.test(msg)) {
    const matched = findBestAlertByQuery(db, msg);
    if (matched) {
      const delayMatch = msg.match(/(?:còn|giảm trễ còn|chậm|trễ)\s*(?:còn\s*)?(\d{1,2})\s*ngày/i);
      const ownerMatch = msg.match(/(?:giao cho|phụ trách|đổi phụ trách)\s*[:\-]?\s*([^,.;\n]{2,36})/i);
      let status;
      if (/(đã xử lý|đã xong|hoàn thành|đóng mục|resolved|xong rồi)/i.test(msg)) status = 'resolved';
      else if (/(đang xử lý|nhận xử lý|in_progress)/i.test(msg)) status = 'in_progress';
      else if (/(mở lại|chưa xong)/i.test(msg)) status = 'open';

      let severity;
      if (/nghiêm trọng|critical/i.test(msg)) severity = 'critical';
      else if (/mức cao|ưu tiên cao/i.test(msg)) severity = 'high';
      else if (/trung bình/i.test(msg)) severity = 'medium';

      return {
        reply: `Đã cập nhật trực tiếp số liệu cho vướng mắc #${matched.id} ("${matched.title.slice(0, 70)}").`,
        actions: [
          {
            type: 'update_alert',
            alert_id: matched.id,
            status,
            severity,
            delay_days: delayMatch ? Number(delayMatch[1]) : undefined,
            owner: ownerMatch ? ownerMatch[1].trim() : undefined,
            note: msg,
          },
        ],
      };
    }
    return {
      reply:
        'Tôi chưa xác định chính xác bạn muốn cập nhật mục vướng mắc nào. Bạn có thể ghi rõ **mã số #ID** (ví dụ: *"Cập nhật #41 giảm trễ còn 10 ngày"*) hoặc tên dự án/từ khóa (ví dụ: *"Đánh dấu mục BMD ODC là đã xử lý"*).',
      actions: [],
    };
  }

  // 6. Query / Summary question
  const openAlerts = snapshot.alerts.filter((a) => a.status === 'open' || a.status === 'in_progress');
  const projFilter = inferProject(msg, '');
  const catFilter = ISSUE_CATEGORIES.find((c) => lower.includes(c.toLowerCase()));

  let filtered = openAlerts;
  if (projFilter) {
    filtered = filtered.filter((a) => normalizeAscii(a.project_name).includes(normalizeAscii(projFilter.split(' ')[0])));
  }
  if (catFilter) {
    filtered = filtered.filter((a) => a.category === catFilter || (a.categories || []).includes(catFilter));
  }

  if (!filtered.length) {
    return {
      reply: `Hiện không có vướng mắc nào đang mở${projFilter ? ` cho dự án ${projFilter}` : ''}${catFilter ? ` thuộc nhóm ${catFilter}` : ''}. Tổng toàn hệ thống có ${openAlerts.length} vướng mắc mở từ ${snapshot.stats.total_messages} tín hiệu (Gmail: ${snapshot.stats.by_channel.gmail}, Zalo: ${snapshot.stats.by_channel.zalo}, ERP: ${snapshot.stats.by_channel.erp}).`,
      actions: [],
    };
  }

  const lines = [
    `Hiện có **${filtered.length} vướng mắc đang mở**${projFilter ? ` tại **${projFilter}**` : ''}${catFilter ? ` thuộc nhóm **${catFilter}**` : ''} (tổng nguồn: ${snapshot.stats.by_channel.gmail} Gmail · ${snapshot.stats.by_channel.zalo} Zalo · ${snapshot.stats.by_channel.erp} ERP):`,
    '',
    ...filtered.slice(0, 8).map(
      (a) =>
        `• **#${a.id}** [${a.project_name} · ${a.category}${a.delay_days ? ` · trễ ${a.delay_days} ngày` : ''}]: ${a.title.slice(0, 95)}`
    ),
    '',
    '💡 *Bạn có thể nhắn lệnh trực tiếp tại đây để cập nhật số liệu, ví dụ: "Cập nhật #41 giảm trễ còn 10 ngày, đã giao 5/14 hạng mục" hoặc "Đánh dấu #43 đã xử lý".*',
  ];
  return { reply: lines.join('\n'), actions: [] };
}

function buildContextSnapshot(db) {
  const alerts = db
    .prepare(`
      SELECT id, title, project_name, category, categories_json, severity, delay_days, owner, status, source_channels, substr(root_cause, 1, 200) as root_cause
      FROM alerts
      ORDER BY CASE status WHEN 'open' THEN 1 WHEN 'in_progress' THEN 2 ELSE 3 END,
               CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
               delay_days DESC
      LIMIT 35
    `)
    .all()
    .map((a) => ({
      ...a,
      categories: JSON.parse(a.categories_json || '[]'),
      source_channels: JSON.parse(a.source_channels || '[]'),
    }));

  const erpItems = db
    .prepare('SELECT code, title, project_name, owner, planned_end_date, progress_pct, status, delay_days FROM erp_items ORDER BY delay_days DESC LIMIT 25')
    .all();

  const chRows = db.prepare('SELECT channel, COUNT(*) as c FROM messages GROUP BY channel').all();
  const byChannel = { zalo: 0, gmail: 0, erp: 0 };
  for (const r of chRows) byChannel[r.channel] = r.c;

  return {
    stats: {
      total_messages: byChannel.zalo + byChannel.gmail + byChannel.erp,
      by_channel: byChannel,
      open_alerts: alerts.filter((a) => a.status === 'open' || a.status === 'in_progress').length,
      erp_count: erpItems.length,
    },
    alerts,
    erp_items: erpItems,
  };
}

async function handleChatMessage(db, userText) {
  const text = String(userText || '').trim();
  if (!text) {
    throw Object.assign(new Error('Vui lòng nhập nội dung chat'), { statusCode: 400 });
  }

  // Save user message
  db.prepare("INSERT INTO chat_messages (role, content) VALUES ('user', ?)").run(text);

  const snapshot = buildContextSnapshot(db);
  const history = db
    .prepare('SELECT role, content FROM chat_messages ORDER BY id DESC LIMIT 10')
    .all()
    .reverse();

  let engine = 'heuristic';
  let aiResult = null;
  if (getSetting(db, 'gemini_api_key')) {
    try {
      aiResult = await callGeminiChat(db, text, snapshot, history);
      if (aiResult && aiResult.reply) engine = 'gemini';
    } catch {
      engine = 'heuristic';
    }
  }

  if (!aiResult) {
    aiResult = parseHeuristicChat(db, text, snapshot);
  }

  const executedActions = await executeChatActions(db, aiResult.actions || []);
  const replyText = String(aiResult.reply || 'Đã xử lý yêu cầu của bạn.');

  const info = db
    .prepare("INSERT INTO chat_messages (role, content, actions_json, engine) VALUES ('assistant', ?, ?, ?)")
    .run(replyText, JSON.stringify(executedActions), engine);

  const savedReply = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(info.lastInsertRowid));
  return {
    message: {
      ...savedReply,
      actions: executedActions,
    },
    mutated: executedActions.some((a) => a.ok),
  };
}

function getChatHistory(db, limit = 50) {
  return db
    .prepare('SELECT * FROM chat_messages ORDER BY id ASC LIMIT ?')
    .all(limit)
    .map((m) => ({
      ...m,
      actions: JSON.parse(m.actions_json || '[]'),
    }));
}

function clearChatHistory(db) {
  db.prepare('DELETE FROM chat_messages').run();
}

module.exports = {
  handleChatMessage,
  getChatHistory,
  clearChatHistory,
};
