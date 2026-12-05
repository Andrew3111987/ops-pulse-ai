import API, { esc, fmtTime, LABELS } from '../api.js';

let reportState = {
  reportType: 'daily',
  date: new Date().toISOString().slice(0, 10),
  selectedId: null,
};

export function setReportPreset(type) {
  reportState.reportType = type === 'weekly' ? 'weekly' : 'daily';
  reportState.selectedId = null;
}

export async function renderReports(container, ctx, opts = {}) {
  if (opts.autoGenerateType) {
    reportState.reportType = opts.autoGenerateType;
    try {
      const gen = await API.generateReport(reportState.reportType, reportState.date);
      reportState.selectedId = gen.item.id;
      ctx.toast(
        `Đã tạo ${reportState.reportType === 'daily' ? 'Báo cáo Ngày' : 'Báo cáo Tuần'} mới nhất!`,
        'success'
      );
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  }

  let { items } = await API.getReports();
  // Auto-generate initial Daily report on very first visit so user sees a complete report immediately
  if (!items.length) {
    const gen = await API.generateReport('daily', reportState.date);
    items = [gen.item];
    reportState.selectedId = gen.item.id;
  }

  let activeReport =
    items.find((r) => r.id === reportState.selectedId) ||
    items.find((r) => r.report_type === reportState.reportType) ||
    items[0];
  if (activeReport) reportState.selectedId = activeReport.id;

  container.innerHTML = `
    <div class="card mb-16 no-print">
      <div class="toolbar" style="margin-bottom:0;">
        <div class="filter-group">
          <div class="tabs">
            <button class="tab-btn ${reportState.reportType === 'daily' ? 'active' : ''}" data-rtype="daily">📅 Báo cáo Ngày</button>
            <button class="tab-btn ${reportState.reportType === 'weekly' ? 'active' : ''}" data-rtype="weekly">📆 Báo cáo Tuần</button>
          </div>
          <input class="input" type="date" id="report-date" value="${esc(reportState.date)}" />
          <button class="btn btn-primary btn-sm" id="btn-gen-report" type="button">
            ✨ Tổng hợp ${reportState.reportType === 'daily' ? 'Báo cáo Ngày' : 'Báo cáo Tuần'} bằng AI
          </button>
        </div>
        ${
          activeReport
            ? `<div class="filter-group">
                <a class="btn btn-outline btn-sm" href="/api/reports/${activeReport.id}/export?format=md" download>⬇ Markdown (.md)</a>
                <a class="btn btn-outline btn-sm" href="/api/reports/${activeReport.id}/export?format=csv" download>⬇ Excel (.csv)</a>
                <button class="btn btn-outline btn-sm" id="btn-print-report" type="button">🖨 In / Lưu PDF</button>
              </div>`
            : ''
        }
      </div>
    </div>

    <div class="grid-1-2">
      <div class="report-history-col no-print">
        <div class="card">
          <div class="card-header" style="margin-bottom:10px;">
            <h2 class="card-title">Lịch sử báo cáo (${items.length})</h2>
          </div>
          <div class="stack" style="gap:8px;max-height:680px;overflow-y:auto;">
            ${items
              .map(
                (r) => `
              <div class="report-history-item ${activeReport && r.id === activeReport.id ? 'active' : ''}" data-report-id="${r.id}">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px;">
                  <span class="badge ${r.report_type === 'weekly' ? 'badge-in_progress' : 'badge-low'}">
                    ${r.report_type === 'weekly' ? 'TUẦN' : 'NGÀY'}
                  </span>
                  <span style="font-size:11px;color:var(--text-soft);">${fmtTime(r.created_at)}</span>
                </div>
                <div style="font-size:13px;font-weight:700;color:var(--text);">
                  ${esc(r.period_start)}${r.period_end !== r.period_start ? ` → ${esc(r.period_end)}` : ''}
                </div>
                <div style="font-size:11.5px;color:var(--text-soft);margin-top:2px;">
                  ${r.generated_by === 'gemini' ? '✨ Gemini AI' : '⚡ Phân tích thông minh'} · ${r.metrics?.open_alerts ?? 0} cảnh báo mở
                </div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      </div>

      <div>
        ${activeReport ? renderReportPaper(activeReport) : '<div class="empty-box">Chưa có báo cáo nào.</div>'}
      </div>
    </div>
  `;

  container.querySelectorAll('button[data-rtype]').forEach((btn) => {
    btn.addEventListener('click', () => {
      reportState.reportType = btn.dataset.rtype;
      renderReports(container, ctx);
    });
  });

  container.querySelector('#report-date').addEventListener('change', (e) => {
    reportState.date = e.target.value;
  });

  container.querySelector('#btn-gen-report').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Đang tổng hợp báo cáo...';
    try {
      const res = await API.generateReport(reportState.reportType, reportState.date);
      reportState.selectedId = res.item.id;
      ctx.toast('Đã tạo báo cáo tổng hợp thành công!', 'success');
      renderReports(container, ctx);
    } catch (err) {
      ctx.toast(err.message, 'error');
      btn.disabled = false;
    }
  });

  const printBtn = container.querySelector('#btn-print-report');
  if (printBtn) {
    printBtn.addEventListener('click', () => window.print());
  }

  container.querySelectorAll('.report-history-item').forEach((el) => {
    el.addEventListener('click', () => {
      reportState.selectedId = Number(el.dataset.reportId);
      renderReports(container, ctx);
    });
  });
}

function renderReportPaper(r) {
  const m = r.metrics || {};
  const ch = m.by_channel || { zalo: 0, gmail: 0, erp: 0 };
  return `
    <article class="report-paper">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;border-bottom:2px solid var(--text);padding-bottom:14px;">
        <div>
          <div style="font-size:11.5px;font-weight:700;color:var(--primary);text-transform:uppercase;letter-spacing:0.06em;">
            OpsPulse AI · ${r.report_type === 'weekly' ? 'BÁO CÁO TỔNG HỢP TUẦN' : 'BÁO CÁO TỔNG HỢP NGÀY'}
          </div>
          <h2 style="margin:4px 0 4px;font-size:20px;letter-spacing:-0.02em;">${esc(r.title)}</h2>
          <div style="font-size:12.5px;color:var(--text-soft);">
            Kỳ dữ liệu: <strong>${esc(r.period_start)}${r.period_end !== r.period_start ? ` đến ${esc(r.period_end)}` : ''}</strong> ·
            Tạo lúc: ${fmtTime(r.created_at)} ·
            Nguồn AI: <strong>${r.generated_by === 'gemini' ? 'Gemini AI' : 'Bộ phân tích thông minh'}</strong>
          </div>
        </div>
        <div class="channel-chips">
          <span class="chip chip-zalo">Zalo: ${ch.zalo}</span>
          <span class="chip chip-gmail">Gmail: ${ch.gmail}</span>
          <span class="chip chip-erp">ERP: ${ch.erp}</span>
        </div>
      </div>

      <div class="kpi-grid mt-16" style="margin-bottom:16px;">
        <div class="kpi-card info" style="padding:12px 14px;">
          <div class="kpi-label">Tín hiệu đa kênh</div>
          <div class="kpi-value" style="font-size:22px;">${m.total_messages ?? 0}</div>
        </div>
        <div class="kpi-card danger" style="padding:12px 14px;">
          <div class="kpi-label">Chậm trễ đang mở</div>
          <div class="kpi-value" style="font-size:22px;color:var(--critical);">${m.open_alerts ?? 0}</div>
          <div class="kpi-meta">${m.critical_alerts ?? 0} Nghiêm trọng · ${m.high_alerts ?? 0} Cao</div>
        </div>
        <div class="kpi-card warn" style="padding:12px 14px;">
          <div class="kpi-label">Độ trễ trung bình</div>
          <div class="kpi-value" style="font-size:22px;color:#c2410c;">${m.avg_delay_days ?? 0} <span style="font-size:13px;">ngày</span></div>
        </div>
        <div class="kpi-card ok" style="padding:12px 14px;">
          <div class="kpi-label">Phương án đã duyệt</div>
          <div class="kpi-value" style="font-size:22px;color:var(--erp);">${m.plans_approved_or_done ?? 0}/${m.total_plans ?? 0}</div>
        </div>
      </div>

      <h3 class="report-section-title">1. Tóm tắt điều hành</h3>
      <div class="exec-summary-box">${esc(r.executive_summary)}</div>

      <h3 class="report-section-title">2. Điểm nổi bật đa kênh</h3>
      <ul style="margin:8px 0 0 18px;padding:0;color:var(--text-muted);">
        ${(r.highlights || []).map((h) => `<li style="margin-bottom:6px;">${esc(h)}</li>`).join('')}
      </ul>

      <h3 class="report-section-title">3. Danh sách hạng mục chậm trễ trọng điểm</h3>
      ${
        (r.delays_summary || []).length
          ? `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Dự án</th>
                    <th>Hạng mục chậm trễ</th>
                    <th>Mức độ</th>
                    <th>Số ngày trễ</th>
                    <th>Nguyên nhân chính</th>
                  </tr>
                </thead>
                <tbody>
                  ${r.delays_summary
                    .map(
                      (d) => `
                    <tr>
                      <td><strong>${esc(d.project)}</strong></td>
                      <td>${esc(d.item)}</td>
                      <td><span class="badge badge-${esc(d.severity)}">${LABELS.severity[d.severity] || d.severity}</span></td>
                      <td style="font-weight:700;color:var(--critical);">${Number(d.delay_days || 0)} ngày</td>
                      <td style="color:var(--text-muted);">${esc(d.root_cause)}</td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
          : '<div style="font-size:13px;color:var(--text-soft);">Không có hạng mục chậm trễ tồn đọng trong kỳ báo cáo này.</div>'
      }

      <h3 class="report-section-title">4. Phương án đề xuất xử lý ưu tiên</h3>
      ${
        (r.recommendations || []).length
          ? `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Ưu tiên</th>
                    <th>Phương án hành động</th>
                    <th>Phụ trách</th>
                    <th>Mục tiêu</th>
                    <th>Kết quả kỳ vọng</th>
                  </tr>
                </thead>
                <tbody>
                  ${r.recommendations
                    .map(
                      (rec) => `
                    <tr>
                      <td><span class="badge ${rec.priority === 'P1' ? 'badge-critical' : 'badge-low'}">${esc(rec.priority)}</span></td>
                      <td><strong>${esc(rec.action)}</strong></td>
                      <td>${esc(rec.owner)}</td>
                      <td>${esc(rec.deadline)}</td>
                      <td style="color:var(--text-muted);">${esc(rec.expected_result)}</td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
          : '<div style="font-size:13px;color:var(--text-soft);">Không có đề xuất mới.</div>'
      }
    </article>
  `;
}
