(() => {
  'use strict';

  const DEFAULT_SERVER = 'http://127.0.0.1:3080';
  let autoWatchEnabled = false;
  let watchTimer = null;
  let lastDigest = '';
  let syncAllRunning = false;
  let syncAllStopRequested = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function cleanText(str) {
    return String(str || '')
      .replace(/\u200B/g, '')
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function detectGroupName() {
    const selectors = [
      '#header .header-title',
      '.main-title-container .header-title',
      '.thread-chat__title',
      '[data-id="lbl_ChatTitle"]',
      '.header-info .truncate',
      '.conv-item--selected .conv-item-title__name',
      '.msg-item.selected .conv-item-title__name',
      'header .truncate',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const txt = cleanText(el?.textContent || '');
      if (txt && txt.length >= 2 && txt.length <= 120 && !/^Zalo$/i.test(txt)) {
        return txt;
      }
    }
    const title = cleanText(document.title.replace(/^(\(\d+\)\s*)?Zalo\s*[-–|]?\s*/i, ''));
    return title || 'Nhóm Zalo đang mở';
  }

  function extractMessagesFromDom(limit = 50) {
    const groupName = detectGroupName();
    const root =
      document.querySelector('#messageViewScroll') ||
      document.querySelector('#messageView') ||
      document.querySelector('.message-view__scroll') ||
      document.querySelector('[class*="message-view"]') ||
      document.body;

    const itemSelectors = [
      '.chat-item',
      '[data-id^="div_ReceivedMsg"]',
      '[data-id^="div_SentMsg"]',
      '.message-item',
      '.chat-message',
      '.card.pin-react',
    ];

    let nodes = [];
    for (const sel of itemSelectors) {
      const found = Array.from(root.querySelectorAll(sel));
      if (found.length >= 1) {
        nodes = found;
        break;
      }
    }

    const messages = [];
    let lastSender = 'Thành viên nhóm Zalo';
    const seen = new Set();

    for (const node of nodes) {
      const isMe =
        node.classList.contains('me') ||
        Boolean(node.closest('.chat-item.me')) ||
        String(node.getAttribute('data-id') || '').includes('SentMsg');

      const senderEl = node.querySelector(
        '.message-sender-name-content, .card-sender-name, [class*="sender-name"], [data-id*="SenderName"], .truncate.flx'
      );
      let sender = cleanText(senderEl?.textContent || '');
      if (isMe) {
        sender = 'Tôi (Zalo)';
      } else if (sender) {
        lastSender = sender;
      } else {
        sender = lastSender;
      }

      const timeEl = node.querySelector(
        '.card-send-time__sendTime, .card-send-time, [class*="send-time"], [class*="timestamp"], time'
      );
      const timeText = cleanText(timeEl?.textContent || '');

      const rawTextEls = Array.from(
        node.querySelectorAll(
          '.text-message__container, [data-component="message-text-content"], .card--text .text, .msg-text, .text'
        )
      );
      // Keep only outermost non-nested elements so text is never duplicated 2x-3x
      const topTextEls = rawTextEls.filter(
        (el) => !rawTextEls.some((other) => other !== el && other.contains(el))
      );
      let content = '';
      if (topTextEls.length) {
        content = cleanText(
          topTextEls
            .map((el) => el.innerText || el.textContent || '')
            .join('\n')
        );
      } else {
        const clone = node.cloneNode(true);
        clone
          .querySelectorAll(
            '.message-sender-name-content, .card-sender-name, .card-send-time, .card-send-time__sendTime, .msg-reaction-icon, .reaction-bar, button, svg'
          )
          .forEach((el) => el.remove());
        content = cleanText(clone.innerText || clone.textContent || '');
      }

      if (!content || content.length < 2) continue;
      if (/^(Đã gửi|Đã nhận|Đã xem|Hôm nay|Hôm qua|\d{1,2}:\d{2})$/i.test(content)) continue;

      const msgId = node.getAttribute('id') || node.getAttribute('data-id') || '';
      const dedupKey = `${sender}|${timeText}|${content.slice(0, 140)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      messages.push({
        sender,
        content: content.slice(0, 2000),
        time_text: timeText,
        message_id: msgId || undefined,
      });
    }

    return {
      group_name: groupName,
      messages: messages.slice(-limit),
    };
  }

  /**
   * Detect conversation items in Zalo Web's left sidebar.
   */
  function getSidebarItems() {
    const selectors = [
      '#conversationListId .msg-item',
      '.virtualized-scroll .msg-item',
      '.conv-item',
      '.msg-item',
      '[data-id^="div_LastReceivedMsg"]',
    ];
    for (const sel of selectors) {
      const list = Array.from(document.querySelectorAll(sel)).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 30;
      });
      if (list.length > 0) return list;
    }
    return [];
  }

  function getSidebarScroller(sampleItem) {
    const direct =
      document.querySelector('#conversationListId .virtualized-scroll > div') ||
      document.querySelector('#conversationListId [style*="overflow"]') ||
      document.querySelector('#conversationListId');
    if (direct && direct.scrollHeight > direct.clientHeight + 20) return direct;

    let el = sampleItem?.parentElement;
    while (el && el !== document.body) {
      const style = window.getComputedStyle(el);
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  function getConvItemName(item) {
    const nameEl = item.querySelector(
      '.conv-item-title__name, .conv-dbname, [class*="title__name"], [class*="item-title"] .truncate, .truncate'
    );
    return cleanText(nameEl?.textContent || '');
  }

  function isGroupConvItem(item) {
    // 1. Multiple avatars or explicit group/community avatar class in Zalo Web
    if (
      item.querySelector(
        '.group-avatar, .zavatar-group, [class*="group-avt"], [class*="avatar-group"], .fa-group, [class*="community-icon"], [class*="icon-group"]'
      )
    ) {
      return true;
    }
    const imgs = item.querySelectorAll('.zavatar img, [class*="avatar"] img');
    if (imgs.length >= 2) return true;

    // 2. Group chat preview in Zalo Web shows "SenderName: message"
    const bodyEl = item.querySelector('.conv-item-body__action, .conv-message, [class*="item-body"]');
    const bodyText = cleanText(bodyEl?.textContent || '');
    if (/^[^:]{2,32}:\s+/.test(bodyText)) return true;

    // 3. Name explicitly matches group / project naming conventions
    const name = getConvItemName(item);
    if (/(nhóm|group|bch|dự án|du an|ct\s|odc|westin|sonasea|sailing|sunny|ptc|công trường|mua hàng|cung ứng|nhà máy|thi công)/i.test(name)) {
      return true;
    }
    return false;
  }

  async function getConfig() {
    return new Promise((resolve) => {
      chrome.storage.local.get(
        { serverUrl: DEFAULT_SERVER, webhookSecret: '', autoWatch: false, projectMap: {} },
        (items) => resolve(items)
      );
    });
  }

  async function postBatchToServer(cfg, groupName, messages, { projectName = '', skipAnalyze = false } = {}) {
    const serverUrl = (cfg.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.webhookSecret) headers['X-Webhook-Secret'] = cfg.webhookSecret;

    const res = await fetch(`${serverUrl}/api/integrations/zalo/batch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        source: 'chrome_extension',
        group_name: groupName,
        project_name: projectName,
        messages,
        skip_analyze: skipAnalyze,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Lỗi kết nối OpsPulse AI (${res.status})`);
    }
    return data;
  }

  async function reconcileServer(cfg) {
    const serverUrl = (cfg.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.webhookSecret) headers['X-Webhook-Secret'] = cfg.webhookSecret;
    const res = await fetch(`${serverUrl}/api/ai/reconcile`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    return res.json().catch(() => ({}));
  }

  async function syncCurrentGroup(overrideProject = '') {
    const cfg = await getConfig();
    const extracted = extractMessagesFromDom(60);
    if (!extracted.messages.length) {
      return {
        ok: false,
        error: 'Chưa đọc thấy tin nhắn văn bản nào. Hãy chọn 1 nhóm chat trên Zalo Web rồi thử lại.',
      };
    }
    const mappedProject = overrideProject || cfg.projectMap?.[extracted.group_name] || '';
    return postBatchToServer(cfg, extracted.group_name, extracted.messages, {
      projectName: mappedProject,
      skipAnalyze: false,
    });
  }

  /**
   * 1-CLICK SYNC ALL ZALO GROUPS:
   * Automatically scans the left conversation list on chat.zalo.me,
   * visits each Zalo group one by one, pushes all visible messages to OpsPulse AI,
   * and finishes with cross-channel Gmail <-> Zalo reconciliation!
   */
  async function syncAllZaloGroups({ maxGroups = 30, groupsOnly = true } = {}) {
    if (syncAllRunning) {
      return { ok: false, error: 'Đang chạy đồng bộ tất cả các nhóm, vui lòng đợi hoàn tất...' };
    }
    syncAllRunning = true;
    syncAllStopRequested = false;

    const cfg = await getConfig();
    const initialItems = getSidebarItems();
    if (!initialItems.length) {
      syncAllRunning = false;
      return {
        ok: false,
        error: 'Không tìm thấy danh sách hội thoại bên trái Zalo Web. Hãy đảm bảo bạn đã đăng nhập chat.zalo.me.',
      };
    }

    const scroller = getSidebarScroller(initialItems[0]);
    if (scroller) {
      scroller.scrollTop = 0;
      await sleep(350);
    }

    const visited = new Set();
    let groupsSynced = 0;
    let totalIngested = 0;
    let totalSkipped = 0;
    let idleScrolls = 0;

    showProgressBanner('⏳ Đang quét danh sách các nhóm Zalo...', true);

    try {
      while (groupsSynced < maxGroups && !syncAllStopRequested) {
        const items = getSidebarItems();
        let nextTarget = null;
        let nextName = '';

        for (const item of items) {
          const name = getConvItemName(item);
          if (!name || visited.has(name)) continue;
          if (/^(Cloud của tôi|Truyền File|Zalo|OA|Tin nhắn từ người lạ)/i.test(name)) {
            visited.add(name);
            continue;
          }
          if (groupsOnly && !isGroupConvItem(item)) {
            visited.add(name);
            continue;
          }
          nextTarget = item;
          nextName = name;
          break;
        }

        if (!nextTarget) {
          if (!scroller) break;
          const prevTop = scroller.scrollTop;
          scroller.scrollTop = prevTop + Math.max(260, Math.round(scroller.clientHeight * 0.65));
          await sleep(450);
          if (Math.abs(scroller.scrollTop - prevTop) < 5) {
            idleScrolls++;
            if (idleScrolls >= 2) break;
          } else {
            idleScrolls = 0;
          }
          continue;
        }

        visited.add(nextName);
        showProgressBanner(
          `⏳ Đang đồng bộ nhóm ${groupsSynced + 1}: "${nextName}" (đã nạp +${totalIngested} tin mới)...`,
          true
        );

        // Open this group conversation
        nextTarget.click();

        // Wait until header switches to this group (up to 1.4s)
        for (let w = 0; w < 7; w++) {
          await sleep(200);
          const curTitle = detectGroupName();
          if (curTitle && (curTitle === nextName || curTitle.includes(nextName.slice(0, 12)))) {
            break;
          }
        }
        await sleep(350);

        const extracted = extractMessagesFromDom(45);
        if (extracted.messages.length > 0) {
          const finalName = extracted.group_name || nextName;
          const mappedProject = cfg.projectMap?.[finalName] || cfg.projectMap?.[nextName] || '';
          const batchRes = await postBatchToServer(cfg, finalName, extracted.messages, {
            projectName: mappedProject,
            skipAnalyze: true,
          });
          groupsSynced++;
          totalIngested += Number(batchRes.ingested || 0);
          totalSkipped += Number(batchRes.skipped_duplicates || 0);
        }
      }

      // Fallback if strict group heuristic found 0 groups (e.g. Zalo UI update): retry scanning visible chats
      if (groupsSynced === 0 && groupsOnly && !syncAllStopRequested) {
        syncAllRunning = false;
        return syncAllZaloGroups({ maxGroups: Math.min(15, maxGroups), groupsOnly: false });
      }

      showProgressBanner('🔗 Đang đối chiếu thực tế dữ liệu Zalo ↔ Gmail...', false);
      const reconcile = await reconcileServer(cfg);

      const summaryMsg = `✓ Hoàn tất! Đã đồng bộ ${groupsSynced} nhóm Zalo (+${totalIngested} tin mới${totalSkipped ? `, ${totalSkipped} tin trùng` : ''}) & đối chiếu xong với Gmail (${reconcile.alerts_created || 0} vướng mắc, gộp ${reconcile.alerts_merged || 0} tín hiệu).`;
      hideProgressBanner();
      showPageToast(summaryMsg, false);

      return {
        ok: true,
        groups_synced: groupsSynced,
        total_ingested: totalIngested,
        total_skipped: totalSkipped,
        reconcile,
        stopped_early: syncAllStopRequested,
      };
    } catch (err) {
      hideProgressBanner();
      showPageToast(`Lỗi đồng bộ Zalo: ${err.message}`, true);
      return { ok: false, error: err.message };
    } finally {
      syncAllRunning = false;
      syncAllStopRequested = false;
    }
  }

  function showProgressBanner(text, showStop) {
    let el = document.getElementById('opspulse-zalo-progress');
    if (!el) {
      el = document.createElement('div');
      el.id = 'opspulse-zalo-progress';
      Object.assign(el.style, {
        position: 'fixed',
        right: '20px',
        bottom: '74px',
        zIndex: '999999',
        padding: '10px 14px',
        borderRadius: '10px',
        background: '#0f172a',
        color: '#fff',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        fontSize: '12.5px',
        fontWeight: '600',
        boxShadow: '0 8px 24px rgba(15, 23, 42, 0.35)',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        maxWidth: '420px',
      });
      document.body.appendChild(el);
    }
    el.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = text;
    el.appendChild(span);
    if (showStop) {
      const stopBtn = document.createElement('button');
      stopBtn.textContent = '⏹ Dừng';
      Object.assign(stopBtn.style, {
        background: '#ef4444',
        color: '#fff',
        border: 'none',
        borderRadius: '6px',
        padding: '4px 8px',
        fontSize: '11.5px',
        fontWeight: '700',
        cursor: 'pointer',
        flexShrink: '0',
      });
      stopBtn.onclick = () => {
        syncAllStopRequested = true;
      };
      el.appendChild(stopBtn);
    }
  }

  function hideProgressBanner() {
    const el = document.getElementById('opspulse-zalo-progress');
    if (el) el.remove();
  }

  function showPageToast(msg, isError = false) {
    let el = document.getElementById('opspulse-zalo-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'opspulse-zalo-toast';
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
        maxWidth: '380px',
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
    }, 5500);
  }

  function injectFloatingButton() {
    if (document.getElementById('opspulse-zalo-fab')) return;
    const btn = document.createElement('button');
    btn.id = 'opspulse-zalo-fab';
    btn.type = 'button';
    btn.textContent = '⚡ Đồng bộ TẤT CẢ nhóm Zalo';
    Object.assign(btn.style, {
      position: 'fixed',
      right: '20px',
      bottom: '22px',
      zIndex: '999998',
      background: '#1d4ed8',
      color: '#ffffff',
      border: 'none',
      borderRadius: '999px',
      padding: '10px 16px',
      fontSize: '13px',
      fontWeight: '700',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      cursor: 'pointer',
      boxShadow: '0 6px 20px rgba(29, 78, 216, 0.35)',
    });

    btn.addEventListener('click', async () => {
      const prevText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ Đang quét các nhóm...';
      try {
        await syncAllZaloGroups({ maxGroups: 30, groupsOnly: true });
      } finally {
        btn.disabled = false;
        btn.textContent = prevText;
      }
    });

    document.body.appendChild(btn);
  }

  function startOrStopAutoWatch(enabled) {
    autoWatchEnabled = Boolean(enabled);
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    if (!autoWatchEnabled) return;

    watchTimer = setInterval(async () => {
      if (syncAllRunning) return;
      try {
        const extracted = extractMessagesFromDom(30);
        if (!extracted.messages.length) return;
        const last = extracted.messages[extracted.messages.length - 1];
        const digest = `${extracted.group_name}|${extracted.messages.length}|${last.sender}|${last.content.slice(0, 80)}`;
        if (digest === lastDigest) return;
        lastDigest = digest;
        const res = await syncCurrentGroup();
        if (res.ok && res.ingested > 0) {
          showPageToast(`🔄 Tự đồng bộ "${res.group_name}": +${res.ingested} tin mới`);
        }
      } catch {
        // Silent retry
      }
    }, 12000);
  }

  chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
    if (req.type === 'EXTRACT_ZALO_GROUP') {
      const sidebar = getSidebarItems();
      const groupCount = sidebar.filter(isGroupConvItem).length;
      sendResponse({
        ...extractMessagesFromDom(60),
        visible_conversations: sidebar.length,
        visible_groups: groupCount,
      });
      return true;
    }
    if (req.type === 'SYNC_ALL_ZALO_GROUPS') {
      syncAllZaloGroups({ maxGroups: req.max_groups || 30, groupsOnly: req.groups_only !== false })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (req.type === 'SYNC_NOW') {
      syncCurrentGroup(req.project_name || '')
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (req.type === 'SET_AUTO_WATCH') {
      startOrStopAutoWatch(req.enabled);
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });

  setTimeout(async () => {
    injectFloatingButton();
    const cfg = await getConfig();
    if (cfg.autoWatch) startOrStopAutoWatch(true);
  }, 1500);
})();
