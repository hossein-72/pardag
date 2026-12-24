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
const fileInput = $("file-input");
const row = $("row");
const field = $("field");
const lockBtn = $("lock-label");

/** دکمه‌های کپی‌شده از نوار بله، بر اساس نقش */
const iconButtons = { voice: null, emoji: null, attach: null, others: [] };
let layout = null;
let layoutKey = "";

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
  // وقتی قاب پنهان است اندازه‌ها صفرند؛ اندازه‌گیری به بعد موکول می‌شود
  if (!input.getClientRects().length || !window.innerHeight) return;
  input.style.height = "auto";
  const h = input.scrollHeight;
  if (h > 0) input.style.height = `${Math.min(160, h)}px`;
  layoutRow();
}
new ResizeObserver(() => {
  if (input.getClientRects().length && (!input.style.height || input.style.height === "0px" || input.style.height === "auto")) {
    autoGrow();
  }
}).observe(document.documentElement);

function hasText() {
  return Boolean(input.value.trim());
}

/** مثل بله: وقتی متنی نوشته شده، آیکون میکروفون جای خود را به دکمه ارسال می‌دهد. */
function updateSendButton() {
  const btn = iconButtons.voice;
  if (!btn) return;
  const typing = hasText();
  btn.querySelector(".main").hidden = typing;
  btn.querySelector(".alt").hidden = !typing;
  btn.title = typing ? "ارسال رمزنگاری‌شده" : "پیام صوتی (رمزنگاری نمی‌شود)";
  btn.setAttribute("aria-label", btn.title);
  btn.id = typing ? "btn-send" : "btn-voice";
  btn.disabled = typing && (sending || !permission.ok);
}

// ---------------------------------------------------------------------------
// کپی نوار پیام بله: آیکون‌ها و چیدمان
// ---------------------------------------------------------------------------

const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAGS = new Set([
  "svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "defs",
  "clippath", "mask", "lineargradient", "radialgradient", "stop", "symbol"
]);
const SVG_ATTRS = new Set([
  "d", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "y1", "x2", "y2", "points", "width", "height",
  "viewbox", "fill", "fill-opacity", "fill-rule", "clip-rule", "stroke", "stroke-width",
  "stroke-linecap", "stroke-linejoin", "stroke-opacity", "stroke-miterlimit", "stroke-dasharray",
  "stroke-dashoffset", "transform", "opacity", "id", "clip-path", "mask", "offset", "stop-color",
  "stop-opacity", "gradientunits", "gradienttransform", "preserveaspectratio", "xmlns"
]);

/** فقط شکل‌های SVG پذیرفته می‌شوند (بدون اسکریپت، رویداد، پیوند یا منبع بیرونی). */
function sanitizeSvg(markup) {
  if (!markup) return null;
  const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return null;
  const clean = (node) => {
    const tag = node.nodeName.toLowerCase();
    if (!SVG_TAGS.has(tag)) return null;
    const out = document.createElementNS(SVG_NS, node.nodeName);
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      if (!SVG_ATTRS.has(name)) continue;
      const value = attr.value;
      if (/url\(\s*['"]?(?!#)/i.test(value) || /javascript:|expression\(/i.test(value)) continue;
      out.setAttribute(attr.name, value);
    }
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType !== 1) continue;
      const c = clean(child);
      if (c) out.appendChild(c);
    }
    return out;
  };
  return clean(root);
}

function iconContent(desc) {
  if (desc?.svg) {
    const svg = sanitizeSvg(desc.svg);
    if (svg) return svg;
  }
  if (desc?.src && /^(https:|data:image\/)/.test(desc.src)) {
    const img = document.createElement("img");
    img.src = desc.src;
    img.width = desc.iw || 24;
    img.height = desc.ih || 24;
    img.alt = "";
    return img;
  }
  return null;
}

