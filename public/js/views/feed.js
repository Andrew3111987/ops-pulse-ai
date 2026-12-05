import API, { esc, fmtTime, LABELS } from '../api.js';

let feedState = { tab: 'messages', channel: '', urgency: '', q: '' };

export async function renderFeed(container, ctx) {
  const [msgRes, erpRes] = await Promise.all([
    API.getMessages({
      ...(feedState.channel ? { channel: feedState.channel } : {}),
      ...(feedState.urgency ? { urgency: feedState.urgency } : {}),
      ...(feedState.q ? { q: feedState.q } : {}),
    }),
    API.getErpItems(),
  ]);

  container.innerHTML = `
    <div class="toolbar">
      <div class="tabs">
        <button class="tab-btn ${feedState.tab === 'messages' ? 'active' : ''}" data-tab="messages">
          💬 Luồng tin đa kênh (${msgRes.items.length})
        </button>
        <button class="tab-btn ${feedState.tab === 'erp' ? 'active' : ''}" data-tab="erp">
          📦 Bảng hạng mục ERP (${erpRes.items.length})
        </button>
      </div>
      <div class="filter-group">
        <button class="btn btn-primary btn-sm" id="btn-new-signal" type="button">+ Ghi nhận nhanh Zalo / Gmail / ERP</button>
      </div>
    </div>

    ${feedState.tab === 'messages' ? renderMessagesTab(msgRes.items) : renderErpTab(erpRes.items)}
  `;

  container.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      feedState.tab = btn.dataset.tab;
      renderFeed(container, ctx);
    });
  });

  container.querySelector('#btn-new-signal').addEventListener('click', () => {
    openQuickSignalModal(ctx, () => renderFeed(container, ctx));
  });

  if (feedState.tab === 'messages') {
    const chEl = container.querySelector('#feed-channel');
    const urgEl = container.querySelector('#feed-urgency');
    const qEl = container.querySelector('#feed-search');
    chEl.addEventListener('change', (e) => {
      feedState.channel = e.target.value;
      renderFeed(container, ctx);
    });
    urgEl.addEventListener('change', (e) => {
      feedState.urgency = e.target.value;
      renderFeed(container, ctx);
    });
    container.querySelector('#feed-search-btn').addEventListener('click', () => {
      feedState.q = qEl.value.trim();
      renderFeed(container, ctx);
    });
    qEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        feedState.q = qEl.value.trim();
        renderFeed(container, ctx);
      }
    });
  }
}

