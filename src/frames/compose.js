import { CONSTANTS } from '../shared/constants.js';
import { StorageManager } from '../shared/storage.js';
import { decryptMessage, encryptForChat } from '../shared/keys.js';
import { sendPermission, sendBlockedMessage, getOwnOutstandingSession } from '../shared/handshake.js';
import { encryptFile, describeFileError } from '../shared/files.js';
import { request, postToParent, watchHeight, applyTheme } from './frame-bridge.js';

/**
 * قاب نوشتن محافظت‌شده.
 * متن تایپ‌شده فقط در همین سند (مبدأ افزونه) وجود دارد؛ رمزنگاری همین‌جا انجام می‌شود
 * و فقط متن رمزشده به صفحه بله داده می‌شود.
 */

const $ = (id) => document.getElementById(id);
const input = $("input");
const sendBtn = $("btn-send");
const fileInput = $("file-input");

let ctx = null;
let chat = null;
let identity = null;
let permission = { ok: false, reason: "no_config" };
let sending = false;
let draftTimer = null;
let ttlMs = CONSTANTS.KEY_EXCHANGE_TTL_MS;
let basePlaceholder = "";

function draftKey() {
  return StorageManager.composeDraftKey(ctx.messenger, ctx.uid);
}

function autoGrow() {
  input.style.height = "auto";
  input.style.height = `${Math.min(160, input.scrollHeight)}px`;
}

function updateSendButton() {
  sendBtn.disabled = sending || !permission.ok || !input.value.trim();
}

let statusTimer = null;
function setStatus(text, { error = false, actions = [], sticky = false } = {}) {
  const bar = $("status-bar");
  clearTimeout(statusTimer);
  // اعلان‌های موفقیت پس از چند ثانیه بسته می‌شوند تا قاب به اندازه کادر بله برگردد
  if (text && !error && !sticky && !/\.\.\.$/.test(text)) {
    statusTimer = setTimeout(() => setStatus(""), 8000);
  }
  if (!text) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  bar.classList.toggle("error", error);
  $("status-text").textContent = text;
  const holder = $("status-actions");
  holder.textContent = "";
  for (const a of actions) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = a.label;
    b.onclick = a.onClick;
    holder.append(b);
  }
}

function action(name) {
  return request("compose-action", { action: name });
}

function renderState() {
  const bar = $("state-bar");
  const holder = $("state-actions");
  holder.textContent = "";
  const add = (label, name) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.onclick = () => action(name);
    holder.append(b);
  };

  const mode = chat ? chat.mode || (chat.password ? "password" : "rsa") : null;
  const label = `${ctx.displayName || ctx.uid} · ${mode === "password" ? "کلید مشترک" : "تبادل کلید"}`;
  $("lock-label").title = `رمزنگاری فعال: ${label}`;
  input.placeholder = basePlaceholder || `پیام محافظت‌شده${ctx.displayName ? ` به ${ctx.displayName}` : ""}...`;
  $("verify-chip").hidden = !(permission.ok && mode === "rsa" && !chat.verified);

  if (permission.ok) {
    bar.hidden = true;
  } else {
    bar.hidden = false;
    let text = sendBlockedMessage(permission.reason);
    if (permission.reason === "no_peer" || permission.reason === "expired") {
      const own = getOwnOutstandingSession(chat, Date.now(), ttlMs);
      if (own) {
        text = CONSTANTS.MESSAGES.WAITING_PEER_KEY;
        add("🔄 ارسال دوباره", "retry_handshake");
        add("❌ لغو درخواست", "cancel_handshake");
      } else {
        add("🔑 شروع تبادل کلید", "start_handshake");
      }
    } else if (permission.reason === "pending_approval" || permission.reason === "key_changed") {
      add("👀 بررسی درخواست", "review_request");
    } else if (permission.reason === "no_password" || permission.reason === "no_config") {
      add("⚙️ تنظیمات", "open_settings");
    }
    $("state-text").textContent = text;
  }
  updateSendButton();
}

async function refresh() {
  [chat, identity, ttlMs] = await Promise.all([
    StorageManager.getChatConfig(ctx.messenger, ctx.uid),
    StorageManager.getIdentity(),
    StorageManager.getKeyExchangeTtlMs()
  ]);
  permission = sendPermission(chat, ctx.chatType);
  renderState();
}

