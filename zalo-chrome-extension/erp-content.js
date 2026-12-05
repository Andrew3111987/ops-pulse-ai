(() => {
  'use strict';

  const DEFAULT_SERVER = 'http://127.0.0.1:3080';

  function cleanText(str) {
    return String(str || '')
      .replace(/\u200B/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function extractFromHtmlTables(maxRows = 200) {
    const candidates = [];

    // 1. Standard <table> (Odoo .o_list_table, Bootstrap, ERPNext, custom HTML tables)
    const tables = Array.from(document.querySelectorAll('table')).filter(isVisible);
    for (const table of tables) {
      let headerCells = Array.from(table.querySelectorAll('thead th, thead td'));
      let bodyRows = Array.from(table.querySelectorAll('tbody tr')).filter(isVisible);

      // Ant Design / ElementUI split-header tables: header sits in a sibling .ant-table-header / .el-table__header
      if (headerCells.length === 0 && bodyRows.length > 0) {
        const wrapper = table.closest('.ant-table, .el-table, .v-data-table, .table-responsive, .o_list_renderer');
        if (wrapper) {
          headerCells = Array.from(wrapper.querySelectorAll('thead th, .ant-table-thead th, .el-table__header th'));
        }
      }
      if (headerCells.length === 0) {
        const firstRow = table.querySelector('tr');
        if (firstRow) {
          headerCells = Array.from(firstRow.querySelectorAll('th, td'));
          bodyRows = Array.from(table.querySelectorAll('tr')).slice(1).filter(isVisible);
        }
      }

      const headers = headerCells.map((th, idx) => cleanText(th.innerText || th.textContent) || `Cot_${idx + 1}`);
      if (bodyRows.length === 0 || headers.length < 2) continue;

      const rows = [];
      for (const tr of bodyRows.slice(0, maxRows)) {
        const cells = Array.from(tr.querySelectorAll('td, th'));
        if (cells.length < 2) continue;
        const obj = {};
        let nonEmpty = 0;
        cells.forEach((td, i) => {
          const key = headers[i] || `Cot_${i + 1}`;
          if (/^(\s*|#|chọn|select|action|thao tác)$/i.test(key)) return;
          const val = cleanText(td.innerText || td.textContent);
          if (val) {
            obj[key] = val;
            nonEmpty++;
          }
        });
        if (nonEmpty >= 2) rows.push(obj);
      }

      if (rows.length > 0) {
        candidates.push({ headers: headers.filter(Boolean), rows, score: rows.length * headers.length });
      }
    }

    // 2. ARIA Grid / AG-Grid / Div-based ERP tables
    const grids = Array.from(document.querySelectorAll('[role="grid"], [role="table"], .ag-root')).filter(isVisible);
    for (const grid of grids) {
      const headerEls = Array.from(grid.querySelectorAll('[role="columnheader"], .ag-header-cell-text'));
      const headers = headerEls.map((h, i) => cleanText(h.innerText || h.textContent) || `Cot_${i + 1}`);
      const rowEls = Array.from(grid.querySelectorAll('[role="row"], .ag-row')).filter((r) => {
        return isVisible(r) && !r.querySelector('[role="columnheader"]');
      });
      const rows = [];
      for (const r of rowEls.slice(0, maxRows)) {
        const cells = Array.from(r.querySelectorAll('[role="gridcell"], [role="cell"], .ag-cell'));
        if (cells.length < 2) continue;
        const obj = {};
        let nonEmpty = 0;
        cells.forEach((c, i) => {
          const key = headers[i] || `Cot_${i + 1}`;
          const val = cleanText(c.innerText || c.textContent);
          if (val) {
            obj[key] = val;
            nonEmpty++;
          }
        });
        if (nonEmpty >= 2) rows.push(obj);
      }
      if (rows.length > 0) {
        candidates.push({ headers, rows, score: rows.length * Math.max(2, headers.length) });
      }
    }

    // 3. Odoo / ERP Kanban cards fallback if no table found
    if (!candidates.length) {
      const cards = Array.from(
        document.querySelectorAll('.o_kanban_record, [class*="kanban-card"], [class*="task-card"]')
      ).filter(isVisible);
      const rows = [];
      for (const card of cards.slice(0, maxRows)) {
        const txt = cleanText(card.innerText || card.textContent);
        if (txt.length < 6) continue;
        const heading = cleanText(
          card.querySelector('strong, h3, h4, .o_kanban_record_title, [class*="title"]')?.textContent || txt.slice(0, 90)
        );
        rows.push({ 'Hạng mục': heading, 'Ghi chú': txt.slice(0, 350) });
      }
      if (rows.length > 0) {
        candidates.push({ headers: ['Hạng mục', 'Ghi chú'], rows, score: rows.length * 2 });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0] || { headers: [], rows: [] };

    const headingEl = document.querySelector(
      '.o_control_panel .breadcrumb-item.active, .ant-page-header-heading-title, h1, h2, .page-title'
    );
    const pageTitle = cleanText(headingEl?.textContent || document.title || 'Alliance ERP');

    return {
      source_url: window.location.href,
      page_title: pageTitle,
      table_count: candidates.length,
      headers: best.headers,
      rows: best.rows,
    };
  }

  async function getConfig() {
    return new Promise((resolve) => {
      chrome.storage.local.get(
        { serverUrl: DEFAULT_SERVER, webhookSecret: '', erpProject: '' },
        (items) => resolve(items)
      );
    });
  }

  async function syncErpTable(overrideProject = '') {
    const cfg = await getConfig();
    const extracted = extractFromHtmlTables(200);
    if (!extracted.rows.length) {
      return {
        ok: false,
        error:
          'Chưa thấy bảng dữ liệu nào trên màn hình ERP này. Hãy mở trang danh sách tiến độ / đơn hàng / công việc rồi bấm lại.',
      };
    }

    const serverUrl = (cfg.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.webhookSecret) headers['X-ERP-Secret'] = cfg.webhookSecret;

    const res = await fetch(`${serverUrl}/api/integrations/erp/browser-sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        source_url: extracted.source_url,
        page_title: extracted.page_title,
        project_name: overrideProject || cfg.erpProject || '',
        headers: extracted.headers,
        rows: extracted.rows,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.error || `Lỗi gửi về OpsPulse AI (${res.status})` };
    }
    return data;
  }

  function showErpToast(msg, isError = false) {
    let el = document.getElementById('opspulse-erp-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'opspulse-erp-toast';
      Object.assign(el.style, {
        position: 'fixed',
        right: '20px',
        bottom: '74px',
        zIndex: '999999',
        padding: '10px 14px',
        borderRadius: '10px',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        fontSize: '13px',
        fontWeight: '600',
        color: '#fff',
        boxShadow: '0 8px 24px rgba(15, 23, 42, 0.25)',
        maxWidth: '360px',
        transition: 'opacity 0.25s',
      });
      document.body.appendChild(el);
    }
    el.style.background = isError ? '#b91c1c' : '#065f46';
    el.style.opacity = '1';
    el.textContent = msg;
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => {
      el.style.opacity = '0';
    }, 4500);
  }

  function injectErpFloatingButton() {
    if (document.getElementById('opspulse-erp-fab')) return;
    const btn = document.createElement('button');
    btn.id = 'opspulse-erp-fab';
    btn.type = 'button';
    btn.textContent = '📦 Đồng bộ ERP → OpsPulse AI';
    Object.assign(btn.style, {
      position: 'fixed',
      right: '20px',
      bottom: '22px',
      zIndex: '999998',
      background: '#059669',
      color: '#ffffff',
      border: 'none',
      borderRadius: '999px',
      padding: '10px 16px',
      fontSize: '13px',
      fontWeight: '700',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      cursor: 'pointer',
      boxShadow: '0 6px 20px rgba(5, 150, 105, 0.35)',
    });

    btn.addEventListener('click', async () => {
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ Đang đồng bộ ERP...';
      try {
        const res = await syncErpTable();
        if (res.ok) {
          const alerts = res.analysis?.alerts_created || 0;
          showErpToast(
            `✓ Đã nạp ${res.ingested} hạng mục ERP (${res.delayedCount || 0} chậm/nguy cơ)${alerts ? ` · AI tạo ${alerts} cảnh báo!` : ''}`
          );
        } else {
          showErpToast(res.error || 'Không thể đồng bộ bảng ERP', true);
        }
      } catch (err) {
        showErpToast(`Không kết nối được OpsPulse AI (http://127.0.0.1:3080): ${err.message}`, true);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });

    document.body.appendChild(btn);
  }

  chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
    if (req.type === 'EXTRACT_ERP_TABLE') {
      sendResponse(extractFromHtmlTables(200));
      return true;
    }
    if (req.type === 'SYNC_ERP_NOW') {
      syncErpTable(req.project_name || '')
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    return false;
  });

  setTimeout(() => {
    injectErpFloatingButton();
  }, 1200);
})();
