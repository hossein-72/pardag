import { CONSTANTS } from '../shared/constants.js';
import { StorageManager } from '../shared/storage.js';
import { IdentityManager } from '../shared/identity.js';
import { TRUST } from '../shared/keys.js';
import { sendPermission, sendBlockedMessage } from '../shared/handshake.js';
import { encryptFile, decryptPardagFile, describeFileError, isPardagFileName } from '../shared/files.js';

/**
 * صفحه فایل‌های پردگ:
 * - رمزگشایی فایل pardag-….zip (خودکار پس از دانلود یا با انتخاب دستی) و جایگزینی آن با فایل اصلی در پوشه دانلودها
 * - رمزنگاری دستی یک فایل برای یک چت
 */

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const downloadId = params.has("download") ? Number(params.get("download")) : null;

let lastResult = null;
let lastObjectUrl = null;

// ---------------------------------------------------------------------------
// تب‌ها
// ---------------------------------------------------------------------------

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => {
    for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t === tab);
    for (const p of document.querySelectorAll(".pane")) p.classList.toggle("active", p.id === tab.dataset.pane);
  });
}

function formatSize(n) {
  if (n < 1024) return `${n} بایت`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} کیلوبایت`;
  return `${(n / 1024 / 1024).toFixed(1)} مگابایت`;
}

function wireDrop(labelEl, inputEl, onFile) {
  inputEl.addEventListener("change", () => {
    const f = inputEl.files?.[0];
    if (f) onFile(f);
    inputEl.value = "";
  });
  labelEl.addEventListener("dragover", (e) => {
    e.preventDefault();
    labelEl.classList.add("over");
  });
  labelEl.addEventListener("dragleave", () => labelEl.classList.remove("over"));
  labelEl.addEventListener("drop", (e) => {
    e.preventDefault();
    labelEl.classList.remove("over");
    const f = e.dataTransfer?.files?.[0];
    if (f) onFile(f);
  });
}

// ---------------------------------------------------------------------------
// رمزگشایی
// ---------------------------------------------------------------------------

async function decryptionContext() {
  const [identity, chats, recovered] = await Promise.all([
    IdentityManager.getIdentity(),
    StorageManager.getEncryptedChats(),
    StorageManager.getAllRecoveredPeerKeys()
  ]);
  return { identity, chats: chats || {}, recovered: recovered || {} };
}

function showError(message) {
  const el = $("decrypt-error");
  el.textContent = message;
  el.hidden = !message;
}

async function decryptBytes(bytes, source) {
  showError("");
  $("decrypt-result").hidden = true;
  try {
    const result = await decryptPardagFile(bytes, await decryptionContext());
    lastResult = { ...result, source };
    renderResult(lastResult);
    return lastResult;
  } catch (err) {
    console.warn("[Pardag] file decrypt failed:", err);
    showError(describeFileError(err));
    return null;
  }
}

function renderResult(result) {
  $("decrypt-result").hidden = false;
  $("res-name").textContent = result.name;
  $("res-size").textContent = formatSize(result.bytes.length);

  const sender = result.sender || {};
  const senderEl = $("res-sender");
  senderEl.textContent = "";
  if (sender.trust === TRUST.OWN) {
    senderEl.textContent = "خودتان";
  } else {
    senderEl.textContent = sender.displayName || "مخاطب";
    if (result.mode === "password") {
      senderEl.textContent += " (پسورد مشترک؛ فرستنده دقیق قابل تشخیص نیست)";
    }
    if (sender.trust === TRUST.UNCONFIRMED) {
      const warn = document.createElement("span");
      warn.className = "badge-unconfirmed";
      warn.textContent = " ⚠️ کلید بازیابی‌شده، تأیید نشده";
      senderEl.appendChild(warn);
    }
  }

  const preview = $("res-preview");
  preview.textContent = "";
  if (lastObjectUrl) URL.revokeObjectURL(lastObjectUrl);
  lastObjectUrl = URL.createObjectURL(new Blob([result.bytes], { type: result.type || "application/octet-stream" }));
  if (/^image\/(png|jpe?g|gif|webp|bmp)$/i.test(result.type || "")) {
    const img = document.createElement("img");
    img.alt = result.name;
    img.src = lastObjectUrl;
    preview.appendChild(img);
  }
  $("res-status").textContent = "";
  $("btn-save").disabled = false;
}

function waitForDownload(id) {
  return new Promise((resolve) => {
    const listener = (delta) => {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === "complete" || delta.state.current === "interrupted") {
        chrome.downloads.onChanged.removeListener(listener);
        resolve(delta.state.current === "complete");
      }
    };
    chrome.downloads.onChanged.addListener(listener);
  });
}

/**
 * ذخیره فایل اصلی در پوشه دانلودها؛ اگر فایل از یک دانلود آمده باشد، نسخه رمزشده حذف می‌شود.
 */
async function saveResult() {
  if (!lastResult) return;
  const btn = $("btn-save");
  btn.disabled = true;
  const status = $("res-status");
  status.textContent = "در حال ذخیره...";
  try {
    const id = await chrome.downloads.download({
      url: lastObjectUrl,
      filename: lastResult.name,
      conflictAction: "uniquify",
      saveAs: false
    });
    const ok = await waitForDownload(id);
    if (!ok) throw new Error("SAVE_FAILED");

    if (lastResult.source?.downloadId != null) {
      try {
        await chrome.downloads.removeFile(lastResult.source.downloadId);
      } catch {}
      try {
        await chrome.downloads.erase({ id: lastResult.source.downloadId });
      } catch {}
      status.textContent = "✅ فایل اصلی در دانلودها ذخیره و نسخه رمزشده حذف شد.";
    } else {
      status.textContent = "✅ فایل اصلی در دانلودها ذخیره شد.";
    }
    chrome.downloads.show?.(id);
  } catch (err) {
    console.warn("[Pardag] save failed:", err);
    status.textContent = "❌ ذخیره فایل ناموفق بود.";
    btn.disabled = false;
  }
}

$("btn-save").addEventListener("click", saveResult);

wireDrop($("drop-decrypt"), $("decrypt-input"), async (file) => {
  if (file.size > CONSTANTS.FILES.MAX_BYTES * 1.1) {
    showError(describeFileError(new Error("FILE_TOO_LARGE")));
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  await decryptBytes(bytes, { name: file.name, downloadId: matchingDownloadId(file) });
});

let currentDownload = null;
function matchingDownloadId(file) {
  if (!currentDownload) return null;
  const base = currentDownload.filename.split(/[\\/]/).pop();
  return base === file.name && currentDownload.fileSize === file.size ? currentDownload.id : null;
}

/** خواندن فایل دانلودشده از دیسک (فقط وقتی «Allow access to file URLs» روشن باشد). */
async function readDownloadedFile(item) {
  const allowed = await new Promise((resolve) => {
    try {
      chrome.extension.isAllowedFileSchemeAccess((v) => resolve(Boolean(v)));
    } catch {
      resolve(false);
    }
  });
  if (!allowed) return null;

  const path = item.filename.replace(/\\/g, "/");
  const url = "file://" + (path.startsWith("/") ? "" : "/") + path.split("/").map(encodeURIComponent).join("/");
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.responseType = "arraybuffer";
    xhr.onload = () => resolve(xhr.response ? new Uint8Array(xhr.response) : null);
    xhr.onerror = () => resolve(null);
    try {
      xhr.send();
    } catch {
      resolve(null);
    }
  });
}

async function handleDownloadParam() {
  if (downloadId == null || !Number.isFinite(downloadId)) return;
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (!item || !isPardagFileName(item.filename.split(/[\\/]/).pop())) return;
  currentDownload = item;

  const info = $("download-info");
  info.hidden = false;
  info.textContent = `فایل رمزنگاری‌شده دانلود شد: ${item.filename.split(/[\\/]/).pop()}`;

  const bytes = await readDownloadedFile(item);
  if (!bytes) {
    $("file-access-hint").hidden = false;
    info.textContent += "\nبرای بازکردن، همین فایل را از پوشه دانلودها انتخاب کنید یا اینجا رها کنید.";
    return;
  }
  const result = await decryptBytes(bytes, { name: item.filename, downloadId: item.id });
  if (result) await saveResult();
}

// ---------------------------------------------------------------------------
// رمزنگاری
// ---------------------------------------------------------------------------

function modeOf(chat) {
  return chat.mode || (chat.password ? "password" : "rsa");
}

async function populateChats() {
  const select = $("encrypt-chat");
  const chats = (await StorageManager.getEncryptedChats()) || {};
  select.textContent = "";
  const entries = Object.entries(chats)
    .map(([key, chat]) => ({ key, chat, permission: sendPermission(chat, modeOf(chat) === "password" ? "group" : "private") }))
    .sort((a, b) => Number(b.permission.ok) - Number(a.permission.ok));

  if (!entries.length) {
    const opt = document.createElement("option");
    opt.textContent = "هنوز چت رمزنگاری‌شده‌ای ندارید";
    opt.value = "";
    select.appendChild(opt);
    select.disabled = true;
    return;
  }
  for (const { key, chat, permission } of entries) {
    const opt = document.createElement("option");
    opt.value = key;
    opt.disabled = !permission.ok;
    const label = chat.displayName || chat.uid;
    opt.textContent = permission.ok
      ? `${label} (${modeOf(chat) === "password" ? "پسورد مشترک" : "کلید RSA"})`
      : `${label} — ${sendBlockedMessage(permission.reason)}`;
    select.appendChild(opt);
  }
  const firstOk = entries.find((e) => e.permission.ok);
  if (firstOk) select.value = firstOk.key;
}

wireDrop($("drop-encrypt"), $("encrypt-input"), async (file) => {
  const status = $("encrypt-status");
  const key = $("encrypt-chat").value;
  if (!key) {
    status.textContent = "ابتدا یک چت انتخاب کنید.";
    return;
  }
  const chats = (await StorageManager.getEncryptedChats()) || {};
  const chat = chats[key];
  const permission = chat ? sendPermission(chat, modeOf(chat) === "password" ? "group" : "private") : { ok: false, reason: "no_config" };
  if (!permission.ok) {
    status.textContent = sendBlockedMessage(permission.reason);
    return;
  }
  if (file.size > CONSTANTS.FILES.MAX_BYTES) {
    status.textContent = describeFileError(new Error("FILE_TOO_LARGE"));
    return;
  }
  status.textContent = "در حال رمزنگاری...";
  try {
    const identity = await IdentityManager.getIdentity();
    const result = await encryptFile(
      { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name, type: file.type },
      { identity, chat }
    );
    const url = URL.createObjectURL(new Blob([result.zip], { type: "application/zip" }));
    const id = await chrome.downloads.download({ url, filename: result.zipName, saveAs: false, conflictAction: "uniquify" });
    await waitForDownload(id);
    URL.revokeObjectURL(url);
    status.textContent =
      `✅ فایل رمزشده با نام ${result.zipName} در دانلودها ذخیره شد.\n` +
      "این فایل را در چت بفرستید؛ نام و محتوای فایل اصلی داخل آن رمزنگاری شده است.";
    chrome.downloads.show?.(id);
  } catch (err) {
    console.warn("[Pardag] file encrypt failed:", err);
    status.textContent = describeFileError(err);
  }
});

populateChats().catch(() => {});
handleDownloadParam().catch((err) => {
  console.warn("[Pardag] download handling failed:", err);
  showError("خواندن فایل دانلودشده ممکن نشد؛ آن را دستی انتخاب کنید.");
});
