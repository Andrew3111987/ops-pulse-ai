import API, { esc, fmtTime } from '../api.js';

export async function renderIntegrations(container, ctx) {
  const [settingsRes, logsRes] = await Promise.all([API.getSettings(), API.getSyncLogs()]);
  const s = settingsRes.settings || {};
  const c = settingsRes.configured || {};
  const gmail = settingsRes.gmail || {};
  const baseUrl = window.location.origin;

  container.innerHTML = `
    <div class="grid-2">
      <!-- Gemini AI -->
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">✨ Gemini AI Engine</h2>
            <p class="card-subtitle">Phân tích ngữ nghĩa Zalo/Gmail/ERP, phát hiện chậm trễ & sinh phương án xử lý</p>
          </div>
          <span class="badge ${c.gemini_api_key ? 'badge-completed' : 'badge-medium'}">
            ${c.gemini_api_key ? 'Đã kích hoạt Gemini' : 'Chế độ Offline thông minh'}
          </span>
        </div>
        <form id="form-gemini" class="form-grid">
          <div class="form-field full">
            <label class="form-label">Gemini API Key (hỗ trợ cả Google AI Studio <code>AIza...</code> & Vertex AI Express <code>AQ....</code>)</label>
            <input class="input" type="password" name="gemini_api_key" placeholder="${c.gemini_api_key ? esc(s.gemini_api_key) : 'AIzaSy... hoặc AQ.Ab...'}" />
          </div>
          <div class="form-field">
            <label class="form-label">Model Gemini</label>
            <select class="select" name="gemini_model">
              <option value="gemini-3.6-flash" ${(s.gemini_model || 'gemini-3.6-flash') === 'gemini-3.6-flash' ? 'selected' : ''}>gemini-3.6-flash (Khuyên dùng 2026)</option>
              <option value="gemini-3.5-flash" ${s.gemini_model === 'gemini-3.5-flash' ? 'selected' : ''}>gemini-3.5-flash (AI Flash 3.5)</option>
              <option value="gemini-3.5-flash-lite" ${s.gemini_model === 'gemini-3.5-flash-lite' ? 'selected' : ''}>gemini-3.5-flash-lite (Nhẹ · Tiết kiệm)</option>
              <option value="gemini-3-flash-preview" ${s.gemini_model === 'gemini-3-flash-preview' ? 'selected' : ''}>gemini-3-flash-preview (Flash 3 Preview)</option>
              <option value="gemini-3.8-flash" ${s.gemini_model === 'gemini-3.8-flash' ? 'selected' : ''}>gemini-3.8-flash (Flash thế hệ mới)</option>
              <option value="gemini-3-pro-preview" ${s.gemini_model === 'gemini-3-pro-preview' ? 'selected' : ''}>gemini-3-pro-preview (Phân tích chuyên sâu)</option>
              <option value="gemini-2.5-flash" ${s.gemini_model === 'gemini-2.5-flash' ? 'selected' : ''}>gemini-2.5-flash (Cũ — chỉ tài khoản cũ)</option>
            </select>
          </div>
          <div class="form-field">
            <label class="form-label">Tự động đồng bộ nền (mỗi 5 phút)</label>
            <select class="select" name="auto_sync_enabled">
              <option value="false" ${s.auto_sync_enabled !== 'true' ? 'selected' : ''}>Tắt (Đồng bộ khi bấm / Webhook)</option>
              <option value="true" ${s.auto_sync_enabled === 'true' ? 'selected' : ''}>Bật tự động đồng bộ Gmail & ERP API</option>
            </select>
          </div>
          <div class="form-field full" style="flex-direction:row;justify-content:flex-end;gap:8px;">
            <button class="btn btn-outline btn-sm" id="btn-test-gemini" type="button">🧪 Kiểm tra kết nối Gemini</button>
            <button class="btn btn-primary btn-sm" type="submit">Lưu cấu hình AI</button>
          </div>
        </form>
      </div>

      <!-- Gmail OAuth 2.0 -->
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">📧 Kết nối Gmail (OAuth 2.0 API)</h2>
            <p class="card-subtitle">Tự động đọc email dự án, nhà cung cấp, TVGS & Chủ đầu tư</p>
          </div>
          <span class="badge ${gmail.connected ? 'badge-completed' : 'badge-neutral'}">
            ${gmail.connected ? `Đã kết nối: ${esc(gmail.connected_email || 'Gmail')}` : 'Chưa kết nối'}
          </span>
        </div>
        <form id="form-gmail" class="form-grid">
          <div class="form-field">
            <label class="form-label">Google OAuth Client ID</label>
            <input class="input" name="gmail_client_id" value="${esc(s.gmail_client_id || '')}" placeholder="xxxx.apps.googleusercontent.com" />
          </div>
          <div class="form-field">
            <label class="form-label">Google OAuth Client Secret</label>
            <input class="input" type="password" name="gmail_client_secret" placeholder="${c.gmail_client_secret ? esc(s.gmail_client_secret) : 'GOCSPX-...'}" />
          </div>
          <div class="form-field">
            <label class="form-label">Redirect URI (khai báo trên Google Cloud)</label>
            <input class="input" name="gmail_redirect_uri" value="${esc(s.gmail_redirect_uri || `${baseUrl}/api/integrations/gmail/callback`)}" />
          </div>
          <div class="form-field">
            <label class="form-label">Bộ lọc Gmail (Query)</label>
            <input class="input" name="gmail_query" value="${esc(s.gmail_query || 'newer_than:7d')}" placeholder="newer_than:7d OR label:du-an" />
          </div>
          <div class="form-field full" style="flex-direction:row;justify-content:space-between;flex-wrap:wrap;gap:8px;">
            <div class="filter-group">
              <button class="btn btn-outline btn-sm" type="submit">Lưu OAuth</button>
              <button class="btn btn-primary btn-sm" id="btn-gmail-connect" type="button">🔐 Kết nối Google OAuth</button>
            </div>
            <div class="filter-group">
              <button class="btn btn-success btn-sm" id="btn-gmail-sync" type="button" ${gmail.connection_mode === 'oauth' ? '' : 'disabled'} title="${gmail.connection_mode === 'plugin_bridge' ? 'Đang đồng bộ qua Antigravity Gmail Bridge — nhắn trợ lý để đồng bộ đợt mới hoặc nối OAuth bên trái để tự động đồng bộ nền' : ''}">🔄 Đồng bộ Gmail ngay</button>
              ${gmail.connected ? '<button class="btn btn-danger-outline btn-sm" id="btn-gmail-disconnect" type="button">Ngắt kết nối</button>' : ''}
            </div>
          </div>
        </form>
      </div>

      <!-- Zalo Groups (Chrome Extension + Bulk Paste + OA Webhook) -->
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">💙 Lấy tin từ Nhóm Zalo của bạn</h2>
            <p class="card-subtitle">Đồng bộ trực tiếp qua Chrome Extension (chat.zalo.me) hoặc dán nhanh đoạn chat nhóm</p>
          </div>
          <span class="badge badge-zalo">An toàn 100%</span>
        </div>

        <div class="ai-note mb-12" style="margin-top:0;">
          <strong>🧩 Cách 1 — Chrome Extension (1 cú bấm trên chat.zalo.me):</strong>
          <ol style="margin:6px 0 0 18px;padding:0;font-size:12.5px;line-height:1.55;">
            <li>Mở Chrome → gõ <code>chrome://extensions</code> → bật <strong>Developer mode</strong> (góc phải trên).</li>
            <li>Bấm <strong>Load unpacked</strong> → chọn thư mục: <code>/Users/maithao/ops-pulse-app/zalo-chrome-extension</code>.</li>
            <li>Mở <strong>https://chat.zalo.me</strong>, vào bất kỳ nhóm dự án nào → bấm nút <strong>⚡ Đồng bộ OpsPulse AI</strong> ở góc dưới phải!</li>
          </ol>
        </div>

        <form id="form-zalo-paste" class="form-grid mb-16" style="padding:12px;background:var(--surface-subtle);border:1px solid var(--border);border-radius:10px;">
          <div class="form-field full" style="font-size:12.5px;font-weight:700;color:var(--text);">
            📋 Cách 2 — Dán nhanh đoạn trao đổi nhóm Zalo (copy từ Zalo PC / Web)
          </div>
          <div class="form-field">
            <label class="form-label">Tên nhóm Zalo *</label>
            <input class="input" name="group_name" required placeholder="VD: Nhóm BCH ODC Đồng Khởi" />
          </div>
          <div class="form-field">
            <label class="form-label">Dự án</label>
            <select class="select" name="project_name">
              <option value="">Tự nhận diện theo tên nhóm / nội dung</option>
              <option value="ODC Đồng Khởi (BRG)">ODC Đồng Khởi (BRG)</option>
              <option value="WESTIN-MUR (26.074)">WESTIN-MUR (26.074)</option>
              <option value="Sonasea Nha Trang (26036/26041)">Sonasea Nha Trang (26036/26041)</option>
              <option value="Sonasea Nha Trang (Ballroom)">Sonasea Nha Trang (Ballroom)</option>
              <option value="Sailing HL (DA23328)">Sailing HL (DA23328)</option>
              <option value="Dự án SUNNY">Dự án SUNNY</option>
              <option value="Nội bộ PTC / Ban QLDA">Nội bộ PTC / Ban QLDA</option>
            </select>
          </div>
          <div class="form-field full">
            <label class="form-label">Dán nguyên đoạn chat Zalo (hỗ trợ nhiều tin nhắn cùng lúc) *</label>
            <textarea class="textarea" name="raw_text" required placeholder="VD:&#10;[09:15] Anh Trung: Vải bọc ghế 13 hạng mục BMD vẫn chưa về đủ, đang trễ tiến độ bàn giao tầng 1.&#10;[09:20] Chị Thu: Em đang thúc NCC giao đợt 1 trong chiều nay..."></textarea>
          </div>
          <div class="form-field full" style="flex-direction:row;justify-content:flex-end;">
            <button class="btn btn-primary btn-sm" id="btn-zalo-paste-submit" type="submit">✨ Nạp đoạn chat & AI phát hiện chậm trễ</button>
          </div>
        </form>

        <details>
          <summary style="cursor:pointer;font-size:12.5px;font-weight:700;color:var(--text-muted);margin-bottom:10px;">
            ⚙️ Nâng cao: Cấu hình Zalo OA / Bot Webhook (n8n / Make)
          </summary>
          <div class="mb-12" style="margin-top:8px;">
            <div class="form-label" style="margin-bottom:4px;">Endpoint Webhook nhận tin Zalo (POST):</div>
            <div class="code-box">${esc(baseUrl)}/api/webhooks/zalo</div>
          </div>
          <form id="form-zalo" class="form-grid">
            <div class="form-field">
              <label class="form-label">Zalo App ID</label>
              <input class="input" name="zalo_app_id" value="${esc(s.zalo_app_id || '')}" placeholder="1234567890" />
            </div>
            <div class="form-field">
              <label class="form-label">Zalo OA Secret Key (xác thực MAC)</label>
              <input class="input" type="password" name="zalo_oa_secret" placeholder="${c.zalo_oa_secret ? esc(s.zalo_oa_secret) : 'Tùy chọn cho Zalo OA'}" />
            </div>
            <div class="form-field">
              <label class="form-label">Webhook Secret (Header X-Webhook-Secret)</label>
              <input class="input" type="password" name="zalo_webhook_secret" placeholder="${c.zalo_webhook_secret ? esc(s.zalo_webhook_secret) : 'Dùng cho Extension / n8n / Bot'}" />
            </div>
            <div class="form-field">
              <label class="form-label">Zalo OA Access Token (gửi cảnh báo ra)</label>
              <input class="input" type="password" name="zalo_access_token" placeholder="${c.zalo_access_token ? esc(s.zalo_access_token) : 'Tùy chọn'}" />
            </div>
            <div class="form-field full" style="flex-direction:row;justify-content:space-between;flex-wrap:wrap;gap:8px;">
              <button class="btn btn-outline btn-sm" type="submit">Lưu cấu hình Zalo</button>
              <button class="btn btn-outline btn-sm" id="btn-zalo-simulate" type="button">📨 Gửi thử tin Zalo</button>
            </div>
          </form>
        </details>
      </div>

      <!-- ERP Import & Chrome Extension (alliancevn.company) & REST API -->
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">📦 Kết nối Alliance ERP (alliancevn.company)</h2>
            <p class="card-subtitle">Đồng bộ trực tiếp bảng trên alliancevn.company (1 cú bấm), Import Excel/CSV hoặc nối REST API</p>
          </div>
          <a href="/api/integrations/erp/template" class="btn btn-outline btn-xs" download>⬇ Tải file mẫu CSV</a>
        </div>

        <div class="ai-note mb-12" style="margin-top:0;background:var(--erp-soft);border-color:#a7f3d0;color:#065f46;">
          <strong>🧩 Đồng bộ trực tiếp từ trang <code>alliancevn.company</code> (qua Chrome Extension):</strong>
          <ol style="margin:6px 0 0 18px;padding:0;font-size:12.5px;line-height:1.55;">
            <li>Mở <code>chrome://extensions</code> → bấm biểu tượng <strong>Reload ↻</strong> trên tiện ích <strong>OpsPulse AI</strong> (hoặc Load unpacked thư mục <code>/Users/maithao/ops-pulse-app/zalo-chrome-extension</code>).</li>
            <li>Bật FortiClient VPN, mở <strong>https://alliancevn.company</strong> và vào bất kỳ bảng tiến độ / đơn hàng / công việc nào.</li>
            <li>Bấm nút xanh <strong>📦 Đồng bộ ERP → OpsPulse AI</strong> ở góc dưới phải màn hình!</li>
          </ol>
        </div>

        <div class="dropzone mb-12" id="erp-dropzone">
          <input type="file" id="erp-file-input" accept=".xlsx,.csv,.tsv,.json" style="display:none;" />
          <div style="font-weight:700;margin-bottom:4px;">📂 Chọn hoặc kéo thả file ERP (.xlsx, .csv, .json)</div>
          <div style="font-size:12px;color:var(--text-soft);">Tự động nhận diện cột tiếng Việt/Anh, tính ngày chậm trễ & kích hoạt AI đề xuất phương án</div>
        </div>

        <div class="mb-12">
          <div class="form-label" style="margin-bottom:4px;">ERP Webhook URL (POST JSON từ Odoo / MISA / Base.vn / ERP nội bộ):</div>
          <div class="code-box">${esc(baseUrl)}/api/webhooks/erp</div>
        </div>

        <form id="form-erp" class="form-grid">
          <div class="form-field">
            <label class="form-label">ERP Base URL (khi nối REST API)</label>
            <input class="input" name="erp_base_url" value="${esc(s.erp_base_url || '')}" placeholder="https://erp.congty.vn" />
          </div>
          <div class="form-field">
            <label class="form-label">Endpoint tiến độ</label>
            <input class="input" name="erp_tasks_endpoint" value="${esc(s.erp_tasks_endpoint || '/api/tasks')}" />
          </div>
          <div class="form-field">
            <label class="form-label">API Key / Bearer Token</label>
            <input class="input" type="password" name="erp_api_key" placeholder="${c.erp_api_key ? esc(s.erp_api_key) : 'Bearer token...'}" />
          </div>
          <div class="form-field">
            <label class="form-label">ERP Webhook Secret</label>
            <input class="input" type="password" name="erp_webhook_secret" placeholder="${c.erp_webhook_secret ? esc(s.erp_webhook_secret) : 'Header X-ERP-Secret'}" />
          </div>
          <div class="form-field full" style="flex-direction:row;justify-content:space-between;flex-wrap:wrap;gap:8px;">
            <button class="btn btn-outline btn-sm" type="submit">Lưu cổng ERP API</button>
            <button class="btn btn-success btn-sm" id="btn-erp-sync" type="button">🔄 Đồng bộ từ ERP API</button>
          </div>
        </form>
      </div>
    </div>

    <!-- Sync Logs & Data Controls -->
    <div class="card mt-20">
      <div class="card-header">
        <div>
          <h2 class="card-title">Nhật ký đồng bộ & Quản trị dữ liệu</h2>
          <p class="card-subtitle">Theo dõi mọi lượt nhận dữ liệu từ Zalo, Gmail, ERP và phân tích AI</p>
        </div>
        <div class="filter-group">
          <a class="btn btn-outline btn-xs" href="/api/admin/export-backup" download>💾 Xuất sao lưu (.json)</a>
          <button class="btn btn-outline btn-xs" id="btn-import-backup" type="button">📥 Khôi phục từ file (.json)</button>
          <input type="file" id="backup-file-input" accept=".json" style="display:none;" />
          <button class="btn btn-danger-outline btn-xs" id="btn-clear-data" type="button">🗑 Xóa toàn bộ dữ liệu vận hành</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Thời gian</th>
              <th>Kênh</th>
              <th>Chế độ</th>
              <th>Trạng thái</th>
              <th>Bản ghi</th>
              <th>Cảnh báo mới</th>
              <th>Chi tiết</th>
            </tr>
          </thead>
          <tbody>
            ${
              (logsRes.items || []).length
                ? logsRes.items
                    .slice(0, 15)
                    .map(
                      (l) => `
                    <tr>
                      <td style="white-space:nowrap;">${fmtTime(l.created_at)}</td>
                      <td><span class="badge badge-${l.channel === 'ai_batch' ? 'in_progress' : esc(l.channel)}">${esc(l.channel.toUpperCase())}</span></td>
                      <td>${esc(l.mode)}</td>
                      <td><span class="badge ${l.status === 'success' ? 'badge-completed' : l.status === 'warning' ? 'badge-medium' : 'badge-critical'}">${esc(l.status)}</span></td>
                      <td>${l.items_ingested}</td>
                      <td>${l.alerts_created}</td>
                      <td style="color:var(--text-muted);">${esc(l.message)}</td>
                    </tr>
                  `
                    )
                    .join('')
                : '<tr><td colspan="7" style="text-align:center;color:var(--text-soft);">Chưa có nhật ký đồng bộ.</td></tr>'
            }
          </tbody>
        </table>
      </div>
    </div>
  `;

  // Bind settings forms
  const bindSettingsForm = (formId, successMsg) => {
    container.querySelector(`#${formId}`).addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await API.saveSettings(Object.fromEntries(fd.entries()));
        ctx.toast(successMsg, 'success');
        renderIntegrations(container, ctx);
      } catch (err) {
        ctx.toast(err.message, 'error');
      }
    });
  };
  bindSettingsForm('form-gemini', 'Đã lưu cấu hình Gemini AI.');
  bindSettingsForm('form-gmail', 'Đã lưu cấu hình Gmail OAuth.');
  bindSettingsForm('form-zalo', 'Đã lưu cấu hình Zalo Webhook.');
  bindSettingsForm('form-erp', 'Đã lưu cấu hình ERP API.');

  container.querySelector('#btn-test-gemini').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '⏳ Đang kiểm tra...';
    try {
      const res = await API.request('/api/ai/test', { method: 'POST', body: '{}' });
      const epText = res.endpoint ? ` qua ${res.endpoint}` : '';
      ctx.toast(
        res.switched_from
          ? `✓ Đã tự chuyển sang ${res.active_model}${epText} (từ ${res.switched_from}) và lưu cấu hình!`
          : `✓ Kết nối thành công (${res.active_model}${epText})!`,
        'success'
      );
      if (res.switched_from) {
        renderIntegrations(container, ctx);
      }
    } catch (err) {
      ctx.toast(`Gemini Key lỗi: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '🧪 Kiểm tra kết nối Gemini';
    }
  });

  // Gmail OAuth connect / sync / disconnect
  container.querySelector('#btn-gmail-connect').addEventListener('click', async () => {
    try {
      // Save current Gmail form values first
      const fd = new FormData(container.querySelector('#form-gmail'));
      await API.saveSettings(Object.fromEntries(fd.entries()));
      const { url } = await API.getGmailAuthUrl();
      window.location.href = url;
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  });

  container.querySelector('#btn-gmail-sync').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Đang đồng bộ...';
    try {
      const res = await API.syncGmail();
      ctx.toast(`Đồng bộ Gmail xong: +${res.ingested} email mới.`, 'success');
      await ctx.refreshSidebarBadge();
      renderIntegrations(container, ctx);
    } catch (err) {
      ctx.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = '🔄 Đồng bộ Gmail ngay';
    }
  });

  const disBtn = container.querySelector('#btn-gmail-disconnect');
  if (disBtn) {
    disBtn.addEventListener('click', async () => {
      await API.disconnectGmail();
      ctx.toast('Đã ngắt kết nối Gmail.', 'warn');
      renderIntegrations(container, ctx);
    });
  }

  // Bulk Paste Zalo Group Chat
  container.querySelector('#form-zalo-paste').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = container.querySelector('#btn-zalo-paste-submit');
    btn.disabled = true;
    btn.textContent = '⏳ Đang phân tích AI...';
    const fd = new FormData(e.target);
    try {
      const res = await API.importZaloBatch({
        source: 'bulk_paste',
        group_name: fd.get('group_name'),
        project_name: fd.get('project_name'),
        raw_text: fd.get('raw_text'),
      });
      ctx.toast(
        `Đã nạp ${res.ingested} tin từ nhóm "${res.group_name}" · AI ghi nhận ${res.analysis?.alerts_created || 0} cảnh báo mới!`,
        'success'
      );
      await ctx.refreshSidebarBadge();
      renderIntegrations(container, ctx);
    } catch (err) {
      ctx.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = '✨ Nạp đoạn chat & AI phát hiện chậm trễ';
    }
  });

  // Zalo Webhook Simulator
  container.querySelector('#btn-zalo-simulate').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await API.simulateZalo({});
      ctx.toast(
        `Đã nhận tin Zalo mẫu & AI tạo ${res.analysis?.alerts_created || 0} cảnh báo mới kèm phương án xử lý!`,
        'success'
      );
      await ctx.refreshSidebarBadge();
      renderIntegrations(container, ctx);
    } catch (err) {
      ctx.toast(err.message, 'error');
      btn.disabled = false;
    }
  });

  // ERP File Dropzone (CSV / XLSX / JSON)
  const dropzone = container.querySelector('#erp-dropzone');
  const fileInput = container.querySelector('#erp-file-input');
  const handleErpFile = async (file) => {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const base64 = btoa(binary);
      const res = await API.importErp({ filename: file.name, contentBase64: base64 });
      ctx.toast(
        `Import ERP thành công: ${res.ingested} hạng mục (${res.delayedCount} chậm/nguy cơ), AI tạo ${res.analysis?.alerts_created || 0} cảnh báo mới!`,
        'success'
      );
      await ctx.refreshSidebarBadge();
      renderIntegrations(container, ctx);
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  };
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.style.borderColor = 'var(--primary)';
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.style.borderColor = '';
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.style.borderColor = '';
    handleErpFile(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', (e) => handleErpFile(e.target.files[0]));

  // ERP REST API Sync
  container.querySelector('#btn-erp-sync').addEventListener('click', async () => {
    try {
      const res = await API.syncErpApi();
      ctx.toast(`Đồng bộ ERP API thành công: ${res.ingested} hạng mục.`, 'success');
      await ctx.refreshSidebarBadge();
      renderIntegrations(container, ctx);
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  });

  // Import Backup JSON
  const backupInput = container.querySelector('#backup-file-input');
  container.querySelector('#btn-import-backup').addEventListener('click', () => backupInput.click());
  backupInput.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await API.request('/api/admin/import-backup', {
        method: 'POST',
        body: JSON.stringify(parsed),
      });
      ctx.toast(
        `Khôi phục thành công: ${res.messages} tin nhắn, ${res.alerts} vướng mắc, ${res.erp_items} mục ERP!`,
        'success'
      );
      await ctx.refreshSidebarBadge();
      renderIntegrations(container, ctx);
    } catch (err) {
      ctx.toast(`Lỗi nhập file sao lưu: ${err.message}`, 'error');
    }
  });

  // Clear Operational Data
  container.querySelector('#btn-clear-data').addEventListener('click', async () => {
    if (!window.confirm('Xóa toàn bộ tin nhắn, cảnh báo và báo cáo hiện có (giữ nguyên cấu hình kết nối)?')) return;
    await API.clearData();
    ctx.toast('Đã làm sạch dữ liệu vận hành.', 'warn');
    await ctx.refreshSidebarBadge();
    renderIntegrations(container, ctx);
  });
}
