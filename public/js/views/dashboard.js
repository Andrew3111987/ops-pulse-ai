import API, { esc, fmtTime, LABELS } from '../api.js';
import { renderTrendChart, renderChannelBars } from '../charts.js';

export async function renderDashboard(container, ctx) {
  const data = await API.getDashboard();
  ctx.updateShellMeta(data);

  const k = data.kpis;
  container.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card danger">
        <div class="kpi-label">Cảnh báo chậm trễ đang mở</div>
        <div class="kpi-value" style="color:var(--critical);">${k.open_alerts}</div>
        <div class="kpi-meta">${k.critical_alerts} Nghiêm trọng · ${k.high_alerts} mức Cao · TB chậm ${k.avg_delay_days} ngày</div>
      </div>
      <div class="kpi-card info">
        <div class="kpi-label">Tổng tín hiệu đa kênh</div>
        <div class="kpi-value">${k.total_messages}</div>
        <div class="kpi-meta">Zalo ${data.by_channel.zalo} · Gmail ${data.by_channel.gmail} · ERP ${data.by_channel.erp}</div>
      </div>
      <div class="kpi-card warn">
        <div class="kpi-label">Hạng mục ERP chậm / nguy cơ</div>
        <div class="kpi-value" style="color:#c2410c;">${k.erp_delayed + k.erp_at_risk} <span style="font-size:14px;font-weight:500;color:var(--text-soft);">/ ${k.erp_total}</span></div>
        <div class="kpi-meta">${k.erp_delayed} quá hạn · ${k.erp_at_risk} có nguy cơ chậm</div>
      </div>
      <div class="kpi-card ok">
        <div class="kpi-label">Phương án đề xuất AI</div>
        <div class="kpi-value" style="color:var(--erp);">${k.plans_active_or_done} <span style="font-size:14px;font-weight:500;color:var(--text-soft);">/ ${k.plans_total}</span></div>
        <div class="kpi-meta">Đã duyệt / triển khai · ${k.resolved_alerts} cảnh báo đã xử lý xong</div>
      </div>
    </div>

    <div class="grid-2-1">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Xu hướng tín hiệu & cảnh báo 7 ngày gần nhất</h2>
            <p class="card-subtitle">Tổng hợp tin nhắn Zalo, Email và cập nhật tiến độ ERP theo ngày</p>
          </div>
          <a href="#reports" class="btn btn-outline btn-xs">Xem báo cáo Ngày/Tuần →</a>
        </div>
        ${renderTrendChart(data.trend_7d)}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Tỷ trọng nguồn dữ liệu</h2>
            <p class="card-subtitle">Phân bổ tín hiệu thu thập từ 3 kênh</p>
          </div>
          <a href="#integrations" class="btn btn-outline btn-xs">Cấu hình kết nối</a>
        </div>
        ${renderChannelBars(data.by_channel)}
        <div style="margin-top:16px;padding-top:12px;border-top:1px solid var(--border);">
          <div style="font-size:12px;font-weight:700;color:var(--text-soft);text-transform:uppercase;margin-bottom:8px;">
            Áp lực chậm trễ theo Dự án
          </div>
          ${
            data.by_project.length
              ? data.by_project
                  .map(
                    (p) => `
                  <div style="display:flex;justify-content:space-between;align-items:center;font-size:13px;padding:4px 0;">
                    <span style="font-weight:600;">${esc(p.project)}</span>
                    <span class="badge ${p.max_delay >= 4 ? 'badge-critical' : 'badge-high'}">${p.open_alerts} cảnh báo · max ${p.max_delay} ngày</span>
                  </div>`
                  )
                  .join('')
              : '<div style="font-size:12.5px;color:var(--text-soft);">Chưa có dự án nào bị chậm tiến độ.</div>'
          }
        </div>
      </div>
    </div>

    <div class="grid-2-1 mt-20">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">🚨 Vướng mắc dự án đang mở (6 nhóm trọng tâm)</h2>
            <p class="card-subtitle">Tiến độ · Chi phí · Chất lượng · Nhà thầu phụ · Nhà máy · Nhà cung cấp (ẩn phương án, bấm xem chi tiết để chạy AI)</p>
          </div>
          <a href="#alerts" class="btn btn-primary btn-xs">Quản lý tất cả (${k.open_alerts})</a>
        </div>
        <div class="stack">
          ${
            data.urgent_alerts.length
              ? data.urgent_alerts
                  .map((a) => {
                    const cats = Array.isArray(a.categories) && a.categories.length ? a.categories : [a.category];
                    return `
                      <div class="alert-card sev-${esc(a.severity)}">
                        <div class="alert-top">
                          <div>
                            <h3 class="alert-title">${esc(a.title)}</h3>
                            <div class="alert-meta">
                              <span class="badge badge-${esc(a.severity)}">${LABELS.severity[a.severity] || a.severity}</span>
                              <span>📁 <strong>${esc(a.project_name)}</strong></span>
                              ${cats.map((c) => `<span class="badge badge-in_progress">${esc(c)}</span>`).join('')}
                              ${a.delay_days ? `<span style="color:var(--critical);font-weight:700;">⏱ Trễ ${a.delay_days} ngày</span>` : ''}
                              ${(a.source_channels || []).map((c) => `<span class="badge badge-${c}">${LABELS.channel[c] || c}</span>`).join('')}
                            </div>
                          </div>
                          <a href="#alerts" class="btn btn-outline btn-xs">✨ Chạy AI →</a>
                        </div>
                        <div style="margin-top:8px;font-size:13px;color:var(--text-muted);">
                          ${esc((a.root_cause || '').slice(0, 220))}${(a.root_cause || '').length > 220 ? '…' : ''}
                        </div>
                      </div>
                    `;
                  })
                  .join('')
              : '<div class="empty-box">Hiện không có vướng mắc nào đang mở.</div>'
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">💬 Luồng thông tin mới nhất</h2>
            <p class="card-subtitle">Cập nhật thời gian thực từ Zalo, Gmail & ERP</p>
          </div>
          <a href="#feed" class="btn btn-outline btn-xs">Xem tất cả</a>
        </div>
        <div class="stack">
          ${
            data.recent_messages.length
              ? data.recent_messages
                  .slice(0, 6)
                  .map(
                    (m) => `
                  <div class="feed-item" style="padding:11px 13px;">
                    <div class="feed-head">
                      <div style="display:flex;align-items:center;gap:6px;">
                        <span class="badge badge-${esc(m.channel)}">${LABELS.channel[m.channel] || m.channel}</span>
                        <strong style="font-size:12.5px;">${esc(m.sender)}</strong>
                      </div>
                      <span style="font-size:11.5px;color:var(--text-soft);">${fmtTime(m.occurred_at)}</span>
                    </div>
                    <div style="font-size:13px;font-weight:600;margin-bottom:3px;">${esc(m.subject)}</div>
                    <div style="font-size:12.5px;color:var(--text-muted);">${esc((m.ai_summary || m.content).slice(0, 140))}${(m.ai_summary || m.content).length > 140 ? '…' : ''}</div>
                  </div>
                `
                  )
                  .join('')
              : '<div class="empty-box">Chưa có tin nhắn nào.</div>'
          }
        </div>
      </div>
    </div>
  `;
}
