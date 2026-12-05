'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppServer } = require('../server/index');

let server;
let baseUrl;

test.before(async () => {
  const app = createAppServer({ dbPath: ':memory:', disableScheduler: true });
  server = app.server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function api(path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

test('GET /api/dashboard returns clean KPIs and 7-day trend structure', async () => {
  const res = await api('/api/dashboard');
  assert.equal(res.status, 200);
  assert.equal(typeof res.json.kpis.total_messages, 'number');
  assert.equal(typeof res.json.kpis.open_alerts, 'number');
  assert.equal(res.json.trend_7d.length, 7);
  assert.equal(typeof res.json.by_channel.zalo, 'number');
  assert.equal(typeof res.json.by_channel.gmail, 'number');
  assert.equal(typeof res.json.by_channel.erp, 'number');
});

test('POST /api/webhooks/zalo ingests live Zalo OA payload and auto-detects delay alert with action plans', async () => {
  const zaloPayload = {
    app_id: '99999',
    event_name: 'user_send_text',
    timestamp: String(Date.now()),
    sender: { id: 'u_123', display_name: 'Đỗ Văn Khoa (Giám sát)' },
    group_name: 'Nhóm Zalo - Gói Thầu Cơ Điện',
    project_name: 'Metro Plaza',
    message: {
      msg_id: 'msg_zalo_test_001',
      text: 'Cảnh báo gấp: Chậm giao lô cáp điện ngầm 5 ngày do kẹt hải quan, có nguy cơ dừng thi công tầng hầm B2!',
    },
  };

  const res = await api('/api/webhooks/zalo', {
    method: 'POST',
    body: JSON.stringify(zaloPayload),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.inserted, true);
  assert.ok(res.json.analysis.alerts_created >= 1);

  // Verify alert exists with 0 auto-generated action plans (plans are strictly on-demand!)
  const alertsRes = await api('/api/alerts');
  const found = alertsRes.json.items.find((a) => a.project_name === 'Metro Plaza');
  assert.ok(found, 'Expected alert for Metro Plaza');
  assert.equal(found.severity, 'critical');
  assert.equal(found.delay_days, 5);
  assert.equal(found.action_plans.length, 0, 'Action plans must stay hidden/empty until user runs AI');

  // Now explicitly run AI to generate action plans on demand
  const genRes = await api(`/api/alerts/${found.id}/generate-plans`, { method: 'POST', body: '{}' });
  assert.equal(genRes.status, 200);
  assert.ok(genRes.json.plans.length >= 1, 'Expected AI-generated plans after explicit trigger');

  // Approve first plan and confirm alert moves to in_progress
  const planId = genRes.json.plans[0].id;
  const patchPlan = await api(`/api/plans/${planId}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'approved' }),
  });
  assert.equal(patchPlan.status, 200);
  assert.equal(patchPlan.json.item.status, 'approved');
});

test('POST /api/integrations/erp/import parses Vietnamese CSV, calculates delay days, and flags ERP alerts', async () => {
  const csv = [
    'Mã,Hạng mục,Dự án,Phòng ban,Phụ trách,Hạn hoàn thành,Tiến độ %,Trạng thái,Tác động chi phí,Ghi chú',
    'ERP-901,Lắp đặt máy phát điện dự phòng 1000kVA,Metro Plaza,Cơ điện,Lê Minh,2020-01-10,50,Chậm tiến độ,Phát sinh 60 triệu,Thiếu phụ kiện chống rung',
    'ERP-902,Sơn nước hoàn thiện hành lang,Metro Plaza,Hoàn thiện,An Bình,2030-12-31,80,Đúng tiến độ,Trong ngân sách,Bình thường',
  ].join('\n');

  const res = await api('/api/integrations/erp/import', {
    method: 'POST',
    body: JSON.stringify({ filename: 'tien_do.csv', contentText: csv }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ingested, 2);
  assert.equal(res.json.delayedCount, 1);

  const erpRes = await api('/api/erp/items');
  const delayedItem = erpRes.json.items.find((i) => i.code === 'ERP-901');
  assert.ok(delayedItem);
  assert.equal(delayedItem.status, 'delayed');
  assert.ok(delayedItem.delay_days > 0);
});

test('POST /api/reports/generate creates Daily and Weekly reports and exports MD + CSV', async () => {
  const daily = await api('/api/reports/generate', {
    method: 'POST',
    body: JSON.stringify({ report_type: 'daily' }),
  });
  assert.equal(daily.status, 201);
  assert.equal(daily.json.item.report_type, 'daily');
  assert.ok(daily.json.item.executive_summary.length > 20);
  assert.ok(daily.json.item.markdown_content.includes('# Báo cáo'));

  const weekly = await api('/api/reports/generate', {
    method: 'POST',
    body: JSON.stringify({ report_type: 'weekly' }),
  });
  assert.equal(weekly.status, 201);
  assert.equal(weekly.json.item.report_type, 'weekly');
  assert.notEqual(weekly.json.item.period_start, weekly.json.item.period_end);

  const mdExport = await api(`/api/reports/${weekly.json.item.id}/export?format=md`);
  assert.equal(mdExport.status, 200);
  assert.ok(mdExport.text.includes('Phương án đề xuất xử lý ưu tiên'));

  const csvRawRes = await fetch(`${baseUrl}/api/reports/${weekly.json.item.id}/export?format=csv`);
  assert.equal(csvRawRes.status, 200);
  const csvBytes = new Uint8Array(await csvRawRes.arrayBuffer());
  assert.deepEqual(Array.from(csvBytes.slice(0, 3)), [0xef, 0xbb, 0xbf]);
  const csvText = new TextDecoder('utf-8').decode(csvBytes);
  assert.ok(csvText.includes('Hạng mục chậm trễ'));
});

test('GET / serves the HTML frontend shell cleanly', async () => {
  const res = await api('/');
  assert.equal(res.status, 200);
  assert.ok(res.text.includes('OpsPulse AI'));
});

test('POST /api/integrations/zalo/batch handles Chrome Extension messages, deduplication, and Bulk Paste', async () => {
  const extRes = await api('/api/integrations/zalo/batch', {
    method: 'POST',
    body: JSON.stringify({
      source: 'chrome_extension',
      group_name: 'Nhóm BCH ODC Đồng Khởi',
      messages: [
        {
          sender: 'Phan Minh Trung',
          time_text: '09:15',
          content: 'Vải bọc ghế cho 13 hạng mục nhà máy BMD chậm giao 4 ngày, cần xử lý gấp!',
        },
        {
          sender: 'Lại Thị Thu',
          time_text: '09:20',
          content: 'Em đã gọi NCC xác nhận giao đợt 1 chiều nay.',
        },
      ],
    }),
  });
  assert.equal(extRes.status, 200);
  assert.equal(extRes.headers.get('access-control-allow-origin'), '*');
  assert.equal(extRes.json.ingested, 2);
  assert.equal(extRes.json.project_name, 'ODC Đồng Khởi (BRG)');

  // Re-sending identical batch must deduplicate cleanly
  const dupRes = await api('/api/integrations/zalo/batch', {
    method: 'POST',
    body: JSON.stringify({
      source: 'chrome_extension',
      group_name: 'Nhóm BCH ODC Đồng Khởi',
      messages: [
        {
          sender: 'Phan Minh Trung',
          time_text: '09:15',
          content: 'Vải bọc ghế cho 13 hạng mục nhà máy BMD chậm giao 4 ngày, cần xử lý gấp!',
        },
      ],
    }),
  });
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.json.ingested, 0);
  assert.equal(dupRes.json.skipped_duplicates, 1);

  // Bulk Paste transcript parsing
  const pasteRes = await api('/api/integrations/zalo/batch', {
    method: 'POST',
    body: JSON.stringify({
      source: 'bulk_paste',
      group_name: 'Nhóm WESTIN-MUR 26.074',
      raw_text: '[10:05] Lại Thị Thu: Mẫu thảm DPA bị chậm 3 ngày so với hẹn.\n[10:08] Đào Lan Anh: Em đang thúc bên DPA gửi mẫu trong hôm nay.',
    }),
  });
  assert.equal(pasteRes.status, 200);
  assert.equal(pasteRes.json.ingested, 2);
  assert.equal(pasteRes.json.project_name, 'WESTIN-MUR (26.074)');
});

test('POST /api/integrations/erp/browser-sync ingests table rows scraped from alliancevn.company', async () => {
  const res = await api('/api/integrations/erp/browser-sync', {
    method: 'POST',
    body: JSON.stringify({
      source_url: 'https://alliancevn.company/projects/odc/orders',
      page_title: 'Đơn hàng sản xuất ODC Đồng Khởi',
      rows: [
        {
          'Mã đơn': 'PO26-3117',
          'Nội dung': 'Giao 13 hạng mục đồ gỗ & vải nhà máy BMD',
          'Người phụ trách': 'Phan Minh Trung',
          'Ngày giao': '2026-11-20',
          'Tiến độ': '40%',
          'Trạng thái': 'Chậm tiến độ',
        },
        {
          'Mã đơn': 'PO26-3118',
          'Nội dung': 'Cấp gạch bổ sung Sonasea Bungalow',
          'Người phụ trách': 'Nguyễn Thanh Tâm',
          'Ngày giao': '2027-01-15',
          'Tiến độ': '85%',
          'Trạng thái': 'Đúng tiến độ',
        },
      ],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.ingested, 2);
  assert.equal(res.json.delayedCount, 1);
  assert.ok((res.json.analysis.alerts_created + (res.json.analysis.alerts_merged || 0)) >= 1);
});

test('Cross-channel reconciliation merges matching Gmail & Zalo signals into one unified issue', async () => {
  await api('/api/messages', {
    method: 'POST',
    body: JSON.stringify({
      channel: 'gmail',
      sender: 'loanttk@bmdfurniture.com',
      project_name: 'ODC Đồng Khởi (BRG)',
      subject: 'ODC_CHẬM TRỄ TIẾN ĐỘ SẢN XUẤT VÀ GIAO HÀNG 22 NGÀY (LẦN 3)',
      content: 'Nhà máy BMD mới nhận đủ vải 1/14 hạng mục, 13 hạng mục còn lại chưa đủ vải sản xuất.',
      auto_analyze: true,
    }),
  });

  await api('/api/integrations/zalo/batch', {
    method: 'POST',
    body: JSON.stringify({
      source: 'chrome_extension',
      group_name: 'Nhóm BCH ODC Đồng Khởi',
      messages: [
        {
          sender: 'Phan Minh Trung',
          time_text: '14:10',
          content: 'Cập nhật thực tế: Nhà máy BMD vẫn đang chờ vải cho 13 hạng mục, cần thúc NCC vải giao ngay trong chiều nay!',
        },
      ],
    }),
  });

  const alertsRes = await api('/api/alerts?category=' + encodeURIComponent('Nhà máy'));
  const bmdAlert = alertsRes.json.items.find((a) => a.project_name === 'ODC Đồng Khởi (BRG)' && /BMD|22 ngày/i.test(`${a.title} ${a.root_cause}`));
  assert.ok(bmdAlert, 'Expected unified BMD issue in Nhà máy category');
  assert.ok(bmdAlert.source_channels.includes('gmail'), 'Expected gmail channel linked');
  assert.ok(bmdAlert.source_channels.includes('zalo'), 'Expected zalo channel linked');
  assert.ok(bmdAlert.channel_evidence.gmail?.length >= 1, 'Expected gmail evidence');
  assert.ok(bmdAlert.channel_evidence.zalo?.length >= 1, 'Expected zalo evidence');
});

test('POST /api/chat/send creates issues, updates live alert numbers & ERP progress via Vietnamese chat', async () => {
  const addRes = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({
      message: 'Thêm vướng mắc dự án WESTIN-MUR: Nhà cung cấp gạch CT-01 thiếu 20m2, chậm 3 ngày, mức Nghiêm trọng, phụ trách chị Thu',
    }),
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.json.mutated, true);
  const createdAction = addRes.json.message.actions.find((a) => a.type === 'create_alert' && a.ok);
  assert.ok(createdAction && createdAction.alert_id);

  // Update the newly created alert via #ID in chat
  const updRes = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({
      message: `Cập nhật #${createdAction.alert_id} giảm trễ còn 1 ngày, đang xử lý`,
    }),
  });
  assert.equal(updRes.status, 200);
  assert.equal(updRes.json.mutated, true);

  const alertsAfter = await api('/api/alerts');
  const updated = alertsAfter.json.items.find((a) => a.id === createdAction.alert_id);
  assert.equal(updated.delay_days, 1);
  assert.equal(updated.status, 'in_progress');

  // Update ERP progress via chat
  const erpChat = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({
      message: 'Cập nhật ERP dự án ODC Đồng Khởi mã PO26-3117 tiến độ 90%, đúng tiến độ',
    }),
  });
  assert.equal(erpChat.status, 200);
  assert.equal(erpChat.json.mutated, true);

  const hist = await api('/api/chat/history');
  assert.equal(hist.status, 200);
  assert.ok(hist.json.items.length >= 6);
});

