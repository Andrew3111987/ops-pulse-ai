import API, { esc, fmtTime, LABELS } from '../api.js';

const ISSUE_CATEGORIES = [
  { key: 'all', label: 'Tất cả' },
  { key: 'Tiến độ', label: '⏱ Tiến độ' },
  { key: 'Chi phí', label: '💰 Chi phí' },
  { key: 'Chất lượng', label: '🔍 Chất lượng' },
  { key: 'Nhà thầu phụ', label: '👷 Nhà thầu phụ' },
  { key: 'Nhà máy', label: '🏭 Nhà máy' },
  { key: 'Nhà cung cấp', label: '🚚 Nhà cung cấp' },
];

let currentFilter = { status: 'all', severity: 'all', category: 'all', project: 'all' };
// Track which alert cards have their AI action plans explicitly expanded by the user
const expandedPlans = new Set();

export async function renderAlerts(container, ctx) {
  const [{ items, projects = [] }, allAlertsRes] = await Promise.all([
    API.getAlerts(currentFilter),
    API.getAlerts({ status: 'resolved' }),
  ]);
  const resolvedCount = (allAlertsRes.items || []).length;

  container.innerHTML = `
    <div class="card mb-12" style="padding:12px 14px;">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
        ${ISSUE_CATEGORIES.map(
          (cat) => `
          <button
            type="button"
            class="btn btn-xs ${currentFilter.category === cat.key ? 'btn-primary' : 'btn-outline'}"
            data-cat="${esc(cat.key)}"
          >${cat.label}</button>
        `
        ).join('')}
      </div>

      <div class="toolbar" style="margin-bottom:0;">
        <div class="filter-group">
          <select class="select" id="filter-alert-project">
            <option value="all" ${currentFilter.project === 'all' ? 'selected' : ''}>Tất cả dự án</option>
            ${projects
              .map(
                (p) => `<option value="${esc(p)}" ${currentFilter.project === p ? 'selected' : ''}>${esc(p)}</option>`
              )
              .join('')}
          </select>
          <select class="select" id="filter-alert-status">
            <option value="all" ${currentFilter.status === 'all' ? 'selected' : ''}>Tất cả trạng thái</option>
            <option value="open" ${currentFilter.status === 'open' ? 'selected' : ''}>Mới ghi nhận</option>
            <option value="in_progress" ${currentFilter.status === 'in_progress' ? 'selected' : ''}>Đang xử lý</option>
            <option value="resolved" ${currentFilter.status === 'resolved' ? 'selected' : ''}>Đã khắc phục (${resolvedCount})</option>
          </select>
          <select class="select" id="filter-alert-severity">
            <option value="all" ${currentFilter.severity === 'all' ? 'selected' : ''}>Tất cả mức độ</option>
            <option value="critical" ${currentFilter.severity === 'critical' ? 'selected' : ''}>Nghiêm trọng</option>
            <option value="high" ${currentFilter.severity === 'high' ? 'selected' : ''}>Cao</option>
            <option value="medium" ${currentFilter.severity === 'medium' ? 'selected' : ''}>Trung bình</option>
            <option value="low" ${currentFilter.severity === 'low' ? 'selected' : ''}>Thấp</option>
          </select>
          <span style="font-size:12.5px;color:var(--text-soft);">Hiển thị <strong>${items.length}</strong> vướng mắc</span>
        </div>
        <div class="filter-group">
          <button class="btn btn-outline btn-sm" id="btn-view-ptc-sop" type="button">📘 Chuẩn PTC · FIDIC · PMP</button>
          ${
            resolvedCount > 0
              ? `<button class="btn btn-danger-outline btn-sm" id="btn-purge-resolved" type="button">🧹 Xóa mục đã xử lý (${resolvedCount})</button>`
              : ''
          }
          <button class="btn btn-outline btn-sm" id="btn-reconcile-channels" type="button">🔄 Đối chiếu thực tế Gmail ↔ Zalo</button>
        </div>
      </div>
    </div>

    <div class="stack" id="alerts-list">
      ${
        items.length
          ? items.map(renderAlertCard).join('')
          : '<div class="empty-box">Không có vướng mắc nào khớp bộ lọc hiện tại.</div>'
      }
    </div>
  `;

  container.querySelectorAll('button[data-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentFilter.category = btn.dataset.cat;
      renderAlerts(container, ctx);
    });
  });

  container.querySelector('#filter-alert-project').addEventListener('change', (e) => {
    currentFilter.project = e.target.value;
    renderAlerts(container, ctx);
  });
  container.querySelector('#filter-alert-status').addEventListener('change', (e) => {
    currentFilter.status = e.target.value;
    renderAlerts(container, ctx);
  });
  container.querySelector('#filter-alert-severity').addEventListener('change', (e) => {
    currentFilter.severity = e.target.value;
    renderAlerts(container, ctx);
  });

  container.querySelector('#btn-reconcile-channels').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '⏳ Đang đối chiếu Gmail ↔ Zalo...';
    try {
      const res = await API.reconcileChannels();
      ctx.toast(
        `Đã đối chiếu ${res.analyzed_messages} tín hiệu: ${res.alerts_created} đầu mục vướng mắc, gộp ${res.alerts_merged || 0} tín hiệu trùng đa kênh.`,
        'success'
      );
      await ctx.refreshSidebarBadge();
      renderAlerts(container, ctx);
    } catch (err) {
      ctx.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = '🔄 Đối chiếu thực tế Gmail ↔ Zalo';
    }
  });

  container.querySelector('#btn-view-ptc-sop').addEventListener('click', async () => {
    try {
      const kb = await API.getPtcKnowledge();
      ctx.openModal(
        '📘 Kho Tri thức Chuẩn PTC Alliance · Hợp đồng FIDIC · PMP/PMBOK®',
        `
        <div style="font-size:12.5px;color:var(--text-muted);margin-bottom:12px;">
          <strong>3 Trụ cột chuẩn AI áp dụng khi đề xuất phương án:</strong>
          <ul style="margin:6px 0 0 18px;padding:0;">
            ${(kb.sources || []).map((s) => `<li>${esc(s)}</li>`).join('')}
          </ul>
        </div>
        <div class="stack" style="gap:12px;">
          ${(kb.items || [])
            .map(
              (p) => `
            <div style="border:1px solid var(--border);border-radius:10px;padding:12px;background:var(--surface-subtle);">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
                <strong style="color:var(--primary);font-size:14px;">${esc(p.category)}</strong>
                <span class="badge badge-in_progress">${esc(p.sop_code)}</span>
              </div>
              <div style="font-size:12px;color:var(--text-soft);margin-bottom:6px;">
                <strong>Biểu mẫu PTC:</strong> ${esc((p.forms || []).join(' · '))}
              </div>
              <div style="font-size:12px;font-weight:700;color:#0f172a;margin:6px 0 3px;">1️⃣ Quy trình PTC Alliance:</div>
              <ul style="margin:0 0 6px 18px;padding:0;font-size:12.5px;color:var(--text-muted);">
                ${(p.escalation_rules || []).slice(0, 3).map((r) => `<li style="margin-bottom:3px;">${esc(r)}</li>`).join('')}
              </ul>
              <div style="font-size:12px;font-weight:700;color:#b45309;margin:6px 0 3px;">2️⃣ Quản lý Hợp đồng FIDIC:</div>
              <ul style="margin:0 0 6px 18px;padding:0;font-size:12.5px;color:var(--text-muted);">
                ${(p.fidic_clauses || []).map((r) => `<li style="margin-bottom:3px;">${esc(r)}</li>`).join('')}
              </ul>
              <div style="font-size:12px;font-weight:700;color:#1d4ed8;margin:6px 0 3px;">3️⃣ Tiêu chuẩn Quản lý Dự án PMP / PMBOK®:</div>
              <ul style="margin:0 0 6px 18px;padding:0;font-size:12.5px;color:var(--text-muted);">
                ${(p.pmp_standards || []).map((r) => `<li style="margin-bottom:3px;">${esc(r)}</li>`).join('')}
              </ul>
              <div style="font-size:11.5px;color:var(--erp);font-weight:600;">🎯 KPI: ${esc(p.kpi_targets || '')}</div>
            </div>
          `
            )
            .join('')}
        </div>
      `
      );
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  });

  const purgeBtn = container.querySelector('#btn-purge-resolved');
  if (purgeBtn) {
    purgeBtn.addEventListener('click', async () => {
      if (!window.confirm(`Xóa vĩnh viễn toàn bộ ${resolvedCount} mục vướng mắc đã xử lý xong khỏi danh sách?`)) return;
      try {
        const res = await API.deleteAlertsByStatus('resolved');
        ctx.toast(`Đã xóa sạch ${res.deleted} mục đã xử lý xong.`, 'success');
        await ctx.refreshSidebarBadge();
        renderAlerts(container, ctx);
      } catch (err) {
        ctx.toast(err.message, 'error');
      }
    });
  }

  // Delegate actions inside alerts list
  container.querySelector('#alerts-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const alertId = Number(btn.dataset.alertId);
    const planId = Number(btn.dataset.planId);

    try {
      if (action === 'alert-status') {
        await API.updateAlert(alertId, { status: btn.dataset.status });
        ctx.toast('Đã cập nhật trạng thái vướng mắc.', 'success');
        await ctx.refreshSidebarBadge();
        renderAlerts(container, ctx);
      } else if (action === 'edit-alert') {
        const target = items.find((x) => x.id === alertId);
        if (target) openEditAlertModal(target, ctx, () => renderAlerts(container, ctx));
      } else if (action === 'delete-alert') {
        if (!window.confirm(`Xóa vướng mắc #${alertId} khỏi hệ thống?`)) return;
        await API.deleteAlert(alertId);
        ctx.toast(`Đã xóa vướng mắc #${alertId}.`, 'warn');
        await ctx.refreshSidebarBadge();
        renderAlerts(container, ctx);
      } else if (action === 'run-ai-plans') {
        const card = btn.closest('.alert-card');
        const modeSelect = card ? card.querySelector('select[data-role="plan-mode"]') : null;
        const mode = modeSelect ? modeSelect.value : 'all';
        btn.disabled = true;
        btn.textContent = '⏳ Đang chạy AI đề xuất...';
        const res = await API.generateAlertPlans(alertId, mode);
        expandedPlans.add(alertId);
        ctx.toast(
          `AI (${res.engine === 'gemini' ? 'Gemini AI' : 'Phân tích thông minh'}) đã đề xuất ${res.plans.length} phương án xử lý.`,
          'success'
        );
        renderAlerts(container, ctx);
      } else if (action === 'toggle-plans') {
        if (expandedPlans.has(alertId)) expandedPlans.delete(alertId);
        else expandedPlans.add(alertId);
        renderAlerts(container, ctx);
      } else if (action === 'add-manual-plan') {
        openManualPlanModal(alertId, ctx, () => {
          expandedPlans.add(alertId);
          renderAlerts(container, ctx);
        });
      } else if (action === 'plan-status') {
        await API.updatePlan(planId, { status: btn.dataset.status });
        expandedPlans.add(alertId);
        ctx.toast(`Đã cập nhật phương án: ${LABELS.planStatus[btn.dataset.status]}`, 'success');
        renderAlerts(container, ctx);
      }
    } catch (err) {
      ctx.toast(err.message, 'error');
      btn.disabled = false;
    }
  });
}

