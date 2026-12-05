const DEFAULT_SERVER = 'http://127.0.0.1:3080';

const serverStatus = document.getElementById('server-status');
const serverStatusText = document.getElementById('server-status-text');
const sourceLabel = document.getElementById('source-label');
const sourceTitle = document.getElementById('source-title');
const sourceMeta = document.getElementById('source-meta');
const projectSelect = document.getElementById('project-select');
const btnSync = document.getElementById('btn-sync');
const btnSyncSingle = document.getElementById('btn-sync-single');
const resultMsg = document.getElementById('result-msg');
const zaloWatchBox = document.getElementById('zalo-watch-box');
const chkAutoWatch = document.getElementById('chk-auto-watch');
const inpServer = document.getElementById('inp-server');
const inpSecret = document.getElementById('inp-secret');
const btnSaveCfg = document.getElementById('btn-save-cfg');
const btnOpenApp = document.getElementById('btn-open-app');
const btnOpenZalo = document.getElementById('btn-open-zalo');
const btnOpenErp = document.getElementById('btn-open-erp');

let activeTabId = null;
let mode = 'none'; // 'zalo' | 'erp' | 'none'
let detectedKey = '';

function showResult(text, ok = true) {
  resultMsg.className = `msg show ${ok ? 'ok' : 'err'}`;
  resultMsg.textContent = text;
}

