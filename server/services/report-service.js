'use strict';

const { synthesizeReportNarrative } = require('./ai-engine');
const { toCsvWithBom } = require('../utils/http');

function formatDateYmd(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function resolvePeriod(reportType, anchorDateStr) {
  const anchor = anchorDateStr ? new Date(`${anchorDateStr}T12:00:00`) : new Date();
  if (Number.isNaN(anchor.getTime())) {
    throw Object.assign(new Error('Ngày không hợp lệ (định dạng YYYY-MM-DD)'), { statusCode: 400 });
  }
  if (reportType === 'daily') {
    const day = formatDateYmd(anchor);
    return { periodStart: day, periodEnd: day };
  }
  // Weekly: Monday -> Sunday containing anchor date
  const dow = anchor.getDay(); // 0=Sun, 1=Mon...
  const diffToMon = dow === 0 ? -6 : 1 - dow;
  const monday = new Date(anchor);
  monday.setDate(anchor.getDate() + diffToMon);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  return {
    periodStart: formatDateYmd(monday),
    periodEnd: formatDateYmd(sunday),
  };
}

function buildMarkdownReport({ title, reportType, periodStart, periodEnd, metrics, narrative }) {
  const sevLabel = { critical: 'NGHIÊM TRỌNG', high: 'CAO', medium: 'TRUNG BÌNH', low: 'THẤP' };
  const lines = [
    `# ${title}`,
    '',
    `- **Loại báo cáo:** ${reportType === 'daily' ? 'Tổng hợp Ngày' : 'Tổng hợp Tuần'}`,
    `- **Kỳ báo cáo:** ${periodStart}${periodEnd !== periodStart ? ` đến ${periodEnd}` : ''}`,
    `- **Nguồn dữ liệu:** Zalo (${metrics.by_channel.zalo}) · Gmail (${metrics.by_channel.gmail}) · ERP (${metrics.by_channel.erp})`,
    `- **Bộ phân tích:** ${narrative.generated_by === 'gemini' ? 'Gemini AI' : 'Phân tích thông minh nội bộ'}`,
    '',
    '## 1. Tóm tắt điều hành',
    '',
    narrative.executive_summary,
    '',
    '## 2. Chỉ số vận hành chính (KPIs)',
    '',
    `| Chỉ số | Giá trị |`,
    `| --- | --- |`,
    `| Tổng tín hiệu thu thập (Zalo + Gmail + ERP) | ${metrics.total_messages} |`,
    `| Cảnh báo chậm trễ đang mở / đang xử lý | ${metrics.open_alerts} |`,
    `| Cảnh báo mức Nghiêm trọng / Cao | ${metrics.critical_alerts} / ${metrics.high_alerts} |`,
    `| Cảnh báo đã xử lý xong | ${metrics.resolved_alerts} |`,
    `| Độ trễ trung bình các hạng mục mở | ${metrics.avg_delay_days} ngày |`,
    `| Tỷ lệ duyệt/triển khai phương án AI | ${metrics.plans_approved_or_done}/${metrics.total_plans} |`,
    '',
    '## 3. Điểm nổi bật đa kênh',
    '',
    ...(narrative.highlights || []).map((h) => `- ${h}`),
    '',
    '## 4. Danh sách hạng mục chậm trễ trọng điểm',
    '',
  ];

  if (!narrative.delays_summary || narrative.delays_summary.length === 0) {
    lines.push('_Không có hạng mục chậm trễ nào đang mở trong kỳ báo cáo._', '');
  } else {
    lines.push('| Dự án | Hạng mục | Mức độ | Chậm (ngày) | Nguyên nhân chính |');
    lines.push('| --- | --- | --- | ---: | --- |');
    for (const d of narrative.delays_summary) {
      lines.push(
        `| ${d.project} | ${d.item} | ${sevLabel[d.severity] || d.severity} | ${d.delay_days || 0} | ${String(d.root_cause || '').replace(/\|/g, '/')} |`
      );
    }
    lines.push('');
  }

  lines.push('## 5. Phương án đề xuất xử lý ưu tiên', '');
  if (!narrative.recommendations || narrative.recommendations.length === 0) {
    lines.push('_Không có đề xuất mới._');
  } else {
    narrative.recommendations.forEach((r, idx) => {
      lines.push(
        `${idx + 1}. **[${r.priority}] ${r.action}**`,
        `   - Phụ trách: ${r.owner} · Mục tiêu: ${r.deadline}`,
        `   - Kết quả kỳ vọng: ${r.expected_result}`
      );
    });
  }

  return lines.join('\n');
}

async function generateReport(db, { reportType = 'daily', date = '' } = {}) {
  const type = reportType === 'weekly' ? 'weekly' : 'daily';
  const { periodStart, periodEnd } = resolvePeriod(type, date);
  const startTs = `${periodStart}T00:00:00`;
  const endTs = `${periodEnd}T23:59:59`;

  const messages = db
    .prepare('SELECT * FROM messages WHERE occurred_at >= ? AND occurred_at <= ? ORDER BY occurred_at DESC')
    .all(startTs, endTs);

  // Include alerts detected in period OR still currently open/in_progress
  const rawAlerts = db
    .prepare(`
      SELECT * FROM alerts
      WHERE (detected_at >= ? AND detected_at <= ?) OR status IN ('open', 'in_progress')
      ORDER BY
        CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
        delay_days DESC,
        detected_at DESC
    `)
    .all(startTs, endTs);

  const planStmt = db.prepare('SELECT * FROM action_plans WHERE alert_id = ? ORDER BY priority ASC, id ASC');
  const alerts = rawAlerts.map((a) => ({
    ...a,
    source_channels: JSON.parse(a.source_channels || '[]'),
    source_refs: JSON.parse(a.source_refs || '[]'),
    action_plans: planStmt.all(a.id).map((p) => ({
      ...p,
      steps: JSON.parse(p.steps_json || '[]'),
    })),
  }));

  const erpItems = db.prepare('SELECT * FROM erp_items ORDER BY delay_days DESC, updated_at DESC').all();

  const byChannel = { zalo: 0, gmail: 0, erp: 0 };
  for (const m of messages) {
    if (byChannel[m.channel] !== undefined) byChannel[m.channel]++;
  }

  const openAlerts = alerts.filter((a) => a.status === 'open' || a.status === 'in_progress');
  const resolvedAlerts = alerts.filter((a) => a.status === 'resolved');
  const avgDelay = openAlerts.length
    ? Number((openAlerts.reduce((acc, a) => acc + Number(a.delay_days || 0), 0) / openAlerts.length).toFixed(1))
    : 0;

  let totalPlans = 0;
  let approvedOrDone = 0;
  for (const a of alerts) {
    for (const p of a.action_plans) {
      totalPlans++;
      if (['approved', 'executing', 'completed'].includes(p.status)) approvedOrDone++;
    }
  }

  const projectMap = new Map();
  for (const a of openAlerts) {
    const cur = projectMap.get(a.project_name) || { project: a.project_name, count: 0, total_delay_days: 0 };
    cur.count++;
    cur.total_delay_days += Number(a.delay_days || 0);
    projectMap.set(a.project_name, cur);
  }
  const topDelayedProjects = Array.from(projectMap.values()).sort(
    (a, b) => b.total_delay_days - a.total_delay_days || b.count - a.count
  );

  const metrics = {
    total_messages: messages.length,
    by_channel: byChannel,
    open_alerts: openAlerts.length,
    critical_alerts: openAlerts.filter((a) => a.severity === 'critical').length,
    high_alerts: openAlerts.filter((a) => a.severity === 'high').length,
    resolved_alerts: resolvedAlerts.length,
    avg_delay_days: avgDelay,
    total_plans: totalPlans,
    plans_approved_or_done: approvedOrDone,
    erp_delayed_count: erpItems.filter((e) => e.status === 'delayed').length,
    erp_total_count: erpItems.length,
    top_delayed_projects: topDelayedProjects,
  };

  const narrative = await synthesizeReportNarrative(db, {
    reportType: type,
    periodStart,
    periodEnd,
    metrics,
    alerts,
    messages,
    erpItems,
  });

  const title =
    type === 'daily'
      ? `Báo cáo Tổng hợp & Cảnh báo Tiến độ — Ngày ${periodStart}`
      : `Báo cáo Tổng hợp Tuần — ${periodStart} đến ${periodEnd}`;

  const markdown = buildMarkdownReport({
    title,
    reportType: type,
    periodStart,
    periodEnd,
    metrics,
    narrative,
  });

  const info = db
    .prepare(`
      INSERT INTO reports
        (report_type, period_start, period_end, title, executive_summary, highlights_json, delays_summary_json, recommendations_json, metrics_json, markdown_content, generated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      type,
      periodStart,
      periodEnd,
      title,
      narrative.executive_summary || '',
      JSON.stringify(narrative.highlights || []),
      JSON.stringify(narrative.delays_summary || []),
      JSON.stringify(narrative.recommendations || []),
      JSON.stringify(metrics),
      markdown,
      narrative.generated_by || 'heuristic'
    );

  return hydrateReport(db.prepare('SELECT * FROM reports WHERE id = ?').get(Number(info.lastInsertRowid)));
}

function hydrateReport(row) {
  if (!row) return null;
  return {
    ...row,
    highlights: JSON.parse(row.highlights_json || '[]'),
    delays_summary: JSON.parse(row.delays_summary_json || '[]'),
    recommendations: JSON.parse(row.recommendations_json || '[]'),
    metrics: JSON.parse(row.metrics_json || '{}'),
  };
}

function exportReportCsv(report) {
  const headers = ['Loại mục', 'Dự án / Ưu tiên', 'Nội dung', 'Mức độ / Phụ trách', 'Số ngày chậm / Hạn', 'Chi tiết / Kết quả kỳ vọng'];
  const rows = [];
  for (const d of report.delays_summary || []) {
    rows.push(['Hạng mục chậm trễ', d.project, d.item, d.severity, String(d.delay_days || 0), d.root_cause || '']);
  }
  for (const r of report.recommendations || []) {
    rows.push(['Phương án đề xuất', r.priority, r.action, r.owner, r.deadline, r.expected_result || '']);
  }
  return toCsvWithBom(headers, rows);
}

module.exports = {
  generateReport,
  hydrateReport,
  exportReportCsv,
  resolvePeriod,
};