function renderMessagesTab(items) {
  return `
    <div class="card mb-16" style="padding:12px 16px;">
      <div class="filter-group">
        <select class="select" id="feed-channel">
          <option value="" ${!feedState.channel ? 'selected' : ''}>Tất cả kênh (Zalo, Gmail, ERP)</option>
          <option value="zalo" ${feedState.channel === 'zalo' ? 'selected' : ''}>Zalo</option>
          <option value="gmail" ${feedState.channel === 'gmail' ? 'selected' : ''}>Gmail</option>
          <option value="erp" ${feedState.channel === 'erp' ? 'selected' : ''}>ERP</option>
        </select>
        <select class="select" id="feed-urgency">
          <option value="" ${!feedState.urgency ? 'selected' : ''}>Tất cả mức khẩn cấp</option>
          <option value="critical" ${feedState.urgency === 'critical' ? 'selected' : ''}>Khẩn cấp</option>
          <option value="urgent" ${feedState.urgency === 'urgent' ? 'selected' : ''}>Cần xử lý gấp</option>
          <option value="attention" ${feedState.urgency === 'attention' ? 'selected' : ''}>Cần lưu ý</option>
          <option value="normal" ${feedState.urgency === 'normal' ? 'selected' : ''}>Bình thường</option>
        </select>
        <input class="input" id="feed-search" style="min-width:240px;" value="${esc(feedState.q)}" placeholder="Tìm theo dự án, người gửi, nội dung..." />
        <button class="btn btn-outline btn-sm" id="feed-search-btn" type="button">Tìm kiếm</button>
      </div>
    </div>

    <div class="stack">
      ${
        items.length
          ? items
              .map(
                (m) => `
              <div class="feed-item">
                <div class="feed-head">
                  <div class="filter-group">
                    <span class="badge badge-${esc(m.channel)}">${LABELS.channel[m.channel] || m.channel}</span>
                    <span class="badge badge-${esc(m.urgency)}">${LABELS.urgency[m.urgency] || m.urgency}</span>
                    <strong>${esc(m.sender)}</strong>
                    <span style="color:var(--text-soft);font-size:12px;">· ${esc(m.group_or_thread)}</span>
                  </div>
                  <div style="font-size:12px;color:var(--text-soft);">
                    📁 <strong>${esc(m.project_name)}</strong> · ${fmtTime(m.occurred_at)}
                  </div>
                </div>
                <div class="feed-subject">${esc(m.subject)}</div>
                ${
                  Array.isArray(m.attachments) && m.attachments.length
                    ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0;">
                        ${m.attachments
                          .map(
                            (att) =>
                              `<span class="badge badge-neutral" title="${esc(att.excerpt || att.name)}">📎 ${esc(att.name)}${att.size ? ` (${Math.max(1, Math.round(att.size / 1024))} KB)` : ''}${att.has_text ? ' ✓ đã đọc' : ''}</span>`
                          )
                          .join('')}
                      </div>`
                    : ''
                }
                <p class="feed-content">${esc(m.content)}</p>
                ${
                  m.ai_summary
                    ? `<div class="ai-note"><strong>🤖 Tóm tắt AI:</strong> ${esc(m.ai_summary)}</div>`
                    : ''
                }
              </div>
            `
              )
              .join('')
          : '<div class="empty-box">Chưa có tin nhắn phù hợp bộ lọc.</div>'
      }
    </div>
  `;
}

function renderErpTab(items) {
  if (!items.length) {
    return '<div class="empty-box">Chưa có hạng mục ERP nào. Vào mục <strong>Kết nối & Nhập dữ liệu</strong> để import file Excel/CSV hoặc nối ERP API.</div>';
  }
  return `
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Mã</th>
              <th>Hạng mục công việc</th>
              <th>Dự án / Phòng ban</th>
              <th>Phụ trách</th>
              <th>Hạn kế hoạch</th>
              <th>Tiến độ</th>
              <th>Trạng thái</th>
              <th>Ghi chú & Tác động</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map(
                (it) => `
              <tr>
                <td><strong>${esc(it.code)}</strong></td>
                <td>${esc(it.title)}</td>
                <td>
                  <div style="font-weight:600;">${esc(it.project_name)}</div>
                  <div style="font-size:12px;color:var(--text-soft);">${esc(it.department)}</div>
                </td>
                <td>${esc(it.owner || '—')}</td>
                <td>${esc(it.planned_end_date || '—')}</td>
                <td>
                  <span class="progress-bar"><span class="progress-fill" style="width:${Number(it.progress_pct || 0)}%;background:${it.status === 'delayed' ? 'var(--critical)' : it.status === 'completed' ? 'var(--erp)' : 'var(--primary)'};"></span></span>
                  <span>${Number(it.progress_pct || 0)}%</span>
                </td>
                <td>
                  <span class="badge ${it.status === 'delayed' ? 'badge-critical' : it.status === 'at_risk' ? 'badge-medium' : it.status === 'completed' ? 'badge-completed' : 'badge-low'}">
                    ${LABELS.erpStatus[it.status] || it.status}${it.delay_days > 0 ? ` (${it.delay_days} ngày)` : ''}
                  </span>
                </td>
                <td style="max-width:260px;font-size:12.5px;color:var(--text-muted);">
                  ${it.budget_impact ? `<div style="color:var(--high);font-weight:600;">${esc(it.budget_impact)}</div>` : ''}
                  <div>${esc(it.notes || '—')}</div>
                </td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function openQuickSignalModal(ctx, onCreated) {
  ctx.openModal(
    'Ghi nhận nhanh thông tin từ Zalo / Gmail / ERP',
    `
    <form id="quick-signal-form" class="form-grid">
      <div class="form-field">
        <label class="form-label">Kênh nguồn *</label>
        <select class="select" name="channel">
          <option value="zalo">Zalo (Nhóm chat / OA)</option>
          <option value="gmail">Gmail (Email)</option>
          <option value="erp">ERP (Cập nhật tiến độ)</option>
        </select>
      </div>
      <div class="form-field">
        <label class="form-label">Dự án</label>
        <input class="input" name="project_name" placeholder="VD: ODC Đồng Khởi (BRG), WESTIN-MUR, Sonasea Nha Trang" />
      </div>
      <div class="form-field">
        <label class="form-label">Người gửi</label>
        <input class="input" name="sender" placeholder="VD: Nguyễn Văn Hùng (CHT)" required />
      </div>
      <div class="form-field">
        <label class="form-label">Nhóm / Chủ đề</label>
        <input class="input" name="group_or_thread" placeholder="VD: Nhóm Zalo Công trường" />
      </div>
      <div class="form-field full">
        <label class="form-label">Tiêu đề ngắn *</label>
        <input class="input" name="subject" placeholder="VD: Chậm giao tủ điện trung thế 3 ngày" required />
      </div>
      <div class="form-field full">
        <label class="form-label">Nội dung tin nhắn / Email / Ghi chú ERP *</label>
        <textarea class="textarea" name="content" required placeholder="Dán nội dung tin nhắn Zalo hoặc email tại đây. AI sẽ tự động phát hiện chậm trễ và đề xuất phương án xử lý..."></textarea>
      </div>
      <div class="form-field full" style="flex-direction:row;justify-content:flex-end;gap:8px;">
        <button type="button" class="btn btn-outline" id="btn-cancel-sig">Hủy</button>
        <button type="submit" class="btn btn-primary">Lưu & Phân tích AI ngay</button>
      </div>
    </form>
  `
  );

  document.getElementById('btn-cancel-sig').addEventListener('click', ctx.closeModal);
  document.getElementById('quick-signal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Đang phân tích AI...';
    const fd = new FormData(e.target);
    try {
      const res = await API.createMessage({ ...Object.fromEntries(fd.entries()), auto_analyze: true });
      ctx.closeModal();
      const addedAlerts = res.analysis?.alerts_created || 0;
      ctx.toast(
        addedAlerts > 0
          ? `Đã lưu & AI tự động phát hiện ${addedAlerts} cảnh báo chậm trễ kèm phương án xử lý!`
          : 'Đã lưu thông tin và hoàn tất phân tích AI.',
        'success'
      );
      await ctx.refreshSidebarBadge();
      onCreated();
    } catch (err) {
      ctx.toast(err.message, 'error');
      submitBtn.disabled = false;
      submitBtn.textContent = 'Lưu & Phân tích AI ngay';
    }
  });
}