test('POST /api/chat/send edits title, project, category, merges duplicates, and deletes alerts', async () => {
  const a1 = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: 'Thêm vướng mắc dự án Chung: Defect vách hiệu ứng dãy 3' }),
  });
  const id1 = a1.json.message.actions[0].alert_id;

  const a2 = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: 'Thêm vướng mắc dự án Chung: Trùng defect vách hiệu ứng dãy 3' }),
  });
  const id2 = a2.json.message.actions[0].alert_id;

  // Edit title, project, category via chat
  await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: `Đổi tiêu đề #${id1} thành Defect vách hiệu ứng dãy 3 khu Public` }),
  });
  await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: `Đổi dự án #${id1} sang Sonasea Nha Trang` }),
  });
  await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: `Chuyển #${id1} sang nhóm Chất lượng` }),
  });

  // Merge id2 into id1
  const mergeRes = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: `Gộp #${id1} và #${id2}` }),
  });
  assert.equal(mergeRes.status, 200);
  assert.equal(mergeRes.json.mutated, true);

  let alerts = (await api('/api/alerts')).json.items;
  const kept = alerts.find((a) => a.id === id1);
  assert.ok(kept);
  assert.equal(kept.title, 'Defect vách hiệu ứng dãy 3 khu Public');
  assert.equal(kept.project_name, 'Sonasea Nha Trang (26036/26041)');
  assert.equal(kept.category, 'Chất lượng');
  assert.equal(alerts.find((a) => a.id === id2), undefined);

  // Delete id1 via chat
  const delRes = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: `Xóa #${id1}` }),
  });
  assert.equal(delRes.status, 200);
  alerts = (await api('/api/alerts')).json.items;
  assert.equal(alerts.find((a) => a.id === id1), undefined);
});

