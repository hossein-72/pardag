import { CONSTANTS } from '../shared/constants.js';
import { StorageManager, RELAYED_STORAGE_METHODS } from '../shared/storage.js';

const EXTENSION_ORIGIN = `chrome-extension://${chrome.runtime.id}/`;
const FRAME_PREFIX = `${EXTENSION_ORIGIN}src/frames/`;

chrome.runtime.onInstalled.addListener(async (details) => {
  const current = await chrome.storage.local.get(CONSTANTS.STORAGE_KEYS.ENCRYPTED_CHATS);
  if (!current[CONSTANTS.STORAGE_KEYS.ENCRYPTED_CHATS]) {
    await chrome.storage.local.set({ [CONSTANTS.STORAGE_KEYS.ENCRYPTED_CHATS]: {} });
  }

  if (details.reason === "update") {
    const version = chrome.runtime.getManifest().version;
    if (details.previousVersion && details.previousVersion !== version) {
      await chrome.storage.local.set({
        [CONSTANTS.STORAGE_KEYS.UPDATE_NOTICE]: {
          version,
          previousVersion: details.previousVersion,
          at: Date.now()
        }
      });
    }
  }
});

function isOwnContentScript(sender) {
  return sender && sender.id === chrome.runtime.id;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || !isOwnContentScript(sender)) return false;

  // نوشتن در حافظه از طرف Content Script (تا همه نوشتن‌ها زیر یک قفل مشترک انجام شوند)
  if (request.type === "pardag-storage") {
    if (!RELAYED_STORAGE_METHODS.has(request.method) || !Array.isArray(request.args)) {
      sendResponse({ ok: false, error: "unsupported_method" });
      return false;
    }
    StorageManager[request.method](...request.args).then(
      (result) => sendResponse({ ok: true, result: result === undefined ? null : result }),
      (err) => sendResponse({ ok: false, error: String(err?.message || err) })
    );
    return true;
  }

  // ارتباط قاب‌های محافظت‌شده (نوشتن / خواندن) با Content Script همان تب.
  // صفحه بله نمی‌تواند این پیام‌ها را ببیند یا جعل کند.
  if (request.type === "pardag-frame") {
    const tabId = sender.tab?.id;
    if (!tabId || !String(sender.url || "").startsWith(FRAME_PREFIX)) {
      sendResponse({ ok: false, error: "not_a_frame" });
      return false;
    }
    chrome.tabs
      .sendMessage(tabId, { ...request, frameUrl: sender.url }, { frameId: 0 })
      .then(
        (res) => sendResponse(res || { ok: false, error: "no_response" }),
        (err) => sendResponse({ ok: false, error: String(err?.message || err) })
      );
    return true;
  }

  if (request.action === "open_popup") {
    const uid = request.uid ? String(request.uid).trim() : "";
    const displayName = request.displayName ? String(request.displayName).trim() : "";
    const tab = request.tab ? String(request.tab).trim() : "";

    chrome.storage.local.set(
      {
        pendingOpenUid: uid,
        pendingOpenDisplayName: displayName,
        pendingOpenTab: tab
      },
      () => {
        if (chrome.action && typeof chrome.action.openPopup === "function") {
          chrome.action.openPopup().catch(() => {
            openStandalonePopup(uid, displayName, tab);
          });
        } else {
          openStandalonePopup(uid, displayName, tab);
        }
      }
    );

    sendResponse({ ok: true });
    return false;
  }

  if (request.action === "open_files_page") {
    openFilesWindow(request.downloadId ? { download: String(request.downloadId) } : {});
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

function openStandalonePopup(uid, displayName, tab) {
  const params = new URLSearchParams();
  if (uid) params.set("uid", uid);
  if (displayName) params.set("displayName", displayName);
  if (tab) params.set("tab", tab);

  const queryStr = params.toString() ? `?${params.toString()}` : "";
  const popupUrl = chrome.runtime.getURL(`src/popup/popup.html${queryStr}`);

  chrome.windows.getAll({ populate: true }, (windows) => {
    const existing = windows.find(
      (w) => w.tabs && w.tabs.some((t) => t.url && t.url.includes("src/popup/popup.html"))
    );

    if (existing) {
      chrome.windows.update(existing.id, { focused: true });
      const t = existing.tabs.find((x) => x.url && x.url.includes("src/popup/popup.html"));
      if (t && t.id) chrome.tabs.update(t.id, { url: popupUrl });
    } else {
      chrome.windows.create({
        url: popupUrl,
        type: "popup",
        width: 415,
        height: 600,
        top: 100,
        left: 100
      });
    }
  });
}

function openFilesWindow(params = {}) {
  const query = new URLSearchParams(params).toString();
  chrome.windows.create({
    url: chrome.runtime.getURL(`src/files/files.html${query ? `?${query}` : ""}`),
    type: "popup",
    width: 480,
    height: 620
  });
}

// ---------------------------------------------------------------------------
// رمزگشایی خودکار فایل‌های رمزنگاری‌شده پردگ پس از دانلود
// ---------------------------------------------------------------------------

function baseName(path) {
  return String(path || "").split(/[\\/]/).pop();
}

if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener(async (delta) => {
    if (delta.state?.current !== "complete") return;
    try {
      const [item] = await chrome.downloads.search({ id: delta.id });
      if (!item || !CONSTANTS.FILES.NAME_REGEX.test(baseName(item.filename))) return;
      // فایل‌هایی که خود افزونه ذخیره کرده (نسخه رمزشده برای ارسال دستی) رمزگشایی نمی‌شوند
      if (item.byExtensionId === chrome.runtime.id) return;

      const settings = await StorageManager.getSettings();
      if (!settings.autoDecryptDownloads) return;

      openFilesWindow({ download: String(item.id) });
    } catch (err) {
      console.warn("[Pardag] download watcher failed:", err);
    }
  });
}