function renderSyncStatusBadge(channels = []) {
  const hasGmail = channels.includes('gmail');
  const hasZalo = channels.includes('zalo');
  const hasErp = channels.includes('erp');
  if (hasGmail && hasZalo) {
    return '<span class="badge badge-completed">🔗 Đã đối chiếu Gmail ↔ Zalo' + (hasErp ? ' + ERP' : '') + '</span>';
  }
  if (hasGmail && hasErp) {
    return '<span class="badge badge-completed">🔗 Đã đối chiếu Gmail ↔ ERP</span>';
  }
  if (hasZalo && hasErp) {
    return '<span class="badge badge-completed">🔗 Đã đối chiếu Zalo ↔ ERP</span>';
  }
  if (hasGmail) {
    return '<span class="badge badge-neutral">📧 Từ Gmail (chờ đối chiếu Zalo)</span>';
  }
  if (hasZalo) {
    return '<span class="badge badge-zalo">💙 Từ Zalo (chưa có email đối chiếu)</span>';
  }
  return '<span class="badge badge-erp">📦 Từ ERP</span>';
}

function renderEvidenceBlock(evidence = {}) {
  const sections = [];
  if (Array.isArray(evidence.gmail) && evidence.gmail.length) {
    const latest = evidence.gmail[0];
    sections.push(`
      <div style="font-size:12.5px;">
        <span class="badge badge-gmail" style="margin-right:6px;">Gmail</span>
        <strong>${esc(latest.sender || '')}</strong>
        <span style="color:var(--text-soft);font-size:11.5px;">(${fmtTime(latest.date)})</span>:
        <span style="color:var(--text-muted);">${esc(latest.excerpt || '')}</span>
      </div>
    `);
  }
  if (Array.isArray(evidence.zalo) && evidence.zalo.length) {
    const latest = evidence.zalo[0];
    sections.push(`
      <div style="font-size:12.5px;">
        <span class="badge badge-zalo" style="margin-right:6px;">Zalo</span>
        <strong>${esc(latest.sender || '')}</strong>
        ${latest.group ? `<span style="color:var(--text-soft);font-size:11.5px;">[${esc(latest.group)}]</span>` : ''}
        <span style="color:var(--text-soft);font-size:11.5px;">(${fmtTime(latest.date)})</span>:
        <span style="color:var(--text-muted);">${esc(latest.excerpt || '')}</span>
      </div>
    `);
  }
  if (Array.isArray(evidence.erp) && evidence.erp.length) {
    const latest = evidence.erp[0];
    sections.push(`
      <div style="font-size:12.5px;">
        <span class="badge badge-erp" style="margin-right:6px;">ERP</span>
        <strong>${esc(latest.ref || 'ERP')}</strong>:
        <span style="color:var(--text-muted);">${esc(latest.excerpt || '')}</span>
      </div>
    `);
  }
  if (sections.length <= 1) return '';
  return `
    <div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:#f0fdf4;border:1px solid #bbf7d0;display:flex;flex-direction:column;gap:6px;">
      <div style="font-size:11px;font-weight:700;color:#065f46;text-transform:uppercase;letter-spacing:0.03em;">
        🔗 Đối chiếu thực tế đa kênh (Gmail ↔ Zalo ↔ ERP)
      </div>
      ${sections.join('')}
    </div>
  `;
}