test('POST /api/chat/send deletes items older than N days ("xoá khỏi app những thông tin đã quá 3 ngày")', async () => {
  // Insert an old message + alert from 10 days ago
  const oldDate = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 19);
  await api('/api/messages', {
    method: 'POST',
    body: JSON.stringify({
      channel: 'gmail',
      sender: 'old@alliancevn.com',
      project_name: 'ODC Đồng Khởi (BRG)',
      subject: 'Cảnh báo cũ 10 ngày trước',
      content: 'Cảnh báo chậm tiến độ cũ 10 ngày trước cần dọn dẹp',
      occurred_at: oldDate,
      auto_analyze: true,
    }),
  });

  const before = (await api('/api/alerts')).json.items;
  assert.ok(before.some((a) => a.title.includes('Cảnh báo cũ 10 ngày trước')));

  const pruneRes = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: 'xoá khỏi app những thông tin đã quá 3 ngày' }),
  });
  assert.equal(pruneRes.status, 200);
  assert.equal(pruneRes.json.mutated, true);
  assert.equal(pruneRes.json.message.actions[0].type, 'delete_older_than_days');
  assert.equal(pruneRes.json.message.actions[0].ok, true);

  const after = (await api('/api/alerts')).json.items;
  assert.equal(after.some((a) => a.title.includes('Cảnh báo cũ 10 ngày trước')), false);
});

