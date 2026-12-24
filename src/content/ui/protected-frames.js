import { CONSTANTS } from '../../shared/constants.js';
import { MessageDecorator } from './message-decorator.js';

/**
 * مدیریت قاب‌های محافظت‌شده در صفحه بله:
 *   - قاب نوشتن (compose.html) روی کادر پیام بله قرار می‌گیرد. کاربر در آن تایپ می‌کند، رمزنگاری داخل
 *     همان قاب انجام می‌شود و فقط متن رمزشده به کادر پیام بله داده می‌شود.
 *   - قاب خواننده (reader.html) داخل هر حباب پیام رمزنگاری‌شده قرار می‌گیرد و پیام را خودش رمزگشایی می‌کند.
 *
 * این قاب‌ها مبدأ chrome-extension دارند، پس اسکریپت‌های صفحه بله نمی‌توانند محتوای آن‌ها را بخوانند.
 */

const EXT_ORIGIN = new URL(chrome.runtime.getURL("/")).origin;
const READER_URL = chrome.runtime.getURL("src/frames/reader.html");
const COMPOSE_URL = chrome.runtime.getURL("src/frames/compose.html");
const COMPOSE_HOST_ID = "pardag-compose-host";
const RESTORE_BTN_ID = "pardag-compose-restore";

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function parseRgb(color) {
  const m = String(color || "").match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const [r, g, b, a = "1"] = m[1].split(",").map((x) => x.trim());
  return { r: Number(r), g: Number(g), b: Number(b), a: Number(a) };
}

