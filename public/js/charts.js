/**
 * Crisp zero-dependency SVG chart renderers for OpsPulse AI.
 */

export function renderTrendChart(trend = []) {
  if (!trend.length) {
    return '<div class="empty-box">Chưa có dữ liệu 7 ngày gần nhất</div>';
  }
  const width = 520;
  const height = 190;
  const padL = 32;
  const padR = 14;
  const padT = 18;
  const padB = 30;
  const chartW = width - padL - padR;
  const chartH = height - padT - padB;
  const maxVal = Math.max(4, ...trend.map((t) => Math.max(t.messages, t.alerts)));
  const groupW = chartW / trend.length;
  const barW = Math.min(20, groupW * 0.3);

  const gridLines = [0, 0.5, 1]
    .map((ratio) => {
      const y = padT + chartH - ratio * chartH;
      const val = Math.round(ratio * maxVal);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="#e2e8f0" stroke-dasharray="3 3" />
        <text x="${padL - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#64748b">${val}</text>
      `;
    })
    .join('');

  const bars = trend
    .map((t, i) => {
      const cx = padL + i * groupW + groupW / 2;
      const msgH = (t.messages / maxVal) * chartH;
      const alH = (t.alerts / maxVal) * chartH;
      return `
        <rect x="${cx - barW - 2}" y="${padT + chartH - msgH}" width="${barW}" height="${Math.max(2, msgH)}" rx="4" fill="#3b82f6">
          <title>${t.label}: ${t.messages} tín hiệu</title>
        </rect>
        <rect x="${cx + 2}" y="${padT + chartH - alH}" width="${barW}" height="${Math.max(alH > 0 ? 3 : 0, alH)}" rx="4" fill="#ef4444">
          <title>${t.label}: ${t.alerts} cảnh báo chậm</title>
        </rect>
        <text x="${cx}" y="${height - 10}" text-anchor="middle" font-size="10.5" fill="#475569">${t.label}</text>
      `;
    })
    .join('');

  return `
    <svg viewBox="0 0 ${width} ${height}" width="100%" style="max-height: 210px; display: block;">
      ${gridLines}
      ${bars}
    </svg>
    <div style="display:flex;gap:16px;font-size:12px;color:#475569;margin-top:6px;">
      <span style="display:inline-flex;align-items:center;gap:6px;"><span style="width:10px;height:10px;border-radius:3px;background:#3b82f6;"></span>Tín hiệu đa kênh</span>
      <span style="display:inline-flex;align-items:center;gap:6px;"><span style="width:10px;height:10px;border-radius:3px;background:#ef4444;"></span>Cảnh báo chậm trễ</span>
    </div>
  `;
}

export function renderChannelBars(byChannel = { zalo: 0, gmail: 0, erp: 0 }) {
  const total = Math.max(1, (byChannel.zalo || 0) + (byChannel.gmail || 0) + (byChannel.erp || 0));
  const items = [
    { key: 'zalo', label: 'Zalo (Nhóm / OA)', count: byChannel.zalo || 0, color: '#0068ff' },
    { key: 'gmail', label: 'Gmail (Email công việc)', count: byChannel.gmail || 0, color: '#dc2626' },
    { key: 'erp', label: 'ERP (Tiến độ & Mua hàng)', count: byChannel.erp || 0, color: '#059669' },
  ];

  return items
    .map((it) => {
      const pct = Math.round((it.count / total) * 100);
      return `
        <div style="margin-bottom:12px;">
          <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px;">
            <span style="font-weight:600;color:#0f172a;">${it.label}</span>
            <span style="color:#475569;"><strong>${it.count}</strong> (${pct}%)</span>
          </div>
          <div style="height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
            <div style="width:${pct}%;height:100%;background:${it.color};border-radius:999px;"></div>
          </div>
        </div>
      `;
    })
    .join('');
}