/** آیکون‌های پیش‌فرض (اگر آیکون‌های بله خوانده نشد) به سبک خطی بله */
const FALLBACK_ICONS = {
  voice: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>',
  emoji: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5"/><path d="M8 14.5c1 1.4 2.4 2 4 2s3-.6 4-2"/><path d="M9 9.5h.01M15 9.5h.01" stroke-width="2.6"/></svg>',
  attach: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9.5"/><path d="M12 7.5v9M7.5 12h9"/></svg>',
  send: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M3.4 20.4 21 12 3.4 3.6l-.1 6.5L15 12l-11.7 1.9z" transform="matrix(-1 0 0 1 24 0)"/></svg>'
};

function defaultLayout() {
  const w = Math.max(240, window.innerWidth);
  return {
    height: 56,
    input: { left: 112, right: 64, top: 8, bottom: 8 },
    icons: [
      { role: "voice", x: w - 52, b: 8, w: 40, h: 40 },
      { role: "emoji", x: 60, b: 8, w: 40, h: 40 },
      { role: "attach", x: 12, b: 8, w: 40, h: 40 }
    ],
    fallback: true
  };
}

function makeIconButton(desc, role) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `bale-icon role-${role}`;
  btn.style.left = `${desc.x}px`;
  btn.style.bottom = `${desc.b}px`;
  btn.style.width = `${desc.w}px`;
  btn.style.height = `${desc.h}px`;
  if (desc.bg) btn.style.background = desc.bg;
  if (desc.radius) btn.style.borderRadius = desc.radius;
  const main = document.createElement("span");
  main.className = "main";
  const content = iconContent(desc) || sanitizeSvg(FALLBACK_ICONS[role] || FALLBACK_ICONS.emoji);
  if (content) main.appendChild(content);
  btn.appendChild(main);
  return btn;
}

function renderLayout(next) {
  const key = JSON.stringify(next || null);
  if (key === layoutKey) return;
  layoutKey = key;
  layout = next && next.icons ? next : defaultLayout();

  for (const b of row.querySelectorAll(".bale-icon")) b.remove();
  iconButtons.voice = iconButtons.emoji = iconButtons.attach = null;
  iconButtons.others = [];

  for (const desc of layout.icons) {
    const role = ["voice", "emoji", "attach"].includes(desc.role) && !iconButtons[desc.role] ? desc.role : "other";
    const btn = makeIconButton(desc, role);
    if (role === "other") iconButtons.others.push(btn);
    else iconButtons[role] = btn;
    row.appendChild(btn);
  }

  // اگر بله دکمه صدا نداشت، دکمه ارسال در همان محل قرار می‌گیرد که معمولاً بله نشان می‌دهد
  if (!iconButtons.voice) {
    const w = window.innerWidth;
    const btn = makeIconButton({ x: w - 52, b: 8, w: 40, h: 40 }, "voice");
    iconButtons.voice = btn;
    row.appendChild(btn);
  }

  // دکمه ارسال (نسخه کپی‌شده از بله، اگر دیده شده؛ وگرنه آیکون پیش‌فرض با رنگ اصلی)
  const voice = iconButtons.voice;
  const alt = document.createElement("span");
  alt.className = "alt";
  alt.hidden = true;
  const sendDesc = layout.sendIcon;
  const sendContent = (sendDesc && iconContent(sendDesc)) || sanitizeSvg(FALLBACK_ICONS.send);
  if (sendContent) alt.appendChild(sendContent);
  if (!sendDesc) alt.style.color = "var(--pardag-accent, #0d9488)";
  voice.appendChild(alt);

  wireIconButtons();
  layoutRow();
  updateSendButton();
}

