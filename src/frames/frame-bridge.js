/**
 * ارتباط قاب‌های افزونه (نوشتن / خواندن) با Content Script همان تب.
 *
 * - درخواست‌ها از طریق chrome.runtime و Service Worker به Content Script می‌رسند؛
 *   صفحه بله این پیام‌ها را نه می‌بیند و نه می‌تواند جعل کند.
 * - فقط اطلاعات غیرمحرمانه (ارتفاع قاب، وضعیت، فایل رمزشده) با postMessage به صفحه والد فرستاده می‌شود.
 */
export const TOKEN = new URLSearchParams(location.hash.slice(1)).get("t") || "";

const PARENT_ORIGIN =
  (location.ancestorOrigins && location.ancestorOrigins.length > 0 && location.ancestorOrigins[0]) ||
  "https://web.bale.ai";

export async function request(action, payload = {}) {
  try {
    const res = await chrome.runtime.sendMessage({ type: "pardag-frame", action, token: TOKEN, payload });
    return res || { ok: false, error: "no_response" };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export function postToParent(data, transfer = []) {
  if (window.parent === window) return;
  window.parent.postMessage({ ...data, token: TOKEN, pardagFrame: true }, PARENT_ORIGIN, transfer);
}

export function watchHeight(target = document.body) {
  let last = -1;
  const send = () => {
    const h = Math.ceil(target.getBoundingClientRect().height);
    if (h !== last) {
      last = h;
      postToParent({ type: "pardag-frame-size", height: h });
    }
  };
  new ResizeObserver(send).observe(target);
  send();
  return send;
}

export function applyTheme(style = {}) {
  const root = document.documentElement;
  if (style.color) root.style.setProperty("--pardag-text", style.color);
  if (style.fontSize) root.style.setProperty("--pardag-font-size", style.fontSize);
  if (style.fontFamily) root.style.setProperty("--pardag-font-family", style.fontFamily);
  if (style.background) root.style.setProperty("--pardag-bg", style.background);
  if (typeof style.dark === "boolean") root.classList.toggle("dark", style.dark);
}