function scheduleDraftSave() {
  if (ctx.editing) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(async () => {
    const text = input.value;
    if (text.trim()) {
      await chrome.storage.local.set({ [draftKey()]: { text, updatedAt: Date.now() } });
    } else {
      await chrome.storage.local.remove(draftKey());
    }
  }, 300);
}

async function send() {
  const text = input.value.trim();
  if (!text || sending) return;
  if (!permission.ok) {
    setStatus(sendBlockedMessage(permission.reason), { error: true });
    return;
  }
  if (CONSTANTS.hasReservedPrefix(text)) {
    setStatus(CONSTANTS.MESSAGES.PREFIX_COLLISION_WARN, { error: true });
    return;
  }

  sending = true;
  updateSendButton();
  try {
    const ciphertext = await encryptForChat(text, { identity, chat });
    const res = await request("compose-send", { ciphertext, isEdit: Boolean(ctx.editing) });
    if (!res.ok) {
      setStatus(
        res.error === "chat_changed"
          ? "گفتگو عوض شد؛ پیام ارسال نشد."
          : "ارسال پیام انجام نشد. دوباره تلاش کنید.",
        { error: true }
      );
      return;
    }
    input.value = "";
    autoGrow();
    clearTimeout(draftTimer);
    if (!ctx.editing) await chrome.storage.local.remove(draftKey());
    setStatus("");
  } catch (err) {
    setStatus("رمزنگاری پیام ناموفق بود.", { error: true });
    console.warn("[Pardag] compose send failed:", err);
  } finally {
    sending = false;
    updateSendButton();
    input.focus();
  }
}

async function sendFile(file) {
  if (!file) return;
  if (!permission.ok) {
    setStatus(sendBlockedMessage(permission.reason), { error: true });
    return;
  }
  if (file.size > CONSTANTS.FILES.MAX_BYTES) {
    setStatus(describeFileError(new Error("FILE_TOO_LARGE")), { error: true });
    return;
  }

  setStatus(`🔐 در حال رمزنگاری «${file.name}»...`);
  let result;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    result = await encryptFile({ bytes, name: file.name, type: file.type }, { identity, chat });
  } catch (err) {
    setStatus(describeFileError(err), { error: true });
    return;
  }

  const blob = new Blob([result.zip], { type: "application/zip" });
  const saveCopy = async () => {
    const url = URL.createObjectURL(blob);
    try {
      await chrome.downloads.download({ url, filename: result.zipName, saveAs: false });
      setStatus(`فایل رمزنگاری‌شده «${result.zipName}» در پوشه دانلودها ذخیره شد؛ آن را در بله پیوست کنید.`);
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  };

  const fileId = crypto.randomUUID();
  const buffer = result.zip.buffer.slice(result.zip.byteOffset, result.zip.byteOffset + result.zip.byteLength);
  postToParent({ type: "pardag-compose-file", fileId, name: result.zipName, bytes: buffer }, [buffer]);
  const res = await request("compose-attach", { fileId });

  if (res.ok) {
    setStatus(`✅ فایل رمزنگاری‌شده «${file.name}» پیوست شد. اگر بله پنجره تأیید نشان داد، ارسال را تأیید کنید.`, {
      actions: [{ label: "💾 ذخیره نسخه رمزشده", onClick: saveCopy }]
    });
  } else {
    setStatus("پیوست خودکار در بله ممکن نشد. نسخه رمزشده را ذخیره و خودتان در بله پیوست کنید.", {
      error: true,
      actions: [{ label: "💾 ذخیره فایل رمزشده", onClick: saveCopy }]
    });
  }
}

async function loadEditing() {
  $("edit-bar").hidden = false;
  input.value = "";
  const recovered = await StorageManager.getRecoveredPeerKeys(ctx.messenger, ctx.uid);
  const result = await decryptMessage(ctx.editing, { identity, chat, recovered });
  if (result.ok) {
    input.value = result.plaintext;
  } else {
    setStatus(CONSTANTS.MESSAGES.EDIT_TEXT_UNAVAILABLE, { error: true });
  }
  autoGrow();
  updateSendButton();
}

async function loadDraft() {
  const res = await chrome.storage.local.get(draftKey());
  const draft = res[draftKey()];
  if (draft && typeof draft.text === "string" && !input.value) {
    input.value = draft.text;
    autoGrow();
    updateSendButton();
  }
}

