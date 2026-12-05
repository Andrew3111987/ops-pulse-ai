import API, { esc, fmtTime, LABELS } from '../api.js';

const QUICK_PROMPTS = [
  {
    label: '📊 Tóm tắt vướng mắc',
    text: 'Tóm tắt toàn bộ các vướng mắc đang mở theo dự án',
    autoSend: true,
  },
  {
    label: '✏️ Đổi tiêu đề / nội dung',
    text: 'Đổi tiêu đề # thành ',
    autoSend: false,
  },
  {
    label: '📁 Đổi dự án',
    text: 'Đổi dự án # sang ',
    autoSend: false,
  },
  {
    label: '🏷️ Đổi nhóm',
    text: 'Chuyển # sang nhóm Nhà máy',
    autoSend: false,
  },
  {
    label: '🔗 Gộp 2 mục trùng',
    text: 'Gộp # và #',
    autoSend: false,
  },
  {
    label: '🗑 Xóa mục',
    text: 'Xóa #',
    autoSend: false,
  },
  {
    label: '✅ Đã xử lý',
    text: 'Đánh dấu # đã xử lý',
    autoSend: false,
  },
  {
    label: '📝 Thêm vướng mắc',
    text: 'Thêm vướng mắc dự án ODC Đồng Khởi: ',
    autoSend: false,
  },
  {
    label: '📦 Sửa ERP',
    text: 'Cập nhật ERP dự án WESTIN-MUR mã PO26-01: tiến độ 80%, đúng tiến độ',
    autoSend: false,
  },
];

function renderMarkdownLite(text) {
  return esc(text || '')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\n/g, '<br/>');
}

function renderMessageBubble(m) {
  const isUser = m.role === 'user';
  const actions = Array.isArray(m.actions) ? m.actions : [];
  return `
    <div class="chat-row ${isUser ? 'user' : 'assistant'}">
      <div class="chat-bubble ${isUser ? 'user' : 'assistant'}">
        <div class="chat-text">${renderMarkdownLite(m.content)}</div>
        ${
          actions.length
            ? `<div class="chat-actions-box">
                ${actions
                  .map(
                    (a) => `
                  <div class="chat-action-item ${a.ok ? 'ok' : 'err'}" style="justify-content:space-between;">
                    <span style="display:flex;gap:6px;"><span>${a.ok ? '✓' : '✕'}</span><span>${esc(a.summary)}</span></span>
                    ${a.ok && a.route ? `<a href="${esc(a.route)}" style="color:var(--primary);text-decoration:none;white-space:nowrap;margin-left:8px;">Xem →</a>` : ''}
                  </div>
                `
                  )
                  .join('')}
              </div>`
            : ''
        }
        <div class="chat-meta">
          ${isUser ? 'Bạn' : m.engine && m.engine !== 'heuristic' ? `✨ ${esc(m.engine)}` : '🤖 Trợ lý OpsPulse'} · ${fmtTime(m.created_at)}
        </div>
      </div>
    </div>
  `;
}

/**
 * Mount a reusable interactive AI Chat panel inside any container (full page or floating drawer).
 */