test('PATCH /api/alerts/:id edits all fields and DELETE /api/alerts?status=resolved purges resolved items', async () => {
  const c1 = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: 'Thêm vướng mắc dự án Sailing Hạ Long: Chờ duyệt nghiệm thu tầng 2' }),
  });
  const id1 = c1.json.message.actions[0].alert_id;

  const c2 = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({ message: 'Thêm vướng mắc dự án Oriental Q1: Đề nghị tạm ứng đợt 4' }),
  });
  const id2 = c2.json.message.actions[0].alert_id;

  // Full edit via PATCH /api/alerts/:id
  const patchRes = await api(`/api/alerts/${id1}`, {
    method: 'PATCH',
    body: JSON.stringify({
      title: 'Nghiệm thu tầng 2 Sailing Hạ Long (đã sửa)',
      project_name: 'Sailing Hạ Long (25.328)',
      category: 'Chất lượng',
      categories: ['Chất lượng', 'Tiến độ'],
      delay_days: 2,
      owner: 'Trần Phương Mạnh',
      status: 'resolved',
    }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.item.title, 'Nghiệm thu tầng 2 Sailing Hạ Long (đã sửa)');
  assert.equal(patchRes.json.item.status, 'resolved');

  // Bulk delete resolved alerts
  const purgeRes = await api('/api/alerts?status=resolved', { method: 'DELETE' });
  assert.equal(purgeRes.status, 200);
  assert.ok(purgeRes.json.deleted >= 1);

  // Single delete remaining alert
  const delOne = await api(`/api/alerts/${id2}`, { method: 'DELETE' });
  assert.equal(delOne.status, 200);

  const finalAlerts = (await api('/api/alerts')).json.items;
  assert.equal(finalAlerts.find((a) => a.id === id1), undefined);
  assert.equal(finalAlerts.find((a) => a.id === id2), undefined);
});

