import API from './api.js?v=12';
import { renderDashboard } from './views/dashboard.js?v=12';
import { renderAlerts } from './views/alerts.js?v=12';
import { renderFeed } from './views/feed.js?v=12';
import { renderReports, setReportPreset } from './views/reports.js?v=12';
import { renderChatPage, mountChatPanel } from './views/chat.js?v=12';
import { renderIntegrations } from './views/integrations.js?v=12';

const ROUTES = {
  dashboard: {
    title: 'Tổng quan điều hành',
    subtitle: 'Giám sát thông tin đa kênh (Zalo, Gmail, ERP) & cảnh báo chậm trễ theo thời gian thực',
    render: renderDashboard,
  },
  alerts: {
    title: 'Vướng mắc Dự án & Cảnh báo',
    subtitle: '6 nhóm: Tiến độ · Chi phí · Chất lượng · Nhà thầu phụ · Nhà máy · Nhà cung cấp (chạy AI đề xuất khi cần)',
    render: renderAlerts,
  },
  feed: {
    title: 'Luồng thông tin Zalo · Gmail · ERP',
    subtitle: 'Toàn bộ tin nhắn, email và bảng hạng mục tiến độ ERP được gom tập trung',
    render: renderFeed,
  },
  reports: {
    title: 'Báo cáo tổng hợp Ngày & Tuần',
    subtitle: 'Tổng hợp tự động bằng AI, xuất Markdown, Excel CSV hoặc In/Lưu PDF cho Ban Giám đốc',
    render: renderReports,
  },
  chat: {
    title: 'Bảng Chat AI Cập nhật Số liệu',
    subtitle: 'Hỏi đáp số liệu dự án & cập nhật trực tiếp vướng mắc, tiến độ, ERP bằng tiếng Việt tự nhiên',
    render: renderChatPage,
  },
  integrations: {
    title: 'Trung tâm Kết nối & Nhập dữ liệu',
    subtitle: 'Thiết lập Gemini AI, Gmail, Zalo (Chrome Extension) và Alliance ERP',
    render: renderIntegrations,
  },
};

const viewRoot = document.getElementById('view-root');
const pageTitle = document.getElementById('page-title');
const pageSubtitle = document.getElementById('page-subtitle');
const navAlertCount = document.getElementById('nav-alert-count');
const sidebarAiStatus = document.getElementById('sidebar-ai-status');
const modalBackdrop = document.getElementById('modal-backdrop');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');

function toast(message, type = 'info') {
  const stack = document.getElementById('toast-stack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3800);
}

function openModal(title, html) {
  modalTitle.textContent = title;
  modalBody.innerHTML = html;
  modalBackdrop.classList.remove('hidden');
}

function closeModal() {
  modalBackdrop.classList.add('hidden');
  modalBody.innerHTML = '';
}

function updateShellMeta(dashData) {
  if (!dashData) return;
  navAlertCount.textContent = String(dashData.kpis?.open_alerts ?? 0);
  const geminiOn = Boolean(dashData.ai_status?.gemini_configured);
  sidebarAiStatus.classList.toggle('connected', geminiOn);
  sidebarAiStatus.innerHTML = `
    <span class="dot"></span>
    <span>${geminiOn ? `Gemini AI (${dashData.ai_status.model})` : 'AI nội bộ (Chưa nhập Gemini Key)'}</span>
  `;
}

async function refreshSidebarBadge() {
  try {
    const dash = await API.getDashboard();
    updateShellMeta(dash);
  } catch {
    // ignore
  }
}

const ctx = { toast, openModal, closeModal, updateShellMeta, refreshSidebarBadge };

function getCurrentRoute() {
  const raw = (window.location.hash || '#dashboard').replace(/^#/, '').split('?')[0];
  return ROUTES[raw] ? raw : 'dashboard';
}

async function navigate(opts = {}) {
  const routeKey = getCurrentRoute();
  const route = ROUTES[routeKey];
  pageTitle.textContent = route.title;
  pageSubtitle.textContent = route.subtitle;

  document.querySelectorAll('#main-nav .nav-item').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === routeKey);
  });

  viewRoot.innerHTML = '<div class="loading-box">Đang tải dữ liệu...</div>';
  try {
    await route.render(viewRoot, ctx, opts);
  } catch (err) {
    viewRoot.innerHTML = `<div class="empty-box" style="color:var(--critical);">Không thể tải trang: ${err.message}</div>`;
  }
}

// Global controls
document.getElementById('modal-close').addEventListener('click', closeModal);
modalBackdrop.addEventListener('click', (e) => {
  if (e.target === modalBackdrop) closeModal();
});

document.getElementById('btn-global-analyze').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = '⏳ Đang phân tích AI...';
  try {
    const res = await API.analyzeAi(false);
    toast(
      `Phân tích xong (${res.engine === 'gemini' ? 'Gemini AI' : 'AI nội bộ'}): ${res.analyzed_messages} tin mới, +${res.alerts_created} cảnh báo.`,
      'success'
    );
    await refreshSidebarBadge();
    await navigate();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ Phân tích AI ngay';
  }
});

document.getElementById('btn-quick-report-daily').addEventListener('click', () => {
  setReportPreset('daily');
  if (getCurrentRoute() === 'reports') {
    navigate({ autoGenerateType: 'daily' });
  } else {
    window.location.hash = '#reports';
    setTimeout(() => navigate({ autoGenerateType: 'daily' }), 40);
  }
});

document.getElementById('btn-quick-report-weekly').addEventListener('click', () => {
  setReportPreset('weekly');
  if (getCurrentRoute() === 'reports') {
    navigate({ autoGenerateType: 'weekly' });
  } else {
    window.location.hash = '#reports';
    setTimeout(() => navigate({ autoGenerateType: 'weekly' }), 40);
  }
});

// Floating Chat AI Drawer wiring
const chatDrawer = document.getElementById('chat-drawer');
const chatDrawerMount = document.getElementById('chat-drawer-mount');
const chatDrawerToggle = document.getElementById('chat-drawer-toggle');
const chatDrawerClose = document.getElementById('chat-drawer-close');

async function openChatDrawer() {
  chatDrawer.classList.remove('hidden');
  chatDrawerToggle.classList.add('hidden');
  await mountChatPanel(chatDrawerMount, ctx, {
    compact: true,
    onDataMutated: () => {
      if (getCurrentRoute() !== 'chat') navigate();
    },
  });
}

function closeChatDrawer() {
  chatDrawer.classList.add('hidden');
  chatDrawerToggle.classList.remove('hidden');
}

chatDrawerToggle.addEventListener('click', openChatDrawer);
chatDrawerClose.addEventListener('click', closeChatDrawer);

window.addEventListener('hashchange', () => {
  if (getCurrentRoute() === 'chat') closeChatDrawer();
  navigate();
});

// Handle OAuth redirect feedback in query string
const qs = new URLSearchParams(window.location.search);
if (qs.get('gmail_connected') === '1') {
  toast('Kết nối tài khoản Gmail OAuth thành công!', 'success');
  window.history.replaceState({}, '', `${window.location.pathname}${window.location.hash || '#integrations'}`);
} else if (qs.get('gmail_error')) {
  toast(`Lỗi kết nối Gmail OAuth: ${qs.get('gmail_error')}`, 'error');
  window.history.replaceState({}, '', `${window.location.pathname}${window.location.hash || '#integrations'}`);
}

refreshSidebarBadge();
navigate();
