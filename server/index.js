'use strict';

const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const { loadEnv, readJsonBody, sendJson, sendText, serveStaticFile } = require('./utils/http');
loadEnv(path.resolve(__dirname, '..', '.env'));

const {
  createDatabase,
  getSetting,
  setSetting,
  getAllSettings,
  resetDemoData,
  clearOperationalData,
} = require('./db');
const {
  getGmailStatus,
  getGmailAuthUrl,
  handleGmailCallback,
  syncGmailMessages,
  ingestGmailBatch,
  disconnectGmail,
} = require('./services/gmail-connector');
const { ingestZaloWebhook, ingestZaloBatch } = require('./services/zalo-connector');
const {
  importErpFile,
  ingestErpWebhook,
  ingestErpBrowserSync,
  syncErpApi,
  getErpCsvTemplate,
} = require('./services/erp-connector');
const { analyzePendingData, reconcileAllChannels, generatePlansForAlert, testGeminiConnection } = require('./services/ai-engine');
const { getAllPtcProceduresList } = require('./knowledge/ptc-procedures');
const { handleChatMessage, getChatHistory, clearChatHistory } = require('./services/chat-agent');
const { generateReport, hydrateReport, exportReportCsv } = require('./services/report-service');

const SECRET_KEYS = new Set([
  'gemini_api_key',
  'gmail_client_secret',
  'gmail_refresh_token',
  'gmail_access_token',
  'zalo_oa_secret',
  'zalo_access_token',
  'zalo_webhook_secret',
  'erp_api_key',
  'erp_webhook_secret',
]);

function maskSecret(val) {
  if (!val) return '';
  if (val.length <= 8) return '••••••••';
  return `${val.slice(0, 4)}••••${val.slice(-4)}`;
}

function getDashboardPayload(db) {
  const totalMsgs = db.prepare('SELECT COUNT(*) as c FROM messages').get().c;
  const unanalyzedMsgs = db.prepare('SELECT COUNT(*) as c FROM messages WHERE analyzed = 0').get().c;
  const channelRows = db.prepare('SELECT channel, COUNT(*) as c FROM messages GROUP BY channel').all();
  const byChannel = { zalo: 0, gmail: 0, erp: 0 };
  for (const r of channelRows) byChannel[r.channel] = r.c;

  const openAlerts = db
    .prepare("SELECT * FROM alerts WHERE status IN ('open', 'in_progress') ORDER BY CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END, delay_days DESC")
    .all();

  const resolvedAlerts = db.prepare("SELECT COUNT(*) as c FROM alerts WHERE status = 'resolved'").get().c;
  const plansStats = db
    .prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status IN ('approved', 'executing', 'completed') THEN 1 ELSE 0 END) as active_or_done,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed
      FROM action_plans
    `)
    .get();

  const erpStats = db
    .prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status = 'delayed' THEN 1 ELSE 0 END) as delayed,
        SUM(CASE WHEN status = 'at_risk' THEN 1 ELSE 0 END) as at_risk,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed
      FROM erp_items
    `)
    .get();

  // 7-day trend for chart
  const trend = [];
  for (let offset = -6; offset <= 0; offset++) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const pad = (n) => String(n).padStart(2, '0');
    const ymd = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const label = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
    const msgCount = db
      .prepare('SELECT COUNT(*) as c FROM messages WHERE substr(occurred_at, 1, 10) = ?')
      .get(ymd).c;
    const alertCount = db
      .prepare('SELECT COUNT(*) as c FROM alerts WHERE substr(detected_at, 1, 10) = ?')
      .get(ymd).c;
    trend.push({ date: ymd, label, messages: msgCount, alerts: alertCount });
  }

  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  const byCategoryMap = new Map();
  const byProjectMap = new Map();

  for (const a of openAlerts) {
    if (bySeverity[a.severity] !== undefined) bySeverity[a.severity]++;
    byCategoryMap.set(a.category, (byCategoryMap.get(a.category) || 0) + 1);
    const p = byProjectMap.get(a.project_name) || { project: a.project_name, open_alerts: 0, max_delay: 0 };
    p.open_alerts++;
    p.max_delay = Math.max(p.max_delay, Number(a.delay_days || 0));
    byProjectMap.set(a.project_name, p);
  }

  const planStmt = db.prepare('SELECT * FROM action_plans WHERE alert_id = ? ORDER BY priority ASC, id ASC');
  const urgentAlerts = openAlerts.slice(0, 8).map((a) => ({
    ...a,
    categories: JSON.parse(a.categories_json || '[]'),
    source_channels: JSON.parse(a.source_channels || '[]'),
    source_refs: JSON.parse(a.source_refs || '[]'),
    channel_evidence: JSON.parse(a.channel_evidence_json || '{}'),
    action_plans: planStmt.all(a.id).map((p) => ({
      ...p,
      steps: JSON.parse(p.steps_json || '[]'),
    })),
  }));

  const recentMessages = db.prepare('SELECT * FROM messages ORDER BY occurred_at DESC LIMIT 8').all();
  const recentLogs = db.prepare('SELECT * FROM sync_logs ORDER BY id DESC LIMIT 8').all();

  return {
    kpis: {
      total_messages: totalMsgs,
      unanalyzed_messages: unanalyzedMsgs,
      open_alerts: openAlerts.length,
      critical_alerts: bySeverity.critical,
      high_alerts: bySeverity.high,
      resolved_alerts: resolvedAlerts,
      avg_delay_days: openAlerts.length
        ? Number((openAlerts.reduce((s, a) => s + Number(a.delay_days || 0), 0) / openAlerts.length).toFixed(1))
        : 0,
      plans_total: Number(plansStats.total || 0),
      plans_active_or_done: Number(plansStats.active_or_done || 0),
      plans_completed: Number(plansStats.completed || 0),
      erp_total: Number(erpStats.total || 0),
      erp_delayed: Number(erpStats.delayed || 0),
      erp_at_risk: Number(erpStats.at_risk || 0),
    },
    by_channel: byChannel,
    by_severity: bySeverity,
    by_category: Array.from(byCategoryMap.entries()).map(([category, count]) => ({ category, count })),
    by_project: Array.from(byProjectMap.values()).sort((a, b) => b.max_delay - a.max_delay),
    trend_7d: trend,
    urgent_alerts: urgentAlerts,
    recent_messages: recentMessages,
    recent_logs: recentLogs,
    ai_status: {
      gemini_configured: Boolean(getSetting(db, 'gemini_api_key')),
      model: getSetting(db, 'gemini_model', 'gemini-3.5-flash'),
    },
    integrations: {
      gmail: getGmailStatus(db),
      zalo_configured: Boolean(getSetting(db, 'zalo_oa_secret') || getSetting(db, 'zalo_webhook_secret')),
      erp_api_configured: Boolean(getSetting(db, 'erp_base_url')),
    },
  };
}