test('GET /api/knowledge/ptc and AI action plans cover Alliance PTC, FIDIC contract management & PMP/PMBOK standards', async () => {
  const kbRes = await api('/api/knowledge/ptc');
  assert.equal(kbRes.status, 200);
  assert.equal(kbRes.json.items.length, 6);
  assert.ok(
    kbRes.json.items.every((item) => Array.isArray(item.fidic_clauses) && item.fidic_clauses.length > 0 && Array.isArray(item.pmp_standards) && item.pmp_standards.length > 0),
    'Expected FIDIC clauses and PMP standards for all 6 categories'
  );

  // Create a subcontractor delay issue and generate on-demand PTC + FIDIC + PMP plans
  const createRes = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({
      message: 'Thêm vướng mắc dự án Sonasea Nha Trang: Nhà thầu phụ VINA-VN thiếu nhân lực thi công Ballroom, chậm 6 ngày, mức Nghiêm trọng',
    }),
  });
  const alertId = createRes.json.message.actions[0].alert_id;
  const planRes = await api(`/api/alerts/${alertId}/generate-plans`, { method: 'POST', body: '{}' });
  assert.equal(planRes.status, 200);
  assert.ok(planRes.json.plans.length >= 4, 'Expected 4 proposals (PTC, FIDIC, PMP, AI Thực chiến)');
  const allText = JSON.stringify(planRes.json.plans);
  assert.ok(/QT-QLDA-01|QT\/2026|BM-01|BM-02|BM-06/i.test(allText), 'Expected official Alliance PTC procedure & form codes in generated plans');
  assert.ok(/FIDIC|Sub-Clause/i.test(allText), 'Expected FIDIC contract clauses in generated plans');
  assert.ok(/PMP|PMBOK/i.test(allText), 'Expected PMP/PMBOK project management techniques in generated plans');
  assert.ok(/AI Đề xuất Thực chiến/i.test(allText), 'Expected 4th AI tactical proposal in generated plans');

  // Single-mode generation for AI tactical plan only
  const aiOnlyRes = await api(`/api/alerts/${alertId}/generate-plans`, {
    method: 'POST',
    body: JSON.stringify({ mode: 'ai' }),
  });
  assert.equal(aiOnlyRes.status, 200);
  assert.equal(aiOnlyRes.json.plans.length, 1);
  assert.ok(/AI Đề xuất Thực chiến/i.test(aiOnlyRes.json.plans[0].title));

  // Ask Chat AI about FIDIC & PMP for schedule delay
  const qaRes = await api('/api/chat/send', {
    method: 'POST',
    body: JSON.stringify({
      message: 'Theo FIDIC và PMP xử lý chậm tiến độ thế nào?',
    }),
  });
  assert.equal(qaRes.status, 200);
  assert.ok(/FIDIC|Sub-Clause/i.test(qaRes.json.message.content), 'Expected Chat AI reply to cite FIDIC');
  assert.ok(/PMP|PMBOK/i.test(qaRes.json.message.content), 'Expected Chat AI reply to cite PMP/PMBOK');
});

