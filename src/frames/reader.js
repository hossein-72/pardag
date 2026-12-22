import { CONSTANTS } from '../shared/constants.js';
import { StorageManager } from '../shared/storage.js';
import { decryptMessage, decryptErrorMessage, trustBadge, TRUST } from '../shared/keys.js';
import { request, postToParent, watchHeight, applyTheme } from './frame-bridge.js';

/**
 * قاب خواننده: یک پیام رمزنگاری‌شده را خودش رمزگشایی و نمایش می‌دهد.
 * متن پیام فقط در همین سند (با مبدأ افزونه) وجود دارد و صفحه بله به آن دسترسی ندارد.
 */

const root = document.getElementById("root");
let context = null;
let lastOk = false;
let running = false;
let rerunRequested = false;

function render(result) {
  root.textContent = "";
  const badge = document.createElement("div");
  const text = document.createElement("div");
  text.className = "text";
  text.dir = "auto";

  if (result.ok) {
    badge.className = result.trust === TRUST.UNCONFIRMED ? "badge unconfirmed" : "badge";
    badge.textContent = trustBadge(result.trust);
    if (result.trust === TRUST.UNCONFIRMED) badge.title = CONSTANTS.MESSAGES.UNCONFIRMED_SENDER_HINT;
    text.textContent = result.plaintext;
    root.append(badge, text);
  } else {
    badge.className = "badge error";
    badge.textContent = decryptErrorMessage(result.error);
    root.append(badge);
    if (result.error === "KEY_UNWRAP_FAILED") {
      const actions = document.createElement("div");
      actions.className = "actions";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "📤 بازیابی پشتیبان";
      btn.onclick = () => chrome.runtime.sendMessage({ action: "open_popup", tab: "keys" }).catch(() => {});
      actions.append(btn);
      root.append(actions);
    }
  }
  postToParent({ type: "pardag-reader-status", ok: Boolean(result.ok) });
}

async function run() {
  if (!context) return;
  if (running) {
    rerunRequested = true;
    return;
  }
  running = true;
  try {
    const [identity, chat, recovered] = await Promise.all([
      StorageManager.getIdentity(),
      StorageManager.getChatConfig(context.messenger, context.uid),
      StorageManager.getRecoveredPeerKeys(context.messenger, context.uid)
    ]);
    const result = await decryptMessage(context.ciphertext, { identity, chat, recovered });
    lastOk = result.ok;
    render(result);
  } catch {
    lastOk = false;
    render({ ok: false, error: "DECRYPT_FAILED" });
  } finally {
    running = false;
    if (rerunRequested) {
      rerunRequested = false;
      run();
    }
  }
}

async function init() {
  watchHeight(document.body);
  const res = await request("reader-init");
  if (!res || !res.ok || !CONSTANTS.isExactCiphertext(res.ciphertext || "")) {
    root.textContent = "";
    return;
  }
  context = res;
  applyTheme(res.style || {});
  await run();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const relevant =
      changes[CONSTANTS.STORAGE_KEYS.IDENTITY] ||
      changes[CONSTANTS.STORAGE_KEYS.RECOVERED_PEER_KEYS] ||
      changes[CONSTANTS.STORAGE_KEYS.ENCRYPTED_CHATS];
    // پیام موفق فقط در صورت تغییر کلیدها دوباره بررسی می‌شود؛ پیام ناموفق با هر تغییر مرتبط
    if (relevant && (!lastOk || changes[CONSTANTS.STORAGE_KEYS.ENCRYPTED_CHATS] || changes[CONSTANTS.STORAGE_KEYS.IDENTITY])) {
      run();
    }
  });
}

init();