function isLightColor(color) {
  const c = parseRgb(color);
  if (!c) return false;
  return (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255 > 0.6;
}

function effectiveBackground(el) {
  let node = el;
  for (let i = 0; i < 12 && node && node.nodeType === 1; i++, node = node.parentElement) {
    const bg = getComputedStyle(node).backgroundColor;
    const c = parseRgb(bg);
    if (c && c.a > 0.5) return bg;
  }
  return getComputedStyle(document.body).backgroundColor || "rgb(255, 255, 255)";
}


// ---------------------------------------------------------------------------
// کپی آیکون‌های نوار پیام بله
// ---------------------------------------------------------------------------

const SVG_PAINT_PROPS = [
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap",
  "stroke-linejoin", "stroke-opacity", "stroke-miterlimit", "opacity"
];

/** یک نسخه مستقل از SVG (رنگ‌های محاسبه‌شده درج و <use> باز می‌شود). */
function serializeSvg(svg, rect) {
  const clone = svg.cloneNode(true);
  const originals = [svg, ...svg.querySelectorAll("*")];
  const copies = [clone, ...clone.querySelectorAll("*")];
  for (let i = 0; i < originals.length && i < copies.length; i++) {
    let cs;
    try {
      cs = getComputedStyle(originals[i]);
    } catch {
      continue;
    }
    for (const prop of SVG_PAINT_PROPS) {
      const v = cs.getPropertyValue(prop);
      if (v) copies[i].setAttribute(prop, v);
    }
    copies[i].removeAttribute("class");
    copies[i].removeAttribute("style");
  }
  for (const use of clone.querySelectorAll("use")) {
    const ref = use.getAttribute("href") || use.getAttribute("xlink:href") || "";
    const target = ref.startsWith("#") ? document.getElementById(ref.slice(1)) : null;
    if (!target) {
      use.remove();
      continue;
    }
    const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
    for (const child of target.childNodes) g.appendChild(child.cloneNode(true));
    if (!clone.getAttribute("viewBox") && target.getAttribute("viewBox")) {
      clone.setAttribute("viewBox", target.getAttribute("viewBox"));
    }
    use.replaceWith(g);
  }
  clone.setAttribute("width", String(Math.round(rect.width)));
  clone.setAttribute("height", String(Math.round(rect.height)));
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const html = clone.outerHTML;
  return html.length <= 30000 ? html : "";
}

function i_hasSend(icons) {
  return icons.some((i) => i.role === "send");
}

function iconRole(el) {
  const text = [
    el.getAttribute?.("aria-label"), el.getAttribute?.("title"), el.getAttribute?.("data-testid"),
    typeof el.className === "string" ? el.className : el.className?.baseVal
  ].join(" ").toLowerCase();
  if (/emoji|smile|sticker|ایموجی|استیکر|شکلک/.test(text)) return "emoji";
  if (/attach|clip|file|plus|add|پیوست|فایل|افزودن/.test(text)) return "attach";
  if (/voice|mic|record|audio|صدا|ضبط|صوت/.test(text)) return "voice";
  if (/send|ارسال/.test(text)) return "send";
  return "";
}

function describeIcon(el, barRect) {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const svg = el.matches?.("svg") ? el : el.querySelector("svg");
  const img = svg ? null : el.querySelector("img");
  const svgRect = svg ? svg.getBoundingClientRect() : img ? img.getBoundingClientRect() : r;
  const cs = getComputedStyle(el);
  const bg = parseRgb(cs.backgroundColor);
  let markup = "";
  let src = "";
  if (svg) markup = serializeSvg(svg, svgRect);
  else if (img && /^(https:|data:image\/)/.test(img.src || "")) src = img.src;
  if (!markup && !src) return null;
  return {
    x: Math.round(r.left - barRect.left),
    b: Math.round(barRect.bottom - r.bottom),
    w: Math.round(r.width),
    h: Math.round(r.height),
    iw: Math.round(svgRect.width),
    ih: Math.round(svgRect.height),
    bg: bg && bg.a > 0.05 ? cs.backgroundColor : "",
    radius: cs.borderTopLeftRadius || "",
    svg: markup,
    src
  };
}

export class ProtectedFrames {
  constructor(controller) {
    this.controller = controller;
    this.readers = new Map();
    this.compose = null;
    this.pendingFiles = new Map();
    this.hidden = false;
    this.positionTimer = null;
    window.addEventListener("message", (e) => this.onWindowMessage(e));
    window.addEventListener("resize", () => this.position());
  }

  // -------------------------------------------------------------------------
  // قاب خواننده
  // -------------------------------------------------------------------------

  mountReader(el, ciphertext) {
    const chat = this.controller.getChatIdentity();
    const token = newToken();
    const iframe = document.createElement("iframe");
    iframe.className = "bale-enc-reader-frame";
    iframe.dataset.baleEncUi = "1";
    iframe.setAttribute("title", "پیام رمزنگاری‌شده پردگ");
    iframe.setAttribute("allowtransparency", "true");
    iframe.style.cssText =
      "display:block;width:100%;min-width:180px;height:24px;border:0;margin:0;padding:0;background:transparent;color-scheme:light;overflow:hidden;";
    iframe.src = `${READER_URL}#t=${token}`;

    MessageDecorator.mountUI(el, iframe, ciphertext);
    this.readers.set(token, { ciphertext, messenger: chat.messenger, uid: chat.uid, el, iframe });
    this.pruneReaders();
  }

  pruneReaders() {
    if (this.readers.size < 50) return;
    for (const [token, entry] of this.readers) {
      if (!entry.iframe.isConnected) this.readers.delete(token);
    }
  }

  readerStyle(el) {
    const color = el.dataset.baleEncOrigColor || getComputedStyle(el).color;
    return {
      color,
      fontSize: el.dataset.baleEncOrigFontSize || getComputedStyle(el).fontSize,
      fontFamily: getComputedStyle(el).fontFamily,
      dark: isLightColor(color)
    };
  }

  // -------------------------------------------------------------------------
  // قاب نوشتن
  // -------------------------------------------------------------------------

  isComposeActive() {
    return Boolean(this.compose && this.compose.host.isConnected && !this.hidden && !this.occluded);
  }

  /**
   * آیا کادر پیام بله واقعاً دیده می‌شود؟ وقتی بله چیزی روی آن نشان می‌دهد
   * (صفحه تماس، پنجره‌ها، نمایشگر عکس) قاب نوشتن هم باید پنهان شود، چون قاب
   * با z-index بالا روی همه‌چیز قرار می‌گیرد.
   */
  isBaleInputUncovered(inputEl, rect) {
    if (!inputEl || !rect || typeof document.elementsFromPoint !== "function") return Boolean(rect);
    const host = this.compose?.host;
    const restore = document.getElementById(RESTORE_BTN_ID);
    const composer = this.controller.adapter.getComposerElement?.();
    const belongsToComposer = (el) =>
      inputEl === el || inputEl.contains(el) || el.contains(inputEl) ||
      Boolean(composer && composer.contains(el));
    const y = Math.round(rect.top + rect.height / 2);
    if (y < 0 || y >= window.innerHeight) return false;
    const xs = [0.15, 0.5, 0.85].map((f) => Math.round(rect.left + rect.width * f));
    let covered = 0;
    for (const x of xs) {
      if (x < 0 || x >= window.innerWidth) {
        covered++;
        continue;
      }
      const top = document
        .elementsFromPoint(x, y)
        .find((el) => !(host && host.contains(el)) && el !== restore && !restore?.contains(el));
      if (!top || !belongsToComposer(top)) covered++;
    }
    // اگر بیشتر نقاط پوشیده باشند، کادر بله زیر چیز دیگری است
    return covered < 2;
  }

  /**
   * @param {{messenger:string, uid:string, displayName:string, chatType:string, editing?:string|null}} state
   */
  ensureCompose(state) {
    const editing = state.editing || null;
    if (
      this.compose &&
      this.compose.host.isConnected &&
      this.compose.uid === state.uid &&
      this.compose.editing === editing
    ) {
      this.compose.state = state;
      this.position();
      return;
    }

    this.removeCompose();
    if (editing) this.hidden = false;

    const token = newToken();
    const host = document.createElement("div");
    host.id = COMPOSE_HOST_ID;
    host.dataset.baleEncUi = "1";
    host.style.cssText =
      "position:fixed;z-index:2147483000;left:0;top:0;width:0;height:0;display:block;pointer-events:auto;";

    const iframe = document.createElement("iframe");
    iframe.setAttribute("title", "کادر نوشتن محافظت‌شده پردگ");
    iframe.setAttribute("allowtransparency", "true");
    iframe.setAttribute("allow", "clipboard-read; clipboard-write");
    iframe.style.cssText =
      "display:block;width:100%;height:100%;border:0;margin:0;padding:0;background:transparent;color-scheme:light;";
    iframe.src = `${COMPOSE_URL}#t=${token}`;
    host.appendChild(iframe);
    document.body.appendChild(host);

    this.compose = { token, host, iframe, uid: state.uid, editing, state, height: 48 };
    this.hidden = this.hidden && !editing;
    this.updateVisibility();
    this.position();

    if (!this.positionTimer) {
      this.positionTimer = setInterval(() => this.position(), 300);
    }
  }

  removeCompose() {
    if (this.compose) {
      this.compose.host.remove();
      this.compose = null;
    }
    document.getElementById(RESTORE_BTN_ID)?.remove();
    if (this.positionTimer) {
      clearInterval(this.positionTimer);
      this.positionTimer = null;
    }
  }

  setHidden(hidden) {
    this.hidden = Boolean(hidden);
    this.updateVisibility();
  }

  updateVisibility() {
    if (!this.compose) return;
    this.compose.host.style.display = this.hidden || this.occluded ? "none" : "block";
    let btn = document.getElementById(RESTORE_BTN_ID);
    if (this.hidden && !this.occluded) {
      if (!btn) {
        btn = document.createElement("button");
        btn.id = RESTORE_BTN_ID;
        btn.type = "button";
        btn.dataset.baleEncUi = "1";
        btn.textContent = "🔒 کادر محافظت‌شده پردگ";
        btn.title = "بازگشت به نوشتن محافظت‌شده (متن تایپ‌شده در کادر بله از دید صفحه بله پنهان نیست)";
        btn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.setHidden(false);
          this.focusCompose();
        };
        document.body.appendChild(btn);
      }
      this.positionRestoreButton(btn);
    } else if (btn) {
      btn.remove();
    }
  }

  positionRestoreButton(btn) {
    const rect = this.controller.getComposerRect();
    btn.style.cssText =
      "position:fixed;z-index:2147483000;padding:4px 10px;border-radius:14px;border:1px solid #10b981;" +
      "background:#ecfdf5;color:#047857;font:600 11.5px system-ui,sans-serif;cursor:pointer;direction:rtl;" +
      (rect
        ? `left:${Math.round(rect.left + 8)}px;top:${Math.round(Math.max(4, rect.top - 30))}px;`
        : "left:16px;bottom:16px;");
  }

  focusCompose() {
    if (!this.isComposeActive()) return;
    try {
      this.compose.iframe.focus();
    } catch {
      // ادامه
    }
  }

  position() {
    if (!this.compose) return;
    if (!this.compose.host.isConnected) {
      document.body.appendChild(this.compose.host);
    }
    const rect = this.controller.getComposerRect();
    const inputEl = this.controller.adapter.getInputElement();
    const occluded = !rect || !this.isBaleInputUncovered(inputEl, inputEl?.getBoundingClientRect?.());
    if (occluded !== Boolean(this.occluded)) {
      this.occluded = occluded;
      this.updateVisibility();
    }

    const btn = document.getElementById(RESTORE_BTN_ID);
    if (btn) this.positionRestoreButton(btn);
    if (this.hidden || this.occluded) return;

    const vh = window.innerHeight;
    const wanted = Math.max(40, this.compose.height || 48);
    const s = this.compose.host.style;

    // تا جایی که محتوا جا می‌شود، قاب دقیقاً روی کادر بله قرار می‌گیرد؛
    // فقط وقتی متن چندخطی یا نوار وضعیت اضافه شود، از پایین کادر به سمت بالا بزرگ می‌شود.
    const height = Math.min(Math.max(wanted, rect.height), Math.round(vh * 0.6));
    const bottom = Math.min(vh, rect.bottom);
    const top = height <= rect.height ? rect.top : bottom - height;
    s.left = `${Math.round(rect.left)}px`;
    s.width = `${Math.round(rect.width)}px`;
    s.top = `${Math.round(top)}px`;
    s.height = `${Math.round(height)}px`;
  }

  /**
   * چیدمان نوار پیام بله: محل کادر متن و آیکون‌ها (با نقش هر کدام) نسبت به نوار.
   */
  composerLayout() {
    const adapter = this.controller.adapter;
    const input = adapter.getInputElement();
    const rect = this.controller.getComposerRect();
    if (!input || !rect || !rect.bar) return this.lastLayout || null;
    // هنگام ارسال، کادر بله موقتاً متن رمزشده دارد و بله آیکون‌هایش را عوض می‌کند؛ چیدمان قبلی حفظ می‌شود
    const busy = this.controller.isEncryptingAndSending ||
      CONSTANTS.stripFormatting(adapter.getInputValue(input) || "").trim();
    if (busy && this.lastLayout) return { ...this.lastLayout, sendIcon: this.sendIcon || null };
    const composer = adapter.getComposerElement();
    const ir = input.getBoundingClientRect();

    const seen = new Set();
    const clickables = [];
    for (const node of composer.querySelectorAll('button, [role="button"], svg, img')) {
      const el = node.closest('button, [role="button"]') || (node.tagName.toLowerCase() === "svg" || node.tagName === "IMG" ? node.parentElement : node);
      if (!el || seen.has(el) || el.contains(input) || el.closest('[data-bale-enc-ui="1"]')) continue;
      if (!adapter.isElementVisible?.(el)) continue;
      seen.add(el);
      clickables.push(el);
    }
    // فقط بیرونی‌ترین عناصر (دکمه‌ای که داخل دکمه دیگر است حذف می‌شود)
    const top = clickables.filter((el) => !clickables.some((o) => o !== el && o.contains(el)));

    const icons = [];
    for (const el of top) {
      const d = describeIcon(el, rect);
      if (!d) continue;
      d.role = iconRole(el);
      d.side = d.x + d.w / 2 > ir.left - rect.left + ir.width / 2 ? "right" : "left";
      icons.push(d);
    }

    // نقش‌هایی که از برچسب معلوم نشد، از روی چیدمان بله حدس زده می‌شوند:
    // سمت راست کادر (کنار متن) = صدا/ارسال؛ سمت چپ: نزدیک‌تر به متن = ایموجی، دورتر = پیوست
    const right = icons.filter((i) => i.side === "right").sort((a, b) => b.x - a.x);
    const left = icons.filter((i) => i.side === "left").sort((a, b) => b.x - a.x);
    if (right[0] && !right[0].role) right[0].role = "voice";
    if (left[0] && !left[0].role) left[0].role = "emoji";
    if (left[1] && !left[1].role) left[1].role = "attach";
    for (const i of icons) if (!i.role) i.role = "other";
    if (i_hasSend(icons) && !icons.some((i) => i.role === "voice")) {
      icons.find((i) => i.role === "send").role = "voice";
    }

    return (this.lastLayout = {
      height: Math.round(rect.height),
      input: {
        left: Math.round(ir.left - rect.left),
        right: Math.round(rect.right - ir.right),
        top: Math.round(ir.top - rect.top),
        bottom: Math.round(rect.bottom - ir.bottom)
      },
      icons: icons.filter((i) => i.role !== "send").slice(0, 6),
      sendIcon: this.sendIcon || null
    });
  }

  /** وقتی بله دکمه ارسال را نشان می‌دهد (هنگام ارسال متن رمزشده)، شکل آن ذخیره می‌شود. */
  captureSendIcon() {
    try {
      const btn = this.controller.adapter.getSendButtonElement();
      const rect = this.controller.getComposerRect();
      if (!btn || !rect || !rect.bar) return;
      const d = describeIcon(btn, rect);
      if (d) this.sendIcon = { ...d, role: "send" };
    } catch {
      // ادامه
    }
  }

  /**
   * ظاهر کادر پیام بله را از استایل‌های محاسبه‌شده خودش می‌خوانیم تا کادر محافظت‌شده
   * همان فونت، رنگ، فاصله‌ها، پس‌زمینه، حاشیه و گردی گوشه‌ها را داشته باشد.
   * (خود کادر بله را نمی‌توان کپی کرد: کد آن در صفحه بله اجرا می‌شود و متن را می‌بیند.)
   */
  composeStyle() {
    const adapter = this.controller.adapter;
    const input = adapter.getInputElement();
    const composer = adapter.getComposerElement();
    const ref = input || document.body;
    const cs = getComputedStyle(ref);
    const bar = composer || ref.parentElement || document.body;
    const background = effectiveBackground(bar);

    // «جعبه» دیداری کادر: نزدیک‌ترین والد ورودی (داخل کامپوزر) که پس‌زمینه، حاشیه یا گوشه گرد دارد
    let field = null;
    for (let node = input, i = 0; node && i < 6; node = node.parentElement, i++) {
      if (composer && node === composer) break;
      const ns = getComputedStyle(node);
      const bg = parseRgb(ns.backgroundColor);
      const hasBg = bg && bg.a > 0.05 && ns.backgroundColor !== background;
      const hasBorder = parseFloat(ns.borderTopWidth) > 0 && ns.borderTopStyle !== "none";
      const hasRadius = parseFloat(ns.borderTopLeftRadius) > 0;
      if (hasBg || hasBorder || hasRadius) {
        field = {
          background: hasBg ? ns.backgroundColor : "transparent",
          border: hasBorder ? `${ns.borderTopWidth} ${ns.borderTopStyle} ${ns.borderTopColor}` : "0",
          radius: ns.borderTopLeftRadius || "0"
        };
        break;
      }
    }

    let placeholderColor = "";
    let placeholderText = input?.getAttribute?.("placeholder") || input?.getAttribute?.("aria-placeholder") ||
      input?.getAttribute?.("data-placeholder") || "";
    for (const pseudo of ["::placeholder", "::before"]) {
      try {
        const ps = getComputedStyle(ref, pseudo);
        const content = ps.content && ps.content !== "none" && ps.content !== "normal" ? ps.content.replace(/^["']|["']$/g, "") : "";
        if (pseudo === "::placeholder" || content) {
          if (ps.color && ps.color !== cs.color) placeholderColor = ps.color;
          if (!placeholderText && content) placeholderText = content;
          if (placeholderColor) break;
        }
      } catch {}
    }

    // متن راهنمای بله ممکن است عنصر جداگانه‌ای کنار ورودی باشد
    if (input && (!placeholderText || !placeholderColor) && !CONSTANTS.stripFormatting(adapter.getInputValue(input) || "").trim()) {
      const siblings = Array.from(input.parentElement?.children || []).filter(
        (el) => el !== input && !el.isContentEditable && !el.querySelector("[contenteditable]")
      );
      for (const el of siblings) {
        const text = (el.textContent || "").trim();
        if (!text || text.length > 80 || el.querySelector("button, svg, img")) continue;
        if (!placeholderText) placeholderText = text;
        if (!placeholderColor) placeholderColor = getComputedStyle(el).color;
        break;
      }
    }

    const caret = cs.caretColor && cs.caretColor !== "auto" ? cs.caretColor : "";
    return {
      background,
      color: cs.color,
      fontFamily: cs.fontFamily,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      lineHeight: cs.lineHeight,
      letterSpacing: cs.letterSpacing,
      padding: `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`,
      field,
      placeholderColor,
      placeholderText: placeholderText.slice(0, 80),
      accent: caret,
      dark: !isLightColor(background),
      layout: this.composerLayout()
    };
  }

  // -------------------------------------------------------------------------
  // پیام‌های قاب‌ها
  // -------------------------------------------------------------------------

  findFrameByToken(token) {
    if (this.compose && this.compose.token === token) return { kind: "compose", entry: this.compose };
    const reader = this.readers.get(token);
    if (reader) return { kind: "reader", entry: reader };
    return null;
  }

  onWindowMessage(event) {
    if (event.origin !== EXT_ORIGIN) return;
    const data = event.data;
    if (!data || !data.pardagFrame || typeof data.token !== "string") return;
    const found = this.findFrameByToken(data.token);
    if (!found || event.source !== found.entry.iframe.contentWindow) return;

    if (data.type === "pardag-frame-size") {
      const h = Math.max(16, Math.min(4000, Number(data.height) || 0));
      if (found.kind === "reader") {
        found.entry.iframe.style.height = `${h}px`;
      } else {
        found.entry.height = h;
        this.position();
      }
      return;
    }

    if (data.type === "pardag-reader-status" && found.kind === "reader") {
      if (data.ok) delete found.entry.el.dataset.baleEncFailed;
      else found.entry.el.dataset.baleEncFailed = "true";
      return;
    }

    if (data.type === "pardag-compose-file" && found.kind === "compose") {
      if (!(data.bytes instanceof ArrayBuffer) || typeof data.fileId !== "string") return;
      if (!CONSTANTS.FILES.NAME_REGEX.test(String(data.name || ""))) return;
      this.pendingFiles.set(data.fileId, { name: data.name, bytes: data.bytes, at: Date.now() });
      for (const [id, f] of this.pendingFiles) {
        if (Date.now() - f.at > 60000) this.pendingFiles.delete(id);
      }
    }
  }

  async waitForFile(fileId, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const f = this.pendingFiles.get(fileId);
      if (f) {
        this.pendingFiles.delete(fileId);
        return f;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  }

  /**
   * پاسخ به درخواست‌های قاب‌ها (از طریق Service Worker).
   */
  async handleFrameRequest(msg) {
    const found = this.findFrameByToken(msg.token);
    if (!found) return { ok: false, error: "unknown_frame" };

    if (found.kind === "reader") {
      if (msg.action !== "reader-init") return { ok: false, error: "bad_action" };
      const r = found.entry;
      return {
        ok: true,
        ciphertext: r.ciphertext,
        messenger: r.messenger,
        uid: r.uid,
        style: this.readerStyle(r.el)
      };
    }

    const compose = found.entry;
    const c = this.controller;
    switch (msg.action) {
      case "compose-init":
        return {
          ok: true,
          ...compose.state,
          editing: compose.editing,
          style: this.composeStyle()
        };
      case "compose-style":
        return { ok: true, style: this.composeStyle() };
      case "compose-send": {
        const ciphertext = String(msg.payload?.ciphertext || "");
        if (!CONSTANTS.isExactCiphertext(ciphertext)) return { ok: false, error: "bad_ciphertext" };
        if (c.currentChatId !== compose.uid) return { ok: false, error: "chat_changed" };
        return c.sendCiphertextFromFrame(ciphertext, Boolean(msg.payload?.isEdit && compose.editing));
      }
      case "compose-cancel-edit":
        c.cancelProtectedEdit();
        return { ok: true };
      case "compose-hide":
        this.setHidden(true);
        return { ok: true };
      case "compose-attach": {
        const file = await this.waitForFile(String(msg.payload?.fileId || ""));
        if (!file) return { ok: false, error: "file_not_received" };
        if (c.currentChatId !== compose.uid) return { ok: false, error: "chat_changed" };
        const method = await c.attachEncryptedFile(file.name, file.bytes);
        return method ? { ok: true, method } : { ok: false, error: "attach_failed" };
      }
      case "compose-action":
        return c.handleComposeAction(String(msg.payload?.action || ""));
      default:
        return { ok: false, error: "bad_action" };
    }
  }
}