test('POST /api/integrations/gmail/import-batch filters non-project noise and extracts email attachment contents', async () => {
  const csvSample = Buffer.from(
    'Hạng mục,Nhà máy,Tình trạng,Chậm ngày\nGhế sofa sảnh ODC,BMD,Chưa có vải bọc,7 ngày\nBàn ăn tầng 1,BMD,Chờ duyệt mẫu gỗ,4 ngày',
    'utf8'
  ).toString('base64');

  const res = await api('/api/integrations/gmail/import-batch', {
    method: 'POST',
    body: JSON.stringify({
      connected_email: 'andrew3111987@gmail.com',
      mode: 'apps_script',
      emails: [
        {
          external_id: 'gmail_noise_promo_1',
          sender: 'Shopee <promo@shopee.vn>',
          subject: 'Flash sale giảm giá 50% voucher hôm nay',
          body: 'Mua sắm ngay ưu đãi cực sốc',
          date: new Date().toISOString(),
        },
        {
          external_id: 'gmail_proj_att_1',
          sender: 'Nguyen Trung Hieu <hieu.nguyen@alliancevn.com>',
          subject: 'ODC Đồng Khởi - Gửi bảng theo dõi tiến độ nhà máy BMD',
          body: 'Gửi anh file tiến độ chi tiết đính kèm.',
          date: new Date().toISOString(),
          attachments: [
            {
              name: 'Tien_do_ODC_BMD.csv',
              content_type: 'text/csv',
              size: 160,
              content_base64: csvSample,
            },
          ],
        },
      ],
    }),
  });

  assert.equal(res.status, 200);
  assert.equal(res.json.filtered_out, 1);
  assert.equal(res.json.ingested, 1);
  assert.equal(res.json.attachments_parsed, 1);

  const msgs = (await api('/api/messages?channel=gmail')).json.items;
  const imported = msgs.find((m) => m.external_id === 'gmail_proj_att_1');
  assert.ok(imported, 'Expected project email to be ingested');
  assert.ok(imported.content.includes('📎 FILE ĐÍNH KÈM'), 'Expected formatted attachment block in message content');
  assert.ok(imported.content.includes('Ghế sofa sảnh ODC'), 'Expected parsed CSV attachment text in message content');
  assert.equal(imported.attachments.length, 1);
  assert.equal(imported.attachments[0].name, 'Tien_do_ODC_BMD.csv');
  assert.equal(imported.attachments[0].has_text, true);
  assert.equal(msgs.find((m) => m.external_id === 'gmail_noise_promo_1'), undefined);
});

test('Gemini endpoint auto-routing selects Vertex AI Express for AQ. keys and AI Studio for AIza keys', () => {
  const { buildGeminiEndpoints } = require('../server/services/ai-engine');
  const aqEps = buildGeminiEndpoints('AQ.TestVertexExpressKey');
  assert.equal(aqEps[0].id, 'vertex_express');
  assert.ok(aqEps[0].buildUrl('gemini-3.6-flash').includes('aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.6-flash:generateContent'));
  assert.equal(aqEps[0].headers['x-goog-api-key'], 'AQ.TestVertexExpressKey');

  const studioEps = buildGeminiEndpoints('AIzaSyTestStudioKey');
  assert.equal(studioEps[0].id, 'ai_studio');
  assert.ok(studioEps[0].buildUrl('gemini-3.6-flash').includes('generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent'));
});