export async function mountChatPanel(rootEl, ctx, { compact = false, onDataMutated = null } = {}) {
  const { items } = await API.getChatHistory();

  rootEl.innerHTML = `
    <div class="chat-panel ${compact ? 'compact' : ''}">
      <div class="chat-messages" id="chat-messages-list">
        ${
          items.length
            ? items.map(renderMessageBubble).join('')
            : `<div class="chat-welcome">
                <div style="font-size:15px;font-weight:700;margin-bottom:6px;">🤖 Trợ lý Chat AI Điều chỉnh &amp; Cập nhật App</div>
                <div style="font-size:13px;color:var(--text-muted);line-height:1.55;">
                  Bạn có thể nhắn yêu cầu tiếng Việt tự nhiên để <strong>điều chỉnh trực tiếp mọi thông tin trên ứng dụng</strong>:
                  <ul style="margin:8px 0 0 18px;padding:0;">
                    <li><em>"Đổi tiêu đề #47 thành Defect vách hiệu ứng dãy 3"</em></li>
                    <li><em>"Đổi dự án #47, #48 sang Sonasea Nha Trang"</em></li>
                    <li><em>"Chuyển #40 sang nhóm Nhà máy"</em></li>
                    <li><em>"Gộp #47 và #48"</em> hoặc <em>"Xóa #48"</em></li>
                    <li><em>"Cập nhật #41 giảm trễ còn 10 ngày, phụ trách anh Trung"</em></li>
                    <li><em>"Đổi tên dự án 'Sonasea Nha Trang (Ballroom)' thành 'Sonasea Nha Trang (26036/26041)'"</em></li>
                  </ul>
                </div>
              </div>`
        }
      </div>

      <div class="chat-chips">
        ${QUICK_PROMPTS.map(
          (p, i) =>
            `<button type="button" class="chat-chip" data-prompt-idx="${i}">${esc(p.label)}</button>`
        ).join('')}
      </div>

      <form class="chat-input-bar" id="chat-send-form">
        <textarea
          class="chat-input"
          id="chat-input-box"
          rows="2"
          placeholder="Nhập lệnh cập nhật số liệu hoặc câu hỏi dự án... (Enter để gửi, Shift+Enter xuống dòng)"
        ></textarea>
        <div style="display:flex;flex-direction:column;gap:6px;">
          <button class="btn btn-primary btn-sm" id="chat-send-btn" type="submit">Gửi ↑</button>
          <button class="btn btn-outline btn-xs" id="chat-clear-btn" type="button" title="Xóa lịch sử chat">Xóa</button>
        </div>
      </form>
    </div>
  `;

  const listEl = rootEl.querySelector('#chat-messages-list');
  const inputEl = rootEl.querySelector('#chat-input-box');
  const formEl = rootEl.querySelector('#chat-send-form');
  const sendBtn = rootEl.querySelector('#chat-send-btn');

  listEl.scrollTop = listEl.scrollHeight;

  async function submitText(rawText) {
    const text = rawText.trim();
    if (!text) return;
    inputEl.value = '';
    sendBtn.disabled = true;
    sendBtn.textContent = '...';

    // Remove welcome placeholder if present
    const welcome = listEl.querySelector('.chat-welcome');
    if (welcome) welcome.remove();

    listEl.insertAdjacentHTML(
      'beforeend',
      renderMessageBubble({ role: 'user', content: text, created_at: new Date().toISOString().slice(0, 19) })
    );
    const typingId = 'typing-' + Date.now();
    listEl.insertAdjacentHTML(
      'beforeend',
      `<div class="chat-row assistant" id="${typingId}"><div class="chat-bubble assistant" style="color:var(--text-soft);">⏳ AI đang xử lý &amp; cập nhật số liệu...</div></div>`
    );
    listEl.scrollTop = listEl.scrollHeight;

    try {
      const res = await API.sendChat(text);
      const typingEl = listEl.querySelector(`#${typingId}`);
      if (typingEl) typingEl.remove();
      listEl.insertAdjacentHTML('beforeend', renderMessageBubble(res.message));
      listEl.scrollTop = listEl.scrollHeight;

      if (res.mutated) {
        ctx.toast('Đã cập nhật số liệu trực tiếp từ Chat AI!', 'success');
        await ctx.refreshSidebarBadge();
        if (typeof onDataMutated === 'function') onDataMutated();
      }
    } catch (err) {
      const typingEl = listEl.querySelector(`#${typingId}`);
      if (typingEl) typingEl.remove();
      ctx.toast(err.message, 'error');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Gửi ↑';
      inputEl.focus();
    }
  }

  rootEl.querySelectorAll('.chat-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const p = QUICK_PROMPTS[Number(chip.dataset.promptIdx)];
      if (!p) return;
      if (p.autoSend) {
        submitText(p.text);
      } else {
        inputEl.value = p.text;
        inputEl.focus();
      }
    });
  });

  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    submitText(inputEl.value);
  });

  let isSending = false;
  inputEl.addEventListener('keydown', (e) => {
    // Prevent macOS Vietnamese Telex/VNI IME composition Enter from splitting words!
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!isSending) {
        isSending = true;
        submitText(inputEl.value).finally(() => {
          isSending = false;
        });
      }
    }
  });

  rootEl.querySelector('#chat-clear-btn').addEventListener('click', async () => {
    await API.clearChat();
    mountChatPanel(rootEl, ctx, { compact, onDataMutated });
  });
}

/**
 * Full-page Chat AI view (#chat) with a live reference list of open issues (#ID) on the right.
 */
export async function renderChatPage(container, ctx) {
  const { items: openAlerts } = await API.getAlerts({ status: 'all' });

  container.innerHTML = `
    <div class="grid-2-1" style="align-items:start;">
      <div class="card" style="padding:0;overflow:hidden;">
        <div id="chat-page-mount" style="height:calc(100vh - 170px);min-height:520px;"></div>
      </div>

      <div class="card">
        <div class="card-header" style="margin-bottom:10px;">
          <div>
            <h2 class="card-title">📋 Danh sách mã #ID vướng mắc hiện có</h2>
            <p class="card-subtitle">Bấm vào mã #ID để chèn nhanh vào ô chat cập nhật số liệu</p>
          </div>
        </div>
        <div class="stack" style="gap:8px;max-height:calc(100vh - 250px);overflow-y:auto;">
          ${
            openAlerts.length
              ? openAlerts
                  .map(
                    (a) => `
                  <div class="ref-issue-item" data-insert-id="${a.id}" style="padding:9px 11px;border:1px solid var(--border);border-radius:8px;cursor:pointer;background:var(--surface-subtle);">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:3px;">
                      <strong style="color:var(--primary);">#${a.id} · ${esc(a.project_name)}</strong>
                      <span class="badge badge-${esc(a.status)}">${LABELS.alertStatus[a.status] || a.status}</span>
                    </div>
                    <div style="font-size:12.5px;font-weight:600;color:var(--text);">${esc(a.title.slice(0, 85))}</div>
                    <div style="font-size:11.5px;color:var(--text-soft);margin-top:3px;">
                      ${esc(a.category)}${a.delay_days ? ` · Trễ ${a.delay_days} ngày` : ''}
                    </div>
                  </div>
                `
                  )
                  .join('')
              : '<div style="font-size:13px;color:var(--text-soft);">Chưa có vướng mắc nào.</div>'
          }
        </div>
      </div>
    </div>
  `;

  const mountEl = container.querySelector('#chat-page-mount');
  await mountChatPanel(mountEl, ctx, {
    compact: false,
    onDataMutated: () => renderChatPage(container, ctx),
  });

  container.querySelectorAll('.ref-issue-item').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.insertId;
      const box = mountEl.querySelector('#chat-input-box');
      if (box) {
        box.value = `Cập nhật #${id}: `;
        box.focus();
      }
    });
  });
}