function layoutRow() {
  if (!layout) return;
  const { input: box } = layout;
  field.style.left = `${box.left}px`;
  field.style.right = `${box.right}px`;
  field.style.bottom = `${box.bottom}px`;
  const minFieldH = Math.max(24, layout.height - box.top - box.bottom);
  field.style.minHeight = `${minFieldH}px`;
  const fieldH = Math.max(minFieldH, field.scrollHeight);
  row.style.height = `${Math.max(layout.height, box.top + fieldH + box.bottom)}px`;

  // قفل کوچک در فاصله بین متن و آیکون سمت راست؛ اگر جا نبود، داخل کادر
  const w = window.innerWidth;
  const voice = layout.icons.find((i) => i.role === "voice");
  const textRightEdge = w - box.right;
  const iconLeftEdge = voice ? voice.x : w;
  const gap = iconLeftEdge - textRightEdge;
  lockBtn.style.bottom = `${box.bottom + Math.max(0, (minFieldH - 18) / 2)}px`;
  if (gap >= 20) {
    lockBtn.style.left = `${Math.round(textRightEdge + (gap - 18) / 2)}px`;
    field.style.paddingInlineStart = "";
  } else {
    lockBtn.style.left = `${Math.round(textRightEdge - 20)}px`;
    field.style.paddingInlineStart = "22px";
  }
}

const EMOJI = "😀 😂 🥲 😊 😍 😘 😎 🤔 😐 😴 😢 😭 😡 🤯 🥳 😇 🙏 👍 👎 👌 👏 🙌 💪 🤝 👋 ❤️ 💔 🔥 ✨ 🎉 🌹 🌷 ☕ 🍰 ✅ ❌ ⭐ 💯 📌 🎁".split(" ");

function buildEmojiPanel() {
  const panel = $("emoji-panel");
  if (panel.childElementCount) return panel;
  for (const e of EMOJI) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = e;
    b.addEventListener("click", () => insertAtCursor(e));
    panel.appendChild(b);
  }
  const foot = document.createElement("button");
  foot.type = "button";
  foot.className = "emoji-footer";
  foot.textContent = "استیکر و GIF: استفاده موقت از کادر خود بله (رمزنگاری نمی‌شود)";
  foot.addEventListener("click", () => request("compose-hide"));
  panel.appendChild(foot);
  return panel;
}

function insertAtCursor(text) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.setRangeText(text, start, end, "end");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
}

function useBaleComposerNotice(text) {
  setStatus(text, {
    actions: [{ label: "استفاده از کادر بله", onClick: () => request("compose-hide") }]
  });
}

function wireIconButtons() {
  iconButtons.voice?.addEventListener("click", () => {
    if (hasText()) send();
    else useBaleComposerNotice("پیام صوتی رمزنگاری نمی‌شود. برای ضبط صدا موقتاً از کادر خود بله استفاده کنید.");
  });
  iconButtons.emoji?.addEventListener("click", () => {
    const panel = buildEmojiPanel();
    panel.hidden = !panel.hidden;
    input.focus();
  });
  iconButtons.attach?.addEventListener("click", () => fileInput.click());
  if (iconButtons.attach) iconButtons.attach.title = "ارسال فایل رمزنگاری‌شده";
  if (iconButtons.emoji) iconButtons.emoji.title = "ایموجی";
  for (const b of iconButtons.others) {
    b.addEventListener("click", () =>
      useBaleComposerNotice("این گزینه در کادر محافظت‌شده نیست. برای استفاده از آن موقتاً از کادر خود بله استفاده کنید (رمزنگاری نمی‌شود).")
    );
  }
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
  const unverified = permission.ok && mode === "rsa" && !chat.verified;
  lockBtn.classList.toggle("unverified", unverified);
  lockBtn.title = unverified
    ? `کادر محافظت‌شده پردگ (${label}) — هویت مخاطب تأیید نشده؛ برای مقایسه کد امنیتی بزنید`
    : `کادر محافظت‌شده پردگ: ${label}`;
  if (basePlaceholder) input.placeholder = basePlaceholder;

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

  $("btn-cancel-edit").addEventListener("click", () => request("compose-cancel-edit"));
  lockBtn.addEventListener("click", () => {
    if (lockBtn.classList.contains("unverified")) action("verify");
  });
  window.addEventListener("resize", () => {
    if (layout?.fallback) {
      layoutKey = "";
      renderLayout(null);
    } else {
      layoutRow();
    }
  });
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
    set("--pardag-field-bg", style.field.background);
    set("--pardag-field-border", style.field.border);
    set("--pardag-field-radius", style.field.radius);
  }
  renderLayout(style.layout || null);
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
