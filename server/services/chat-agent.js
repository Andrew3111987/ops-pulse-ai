'use strict';

const crypto = require('node:crypto');
const { getSetting, dateOffset } = require('../db');
const {
  ISSUE_CATEGORIES,
  GEMINI_FALLBACK_MODELS,
  classifyIssueCategories,
  generatePlansForAlert,
  reconcileAllChannels,
} = require('./ai-engine');
const { PTC_PROCEDURES, getAllPtcProceduresList } = require('../knowledge/ptc-procedures');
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

function extractAllIds(text) {
  const matches = Array.from(String(text || '').matchAll(/(?:#|id\s*|mục\s*|số\s*)(\d{1,5})\b/gi));
  return Array.from(new Set(matches.map((m) => Number(m[1]))));
}

function findBestAlertByQuery(db, queryText, explicitId) {
  if (explicitId) {
    const byId = db.prepare('SELECT * FROM alerts WHERE id = ?').get(Number(explicitId));
    if (byId) return byId;
  }
  const all = db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT 80').all();
  if (!all.length) return null;

  const ids = extractAllIds(queryText);
  if (ids.length) {
    const exact = all.find((a) => a.id === ids[0]);
    if (exact) return exact;
  }

  const qNorm = normalizeAscii(queryText);
  const stopWords = new Set([
    'cap', 'nhat', 'sua', 'doi', 'muc', 'cho', 'nay', 'thanh', 'sang', 'da', 'xu', 'ly', 'du', 'an',
    'tien', 'do', 'ngay', 'cham', 'tre', 'them', 'moi', 'phu', 'trach', 'vuong', 'mac', 'chuyen',
    'giao', 'dong', 'xong', 'hoan', 'tat', 'xoa', 'gop', 'tieu', 'de', 'noi', 'dung', 'nhom', 'muc',
    'cua', 'ten', 'tat', 'ca', 'cac', 'vao', 'hay', 'giup', 'toi',
  ]);
  const qTokens = qNorm
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !stopWords.has(w));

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
 * Execute validated structured app-editing actions against SQLite
 * and return transparent receipts with navigation targets.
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
        const cats =
          Array.isArray(act.categories) && act.categories.length
            ? act.categories.filter((c) => ISSUE_CATEGORIES.includes(c))
            : classifyIssueCategories(`${title} ${act.root_cause || ''}`);
        const primaryCat = ISSUE_CATEGORIES.includes(act.category) ? act.category : cats[0] || 'Tiến độ';
        if (!cats.includes(primaryCat)) cats.unshift(primaryCat);
        const sev = ['critical', 'high', 'medium', 'low'].includes(act.severity) ? act.severity : 'high';
        const delayDays = Math.max(0, Number(act.delay_days || 0));
        const fp =
          'chat_' +
          crypto.createHash('sha1').update(`${project}|${title}|${Date.now()}`).digest('hex').slice(0, 14);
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
          route: '#alerts',
          alert_id: Number(info.lastInsertRowid),
          summary: `Đã thêm vướng mắc #${info.lastInsertRowid}: "${title}" (${project} · ${primaryCat}${delayDays ? ` · trễ ${delayDays} ngày` : ''})`,
        });
      } else if (act.type === 'update_alert') {
        const target = findBestAlertByQuery(db, act.search_query || act.title_match || '', act.alert_id);
        if (!target) {
          executed.push({
            type: 'update_alert',
            ok: false,
            summary: `Không tìm thấy vướng mắc khớp "${act.search_query || act.alert_id || ''}" để điều chỉnh.`,
          });
          continue;
        }

        const nextTitle = act.title ? String(act.title).trim() : target.title;
        const nextProject = act.project_name ? String(act.project_name).trim() : target.project_name;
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
        const nextDeadline = act.deadline !== undefined ? String(act.deadline).trim() : target.deadline;
        const nextOwner = act.owner !== undefined && act.owner !== null && String(act.owner).trim() !== ''
          ? String(act.owner).trim()
          : target.owner;
        const nextCategory = ISSUE_CATEGORIES.includes(act.category) ? act.category : target.category;

        let nextCats = [];
        try { nextCats = JSON.parse(target.categories_json || '[]'); } catch {}
        if (Array.isArray(act.categories) && act.categories.length) {
          nextCats = act.categories.filter((c) => ISSUE_CATEGORIES.includes(c));
        }
        if (ISSUE_CATEGORIES.includes(nextCategory) && !nextCats.includes(nextCategory)) {
          nextCats.unshift(nextCategory);
        }

        let nextRootCause = target.root_cause;
        if (act.root_cause) {
          nextRootCause = String(act.root_cause).trim();
        } else if (act.note) {
          nextRootCause = `${target.root_cause ? target.root_cause + ' | ' : ''}[Cập nhật ${dateOffset(0)}]: ${String(act.note).trim()}`;
        }
        const nextImpact = act.impact ? String(act.impact).trim() : target.impact;
        const resolvedAt = nextStatus === 'resolved' ? new Date().toISOString().slice(0, 19) : target.resolved_at;

        db.prepare(`
          UPDATE alerts
          SET title = ?, project_name = ?, status = ?, severity = ?, delay_days = ?, deadline = ?,
              owner = ?, category = ?, categories_json = ?, root_cause = ?, impact = ?, resolved_at = ?
          WHERE id = ?
        `).run(
          nextTitle,
          nextProject,
          nextStatus,
          nextSev,
          nextDelay,
          nextDeadline,
          nextOwner,
          nextCategory,
          JSON.stringify(nextCats),
          nextRootCause,
          nextImpact,
          resolvedAt,
          target.id
        );

        const changes = [];
        if (nextTitle !== target.title) changes.push(`tiêu đề → "${nextTitle.slice(0, 50)}"`);
        if (nextProject !== target.project_name) changes.push(`dự án → ${nextProject}`);
        if (nextCategory !== target.category) changes.push(`nhóm → ${nextCategory}`);
        if (nextStatus !== target.status) changes.push(`trạng thái → ${nextStatus}`);
        if (nextDelay !== target.delay_days) changes.push(`trễ → ${nextDelay} ngày`);
        if (nextSev !== target.severity) changes.push(`mức độ → ${nextSev}`);
        if (nextOwner !== target.owner) changes.push(`phụ trách → ${nextOwner}`);
        if (act.root_cause) changes.push('cập nhật nội dung vướng mắc');
        else if (act.note) changes.push('bổ sung ghi chú mới');
        if (act.impact) changes.push('cập nhật tác động');

        executed.push({
          type: 'update_alert',
          ok: true,
          route: '#alerts',
          alert_id: target.id,
          summary: `Đã điều chỉnh vướng mắc #${target.id}: ${changes.join(', ') || 'đã lưu thay đổi'}`,
        });
      } else if (act.type === 'delete_older_than_days') {
        const days = Math.max(0, Number(act.days || 0));
        if (!Number.isFinite(days)) continue;
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - days);
        const pad = (n) => String(n).padStart(2, '0');
        const cutoffIso = `${cutoffDate.getFullYear()}-${pad(cutoffDate.getMonth() + 1)}-${pad(cutoffDate.getDate())}T${pad(cutoffDate.getHours())}:${pad(cutoffDate.getMinutes())}:00`;
        const targetScope = act.scope || 'all'; // 'all' | 'alerts' | 'messages' | 'reports'

        let delAlerts = 0;
        let delMsgs = 0;
        let delReports = 0;
        if (targetScope === 'all' || targetScope === 'alerts') {
          delAlerts = db.prepare('DELETE FROM alerts WHERE detected_at < ?').run(cutoffIso).changes;
        }
        if (targetScope === 'all' || targetScope === 'messages') {
          delMsgs = db.prepare('DELETE FROM messages WHERE occurred_at < ?').run(cutoffIso).changes;
        }
        if (targetScope === 'all' || targetScope === 'reports') {
          delReports = db.prepare('DELETE FROM reports WHERE period_end < ?').run(cutoffIso.slice(0, 10)).changes;
        }

        executed.push({
          type: 'delete_older_than_days',
          ok: true,
          route: '#alerts',
          summary: `Đã xóa toàn bộ dữ liệu cũ hơn ${days} ngày (trước ${cutoffIso.slice(0, 10)}): ${delAlerts} vướng mắc, ${delMsgs} tin nhắn/email${delReports ? `, ${delReports} báo cáo` : ''}.`,
        });
      } else if (act.type === 'delete_by_filter') {
        let delAlerts = 0;
        let delMsgs = 0;
        if (act.status && ['open', 'in_progress', 'resolved', 'dismissed'].includes(act.status)) {
          delAlerts += db.prepare('DELETE FROM alerts WHERE status = ?').run(act.status).changes;
        } else if (act.channel && ['zalo', 'gmail', 'erp'].includes(act.channel)) {
          delMsgs += db.prepare('DELETE FROM messages WHERE channel = ?').run(act.channel).changes;
          delAlerts += db.prepare('DELETE FROM alerts WHERE source_channels = ?').run(JSON.stringify([act.channel])).changes;
        } else if (act.project_name) {
          delAlerts += db.prepare('DELETE FROM alerts WHERE LOWER(project_name) = LOWER(?)').run(act.project_name).changes;
          if (act.include_messages !== false) {
            delMsgs += db.prepare('DELETE FROM messages WHERE LOWER(project_name) = LOWER(?)').run(act.project_name).changes;
          }
        }
        executed.push({
          type: 'delete_by_filter',
          ok: true,
          route: '#alerts',
          summary: `Đã xóa theo bộ lọc: ${delAlerts} vướng mắc, ${delMsgs} tin nhắn.`,
        });
      } else if (act.type === 'delete_alert') {
        const target = findBestAlertByQuery(db, act.search_query || '', act.alert_id);
        if (!target) {
          executed.push({
            type: 'delete_alert',
            ok: false,
            summary: `Không tìm thấy vướng mắc "${act.alert_id || act.search_query || ''}" để xóa.`,
          });
          continue;
        }
        db.prepare('DELETE FROM alerts WHERE id = ?').run(target.id);
        executed.push({
          type: 'delete_alert',
          ok: true,
          route: '#alerts',
          summary: `Đã xóa vướng mắc #${target.id} ("${target.title.slice(0, 60)}") khỏi danh sách.`,
        });
      } else if (act.type === 'merge_alerts') {
        const keep = findBestAlertByQuery(db, '', act.keep_id);
        const drop = findBestAlertByQuery(db, '', act.merge_id);
        if (!keep || !drop || keep.id === drop.id) {
          executed.push({
            type: 'merge_alerts',
            ok: false,
            summary: 'Cần cung cấp 2 mã #ID vướng mắc hợp lệ khác nhau để gộp (VD: "Gộp #47 và #48").',
          });
          continue;
        }
        const mergeJsonArr = (a, b) => {
          let x = [], y = [];
          try { x = JSON.parse(a || '[]'); } catch {}
          try { y = JSON.parse(b || '[]'); } catch {}
          return JSON.stringify(Array.from(new Set([...x, ...y])));
        };
        let evA = {}, evB = {};
        try { evA = JSON.parse(keep.channel_evidence_json || '{}'); } catch {}
        try { evB = JSON.parse(drop.channel_evidence_json || '{}'); } catch {}
        for (const ch of Object.keys(evB)) {
          evA[ch] = [...(evA[ch] || []), ...(evB[ch] || [])].slice(0, 6);
        }

        const mergedRoot =
          keep.root_cause && drop.root_cause && !keep.root_cause.includes(drop.root_cause.slice(0, 30))
            ? `${keep.root_cause} | ${drop.root_cause}`
            : keep.root_cause || drop.root_cause;

        db.prepare(`
          UPDATE alerts
          SET title = ?,
              project_name = ?,
              categories_json = ?,
              source_channels = ?,
              source_refs = ?,
              channel_evidence_json = ?,
              delay_days = ?,
              root_cause = ?
          WHERE id = ?
        `).run(
          act.new_title ? String(act.new_title).trim() : keep.title,
          act.project_name
            ? String(act.project_name).trim()
            : keep.project_name === 'Chung'
              ? drop.project_name
              : keep.project_name,
          mergeJsonArr(keep.categories_json, drop.categories_json),
          mergeJsonArr(keep.source_channels, drop.source_channels),
          mergeJsonArr(keep.source_refs, drop.source_refs),
          JSON.stringify(evA),
          Math.max(Number(keep.delay_days || 0), Number(drop.delay_days || 0)),
          mergedRoot.slice(0, 600),
          keep.id
        );
        db.prepare('UPDATE action_plans SET alert_id = ? WHERE alert_id = ?').run(keep.id, drop.id);
        db.prepare('DELETE FROM alerts WHERE id = ?').run(drop.id);

        executed.push({
          type: 'merge_alerts',
          ok: true,
          route: '#alerts',
          alert_id: keep.id,
          summary: `Đã gộp #${drop.id} vào #${keep.id} thành 1 đầu mục vướng mắc thống nhất.`,
        });
      } else if (act.type === 'rename_project') {
        const fromName = String(act.from_project || '').trim();
        const toName = String(act.to_project || '').trim();
        if (!fromName || !toName) continue;
        const r1 = db.prepare('UPDATE alerts SET project_name = ? WHERE LOWER(project_name) = LOWER(?)').run(toName, fromName);
        const r2 = db.prepare('UPDATE messages SET project_name = ? WHERE LOWER(project_name) = LOWER(?)').run(toName, fromName);
        const r3 = db.prepare('UPDATE erp_items SET project_name = ? WHERE LOWER(project_name) = LOWER(?)').run(toName, fromName);
        executed.push({
          type: 'rename_project',
          ok: true,
          route: '#alerts',
          summary: `Đã đổi tên dự án "${fromName}" → "${toName}" (${r1.changes} vướng mắc, ${r2.changes} tin nhắn, ${r3.changes} mục ERP).`,
        });
      } else if (act.type === 'upsert_erp_item') {
        const code =
          String(act.code || '').trim().toUpperCase() ||
          `ERP-${crypto.createHash('sha1').update(`${act.title}|${Date.now()}`).digest('hex').slice(0, 6).toUpperCase()}`;
        const existing = db.prepare('SELECT * FROM erp_items WHERE code = ?').get(code);

        const title = String(act.title || existing?.title || `Hạng mục ${code}`).trim();
        const project = String(
          act.project_name || existing?.project_name || inferProject(`${title} ${act.notes || ''}`)
        ).trim();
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
          route: '#feed',
          code,
          summary: `Đã cập nhật ERP ${code} ("${title}"): tiến độ ${progressPct}%, trạng thái ${status}${delayDays ? `, trễ ${delayDays} ngày` : ''}`,
        });
      } else if (act.type === 'delete_erp_item') {
        const code = String(act.code || '').trim().toUpperCase();
        const info = db.prepare('DELETE FROM erp_items WHERE UPPER(code) = ?').run(code);
        executed.push({
          type: 'delete_erp_item',
          ok: info.changes > 0,
          route: '#feed',
          summary: info.changes > 0 ? `Đã xóa hạng mục ERP mã ${code}.` : `Không tìm thấy hạng mục ERP mã ${code}.`,
        });
      } else if (act.type === 'reconcile_channels') {
        const rec = await reconcileAllChannels(db);
        executed.push({
          type: 'reconcile_channels',
          ok: true,
          route: '#alerts',
          summary: `Đã đối chiếu lại toàn bộ Gmail ↔ Zalo ↔ ERP (${rec.analyzed_messages} tín hiệu, ${rec.alerts_created} vướng mắc, gộp ${rec.alerts_merged || 0} tín hiệu trùng).`,
        });
      } else if (act.type === 'generate_plans') {
        const target = findBestAlertByQuery(db, act.search_query || '', act.alert_id);
        if (target) {
          const gen = await generatePlansForAlert(db, target.id);
          executed.push({
            type: 'generate_plans',
            ok: true,
            route: '#alerts',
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
          route: '#reports',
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

  const systemPrompt = `Bạn là Trợ lý Điều hành Dự án AI của OpsPulse AI cho Phòng Thi công (PTC) Công ty Alliance.
Bạn nắm vững 3 chuẩn quản trị: (1) Quy trình PTC Alliance (QT-QLDA-01, TC/QT-01, BCH-PHĐ-P.KSCP/QT/2026, BM-QLDA-01..18, BM-01..06), (2) Quản lý Hợp đồng FIDIC (Sub-Clause 2.5, 4.4, 7.2–7.6, 8.3–8.7, 10.1, 12.3, 13.1–13.3, 14.3–14.8, 15.1–15.3, 20.1–20.2), và (3) Tiêu chuẩn Quản lý Dự án PMP / PMI PMBOK® (CPM Crashing/Fast-Tracking, EVM SPI/CPI, Make-or-Buy, Integrated Change Control, 5 Whys/Pareto, Risk Register), đồng thời có TOÀN QUYỀN ĐỌC / ĐIỀU CHỈNH trực tiếp thông tin trên ứng dụng theo yêu cầu tiếng Việt!

QUY TẮC:
- Khi người dùng yêu cầu thêm, sửa tiêu đề, sửa nội dung vướng mắc, đổi dự án, chuyển nhóm (trong 6 nhóm: Tiến độ, Chi phí, Chất lượng, Nhà thầu phụ, Nhà máy, Nhà cung cấp), sửa số ngày trễ, đổi phụ trách, đổi mức độ, đánh dấu đã xử lý, XÓA mục rác, GỘP 2 mục trùng, đổi tên dự án hàng loạt, sửa/xóa ERP, đối chiếu lại Gmail-Zalo, đề xuất phương án hoặc tạo báo cáo -> BẮT BUỘC điền đầy đủ mảng "actions" để hệ thống thực thi ngay trên app!
- Có thể trả về NHIỀU action trong 1 lượt (ví dụ xóa nhiều #ID cùng lúc hoặc sửa nhiều mục cùng lúc).
- KHÔNG tự chạy "generate_plans" trừ khi người dùng chủ động yêu cầu đề xuất phương án.

Danh sách action hợp lệ:
1. { "type": "create_alert", "title": "string", "project_name": "string", "category": "Tiến độ"|"Chi phí"|"Chất lượng"|"Nhà thầu phụ"|"Nhà máy"|"Nhà cung cấp", "severity": "critical"|"high"|"medium"|"low", "delay_days": number, "owner": "string", "root_cause": "string", "impact": "string" }
2. { "type": "update_alert", "alert_id": number, "search_query": "từ khóa nếu không có ID", "title": "tiêu đề mới (nếu sửa)", "project_name": "dự án mới (nếu đổi)", "category": "nhóm mới (nếu đổi)", "categories": ["..."], "status": "open"|"in_progress"|"resolved"|"dismissed", "severity": "critical"|"high"|"medium"|"low", "delay_days": number, "deadline": "YYYY-MM-DD", "owner": "string", "root_cause": "thay thế toàn bộ nội dung vướng mắc (nếu người dùng yêu cầu sửa nội dung)", "note": "bổ sung ghi chú mới", "impact": "tác động mới" }
3. { "type": "delete_alert", "alert_id": number, "search_query": "string" }
4. { "type": "delete_older_than_days", "days": number, "scope": "all"|"alerts"|"messages"|"reports" }
5. { "type": "delete_by_filter", "status": "resolved"|"dismissed"|"open", "channel": "zalo"|"gmail"|"erp", "project_name": "string" }
6. { "type": "merge_alerts", "keep_id": number, "merge_id": number, "new_title": "optional", "project_name": "optional" }
7. { "type": "rename_project", "from_project": "tên cũ", "to_project": "tên mới" }
8. { "type": "upsert_erp_item", "code": "mã ERP", "title": "string", "project_name": "string", "owner": "string", "planned_end_date": "YYYY-MM-DD", "progress_pct": number, "delay_days": number, "status": "on_track"|"at_risk"|"delayed"|"completed", "notes": "string" }
9. { "type": "delete_erp_item", "code": "mã ERP" }
10. { "type": "reconcile_channels" }
11. { "type": "generate_plans", "alert_id": number, "search_query": "string" }
12. { "type": "generate_report", "report_type": "daily"|"weekly" }

Trả về DUY NHẤT JSON:
{
  "reply": "Phản hồi ngắn gọn, rõ ràng bằng tiếng Việt xác nhận đã điều chỉnh gì trên app",
  "actions": []
}`;

  const candidates = Array.from(new Set([model, ...GEMINI_FALLBACK_MODELS]));
  let lastErr = null;
  for (const m of candidates) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`;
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
      lastErr = new Error(`Gemini (${m}) lỗi ${res.status}: ${t.slice(0, 180)}`);
      if (res.status === 404 || res.status === 400 || res.status === 429) continue;
      throw lastErr;
    }
    const data = await res.json();
    const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!raw) throw new Error('Gemini không trả về dữ liệu');
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    parsed._model_used = m;
    return parsed;
  }
  throw lastErr || new Error('Không gọi được Gemini API');
}

/**
 * Rich Vietnamese natural-language app-editing parser (works even without Gemini API Key).
 */
function parseHeuristicChat(db, userMessage, snapshot) {
  const msg = String(userMessage || '').trim();
  const lower = msg.toLowerCase();
  const ids = extractAllIds(msg);

  // 0. Direct PTC / FIDIC / PMP SOP inquiry
  if (/(quy trình|biểu mẫu|quyết toán tạm|thang xử lý|cảnh báo mức|ptc\b|qt-qlda|bm-0|bm-qlda|fidic|pmp\b|pmbok|sub-clause|notice of claim|time-bar|crashing|fast-tracking|evm\b)/i.test(msg) && !/^(thêm|tạo|sửa|đổi|xóa|xoá|gộp|cập nhật)/i.test(msg)) {
    const matchedCat = ISSUE_CATEGORIES.find((c) => lower.includes(c.toLowerCase()));
    const list = matchedCat ? getAllPtcProceduresList().filter((x) => x.category === matchedCat) : getAllPtcProceduresList();
    const askFidic = /fidic|sub-clause|claim|eot|notice to correct|time-bar/i.test(msg);
    const askPmp = /pmp|pmbok|crashing|fast-tracking|evm|make-or-buy|pareto/i.test(msg);
    const lines = [
      `📘 **Chuẩn áp dụng (${askFidic ? 'Hợp đồng FIDIC' : askPmp ? 'Quản lý dự án PMP / PMBOK®' : 'PTC Alliance · FIDIC · PMP'}):**`,
      '',
      ...list.map((p) => {
        const parts = [`• **${p.category}** (${p.sop_code}):`];
        if (!askFidic && !askPmp) parts.push(`  - *PTC Alliance:* ${p.escalation_rules[0]}`);
        if (askFidic || (!askFidic && !askPmp)) parts.push(`  - *FIDIC:* ${(p.fidic_clauses || [])[0] || ''}`);
        if (askPmp || (!askFidic && !askPmp)) parts.push(`  - *PMP / PMBOK®:* ${(p.pmp_standards || [])[0] || ''}`);
        return parts.join('\n');
      }),
    ];
    return { reply: lines.join('\n'), actions: [] };
  }

  // 1. Reconcile Gmail <-> Zalo
  if (/(đối chiếu lại|đồng bộ lại)\s*(gmail|zalo|đa kênh)/i.test(msg)) {
    return {
      reply: 'Tôi đang chạy đối chiếu lại toàn bộ dữ liệu giữa Gmail, Zalo và ERP.',
      actions: [{ type: 'reconcile_channels' }],
    };
  }

  // 2. Generate Daily / Weekly Report
  if (/(tạo|xuất|lập)\s+báo cáo\s+(tuần|ngày)/i.test(msg)) {
    const isWeekly = /tuần/i.test(msg);
    return {
      reply: `Tôi đang tổng hợp ${isWeekly ? 'Báo cáo Tuần' : 'Báo cáo Ngày'} mới nhất từ số liệu trên app.`,
      actions: [{ type: 'generate_report', report_type: isWeekly ? 'weekly' : 'daily' }],
    };
  }

  // 3. Merge two duplicate alerts: "Gộp #47 và #48 [thành ...]"
  if (/^(gộp|nhập chung|hợp nhất)\b/i.test(msg) && ids.length >= 2) {
    const newTitleMatch = msg.match(/(?:thành|tiêu đề)\s*[:\-]?\s*["“]?([^"”\n]{4,160})["”]?$/i);
    const proj = inferProject(msg, '');
    return {
      reply: `Tôi đã gộp vướng mắc #${ids[1]} vào #${ids[0]} thành một đầu mục thống nhất trên app.`,
      actions: [
        {
          type: 'merge_alerts',
          keep_id: ids[0],
          merge_id: ids[1],
          new_title: newTitleMatch ? newTitleMatch[1].trim() : undefined,
          project_name: proj || undefined,
        },
      ],
    };
  }

  // 4. Delete by age ("xóa khỏi app những thông tin đã quá 3 ngày" / "chỉ giữ lại 7 ngày gần nhất")
  const olderDaysMatch = msg.match(/(?:quá|cũ hơn|trước|hơn)\s*(\d{1,3})\s*ngày/i);
  const keepDaysMatch = msg.match(/(?:chỉ\s+)?giữ\s+lại[^.\n]{0,25}?(\d{1,3})\s*ngày/i);
  if ((/(xóa|xoá|bỏ|dọn|lọc bỏ|ẩn)/i.test(msg) && olderDaysMatch) || keepDaysMatch) {
    const days = Number((olderDaysMatch || keepDaysMatch)[1]);
    const scope = /chỉ.*vướng mắc|chỉ.*cảnh báo/i.test(msg)
      ? 'alerts'
      : /chỉ.*tin nhắn|chỉ.*email/i.test(msg)
        ? 'messages'
        : 'all';
    return {
      reply: `Đã xóa toàn bộ thông tin cũ hơn ${days} ngày khỏi ứng dụng.`,
      actions: [{ type: 'delete_older_than_days', days, scope }],
    };
  }

  // 4b. Delete by filter ("xóa các mục đã xử lý", "xóa toàn bộ tin Zalo", "xóa dự án Chung")
  if (/(xóa|xoá|bỏ|dọn)/i.test(msg)) {
    if (/(đã xử lý|đã xong|hoàn thành)/i.test(msg) && ids.length === 0) {
      return {
        reply: 'Đã xóa toàn bộ các mục vướng mắc đã xử lý xong khỏi danh sách.',
        actions: [{ type: 'delete_by_filter', status: 'resolved' }],
      };
    }
    if (/(toàn bộ|tất cả)\s*(?:tin\s*)?(zalo|gmail|erp)/i.test(msg)) {
      const ch = msg.match(/(zalo|gmail|erp)/i)[1].toLowerCase();
      return {
        reply: `Đã xóa toàn bộ dữ liệu từ kênh ${ch.toUpperCase()} trên app.`,
        actions: [{ type: 'delete_by_filter', channel: ch }],
      };
    }
    if (/(toàn bộ|tất cả|các mục)[^.\n]{0,25}dự án\s+chung/i.test(msg)) {
      return {
        reply: 'Đã xóa toàn bộ các mục thuộc nhóm dự án Chung.',
        actions: [{ type: 'delete_by_filter', project_name: 'Chung' }],
      };
    }
  }

  // 4c. Delete ERP item or Alert(s): "Xóa #47 và #48" / "Xóa ERP PO26-3117"
  if (/^(xóa|xoá|bỏ|hủy)\b/i.test(msg)) {
    if (/\berp\b/i.test(msg)) {
      const codeMatch = msg.match(/\b((?:ERP|PO|ODC|WESTIN|SNS|DA)[A-Z0-9._-]{2,14})\b/i);
      if (codeMatch) {
        return {
          reply: `Đã xóa hạng mục ERP mã ${codeMatch[1]} khỏi hệ thống.`,
          actions: [{ type: 'delete_erp_item', code: codeMatch[1] }],
        };
      }
    }
    if (ids.length > 0) {
      return {
        reply: `Đã xóa ${ids.length} mục vướng mắc (${ids.map((id) => `#${id}`).join(', ')}) khỏi app.`,
        actions: ids.map((id) => ({ type: 'delete_alert', alert_id: id })),
      };
    }
    const target = findBestAlertByQuery(db, msg);
    if (target) {
      return {
        reply: `Đã xóa vướng mắc #${target.id} ("${target.title.slice(0, 60)}") khỏi app.`,
        actions: [{ type: 'delete_alert', alert_id: target.id }],
      };
    }
  }

  // 5. Rename project globally: "Đổi tên dự án 'A' thành 'B'"
  const renameMatch = msg.match(/đổi\s+tên\s+dự\s+án\s+["“']?([^"”'\n]+?)["”']?\s+(?:thành|sang)\s+["“']?([^"”'\n]+?)["”']?$/i);
  if (renameMatch) {
    return {
      reply: `Đã đổi tên dự án "${renameMatch[1].trim()}" sang "${renameMatch[2].trim()}" trên toàn bộ ứng dụng.`,
      actions: [{ type: 'rename_project', from_project: renameMatch[1].trim(), to_project: renameMatch[2].trim() }],
    };
  }

  // 6. Generate AI action plan on demand
  if (/(đề xuất phương án|chạy ai phương án|gợi ý cách xử lý|phương án xử lý cho)/i.test(msg)) {
    const matched = findBestAlertByQuery(db, msg);
    if (matched) {
      return {
        reply: `Đã chạy AI sinh phương án xử lý cho vướng mắc #${matched.id} ("${matched.title}").`,
        actions: [{ type: 'generate_plans', alert_id: matched.id }],
      };
    }
  }

  // 7. Upsert ERP item
  if (/(cập nhật|thêm|sửa|điều chỉnh)\s+(?:hạng mục\s+)?erp\b/i.test(msg) || /\bpo\d{2}[-_]\d+/i.test(msg)) {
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
      .replace(/^(cập nhật|thêm|sửa|điều chỉnh)\s+(?:hạng mục\s+)?erp\s*(?:dự án\s*[^:,-]+)?\s*[:,-]?\s*/i, '')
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
      reply: 'Đã điều chỉnh số liệu hạng mục ERP trực tiếp trên app.',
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

  // 8. Create new project issue / alert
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
      reply: 'Đã thêm vướng mắc mới vào danh sách dự án trên app.',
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

  // 9. Rich Edit / Update existing alert(s): title, root_cause, project, category, status, severity, delay_days, owner, impact
  const isEditIntent =
    /^(cập nhật|sửa|điều chỉnh|đổi|gán|chuyển|đánh dấu|đóng|giao|xác nhận|hoàn thành|xong)/i.test(msg) ||
    /(đổi tiêu đề|sửa tiêu đề|sửa nội dung|đổi dự án|chuyển nhóm|đã xử lý|đã xong|đang xử lý|giảm trễ|còn trễ|chậm còn|đổi phụ trách)/i.test(msg);

  if (isEditIntent) {
    const targetIds = ids.length > 0 ? ids : [];
    const fallbackTarget = targetIds.length === 0 ? findBestAlertByQuery(db, msg) : null;
    const targets = targetIds.length > 0 ? targetIds : fallbackTarget ? [fallbackTarget.id] : [];

    if (targets.length > 0) {
      const titleMatch = msg.match(/(?:đổi|sửa)\s+tiêu\s+đề(?:\s+(?:của\s+)?(?:#\d+|mục\s*\d+))?\s*(?:thành|là|:)\s*["“]?([^"”\n]{3,160})["”]?/i);
      const contentMatch = msg.match(/(?:sửa|đổi|cập nhật)\s+nội\s+dung(?:\s+(?:của\s+)?(?:#\d+|mục\s*\d+))?\s*(?:thành|là|:)\s*["“]?([^"”\n]{5,360})["”]?/i);
      const impactMatch = msg.match(/(?:sửa|đổi|cập nhật)\s+tác\s+động\s*(?:thành|là|:)\s*["“]?([^"”\n]{5,240})["”]?/i);
      const projMatch = msg.match(/(?:đổi|chuyển|gán)\s+(?:dự án|sang dự án|về dự án)(?:\s+(?:của\s+)?(?:#\d+(?:\s*(?:,|và)\s*#?\d+)*))?\s*(?:thành|sang|về|:)\s*["“]?([^"”,.;\n]{2,60})["”]?/i);
      const catMatch = ISSUE_CATEGORIES.find((c) => new RegExp(`(?:nhóm|sang|thành)\\s+${c}`, 'i').test(msg));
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
      else if (/mức thấp/i.test(msg)) severity = 'low';

      const explicitProj = projMatch
        ? inferProject(projMatch[1], projMatch[1].trim())
        : /(?:sang dự án|về dự án|đổi dự án)/i.test(msg)
          ? inferProject(msg, '')
          : undefined;

      const hasStructuredField = Boolean(
        titleMatch || contentMatch || impactMatch || explicitProj || catMatch || delayMatch || ownerMatch || status || severity
      );

      const actions = targets.map((id) => ({
        type: 'update_alert',
        alert_id: id,
        title: titleMatch ? titleMatch[1].trim() : undefined,
        root_cause: contentMatch ? contentMatch[1].trim() : undefined,
        impact: impactMatch ? impactMatch[1].trim() : undefined,
        project_name: explicitProj || undefined,
        category: catMatch || undefined,
        status,
        severity,
        delay_days: delayMatch ? Number(delayMatch[1]) : undefined,
        owner: ownerMatch ? ownerMatch[1].trim() : undefined,
        note: !contentMatch && !hasStructuredField ? msg : !contentMatch && /ghi chú|bổ sung|cập nhật #/i.test(msg) ? msg : undefined,
      }));

      return {
        reply: `Đã điều chỉnh trực tiếp thông tin trên app cho ${targets.map((id) => `#${id}`).join(', ')}.`,
        actions,
      };
    }

    return {
      reply:
        'Tôi chưa xác định rõ mục nào trên app bạn muốn sửa. Hãy ghi kèm **mã `#ID`** (bấm trực tiếp vào danh sách bên phải để chèn nhanh), ví dụ:\n• *"Đổi tiêu đề #47 thành Defect vách hiệu ứng dãy 3"*\n• *"Đổi dự án #47, #48 sang Sonasea Nha Trang"*\n• *"Chuyển #40 sang nhóm Nhà máy"*\n• *"Xóa #48"* hoặc *"Gộp #47 và #48"*',
      actions: [],
    };
  }

  // 10. Query / Summary question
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
    `Hiện có **${filtered.length} vướng mắc đang mở**${projFilter ? ` tại **${projFilter}**` : ''}${catFilter ? ` thuộc nhóm **${catFilter}**` : ''} (Gmail: ${snapshot.stats.by_channel.gmail} · Zalo: ${snapshot.stats.by_channel.zalo} · ERP: ${snapshot.stats.by_channel.erp}):`,
    '',
    ...filtered.slice(0, 10).map(
      (a) =>
        `• **#${a.id}** [${a.project_name} · ${a.category}${a.delay_days ? ` · trễ ${a.delay_days} ngày` : ''}]: ${a.title.slice(0, 95)}`
    ),
    '',
    '💡 *Bạn có thể điều chỉnh trực tiếp thông tin trên app bằng cách nhắn: "Đổi tiêu đề #ID thành ...", "Đổi dự án #ID sang ...", "Chuyển #ID sang nhóm Nhà máy", "Gộp #ID1 và #ID2", hoặc "Xóa #ID".*',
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
      LIMIT 40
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

  db.prepare("INSERT INTO chat_messages (role, content) VALUES ('user', ?)").run(text);

  const snapshot = buildContextSnapshot(db);
  const history = db
    .prepare('SELECT role, content FROM chat_messages ORDER BY id DESC LIMIT 10')
    .all()
    .reverse();

  let engine = 'heuristic';
  let aiResult = null;
  let geminiWarn = '';
  if (getSetting(db, 'gemini_api_key')) {
    try {
      aiResult = await callGeminiChat(db, text, snapshot, history);
      if (aiResult && aiResult.reply) engine = aiResult._model_used || 'gemini';
    } catch (err) {
      geminiWarn = err.message || 'Lỗi kết nối Gemini API';
      engine = 'heuristic';
    }
  }

  if (!aiResult) {
    aiResult = parseHeuristicChat(db, text, snapshot);
  }

  const executedActions = await executeChatActions(db, aiResult.actions || []);
  let replyText = String(aiResult.reply || 'Đã xử lý yêu cầu điều chỉnh trên app.');
  if (geminiWarn) {
    replyText += `\n\n⚠️ *Lưu ý kỹ thuật:* ${geminiWarn} (hệ thống đã tự chuyển sang bộ lệnh cục bộ).`;
  }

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

function getChatHistory(db, limit = 60) {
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