function wireEvents() {
  input.addEventListener("input", () => {
    autoGrow();
    updateSendButton();
    scheduleDraftSave();
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && ctx.editing) {
      e.preventDefault();
      request("compose-cancel-edit");
    }
  });

  input.addEventListener("paste", (e) => {
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length > 0) {
      e.preventDefault();
      sendFile(files[0]);
    }
  });

  sendBtn.addEventListener("click", send);
  $("btn-cancel-edit").addEventListener("click", () => request("compose-cancel-edit"));
  $("btn-attach").addEventListener("click", () => fileInput.click());
  $("btn-hide").addEventListener("click", () => request("compose-hide"));
  $("verify-chip").addEventListener("click", () => action("verify"));
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    sendFile(file);
  });

  const drop = $("drop-overlay");
  document.addEventListener("dragover", (e) => {
    if (Array.from(e.dataTransfer?.types || []).includes("Files")) {
      e.preventDefault();
      drop.hidden = false;
    }
  });
  document.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget) drop.hidden = true;
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.hidden = true;
    const file = e.dataTransfer?.files?.[0];
    if (file) sendFile(file);
  });

  window.addEventListener("focus", () => input.focus());

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (
      changes[CONSTANTS.STORAGE_KEYS.ENCRYPTED_CHATS] ||
      changes[CONSTANTS.STORAGE_KEYS.IDENTITY] ||
      changes[CONSTANTS.STORAGE_KEYS.KEY_EXCHANGE_TTL_MINUTES]
    ) {
      refresh();
    }
  });
}

/** ظاهر کادر بله (خوانده‌شده توسط افزونه از صفحه) روی کادر محافظت‌شده اعمال می‌شود. */
function applyComposerLook(style) {
  const root = document.documentElement.style;
  const set = (name, value) => {
    if (value) root.setProperty(name, value);
  };
  set("--pardag-font-weight", style.fontWeight);
  set("--pardag-line-height", style.lineHeight && style.lineHeight !== "normal" ? style.lineHeight : "");
  set("--pardag-letter-spacing", style.letterSpacing && style.letterSpacing !== "normal" ? style.letterSpacing : "");
  set("--pardag-input-padding", style.padding);
  set("--pardag-placeholder", style.placeholderColor);
  set("--pardag-accent", style.accent);
  if (style.field) {
    document.documentElement.classList.add("bale-look");
    set("--pardag-field-bg", style.field.background);
    set("--pardag-field-border", style.field.border);
    set("--pardag-field-radius", style.field.radius);
  } else if (style.background) {
    // کادر بله جعبه جداگانه‌ای ندارد؛ کادر ما هم بدون حاشیه و هم‌رنگ نوار پیام است
    document.documentElement.classList.add("bale-look");
    set("--pardag-field-bg", "transparent");
    set("--pardag-field-border", "0");
    set("--pardag-field-radius", "0");
  }
  if (style.placeholderText && style.placeholderText !== basePlaceholder) {
    basePlaceholder = style.placeholderText;
    input.placeholder = basePlaceholder;
  }
}

/** ظاهر بله ممکن است بعداً عوض شود (تم تیره/روشن، بارگذاری دیرهنگام فونت). */
function followComposerLook(initial) {
  let last = JSON.stringify(initial || {});
  setInterval(async () => {
    if (document.hidden) return;
    const res = await request("compose-style").catch(() => null);
    if (!res || !res.ok || !res.style) return;
    const next = JSON.stringify(res.style);
    if (next === last) return;
    last = next;
    applyTheme(res.style);
    applyComposerLook(res.style);
  }, 3000);
}

async function init() {
  watchHeight($("app"));
  const res = await request("compose-init");
  if (!res || !res.ok || !res.uid) {
    setStatus("ارتباط با صفحه بله برقرار نشد. صفحه را دوباره بارگذاری کنید.", { error: true });
    return;
  }
  ctx = res;
  applyTheme(res.style || {});
  applyComposerLook(res.style || {});
  followComposerLook(res.style);
  wireEvents();
  await refresh();
  if (ctx.editing) {
    await loadEditing();
  } else {
    await loadDraft();
  }
  input.focus();
}

init();