async function checkServer(url) {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/health`);
    if (res.ok) {
      serverStatus.className = 'status-dot ok';
      serverStatusText.textContent = 'OpsPulse Online';
      return true;
    }
  } catch {
    // offline
  }
  serverStatus.className = 'status-dot err';
  serverStatusText.textContent = 'Chưa bật App';
  return false;
}

async function init() {
  const cfg = await new Promise((resolve) =>
    chrome.storage.local.get(
      { serverUrl: DEFAULT_SERVER, webhookSecret: '', autoWatch: false, projectMap: {}, erpProject: '' },
      resolve
    )
  );
  inpServer.value = cfg.serverUrl || DEFAULT_SERVER;
  inpSecret.value = cfg.webhookSecret || '';
  chkAutoWatch.checked = Boolean(cfg.autoWatch);

  const serverOnline = await checkServer(inpServer.value);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || '';
  activeTabId = tab?.id || null;

  if (url.startsWith('https://chat.zalo.me')) {
    mode = 'zalo';
    zaloWatchBox.classList.remove('hidden');
    btnSyncSingle.classList.remove('hidden');
    sourceLabel.textContent = '💙 Zalo Web (chat.zalo.me)';
    sourceTitle.className = 'source-title';
    btnSync.className = 'btn btn-primary';
    btnSync.textContent = '⚡ Đồng bộ TẤT CẢ các nhóm Zalo';

    chrome.tabs.sendMessage(activeTabId, { type: 'EXTRACT_ZALO_GROUP' }, (res) => {
      if (chrome.runtime.lastError || !res) {
        sourceTitle.textContent = 'Cần tải lại tab Zalo Web';
        sourceMeta.textContent = 'Nhấn Cmd+R trên tab chat.zalo.me một lần sau khi cập nhật Extension.';
        btnSync.disabled = true;
        btnSyncSingle.disabled = true;
        return;
      }
      detectedKey = res.group_name || 'Nhóm Zalo';
      sourceTitle.textContent = `Nhóm đang mở: ${detectedKey}`;
      sourceMeta.textContent = `Nhận diện ${res.visible_groups || 0} nhóm trên thanh bên (${res.messages?.length || 0} tin trong nhóm đang mở). Nhấn nút xanh để tự động quét tất cả các nhóm & đối chiếu với Gmail.`;
      if (cfg.projectMap?.[detectedKey]) projectSelect.value = cfg.projectMap[detectedKey];
      btnSync.disabled = !serverOnline;
      btnSyncSingle.disabled = !serverOnline || !(res.messages && res.messages.length > 0);
    });
    return;
  }

  if (/^https?:\/\/([a-z0-9-]+\.)?alliancevn\.company(\/|$)/i.test(url)) {
    mode = 'erp';
    zaloWatchBox.classList.add('hidden');
    sourceLabel.textContent = '📦 Trang Alliance ERP đang mở';
    sourceTitle.className = 'source-title erp';
    btnSync.className = 'btn btn-primary erp';
    btnSync.textContent = '📦 Đồng bộ bảng ERP này vào OpsPulse AI';

    chrome.tabs.sendMessage(activeTabId, { type: 'EXTRACT_ERP_TABLE' }, (res) => {
      if (chrome.runtime.lastError || !res) {
        sourceTitle.textContent = 'Cần tải lại tab alliancevn.company';
        sourceMeta.textContent = 'Nhấn Cmd+R trên tab alliancevn.company một lần sau khi cập nhật Extension.';
        btnSync.disabled = true;
        return;
      }
      detectedKey = res.page_title || 'Alliance ERP';
      sourceTitle.textContent = detectedKey;
      const rowCount = res.rows?.length || 0;
      const colsPreview = (res.headers || []).slice(0, 5).join(', ');
      sourceMeta.textContent =
        rowCount > 0
          ? `Phát hiện ${rowCount} dòng dữ liệu (${colsPreview}${res.headers?.length > 5 ? '...' : ''})`
          : 'Chưa thấy bảng danh sách nào trên màn hình này — hãy vào mục Tiến độ / Đơn hàng / Công việc.';
      if (cfg.erpProject) projectSelect.value = cfg.erpProject;
      btnSync.disabled = !serverOnline || rowCount === 0;
    });
    return;
  }

  mode = 'none';
  sourceTitle.textContent = 'Chưa mở Zalo hoặc Alliance ERP';
  sourceMeta.textContent =
    'Hãy mở tab chat.zalo.me (để đồng bộ nhóm Zalo) hoặc alliancevn.company (để đồng bộ bảng ERP).';
  btnSync.disabled = true;
}

btnSync.addEventListener('click', async () => {
  if (!activeTabId || mode === 'none') return;
  const origText = btnSync.textContent;
  btnSync.disabled = true;
  btnSync.textContent = '⏳ Đang đẩy dữ liệu & phân tích AI...';

  if (mode === 'zalo') {
    btnSyncSingle.disabled = true;
    chrome.tabs.sendMessage(
      activeTabId,
      { type: 'SYNC_ALL_ZALO_GROUPS', max_groups: 30, groups_only: true },
      (res) => {
        btnSync.disabled = false;
        btnSyncSingle.disabled = false;
        btnSync.textContent = origText;
        if (chrome.runtime.lastError || !res?.ok) {
          showResult(res?.error || 'Không liên lạc được với tab Zalo Web. Hãy tải lại trang (Cmd+R).', false);
          return;
        }
        showResult(
          `✓ Đã quét ${res.groups_synced} nhóm Zalo (+${res.total_ingested} tin mới) & đối chiếu tự động với Gmail (${res.reconcile?.alerts_created || 0} vướng mắc)!`,
          true
        );
      }
    );
  } else if (mode === 'erp') {
    chrome.storage.local.set({ erpProject: projectSelect.value });
    chrome.tabs.sendMessage(
      activeTabId,
      { type: 'SYNC_ERP_NOW', project_name: projectSelect.value },
      (res) => {
        btnSync.disabled = false;
        btnSync.textContent = origText;
        if (chrome.runtime.lastError || !res?.ok) {
          showResult(res?.error || 'Không liên lạc được với tab Alliance ERP. Hãy tải lại trang (Cmd+R).', false);
          return;
        }
        const alerts = res.analysis?.alerts_created || 0;
        showResult(
          `✓ Đã nạp ${res.ingested} hạng mục từ Alliance ERP (${res.delayedCount || 0} chậm/nguy cơ) · AI tạo ${alerts} cảnh báo mới!`,
          true
        );
      }
    );
  }
});

btnSyncSingle.addEventListener('click', () => {
  if (!activeTabId || mode !== 'zalo') return;
  btnSyncSingle.disabled = true;
  btnSyncSingle.textContent = '⏳ Đang đẩy nhóm đang mở...';
  if (detectedKey && projectSelect.value) {
    chrome.storage.local.get({ projectMap: {} }, (cfg) => {
      cfg.projectMap[detectedKey] = projectSelect.value;
      chrome.storage.local.set({ projectMap: cfg.projectMap });
    });
  }
  chrome.tabs.sendMessage(
    activeTabId,
    { type: 'SYNC_NOW', project_name: projectSelect.value },
    (res) => {
      btnSyncSingle.disabled = false;
      btnSyncSingle.textContent = 'Chỉ đồng bộ nhóm đang mở này';
      if (chrome.runtime.lastError || !res?.ok) {
        showResult(res?.error || 'Không thể đồng bộ nhóm này.', false);
        return;
      }
      showResult(`✓ Nhóm "${res.group_name}": +${res.ingested} tin mới đã đồng bộ & đối chiếu!`, true);
    }
  );
});

chkAutoWatch.addEventListener('change', () => {
  const enabled = chkAutoWatch.checked;
  chrome.storage.local.set({ autoWatch: enabled });
  if (activeTabId && mode === 'zalo') {
    chrome.tabs.sendMessage(activeTabId, { type: 'SET_AUTO_WATCH', enabled }, () => {});
  }
});

btnSaveCfg.addEventListener('click', async () => {
  const serverUrl = inpServer.value.trim() || DEFAULT_SERVER;
  const webhookSecret = inpSecret.value.trim();
  await new Promise((resolve) => chrome.storage.local.set({ serverUrl, webhookSecret }, resolve));
  const online = await checkServer(serverUrl);
  showResult(online ? 'Đã lưu cài đặt & kết nối OpsPulse AI!' : 'Đã lưu nhưng chưa kết nối được OpsPulse AI.', online);
});

btnOpenApp.addEventListener('click', () => {
  const url = (inpServer.value.trim() || DEFAULT_SERVER).replace(/\/+$/, '');
  chrome.tabs.create({ url });
});
btnOpenZalo.addEventListener('click', () => chrome.tabs.create({ url: 'https://chat.zalo.me' }));
btnOpenErp.addEventListener('click', () => chrome.tabs.create({ url: 'https://alliancevn.company' }));

init();