function createAppServer(options = {}) {
  const db = options.db || createDatabase(options.dbPath);
  const publicDir = path.resolve(__dirname, '..', 'public');

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method.toUpperCase();

    // Allow Chrome Extension & local tools to call APIs cleanly
    if (pathname.startsWith('/api/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Webhook-Secret, X-Zalo-Secret, X-ERP-Secret');
      if (method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
      }
    }

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, time: new Date().toISOString() });
      }

      // Dashboard overview
      if (method === 'GET' && pathname === '/api/dashboard') {
        return sendJson(res, 200, getDashboardPayload(db));
      }

      // Messages feed
      if (method === 'GET' && pathname === '/api/messages') {
        const channel = parsedUrl.searchParams.get('channel') || '';
        const urgency = parsedUrl.searchParams.get('urgency') || '';
        const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
        const limit = Math.min(200, Math.max(1, Number(parsedUrl.searchParams.get('limit') || 60)));

        const clauses = [];
        const params = [];
        if (channel && ['zalo', 'gmail', 'erp'].includes(channel)) {
          clauses.push('channel = ?');
          params.push(channel);
        }
        if (urgency && ['normal', 'attention', 'urgent', 'critical'].includes(urgency)) {
          clauses.push('urgency = ?');
          params.push(urgency);
        }
        if (q) {
          clauses.push('(LOWER(subject) LIKE ? OR LOWER(content) LIKE ? OR LOWER(sender) LIKE ? OR LOWER(project_name) LIKE ?)');
          params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
        }
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        const rows = db
          .prepare(`SELECT * FROM messages ${where} ORDER BY occurred_at DESC LIMIT ?`)
          .all(...params, limit)
          .map((r) => {
            let attachments = [];
            try {
              const raw = JSON.parse(r.raw_json || '{}');
              if (Array.isArray(raw.attachments)) attachments = raw.attachments;
            } catch {}
            return { ...r, attachments };
          });
        return sendJson(res, 200, { items: rows, total: rows.length });
      }

      // Create manual message (quick input from Zalo / Gmail / ERP) + optional instant AI analyze
      if (method === 'POST' && pathname === '/api/messages') {
        const { data } = await readJsonBody(req);
        const channel = ['zalo', 'gmail', 'erp'].includes(data.channel) ? data.channel : 'zalo';
        const content = String(data.content || '').trim();
        if (!content) {
          return sendJson(res, 400, { error: 'Vui lòng nhập nội dung tin nhắn/email' });
        }
        const extId = `${channel}_manual_${crypto.randomUUID()}`;
        const occurredAt = data.occurred_at || new Date().toISOString().slice(0, 19);
        const info = db
          .prepare(`
            INSERT INTO messages
              (external_id, channel, sender, group_or_thread, project_name, subject, content, occurred_at, analyzed)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
          `)
          .run(
            extId,
            channel,
            String(data.sender || 'Nhập thủ công'),
            String(data.group_or_thread || (channel === 'zalo' ? 'Nhóm Zalo' : channel === 'gmail' ? 'Hộp thư Gmail' : 'ERP')),
            String(data.project_name || 'Chung'),
            String(data.subject || content.slice(0, 72)),
            content,
            occurredAt
          );
        const created = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(info.lastInsertRowid));
        let analysis = null;
        if (data.auto_analyze !== false) {
          analysis = await analyzePendingData(db);
        }
        return sendJson(res, 201, { item: created, analysis });
      }

      // ERP items list
      if (method === 'GET' && pathname === '/api/erp/items') {
        const status = parsedUrl.searchParams.get('status') || '';
        const rows = status
          ? db.prepare('SELECT * FROM erp_items WHERE status = ? ORDER BY delay_days DESC, updated_at DESC').all(status)
          : db.prepare('SELECT * FROM erp_items ORDER BY delay_days DESC, updated_at DESC').all();
        return sendJson(res, 200, { items: rows });
      }

      // Alerts list with action plans + 6-category & project filtering
      if (method === 'GET' && pathname === '/api/alerts') {
        const status = parsedUrl.searchParams.get('status') || '';
        const severity = parsedUrl.searchParams.get('severity') || '';
        const category = parsedUrl.searchParams.get('category') || '';
        const project = parsedUrl.searchParams.get('project') || '';
        const clauses = [];
        const params = [];
        if (status && status !== 'all') {
          clauses.push('status = ?');
          params.push(status);
        }
        if (severity && severity !== 'all') {
          clauses.push('severity = ?');
          params.push(severity);
        }
        if (category && category !== 'all') {
          clauses.push('(category = ? OR categories_json LIKE ?)');
          params.push(category, `%"${category}"%`);
        }
        if (project && project !== 'all') {
          clauses.push('project_name = ?');
          params.push(project);
        }
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        const rows = db
          .prepare(`
            SELECT * FROM alerts ${where}
            ORDER BY
              CASE status WHEN 'open' THEN 1 WHEN 'in_progress' THEN 2 WHEN 'resolved' THEN 3 ELSE 4 END,
              CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
              delay_days DESC,
              detected_at DESC
          `)
          .all(...params);
        const planStmt = db.prepare('SELECT * FROM action_plans WHERE alert_id = ? ORDER BY priority ASC, id ASC');
        const items = rows.map((a) => ({
          ...a,
          categories: JSON.parse(a.categories_json || '[]'),
          source_channels: JSON.parse(a.source_channels || '[]'),
          source_refs: JSON.parse(a.source_refs || '[]'),
          channel_evidence: JSON.parse(a.channel_evidence_json || '{}'),
          action_plans: planStmt.all(a.id).map((p) => ({
            ...p,
            steps: JSON.parse(p.steps_json || '[]'),
          })),
        }));
        const projects = db.prepare('SELECT DISTINCT project_name FROM alerts ORDER BY project_name ASC').all().map((r) => r.project_name);
        return sendJson(res, 200, { items, projects });
      }

      // Bulk delete alerts by status (e.g., DELETE /api/alerts?status=resolved)
      if (method === 'DELETE' && pathname === '/api/alerts') {
        const status = parsedUrl.searchParams.get('status') || '';
        if (!['resolved', 'dismissed', 'open', 'in_progress', 'all'].includes(status)) {
          return sendJson(res, 400, { error: 'Thiếu tham số status hợp lệ (resolved/dismissed/all)' });
        }
        const info =
          status === 'all'
            ? db.prepare('DELETE FROM alerts').run()
            : db.prepare('DELETE FROM alerts WHERE status = ?').run(status);
        return sendJson(res, 200, { ok: true, deleted: info.changes });
      }

      // Update alert (full editing: title, project, categories, severity, delay_days, owner, root_cause, impact, status)
      const alertMatch = pathname.match(/^\/api\/alerts\/(\d+)$/);
      if (method === 'PATCH' && alertMatch) {
        const alertId = Number(alertMatch[1]);
        const { data } = await readJsonBody(req);
        const existing = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alertId);
        if (!existing) return sendJson(res, 404, { error: 'Không tìm thấy vướng mắc' });

        const nextTitle = data.title !== undefined && String(data.title).trim() ? String(data.title).trim() : existing.title;
        const nextProject = data.project_name !== undefined && String(data.project_name).trim() ? String(data.project_name).trim() : existing.project_name;
        const nextCategory = data.category !== undefined && String(data.category).trim() ? String(data.category).trim() : existing.category;
        let nextCats = existing.categories_json || '[]';
        if (Array.isArray(data.categories) && data.categories.length) {
          nextCats = JSON.stringify(data.categories);
        } else if (data.category) {
          let cur = [];
          try { cur = JSON.parse(existing.categories_json || '[]'); } catch {}
          if (!cur.includes(nextCategory)) cur.unshift(nextCategory);
          nextCats = JSON.stringify(cur);
        }
        const nextStatus = ['open', 'in_progress', 'resolved', 'dismissed'].includes(data.status)
          ? data.status
          : existing.status;
        const nextSev = ['critical', 'high', 'medium', 'low'].includes(data.severity)
          ? data.severity
          : existing.severity;
        const nextDelay =
          data.delay_days !== undefined && Number.isFinite(Number(data.delay_days))
            ? Math.max(0, Number(data.delay_days))
            : existing.delay_days;
        const nextDeadline = data.deadline !== undefined ? String(data.deadline).trim() : existing.deadline;
        const nextOwner = data.owner !== undefined ? String(data.owner).trim() : existing.owner;
        const nextRootCause = data.root_cause !== undefined ? String(data.root_cause).trim() : existing.root_cause;
        const nextImpact = data.impact !== undefined ? String(data.impact).trim() : existing.impact;
        const resolvedAt = nextStatus === 'resolved' ? new Date().toISOString().slice(0, 19) : existing.resolved_at;

        db.prepare(`
          UPDATE alerts
          SET title = ?, project_name = ?, category = ?, categories_json = ?, status = ?, severity = ?,
              delay_days = ?, deadline = ?, owner = ?, root_cause = ?, impact = ?, resolved_at = ?
          WHERE id = ?
        `).run(
          nextTitle,
          nextProject,
          nextCategory,
          nextCats,
          nextStatus,
          nextSev,
          nextDelay,
          nextDeadline,
          nextOwner,
          nextRootCause,
          nextImpact,
          resolvedAt,
          alertId
        );

        const updated = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alertId);
        return sendJson(res, 200, { item: updated });
      }

      // Delete a single alert
      if (method === 'DELETE' && alertMatch) {
        const alertId = Number(alertMatch[1]);
        const info = db.prepare('DELETE FROM alerts WHERE id = ?').run(alertId);
        if (info.changes === 0) return sendJson(res, 404, { error: 'Không tìm thấy vướng mắc' });
        return sendJson(res, 200, { ok: true, deleted_id: alertId });
      }

      // Generate additional AI action plans for an alert (supports mode: all | ptc | fidic | pmp | ai)
      const alertPlanGenMatch = pathname.match(/^\/api\/alerts\/(\d+)\/generate-plans$/);
      if (method === 'POST' && alertPlanGenMatch) {
        const alertId = Number(alertPlanGenMatch[1]);
        const { data } = await readJsonBody(req);
        const result = await generatePlansForAlert(db, alertId, { mode: data.mode || 'all' });
        return sendJson(res, 200, result);
      }

      // Add manual action plan to an alert
      const alertPlanAddMatch = pathname.match(/^\/api\/alerts\/(\d+)\/plans$/);
      if (method === 'POST' && alertPlanAddMatch) {
        const alertId = Number(alertPlanAddMatch[1]);
        const { data } = await readJsonBody(req);
        if (!data.title) return sendJson(res, 400, { error: 'Thiếu tiêu đề phương án' });
        const steps = Array.isArray(data.steps)
          ? data.steps
          : String(data.steps || '')
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
        const info = db
          .prepare(`
            INSERT INTO action_plans
              (alert_id, title, strategy_type, steps_json, assignee, target_date, expected_impact, priority, status, ai_generated)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', 0)
          `)
          .run(
            alertId,
            String(data.title),
            String(data.strategy_type || 'Khắc phục tức thời'),
            JSON.stringify(steps),
            String(data.assignee || ''),
            String(data.target_date || ''),
            String(data.expected_impact || ''),
            ['P1', 'P2', 'P3'].includes(data.priority) ? data.priority : 'P1'
          );
        const created = db.prepare('SELECT * FROM action_plans WHERE id = ?').get(Number(info.lastInsertRowid));
        return sendJson(res, 201, { item: { ...created, steps } });
      }

      // Update action plan status / notes / assignee
      const planPatchMatch = pathname.match(/^\/api\/plans\/(\d+)$/);
      if (method === 'PATCH' && planPatchMatch) {
        const planId = Number(planPatchMatch[1]);
        const { data } = await readJsonBody(req);
        const existing = db.prepare('SELECT * FROM action_plans WHERE id = ?').get(planId);
        if (!existing) return sendJson(res, 404, { error: 'Không tìm thấy phương án' });

        const nextStatus = ['proposed', 'approved', 'executing', 'completed', 'rejected'].includes(data.status)
          ? data.status
          : existing.status;

        db.prepare(`
          UPDATE action_plans
          SET status = ?, assignee = ?, target_date = ?, notes = ?, updated_at = datetime('now')
          WHERE id = ?
        `).run(
          nextStatus,
          data.assignee !== undefined ? String(data.assignee) : existing.assignee,
          data.target_date !== undefined ? String(data.target_date) : existing.target_date,
          data.notes !== undefined ? String(data.notes) : existing.notes,
          planId
        );

        // Automatically move parent alert to in_progress if a plan is approved/executing
        if (nextStatus === 'approved' || nextStatus === 'executing') {
          db.prepare("UPDATE alerts SET status = 'in_progress' WHERE id = ? AND status = 'open'").run(existing.alert_id);
        }

        const updated = db.prepare('SELECT * FROM action_plans WHERE id = ?').get(planId);
        return sendJson(res, 200, { item: { ...updated, steps: JSON.parse(updated.steps_json || '[]') } });
      }

      // Run AI batch analysis now
      if (method === 'POST' && pathname === '/api/ai/analyze') {
        const { data } = await readJsonBody(req);
        const result = await analyzePendingData(db, {
          forceReanalyzeRecent: Boolean(data.force_reanalyze_recent),
        });
        return sendJson(res, 200, result);
      }

      // Test Gemini API key & detect active Flash model
      if (method === 'POST' && pathname === '/api/ai/test') {
        const result = await testGeminiConnection(db);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // Alliance PTC + FIDIC + PMP Standard Operating Procedures Knowledge Base
      if (method === 'GET' && pathname === '/api/knowledge/ptc') {
        return sendJson(res, 200, {
          organization: 'Alliance Construction & Fine Furniture — Chuẩn PTC · FIDIC · PMP',
          sources: [
            'QT-QLDA-01 (QĐ 10.11/2026/QĐ-BGĐ) — Quản lý Tiến độ Thi công Nội thất (BM-QLDA-01..18)',
            'TC/QT-01 (Rev.02) & BCH-PHĐ-P.KSCP/QT/2026 (Rev.01) — Quyết toán tạm TP/NCC 9 bước (BM-01..06)',
            'Google Drive PTC (01 MA TRACKING → 08 IPC REGISTER, Báo cáo vướng mắc 16h Thứ 5, RACI)',
            'Quản lý Hợp đồng FIDIC (Red/Yellow Book 1999 & 2017 — Clause 2.5, 4.4, 7, 8, 10, 12.3, 13, 14, 15, 20)',
            'Tiêu chuẩn Quản lý Dự án PMP / PMI PMBOK® (CPM Crashing/Fast-Tracking, EVM, Make-or-Buy, CCB, CoQ, Risk)',
          ],
          items: getAllPtcProceduresList(),
        });
      }

      // Full cross-channel reconciliation (Gmail <-> Zalo <-> ERP)
      if (method === 'POST' && pathname === '/api/ai/reconcile') {
        const result = await reconcileAllChannels(db);
        return sendJson(res, 200, { ok: true, ...result });
      }

      // AI Chat Assistant for live data updates & project Q&A
      if (method === 'GET' && pathname === '/api/chat/history') {
        return sendJson(res, 200, { items: getChatHistory(db, 60) });
      }

      if (method === 'POST' && pathname === '/api/chat/send') {
        const { data } = await readJsonBody(req);
        const result = await handleChatMessage(db, data.message || '');
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === 'POST' && pathname === '/api/chat/clear') {
        clearChatHistory(db);
        return sendJson(res, 200, { ok: true });
      }

      // Reports: list, generate, export
      if (method === 'GET' && pathname === '/api/reports') {
        const type = parsedUrl.searchParams.get('type') || '';
        const rows =
          type && ['daily', 'weekly'].includes(type)
            ? db.prepare('SELECT * FROM reports WHERE report_type = ? ORDER BY id DESC LIMIT 30').all(type)
            : db.prepare('SELECT * FROM reports ORDER BY id DESC LIMIT 30').all();
        return sendJson(res, 200, { items: rows.map(hydrateReport) });
      }

      if (method === 'POST' && pathname === '/api/reports/generate') {
        const { data } = await readJsonBody(req);
        const report = await generateReport(db, {
          reportType: data.report_type || 'daily',
          date: data.date || '',
        });
        return sendJson(res, 201, { item: report });
      }

      const reportExportMatch = pathname.match(/^\/api\/reports\/(\d+)\/export$/);
      if (method === 'GET' && reportExportMatch) {
        const reportId = Number(reportExportMatch[1]);
        const format = (parsedUrl.searchParams.get('format') || 'md').toLowerCase();
        const row = db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
        if (!row) return sendJson(res, 404, { error: 'Không tìm thấy báo cáo' });
        const report = hydrateReport(row);
        const slug = `${report.report_type}_${report.period_start}`;

        if (format === 'csv') {
          const csv = exportReportCsv(report);
          return sendText(res, 200, csv, 'text/csv; charset=utf-8', {
            'Content-Disposition': `attachment; filename="baocao_${slug}.csv"`,
          });
        }
        return sendText(res, 200, report.markdown_content, 'text/markdown; charset=utf-8', {
          'Content-Disposition': `attachment; filename="baocao_${slug}.md"`,
        });
      }

      // Settings get & save (masks secrets on read)
      if (method === 'GET' && pathname === '/api/settings') {
        const all = getAllSettings(db);
        const masked = {};
        const configured = {};
        for (const [k, v] of Object.entries(all)) {
          if (k.startsWith('__')) continue;
          if (SECRET_KEYS.has(k)) {
            masked[k] = maskSecret(v);
            configured[k] = Boolean(v);
          } else {
            masked[k] = v;
          }
        }
        return sendJson(res, 200, { settings: masked, configured, gmail: getGmailStatus(db) });
      }

      if (method === 'POST' && pathname === '/api/settings') {
        const { data } = await readJsonBody(req);
        for (const [k, v] of Object.entries(data || {})) {
          if (k.startsWith('__')) continue;
          // Do not overwrite secret with masked placeholder
          if (SECRET_KEYS.has(k) && (v === '' || String(v).includes('••••'))) continue;
          setSetting(db, k, v);
        }
        return sendJson(res, 200, { ok: true, gmail: getGmailStatus(db) });
      }

      // Gmail OAuth & Sync endpoints
      if (method === 'GET' && pathname === '/api/integrations/gmail/auth-url') {
        const url = getGmailAuthUrl(db);
        return sendJson(res, 200, { url });
      }

      if (method === 'GET' && pathname === '/api/integrations/gmail/callback') {
        const code = parsedUrl.searchParams.get('code');
        const err = parsedUrl.searchParams.get('error');
        if (err || !code) {
          res.writeHead(302, { Location: `/?gmail_error=${encodeURIComponent(err || 'missing_code')}#integrations` });
          return res.end();
        }
        try {
          await handleGmailCallback(db, code);
          res.writeHead(302, { Location: '/?gmail_connected=1#integrations' });
          return res.end();
        } catch (e) {
          res.writeHead(302, { Location: `/?gmail_error=${encodeURIComponent(e.message)}#integrations` });
          return res.end();
        }
      }

      if (method === 'POST' && pathname === '/api/integrations/gmail/sync') {
        const { data } = await readJsonBody(req);
        const syncResult = await syncGmailMessages(db, {
          maxResults: Number(data.max_results || 20),
          queryOverride: data.query || '',
        });
        const analysis = syncResult.ingested > 0 ? await analyzePendingData(db) : null;
        return sendJson(res, 200, { ...syncResult, analysis });
      }

      if (method === 'POST' && pathname === '/api/integrations/gmail/import-batch') {
        const { data } = await readJsonBody(req);
        const syncResult = ingestGmailBatch(db, data.emails || [], {
          connectedEmail: data.connected_email || '',
          replaceDemo: Boolean(data.replace_demo),
          mode: data.mode || 'plugin_bridge',
          skipFilter: Boolean(data.skip_filter),
        });
        const analysis = !data.skip_analyze ? await analyzePendingData(db) : null;
        return sendJson(res, 200, { ok: true, ...syncResult, analysis });
      }

      if (method === 'POST' && pathname === '/api/integrations/gmail/disconnect') {
        disconnectGmail(db);
        return sendJson(res, 200, { ok: true });
      }

      // Zalo Webhook (GET verification + POST live event)
      if (method === 'GET' && pathname === '/api/webhooks/zalo') {
        const challenge = parsedUrl.searchParams.get('challenge') || 'ok';
        return sendText(res, 200, challenge);
      }

      if (method === 'POST' && pathname === '/api/webhooks/zalo') {
        const { data, raw } = await readJsonBody(req);
        const ingested = ingestZaloWebhook(db, data, req.headers, raw, 'webhook');
        const analysis = ingested.inserted ? await analyzePendingData(db) : null;
        return sendJson(res, 200, { ok: true, ...ingested, analysis });
      }

      // Zalo Group Batch Sync (from Chrome Extension on chat.zalo.me OR Bulk Paste UI)
      if (method === 'POST' && pathname === '/api/integrations/zalo/batch') {
        const { data } = await readJsonBody(req);
        const batchResult = ingestZaloBatch(db, data, req.headers);
        const analysis =
          batchResult.ingested > 0 && !data.skip_analyze ? await analyzePendingData(db) : null;
        return sendJson(res, 200, { ok: true, ...batchResult, analysis });
      }

      // Zalo quick simulator (from UI to test live Zalo ingestion + AI pipeline)
      if (method === 'POST' && pathname === '/api/integrations/zalo/simulate') {
        const { data } = await readJsonBody(req);
        const payload = {
          sender: data.sender || 'BCH Công trường',
          group_or_thread: data.group_or_thread || 'Nhóm Zalo Dự án',
          project_name: data.project_name || 'ODC Đồng Khởi (BRG)',
          subject: data.subject || 'Cập nhật tiến độ giao vật tư vải về nhà máy BMD',
          content:
            data.content ||
            'Báo cáo tiến độ: Vải bọc ghế cho 13 hạng mục ODC Đồng Khởi cần đẩy nhanh giao về nhà máy BMD trong hôm nay để kịp tiến độ giao hàng bàn giao tầng 1.',
          occurred_at: new Date().toISOString().slice(0, 19),
        };
        const ingested = ingestZaloWebhook(db, payload, {}, '', 'manual');
        const analysis = ingested.inserted ? await analyzePendingData(db) : null;
        return sendJson(res, 201, { ok: true, ...ingested, analysis });
      }

      // ERP Import (CSV / XLSX / JSON), Template download, Webhook & REST API Sync
      if (method === 'GET' && pathname === '/api/integrations/erp/template') {
        const csv = getErpCsvTemplate();
        return sendText(res, 200, csv, 'text/csv; charset=utf-8', {
          'Content-Disposition': 'attachment; filename="mau_nhap_tien_do_ERP.csv"',
        });
      }

      if (method === 'POST' && pathname === '/api/integrations/erp/import') {
        const { data } = await readJsonBody(req);
        const imported = importErpFile(db, data);
        const analysis = await analyzePendingData(db);
        return sendJson(res, 200, { ok: true, ...imported, analysis });
      }

      if (method === 'POST' && pathname === '/api/webhooks/erp') {
        const { data } = await readJsonBody(req);
        const imported = ingestErpWebhook(db, data, req.headers);
        const analysis = await analyzePendingData(db);
        return sendJson(res, 200, { ok: true, ...imported, analysis });
      }

      // ERP Browser Sync (from Chrome Extension on alliancevn.company)
      if (method === 'POST' && pathname === '/api/integrations/erp/browser-sync') {
        const { data } = await readJsonBody(req);
        const imported = ingestErpBrowserSync(db, data, req.headers);
        const analysis = await analyzePendingData(db);
        return sendJson(res, 200, { ok: true, ...imported, analysis });
      }

      if (method === 'POST' && pathname === '/api/integrations/erp/sync') {
        const synced = await syncErpApi(db);
        const analysis = await analyzePendingData(db);
        return sendJson(res, 200, { ok: true, ...synced, analysis });
      }

      // Sync logs & Demo data controls
      if (method === 'GET' && pathname === '/api/sync-logs') {
        const rows = db.prepare('SELECT * FROM sync_logs ORDER BY id DESC LIMIT 40').all();
        return sendJson(res, 200, { items: rows });
      }

      if (method === 'POST' && pathname === '/api/admin/reset-demo') {
        resetDemoData(db);
        return sendJson(res, 200, { ok: true, message: 'Đã khôi phục bộ dữ liệu mẫu đa kênh.' });
      }

      if (method === 'POST' && pathname === '/api/admin/clear-data') {
        clearOperationalData(db);
        return sendJson(res, 200, { ok: true, message: 'Đã xóa toàn bộ dữ liệu vận hành (giữ nguyên cấu hình kết nối).' });
      }

      // Export full operational data backup JSON (for migrating local Mac data -> Render online)
      if (method === 'GET' && pathname === '/api/admin/export-backup') {
        const payload = {
          exported_at: new Date().toISOString(),
          app: 'ops-pulse-ai',
          version: 1,
          gmail_connected_email: getSetting(db, 'gmail_connected_email'),
          messages: db.prepare('SELECT * FROM messages ORDER BY id ASC').all(),
          erp_items: db.prepare('SELECT * FROM erp_items ORDER BY id ASC').all(),
          alerts: db.prepare('SELECT * FROM alerts ORDER BY id ASC').all(),
          action_plans: db.prepare('SELECT * FROM action_plans ORDER BY id ASC').all(),
          reports: db.prepare('SELECT * FROM reports ORDER BY id ASC').all(),
          chat_messages: db.prepare('SELECT * FROM chat_messages ORDER BY id ASC').all(),
        };
        const json = JSON.stringify(payload, null, 2);
        return sendText(res, 200, json, 'application/json; charset=utf-8', {
          'Content-Disposition': `attachment; filename="opspulse_backup_${new Date().toISOString().slice(0, 10)}.json"`,
        });
      }

      // Import full operational data backup JSON
      if (method === 'POST' && pathname === '/api/admin/import-backup') {
        const { data } = await readJsonBody(req);
        if (!data || !Array.isArray(data.messages)) {
          return sendJson(res, 400, { error: 'File sao lưu JSON không hợp lệ' });
        }
        clearOperationalData(db);
        if (data.gmail_connected_email) {
          setSetting(db, 'gmail_connected_email', data.gmail_connected_email);
        }

        const msgStmt = db.prepare(`
          INSERT OR IGNORE INTO messages
            (external_id, channel, sender, group_or_thread, project_name, subject, content, occurred_at, raw_json, analyzed, urgency, ai_summary, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const m of data.messages || []) {
          msgStmt.run(
            m.external_id, m.channel, m.sender, m.group_or_thread || '', m.project_name || 'Chung',
            m.subject || '', m.content || '', m.occurred_at, m.raw_json || '{}',
            m.analyzed ?? 1, m.urgency || 'normal', m.ai_summary || '', m.created_at || new Date().toISOString()
          );
        }

        const erpStmt = db.prepare(`
          INSERT OR IGNORE INTO erp_items
            (code, title, project_name, department, owner, planned_end_date, actual_end_date, progress_pct, status, delay_days, budget_impact, notes, source, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const e of data.erp_items || []) {
          erpStmt.run(
            e.code, e.title, e.project_name || 'Chung', e.department || '', e.owner || '',
            e.planned_end_date || '', e.actual_end_date || '', e.progress_pct || 0,
            e.status || 'on_track', e.delay_days || 0, e.budget_impact || '', e.notes || '',
            e.source || 'backup', e.updated_at || new Date().toISOString()
          );
        }

        const alertIdMap = new Map();
        const alStmt = db.prepare(`
          INSERT OR IGNORE INTO alerts
            (fingerprint, title, project_name, category, categories_json, severity, delay_days, deadline, owner, source_channels, source_refs, channel_evidence_json, root_cause, impact, status, ai_engine, detected_at, resolved_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const a of data.alerts || []) {
          const info = alStmt.run(
            a.fingerprint, a.title, a.project_name || 'Chung', a.category || 'Tiến độ',
            a.categories_json || '[]', a.severity || 'medium', a.delay_days || 0,
            a.deadline || '', a.owner || '', a.source_channels || '[]', a.source_refs || '[]',
            a.channel_evidence_json || '{}', a.root_cause || '', a.impact || '',
            a.status || 'open', a.ai_engine || 'heuristic', a.detected_at, a.resolved_at || '',
            a.created_at || new Date().toISOString()
          );
          if (info.lastInsertRowid) alertIdMap.set(a.id, Number(info.lastInsertRowid));
        }

        const planStmt = db.prepare(`
          INSERT INTO action_plans
            (alert_id, title, strategy_type, steps_json, assignee, target_date, expected_impact, priority, status, ai_generated, notes, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const p of data.action_plans || []) {
          const mappedAlertId = alertIdMap.get(p.alert_id);
          if (!mappedAlertId) continue;
          planStmt.run(
            mappedAlertId, p.title, p.strategy_type || 'Khắc phục tức thời', p.steps_json || '[]',
            p.assignee || '', p.target_date || '', p.expected_impact || '', p.priority || 'P1',
            p.status || 'proposed', p.ai_generated ?? 1, p.notes || '',
            p.created_at || new Date().toISOString(), p.updated_at || new Date().toISOString()
          );
        }

        const repStmt = db.prepare(`
          INSERT INTO reports
            (report_type, period_start, period_end, title, executive_summary, highlights_json, delays_summary_json, recommendations_json, metrics_json, markdown_content, generated_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const r of data.reports || []) {
          repStmt.run(
            r.report_type, r.period_start, r.period_end, r.title, r.executive_summary || '',
            r.highlights_json || '[]', r.delays_summary_json || '[]', r.recommendations_json || '[]',
            r.metrics_json || '{}', r.markdown_content || '', r.generated_by || 'heuristic',
            r.created_at || new Date().toISOString()
          );
        }

        return sendJson(res, 200, {
          ok: true,
          messages: (data.messages || []).length,
          alerts: (data.alerts || []).length,
          erp_items: (data.erp_items || []).length,
          reports: (data.reports || []).length,
        });
      }

      // Static frontend files
      if (method === 'GET' || method === 'HEAD') {
        const served = serveStaticFile(res, publicDir, pathname);
        if (served) return;
        // SPA fallback
        if (!pathname.startsWith('/api/')) {
          serveStaticFile(res, publicDir, '/index.html');
          return;
        }
      }

      return sendJson(res, 404, { error: 'Endpoint không tồn tại' });
    } catch (err) {
      const code = err.statusCode || 500;
      return sendJson(res, code, { error: err.message || 'Lỗi máy chủ nội bộ' });
    }
  });

  // Optional background auto-sync scheduler
  let schedulerTimer = null;
  if (!options.disableScheduler) {
    schedulerTimer = setInterval(async () => {
      try {
        if (getSetting(db, 'auto_sync_enabled') !== 'true') return;
        let syncedAny = false;
        if (getSetting(db, 'gmail_refresh_token')) {
          const r = await syncGmailMessages(db).catch(() => ({ ingested: 0 }));
          if (r.ingested > 0) syncedAny = true;
        }
        if (getSetting(db, 'erp_base_url')) {
          const r = await syncErpApi(db).catch(() => ({ ingested: 0 }));
          if (r.ingested > 0) syncedAny = true;
        }
        if (syncedAny) {
          await analyzePendingData(db).catch(() => {});
        }
      } catch {
        // Silent background tick error
      }
    }, 5 * 60 * 1000);
    schedulerTimer.unref();
  }

  server.on('close', () => {
    if (schedulerTimer) clearInterval(schedulerTimer);
    if (!options.keepDbOpen) {
      try { db.close(); } catch {}
    }
  });

  return { server, db };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3080);
  const host = process.env.HOST || (process.env.RENDER || process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  const { server } = createAppServer();
  server.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`\n🚀 OpsPulse AI đang chạy tại http://${displayHost}:${port} (bind: ${host})`);
    console.log(`   - Dashboard:      http://${displayHost}:${port}/`);
    console.log(`   - Zalo Webhook:   POST http://${displayHost}:${port}/api/webhooks/zalo`);
    console.log(`   - ERP Webhook:    POST http://${displayHost}:${port}/api/webhooks/erp`);
    console.log(`   - Gmail Callback: GET  http://${displayHost}:${port}/api/integrations/gmail/callback\n`);
  });
}

module.exports = { createAppServer };
