const API = {
  async request(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      throw new Error(data.error || `Lỗi máy chủ (${res.status})`);
    }
    return data;
  },

  getDashboard: () => API.request('/api/dashboard'),
  getMessages: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return API.request(`/api/messages${qs ? '?' + qs : ''}`);
  },
  createMessage: (payload) =>
    API.request('/api/messages', { method: 'POST', body: JSON.stringify(payload) }),
  getErpItems: (status = '') =>
    API.request(`/api/erp/items${status ? '?status=' + encodeURIComponent(status) : ''}`),
  getAlerts: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return API.request(`/api/alerts${qs ? '?' + qs : ''}`);
  },
  updateAlert: (id, payload) =>
    API.request(`/api/alerts/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteAlert: (id) =>
    API.request(`/api/alerts/${id}`, { method: 'DELETE' }),
  deleteAlertsByStatus: (status) =>
    API.request(`/api/alerts?status=${encodeURIComponent(status)}`, { method: 'DELETE' }),
  generateAlertPlans: (id, mode = 'all') =>
    API.request(`/api/alerts/${id}/generate-plans`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  addManualPlan: (alertId, payload) =>
    API.request(`/api/alerts/${alertId}/plans`, { method: 'POST', body: JSON.stringify(payload) }),
  updatePlan: (id, payload) =>
    API.request(`/api/plans/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  analyzeAi: (force = false) =>
    API.request('/api/ai/analyze', {
      method: 'POST',
      body: JSON.stringify({ force_reanalyze_recent: force }),
    }),
  reconcileChannels: () =>
    API.request('/api/ai/reconcile', { method: 'POST', body: '{}' }),
  getChatHistory: () => API.request('/api/chat/history'),
  sendChat: (message) =>
    API.request('/api/chat/send', { method: 'POST', body: JSON.stringify({ message }) }),
  clearChat: () => API.request('/api/chat/clear', { method: 'POST', body: '{}' }),
  getPtcKnowledge: () => API.request('/api/knowledge/ptc'),
  getReports: (type = '') =>
    API.request(`/api/reports${type ? '?type=' + encodeURIComponent(type) : ''}`),
  generateReport: (reportType, date = '') =>
    API.request('/api/reports/generate', {
      method: 'POST',
      body: JSON.stringify({ report_type: reportType, date }),
    }),
  getSettings: () => API.request('/api/settings'),
  saveSettings: (payload) =>
    API.request('/api/settings', { method: 'POST', body: JSON.stringify(payload) }),
  getGmailAuthUrl: () => API.request('/api/integrations/gmail/auth-url'),
  syncGmail: (payload = {}) =>
    API.request('/api/integrations/gmail/sync', { method: 'POST', body: JSON.stringify(payload) }),
  disconnectGmail: () =>
    API.request('/api/integrations/gmail/disconnect', { method: 'POST', body: '{}' }),
  simulateZalo: (payload) =>
    API.request('/api/integrations/zalo/simulate', { method: 'POST', body: JSON.stringify(payload) }),
  importZaloBatch: (payload) =>
    API.request('/api/integrations/zalo/batch', { method: 'POST', body: JSON.stringify(payload) }),
  importErp: (payload) =>
    API.request('/api/integrations/erp/import', { method: 'POST', body: JSON.stringify(payload) }),
  syncErpApi: () =>
    API.request('/api/integrations/erp/sync', { method: 'POST', body: '{}' }),
  getSyncLogs: () => API.request('/api/sync-logs'),
  resetDemo: () => API.request('/api/admin/reset-demo', { method: 'POST', body: '{}' }),
  clearData: () => API.request('/api/admin/clear-data', { method: 'POST', body: '{}' }),
};

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtTime(iso) {
  if (!iso) return '—';
  const s = String(iso).replace('T', ' ').slice(0, 16);
  const [datePart, timePart] = s.split(' ');
  const [y, m, d] = (datePart || '').split('-');
  if (!y || !m || !d) return s;
  return timePart ? `${d}/${m}/${y} ${timePart}` : `${d}/${m}/${y}`;
}

export const LABELS = {
  channel: { zalo: 'Zalo', gmail: 'Gmail', erp: 'ERP' },
  severity: {
    critical: 'Nghiêm trọng',
    high: 'Cao',
    medium: 'Trung bình',
    low: 'Thấp',
  },
  urgency: {
    critical: 'Khẩn cấp',
    urgent: 'Cần xử lý gấp',
    attention: 'Cần lưu ý',
    normal: 'Bình thường',
  },
  alertStatus: {
    open: 'Mới ghi nhận',
    in_progress: 'Đang xử lý',
    resolved: 'Đã khắc phục',
    dismissed: 'Đã bỏ qua',
  },
  planStatus: {
    proposed: 'AI đề xuất',
    approved: 'Đã duyệt',
    executing: 'Đang triển khai',
    completed: 'Hoàn thành',
    rejected: 'Từ chối',
  },
  erpStatus: {
    delayed: 'Chậm tiến độ',
    at_risk: 'Nguy cơ chậm',
    on_track: 'Đúng tiến độ',
    completed: 'Hoàn thành',
  },
};

export default API;