function renderPlanFrameworkBadge(title = '') {
  const t = String(title || '');
  if (/\[AI Đề xuất/i.test(t)) {
    return '<span class="badge" style="margin-right:6px;background:#f3e8ff;color:#6b21a8;border:1px solid #d8b4fe;">🤖 AI Thực chiến</span>';
  }
  if (/\[FIDIC/i.test(t)) {
    return '<span class="badge" style="margin-right:6px;background:#fef3c7;color:#92400e;border:1px solid #fcd34d;">⚖️ FIDIC</span>';
  }
  if (/\[PMP/i.test(t)) {
    return '<span class="badge" style="margin-right:6px;background:#dbeafe;color:#1e40af;border:1px solid #93c5fd;">📐 PMP / PMBOK®</span>';
  }
  if (/\[Quy trình PTC/i.test(t)) {
    return '<span class="badge" style="margin-right:6px;background:#dcfce7;color:#166534;border:1px solid #86efac;">📘 PTC Alliance</span>';
  }
  return '';
}

function renderAlertCard(a) {
  const plans = a.action_plans || [];
  const showPlans = expandedPlans.has(a.id);
  const cats = Array.isArray(a.categories) && a.categories.length ? a.categories : [a.category];

  return `
    <div class="alert-card sev-${esc(a.severity)}">
      <div class="alert-top">
        <div style="flex:1;min-width:260px;">
          <h3 class="alert-title">${esc(a.title)}</h3>
          <div class="alert-meta">
            <span class="badge badge-${esc(a.severity)}">${LABELS.severity[a.severity] || a.severity}</span>
            <span class="badge badge-${esc(a.status)}">${LABELS.alertStatus[a.status] || a.status}</span>
            <span>📁 <strong>${esc(a.project_name)}</strong></span>
            ${cats.map((c) => `<span class="badge badge-in_progress">${esc(c)}</span>`).join('')}
            ${a.delay_days ? `<span style="color:var(--critical);font-weight:700;">⏱ Trễ ${a.delay_days} ngày</span>` : ''}
            ${a.owner ? `<span>👤 ${esc(a.owner)}</span>` : ''}
            <span>🕒 ${fmtTime(a.detected_at)}</span>
            ${renderSyncStatusBadge(a.source_channels)}
          </div>
        </div>
        <div class="filter-group">
          <button class="btn btn-outline btn-xs" data-action="edit-alert" data-alert-id="${a.id}" type="button">✏️ Sửa</button>
          ${
            a.status !== 'in_progress' && a.status !== 'resolved'
              ? `<button class="btn btn-outline btn-xs" data-action="alert-status" data-alert-id="${a.id}" data-status="in_progress">Nhận xử lý</button>`
              : ''
          }
          ${
            a.status !== 'resolved'
              ? `<button class="btn btn-success btn-xs" data-action="alert-status" data-alert-id="${a.id}" data-status="resolved">✓ Đã xử lý</button>`
              : `<button class="btn btn-outline btn-xs" data-action="alert-status" data-alert-id="${a.id}" data-status="open">Mở lại</button>`
          }
          <button class="btn btn-danger-outline btn-xs" data-action="delete-alert" data-alert-id="${a.id}" type="button" title="Xóa vướng mắc này">🗑 Xóa</button>
        </div>
      </div>

      <div class="alert-detail-grid">
        <div>
          <div style="font-size:11.5px;font-weight:700;color:var(--text-soft);text-transform:uppercase;margin-bottom:3px;">Nội dung vướng mắc thực tế</div>
          <div>${esc(a.root_cause || 'Đang tổng hợp chi tiết.')}</div>
        </div>
        <div>
          <div style="font-size:11.5px;font-weight:700;color:var(--text-soft);text-transform:uppercase;margin-bottom:3px;">Tác động dự án</div>
          <div>${esc(a.impact || 'Ảnh hưởng tiến độ / phối hợp dự án.')}</div>
        </div>
      </div>

      ${renderEvidenceBlock(a.channel_evidence)}

      <div style="margin-top:12px;padding-top:10px;border-top:1px dashed var(--border);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
        <div class="filter-group">
          <select class="select" data-role="plan-mode" style="font-size:12px;padding:4px 8px;height:30px;">
            <option value="all">Tất cả 4 phương án (PTC · FIDIC · PMP · AI)</option>
            <option value="ai">🤖 Chỉ Phương án AI Thực chiến</option>
            <option value="ptc">1️⃣ Chỉ Quy trình PTC Alliance</option>
            <option value="fidic">2️⃣ Chỉ Hợp đồng FIDIC</option>
            <option value="pmp">3️⃣ Chỉ Tiêu chuẩn PMP / PMBOK®</option>
          </select>
          <button class="btn btn-primary btn-xs" data-action="run-ai-plans" data-alert-id="${a.id}" type="button">
            ✨ Chạy AI đề xuất
          </button>
          ${
            plans.length > 0
              ? `<button class="btn btn-outline btn-xs" data-action="toggle-plans" data-alert-id="${a.id}" type="button">
                  ${showPlans ? `▲ Ẩn phương án (${plans.length})` : `💡 Xem phương án đã tạo (${plans.length})`}
                </button>`
              : '<span style="font-size:12px;color:var(--text-soft);">Đang ẩn — chọn chế độ & bấm nút bên cạnh để AI đề xuất (PTC · FIDIC · PMP · AI Thực chiến).</span>'
          }
        </div>
        <button class="btn btn-outline btn-xs" data-action="add-manual-plan" data-alert-id="${a.id}" type="button">+ Thêm phương án thủ công</button>
      </div>

      ${
        showPlans && plans.length > 0
          ? `<div class="plans-section" style="border-top:none;margin-top:10px;padding-top:0;">
              ${plans
                .map(
                  (p) => `
                <div class="plan-card status-${esc(p.status)}">
                  <div class="plan-header">
                    <div>
                      <span class="badge ${p.priority === 'P1' ? 'badge-critical' : 'badge-low'}" style="margin-right:6px;">${esc(p.priority)}</span>
                      ${renderPlanFrameworkBadge(p.title)}
                      <span class="badge badge-neutral" style="margin-right:6px;">${esc(p.strategy_type)}</span>
                      <span class="plan-title">${esc(p.title)}</span>
                    </div>
                    <span class="badge badge-${esc(p.status)}">${LABELS.planStatus[p.status] || p.status}</span>
                  </div>
                  ${
                    Array.isArray(p.steps) && p.steps.length
                      ? `<ol class="plan-steps">${p.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>`
                      : ''
                  }
                  <div class="plan-footer">
                    <div>
                      <span>👤 <strong>${esc(p.assignee || 'Chưa giao')}</strong></span> ·
                      <span>📅 Mục tiêu: <strong>${esc(p.target_date || '—')}</strong></span> ·
                      <span>🎯 ${esc(p.expected_impact || '')}</span>
                    </div>
                    <div class="filter-group">
                      ${
                        p.status === 'proposed'
                          ? `<button class="btn btn-primary btn-xs" data-action="plan-status" data-alert-id="${a.id}" data-plan-id="${p.id}" data-status="approved">✅ Chọn phương án này</button>
                             <button class="btn btn-danger-outline btn-xs" data-action="plan-status" data-alert-id="${a.id}" data-plan-id="${p.id}" data-status="rejected">Bỏ qua</button>`
                          : ''
                      }
                      ${
                        p.status === 'approved'
                          ? `<button class="btn btn-primary btn-xs" data-action="plan-status" data-alert-id="${a.id}" data-plan-id="${p.id}" data-status="executing">Bắt đầu triển khai</button>`
                          : ''
                      }
                      ${
                        p.status === 'approved' || p.status === 'executing'
                          ? `<button class="btn btn-success btn-xs" data-action="plan-status" data-alert-id="${a.id}" data-plan-id="${p.id}" data-status="completed">Hoàn thành</button>`
                          : ''
                      }
                    </div>
                  </div>
                </div>
              `
                )
                .join('')}
            </div>`
          : ''
      }
    </div>
  `;
}

function openEditAlertModal(a, ctx, onSaved) {
  const curCats = Array.isArray(a.categories) && a.categories.length ? a.categories : [a.category];
  const allCats = ['Tiến độ', 'Chi phí', 'Chất lượng', 'Nhà thầu phụ', 'Nhà máy', 'Nhà cung cấp'];

  ctx.openModal(
    `Chỉnh sửa vướng mắc #${a.id}`,
    `
    <form id="edit-alert-form" class="form-grid">
      <div class="form-field full">
        <label class="form-label">Tiêu đề vướng mắc *</label>
        <input class="input" name="title" required value="${esc(a.title)}" />
      </div>
      <div class="form-field">
        <label class="form-label">Dự án</label>
        <input class="input" name="project_name" value="${esc(a.project_name)}" />
      </div>
      <div class="form-field">
        <label class="form-label">Nhóm chính</label>
        <select class="select" name="category">
          ${allCats.map((c) => `<option value="${esc(c)}" ${a.category === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
        </select>
      </div>
      <div class="form-field full">
        <label class="form-label">Gắn nhãn nhiều nhóm (nếu liên quan)</label>
        <div style="display:flex;gap:10px;flex-wrap:wrap;padding:6px 0;">
          ${allCats
            .map(
              (c) => `
            <label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer;">
              <input type="checkbox" name="cat_tags" value="${esc(c)}" ${curCats.includes(c) ? 'checked' : ''} />
              <span>${esc(c)}</span>
            </label>
          `
            )
            .join('')}
        </div>
      </div>
      <div class="form-field">
        <label class="form-label">Mức độ</label>
        <select class="select" name="severity">
          <option value="critical" ${a.severity === 'critical' ? 'selected' : ''}>Nghiêm trọng</option>
          <option value="high" ${a.severity === 'high' ? 'selected' : ''}>Cao</option>
          <option value="medium" ${a.severity === 'medium' ? 'selected' : ''}>Trung bình</option>
          <option value="low" ${a.severity === 'low' ? 'selected' : ''}>Thấp</option>
        </select>
      </div>
      <div class="form-field">
        <label class="form-label">Trạng thái</label>
        <select class="select" name="status">
          <option value="open" ${a.status === 'open' ? 'selected' : ''}>Mới ghi nhận</option>
          <option value="in_progress" ${a.status === 'in_progress' ? 'selected' : ''}>Đang xử lý</option>
          <option value="resolved" ${a.status === 'resolved' ? 'selected' : ''}>Đã khắc phục</option>
          <option value="dismissed" ${a.status === 'dismissed' ? 'selected' : ''}>Đã bỏ qua</option>
        </select>
      </div>
      <div class="form-field">
        <label class="form-label">Số ngày chậm</label>
        <input class="input" type="number" min="0" name="delay_days" value="${Number(a.delay_days || 0)}" />
      </div>
      <div class="form-field">
        <label class="form-label">Người phụ trách</label>
        <input class="input" name="owner" value="${esc(a.owner || '')}" />
      </div>
      <div class="form-field full">
        <label class="form-label">Nội dung vướng mắc thực tế</label>
        <textarea class="textarea" name="root_cause">${esc(a.root_cause || '')}</textarea>
      </div>
      <div class="form-field full">
        <label class="form-label">Tác động dự án</label>
        <textarea class="textarea" style="min-height:56px;" name="impact">${esc(a.impact || '')}</textarea>
      </div>
      <div class="form-field full" style="flex-direction:row;justify-content:space-between;gap:8px;">
        <button type="button" class="btn btn-danger-outline" id="btn-modal-delete-alert">🗑 Xóa mục này</button>
        <div class="filter-group">
          <button type="button" class="btn btn-outline" id="btn-cancel-edit">Hủy</button>
          <button type="submit" class="btn btn-primary">Lưu điều chỉnh</button>
        </div>
      </div>
    </form>
  `
  );

  document.getElementById('btn-cancel-edit').addEventListener('click', ctx.closeModal);
  document.getElementById('btn-modal-delete-alert').addEventListener('click', async () => {
    if (!window.confirm(`Xóa vĩnh viễn vướng mắc #${a.id}?`)) return;
    try {
      await API.deleteAlert(a.id);
      ctx.closeModal();
      ctx.toast(`Đã xóa vướng mắc #${a.id}.`, 'warn');
      await ctx.refreshSidebarBadge();
      onSaved();
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  });
  document.getElementById('edit-alert-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    const catTags = Array.from(form.querySelectorAll('input[name="cat_tags"]:checked')).map((el) => el.value);
    const primaryCat = fd.get('category');
    if (primaryCat && !catTags.includes(primaryCat)) catTags.unshift(primaryCat);
    try {
      await API.updateAlert(a.id, {
        title: fd.get('title'),
        project_name: fd.get('project_name'),
        category: primaryCat,
        categories: catTags,
        severity: fd.get('severity'),
        status: fd.get('status'),
        delay_days: Number(fd.get('delay_days') || 0),
        owner: fd.get('owner'),
        root_cause: fd.get('root_cause'),
        impact: fd.get('impact'),
      });
      ctx.closeModal();
      ctx.toast(`Đã lưu điều chỉnh cho vướng mắc #${a.id}.`, 'success');
      await ctx.refreshSidebarBadge();
      onSaved();
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  });
}

function openManualPlanModal(alertId, ctx, onSaved) {
  ctx.openModal(
    'Thêm phương án xử lý thủ công',
    `
    <form id="manual-plan-form" class="form-grid">
      <div class="form-field full">
        <label class="form-label">Tên phương án xử lý *</label>
        <input class="input" name="title" required placeholder="VD: Bổ sung tổ đội hỗ trợ và chốt giao vải cuốn chiếu" />
      </div>
      <div class="form-field">
        <label class="form-label">Loại chiến lược</label>
        <select class="select" name="strategy_type">
          <option>Khắc phục tức thời</option>
          <option>Điều chỉnh nguồn lực</option>
          <option>Leo thang lãnh đạo</option>
          <option>Phòng ngừa tái diễn</option>
        </select>
      </div>
      <div class="form-field">
        <label class="form-label">Mức ưu tiên</label>
        <select class="select" name="priority">
          <option value="P1">P1 — Khẩn cấp</option>
          <option value="P2">P2 — Quan trọng</option>
          <option value="P3">P3 — Theo dõi</option>
        </select>
      </div>
      <div class="form-field">
        <label class="form-label">Người phụ trách</label>
        <input class="input" name="assignee" placeholder="VD: Phan Minh Trung" />
      </div>
      <div class="form-field">
        <label class="form-label">Ngày mục tiêu</label>
        <input class="input" type="date" name="target_date" />
      </div>
      <div class="form-field full">
        <label class="form-label">Các bước thực hiện (mỗi dòng 1 bước)</label>
        <textarea class="textarea" name="steps" placeholder="Bước 1: ...&#10;Bước 2: ..."></textarea>
      </div>
      <div class="form-field full">
        <label class="form-label">Kết quả kỳ vọng</label>
        <input class="input" name="expected_impact" placeholder="VD: Giải quyết vướng mắc trong 48 giờ" />
      </div>
      <div class="form-field full" style="flex-direction:row;justify-content:flex-end;gap:8px;">
        <button type="button" class="btn btn-outline" id="btn-cancel-plan">Hủy</button>
        <button type="submit" class="btn btn-primary">Lưu phương án</button>
      </div>
    </form>
  `
  );

  document.getElementById('btn-cancel-plan').addEventListener('click', ctx.closeModal);
  document.getElementById('manual-plan-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await API.addManualPlan(alertId, Object.fromEntries(fd.entries()));
      ctx.closeModal();
      ctx.toast('Đã thêm phương án xử lý mới.', 'success');
      onSaved();
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  });
}
