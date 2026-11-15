import { MessengerAdapter } from './adapter-base.js';
import { CONSTANTS } from '../../shared/constants.js';
import { MessageDecorator } from '../ui/message-decorator.js';

// مسیرهای داخلی بله که چت نیستند و نباید به‌عنوان UID چت تفسیر شوند.
const NON_CHAT_ROUTES = new Set([
  "search",
  "new",
  "settings",
  "profile",
  "archived",
  "archive",
  "calls",
  "contacts",
  "requests",
  "saved",
  "folders",
  "invite",
  "login",
  "logout"
]);

export class BaleAdapter extends MessengerAdapter {
  getName() {
    return "bale";
  }

  getUidFromUrlParams() {
    try {
      const url = new URL(window.location.href);
      const fromSearch =
        url.searchParams.get("uid") ||
        url.searchParams.get("id") ||
        url.searchParams.get("peer_id");
      if (fromSearch) return fromSearch;

      if (url.hash && url.hash.includes("?")) {
        const hashQuery = url.hash.substring(url.hash.indexOf("?"));
        const hashParams = new URLSearchParams(hashQuery);
        return (
          hashParams.get("uid") ||
          hashParams.get("id") ||
          hashParams.get("peer_id") ||
          null
        );
      }
    } catch {}

    return null;
  }

  isNonChatView() {
    try {
      if (this.getUidFromUrlParams()) return false;

      const url = new URL(window.location.href);
      const segments = url.pathname
        .split("/")
        .filter(Boolean)
        .map((segment) => segment.toLowerCase());

      if (segments[0] === "search") return true;

      const chatIndex = segments.indexOf("chat");
      return (
        chatIndex !== -1 &&
        NON_CHAT_ROUTES.has(segments[chatIndex + 1] || "")
      );
    } catch {
      return false;
    }
  }

  /**
   * استخراج شناسه چت فعال از URL یا هدر گفتگوی باز (بدون برداشتن اشتباهی آیتم‌های سایدبار زمانی که چتی باز نیست).
   */
  getActiveChatId() {
    try {
      if (this.isNonChatView()) return null;

      const href = window.location.href;

      const queryMatch = href.match(/[?&#](?:uid|id|peer_id)=([0-9a-zA-Z_-]+)/i);
      if (queryMatch && queryMatch[1]) {
        return queryMatch[1];
      }

      const url = new URL(href);
      const uidFromSearch = url.searchParams.get("uid") || url.searchParams.get("id");
      if (uidFromSearch) return uidFromSearch;

      if (url.hash && url.hash.includes("?")) {
        const hashQuery = url.hash.substring(url.hash.indexOf("?"));
        const hashParams = new URLSearchParams(hashQuery);
        const uidFromHash = hashParams.get("uid") || hashParams.get("id");
        if (uidFromHash) return uidFromHash;
      }

      const pathMatch = url.pathname.match(/\/chat\/([0-9a-zA-Z_-]+)/i);
      if (
        pathMatch &&
        pathMatch[1] &&
        pathMatch[1] !== "chat" &&
        !NON_CHAT_ROUTES.has(pathMatch[1].toLowerCase())
      ) {
        return pathMatch[1];
      }

      // فقط اگر کادر پیام چت واقعاً در صفحه باز باشد، هدر چت را برای data-peer-id بررسی می‌کنیم
      const inputEl = this.getInputElement();
      if (inputEl) {
        const header = this.getHeaderElement();
        const domPeer = header?.querySelector?.('[data-peer-id], [data-chat-id]');
        if (domPeer) {
          return domPeer.getAttribute('data-peer-id') || domPeer.getAttribute('data-chat-id');
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  getActiveChatDisplayName() {
    try {
      const header = this.getHeaderElement();
      if (header) {
        const titleCandidates = header.querySelectorAll(
          '[class*="title" i], [class*="name" i], [class*="user-name" i], [class*="peer-name" i], h1, h2, h3, [role="heading"], strong, b'
        );

        for (const el of titleCandidates) {
          const text = el.textContent?.trim();
          if (
            text &&
            text.length >= 2 &&
            !text.includes("آنلاین") &&
            !text.includes("بازدید") &&
            !text.includes("تایپ") &&
            !text.includes("عضو") &&
            !text.includes("رمزنگاری")
          ) {
            return text;
          }
        }
      }

      if (document.title && document.title.includes("بله")) {
        const parts = document.title.split(/[-|–]/).map((s) => s.trim());
        for (const p of parts) {
          if (
            p &&
            p !== "بله" &&
            p !== "پیام‌رسان بله" &&
            !p.toLowerCase().includes("bale")
          ) {
            return p;
          }
        }
      }

      const activeDialogTitle = document.querySelector(
        '[class*="active" i] [class*="title" i], [class*="active" i] [class*="name" i], [aria-selected="true"] [class*="title" i]'
      );
      if (activeDialogTitle && activeDialogTitle.textContent) {
        const text = activeDialogTitle.textContent.trim();
        if (text && text.length >= 2) return text;
      }

      return null;
    } catch {
      return null;
    }
  }

  getHeaderElement() {
    return document.querySelector(
      'header, [class*="ChatHeader" i], [class*="chat-header" i], [class*="TopBar" i], [class*="top-bar" i], [class*="topbar" i], [class*="middle-header" i], [class*="chat-info" i], [data-testid*="header" i], .chat-top, div[class*="header" i]'
    );
  }

  getComposerElement() {
    const inputEl = this.getInputElement();
    if (inputEl) {
      const composerParent = inputEl.closest(
        '[class*="composer" i], [class*="chat-input" i], [class*="input-box" i], [class*="message-input" i], [class*="sendMessage" i], [class*="bottom-bar" i], [class*="footer" i], form, [class*="chat-bottom" i]'
      );
      if (composerParent) return composerParent;
    }

    return document.querySelector(
      '[class*="composer" i], [class*="chat-input" i], [class*="input-box" i], [class*="message-input" i], [class*="sendMessage" i], [class*="bottom-bar" i], [class*="footer" i], form[class*="message" i], [class*="chat-bottom" i]'
    );
  }

  getInputElement() {
    return document.querySelector(
      '[contenteditable="true"][role="textbox"], [id*="editable-message-text"], [class*="composer"] [contenteditable="true"], [class*="input"] [contenteditable="true"], textarea[placeholder], textarea, div[contenteditable="true"]'
    );
  }

  getSendButtonElement() {
    const candidates = document.querySelectorAll(
      'button[aria-label*="Send" i], button[aria-label*="ارسال" i], button[class*="send" i], [data-testid*="send" i], button[type="submit"], [class*="send-btn" i], [class*="send-button" i], [class*="btn-send" i]'
    );
    for (const btn of candidates) {
      if (btn.offsetParent !== null && !btn.id?.includes("bale-enc") && !btn.dataset?.baleEncUi) return btn;
    }

    const inputEl = this.getInputElement();
    const composer =
      this.getComposerElement() ||
      (inputEl ? inputEl.closest('[class*="composer" i], form, footer, div') : null);
    const searchRoot = composer?.parentElement || composer || document;

    if (searchRoot) {
      const clickableElements = searchRoot.querySelectorAll(
        'button, [role="button"], div[class*="send" i], span[class*="send" i]'
      );
      for (const el of clickableElements) {
        if ((el.id && el.id.includes("bale-enc")) || el.dataset?.baleEncUi || el.closest?.('[data-bale-enc-ui="1"]')) continue;
        if (el.offsetParent === null) continue;

        const html = el.outerHTML.toLowerCase();
        if (
          html.includes("emoji") ||
          html.includes("attach") ||
          html.includes("پیوست") ||
          html.includes("voice") ||
          html.includes("میکروفون")
        ) {
          continue;
        }

        if (
          html.includes("send") ||
          html.includes("ارسال") ||
          html.includes("submit") ||
          html.includes("plane") ||
          el.type === "submit"
        ) {
          return el;
        }
      }

      if (composer) {
        const validElements = Array.from(
          composer.querySelectorAll('button, [role="button"]')
        ).filter(
          (b) =>
            b.offsetParent !== null &&
            (!b.id || !b.id.includes("bale-enc")) &&
            !b.dataset?.baleEncUi &&
            !b.closest?.('[data-bale-enc-ui="1"]') &&
            !b.matches(
              '[aria-label*="emoji" i], [aria-label*="attach" i], [aria-label*="پیوست" i], [aria-label*="voice" i], [aria-label*="میکروفون" i]'
            )
        );
        if (validElements.length > 0) {
          return validElements[validElements.length - 1];
        }
      }
    }

    return null;
  }

  isSendButton(target) {
    if (!target || !target.closest) return false;
    if (target.closest('[data-bale-enc-ui="1"]')) return false;

    const sendBtn = this.getSendButtonElement();
    if (sendBtn && (sendBtn === target || sendBtn.contains(target))) {
      return true;
    }

    const btn = target.closest(
      'button, [role="button"], div[class*="send" i], [class*="send-btn" i], [data-testid*="send" i]'
    );
    if (!btn) return false;
    if ((btn.id && btn.id.includes("bale-enc")) || btn.dataset?.baleEncUi || btn.closest?.('[data-bale-enc-ui="1"]')) return false;

    const html = btn.outerHTML.toLowerCase();
    if (
      html.includes("emoji") ||
      html.includes("attach") ||
      html.includes("پیوست") ||
      html.includes("voice") ||
      html.includes("میکروفون")
    ) {
      return false;
    }

    if (
      html.includes("send") ||
      html.includes("ارسال") ||
      html.includes("submit") ||
      html.includes("plane") ||
      btn.type === "submit"
    ) {
      return true;
    }

    const inputEl = this.getInputElement();
    if (inputEl && btn.getBoundingClientRect && inputEl.getBoundingClientRect) {
      const btnRect = btn.getBoundingClientRect();
      const inputRect = inputEl.getBoundingClientRect();
      const verticallyAligned =
        Math.abs(btnRect.bottom - inputRect.bottom) < 60 ||
        Math.abs(btnRect.top - inputRect.top) < 60;
      const horizontallyNear =
        Math.abs(btnRect.right - inputRect.left) < 120 ||
        Math.abs(btnRect.left - inputRect.right) < 120;

      if (verticallyAligned && horizontallyNear && btn.querySelector("svg")) {
        const isSendSide = btnRect.left <= inputRect.left + 40;
        if (isSendSide) return true;
      }
    }

    return false;
  }

  isOutgoingMessageElement(el) {
    if (!el || !el.closest) return false;

    let node = el;
    for (
      let depth = 0;
      depth < 6 && node && node !== document.body;
      depth++, node = node.parentElement
    ) {
      const cls = typeof node.className === "string" ? node.className : "";
      const dataOut =
        node.getAttribute?.("data-out") ||
        node.getAttribute?.("data-outgoing") ||
        node.getAttribute?.("data-is-out") ||
        node.getAttribute?.("data-own");

      if (dataOut === "true" || dataOut === "1") return true;
      if (dataOut === "false" || dataOut === "0") return false;

      if (
        /(^|[\s_-])(out|outgoing|own|sent|is-out|isOut|message-out|msg-out|self|me)([\s_-]|$)/i.test(
          cls
        )
      ) {
        return true;
      }
      if (
        /(^|[\s_-])(in|incoming|received|is-in|isIn|message-in|msg-in|peer)([\s_-]|$)/i.test(
          cls
        )
      ) {
        return false;
      }
    }

    return false;
  }

  triggerClick(element) {
    if (!element) return;
    const opts = { bubbles: true, cancelable: true, view: window, buttons: 1 };
    element.dispatchEvent(new PointerEvent("pointerdown", opts));
    element.dispatchEvent(new MouseEvent("mousedown", opts));
    element.dispatchEvent(new PointerEvent("pointerup", opts));
    element.dispatchEvent(new MouseEvent("mouseup", opts));
    element.click();
  }

  triggerEnter(element) {
    if (!element) return;
    const opts = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      view: window
    };
    element.dispatchEvent(new KeyboardEvent("keydown", opts));
    element.dispatchEvent(new KeyboardEvent("keypress", opts));
    element.dispatchEvent(new KeyboardEvent("keyup", opts));
  }

  /**
   * آیا این عنصر مربوط به پیش‌نمایش آخرین پیام در لیست چت‌ها یا صفحه خارج از چت است؟
   */
  isChatListPreviewElement(el) {
    if (!el || !el.closest) return false;

    // اگر هیچ چتی باز نیست (صفحه خارج از چت)، تمام پیام‌های روی صفحه پیش‌نمایش لیست چت‌ها هستند
    if (!this.getActiveChatId() || !this.getInputElement()) {
      return true;
    }

    if (
      el.closest(
        'aside, nav, [role="navigation"], a[href], ' +
          '[class*="last-message" i], [class*="lastMessage" i], ' +
          '[class*="message-preview" i], [class*="messagePreview" i], ' +
          '[class*="dialog-list" i], [class*="dialogList" i], ' +
          '[class*="chat-list" i], [class*="chatList" i], ' +
          '[class*="conversation-list" i], [class*="conversationList" i], ' +
          '[class*="chat-item" i], [class*="chatItem" i], ' +
          '[class*="dialog-item" i], [class*="dialogItem" i]'
      )
    ) {
      return true;
    }

    const chatListContainer = this.getChatListContainer();
    if (chatListContainer && chatListContainer.contains(el)) {
      return true;
    }

    // پیش‌نمایش‌ها معمولاً تک‌خطی و با ellipsis بریده می‌شوند.
    let node = el;
    for (
      let depth = 0;
      depth < 5 && node && node !== document.body;
      depth++, node = node.parentElement
    ) {
      const style = window.getComputedStyle(node);
      const clipped =
        style.overflow === "hidden" ||
        style.overflowX === "hidden" ||
        style.overflowY === "hidden";
      const lineClamped =
        style.webkitLineClamp && style.webkitLineClamp !== "none";

      if ((style.textOverflow === "ellipsis" || lineClamped) && clipped) {
        return true;
      }
      if (style.whiteSpace === "nowrap" && clipped) return true;
    }

    return false;
  }

  isChatNavigationTarget(target) {
    if (!target || !target.closest) return false;

    if (
      target.closest(
        '[data-bale-enc-ui="1"], #bale-enc-floating-lock-btn, #bale-enc-chat-settings-btn, ' +
          '#bale-enc-start-handshake-btn, #bale-enc-consent-prompt, #bale-enc-composer-lock-overlay, ' +
          '#bale-enc-key-request-modal-backdrop, #bale-enc-key-request-modal, ' +
          '#bale-enc-toast-container, .bale-enc-toast'
      )
    ) {
      return false;
    }

    const composer = this.getComposerElement();
    if (composer && composer.contains(target)) return false;
    if (this.isSendButton(target)) return false;

    const link = target.closest("a[href]");
    if (link) {
      const href = link.getAttribute("href") || "";
      if (/\/chat\//i.test(href) || /[?&#](uid|id|peer_id)=/i.test(href)) {
        return true;
      }
    }

    const button = target.closest('button, [role="button"], [aria-label]');
    if (button) {
      const label = [
        button.getAttribute("aria-label"),
        button.getAttribute("title"),
        button.getAttribute("data-testid"),
        button.className
      ]
        .filter((part) => typeof part === "string" && part)
        .join(" ");
      if (/(^|[\s_-])(back|close|بازگشت|بستن)([\s_-]|$)/i.test(label)) {
        return true;
      }
    }

    if (
      target.closest(
        'aside, nav, [role="navigation"], [class*="sidebar" i], ' +
          '[class*="side-bar" i], [class*="dialog-list" i], ' +
          '[class*="dialogList" i], [class*="chat-list" i], ' +
          '[class*="chatList" i], [class*="conversation-list" i], ' +
          '[class*="conversationList" i], [class*="drawer" i]'
      )
    ) {
      return true;
    }

    const listContainer = this.getChatListContainer();
    return Boolean(listContainer && listContainer.contains(target));
  }

  getChatListContainer() {
    const direct = document.querySelector(
      'aside, nav, [role="navigation"], [class*="sidebar" i], ' +
        '[class*="side-bar" i], [class*="dialog-list" i], ' +
        '[class*="dialogList" i], [class*="chat-list" i], ' +
        '[class*="chatList" i], [class*="conversation-list" i], ' +
        '[class*="conversationList" i], [class*="drawer" i]'
    );
    if (direct) return direct;

    const anchors = document.querySelectorAll(
      '[data-bale-enc-preview="1"], ' +
        '[class*="last-message" i], [class*="lastMessage" i], ' +
        '[class*="message-preview" i], [class*="messagePreview" i], ' +
        '[class*="draft" i], a[href*="/chat/"], [data-peer-id], [data-chat-id]'
    );

    const inputEl = this.getInputElement();

    for (const anchor of anchors) {
      let node = anchor.parentElement;
      for (
        let depth = 0;
        depth < 10 && node && node !== document.body;
        depth++, node = node.parentElement
      ) {
        if (inputEl && node.contains(inputEl)) break;
        if (node.getAttribute("role") === "list" || node.getAttribute("role") === "listbox") {
          return node;
        }
        const style = window.getComputedStyle(node);
        const scrollable =
          (style.overflowY === "auto" || style.overflowY === "scroll") &&
          node.scrollHeight > node.clientHeight + 8;
        if (scrollable) return node;
      }
    }

    const scrollContainers = document.querySelectorAll('[role="list"], [role="listbox"], [role="grid"], div');
    const vw = window.innerWidth || 1280;
    for (const candidate of scrollContainers) {
      if (inputEl && candidate.contains(inputEl)) continue;
      const rect = candidate.getBoundingClientRect?.();
      if (!rect || rect.width < 180 || rect.width > vw * 0.48 || rect.height < 220) {
        continue;
      }
      const style = window.getComputedStyle(candidate);
      if (
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        candidate.children.length >= 2
      ) {
        return candidate;
      }
    }

    return null;
  }

  /**
   * پیدا کردن تمام عناصر متنی حاوی پیشوندهای رمزنگاری یا تبادل کلید (حتی اگر در لیست چت‌ها بریده شده باشند).
   */
  getMessageElements() {
    const decoratedNodes = document.querySelectorAll('[data-bale-enc-decorated="1"]');
    for (const node of decoratedNodes) {
      MessageDecorator.cleanupIfRecycled(node);
    }

    const elements = new Set();

    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (node.nodeValue && CONSTANTS.containsReservedPrefix(node.nodeValue)) {
            const p = node.parentElement;
            if (!p) return NodeFilter.FILTER_REJECT;
            if (p.closest('.bale-enc-ui-root, [data-bale-enc-ui="1"]')) {
              return NodeFilter.FILTER_REJECT;
            }
            if (p.isContentEditable || p.closest('[contenteditable="true"]')) {
              return NodeFilter.FILTER_REJECT;
            }
            if (
              p.tagName === "SCRIPT" ||
              p.tagName === "STYLE" ||
              p.tagName === "TEXTAREA" ||
              p.tagName === "INPUT"
            ) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
          }
          return NodeFilter.FILTER_SKIP;
        }
      }
    );

    let textNode;
    while ((textNode = walker.nextNode())) {
      if (textNode.parentElement) {
        elements.add(textNode.parentElement);
      }
    }

    const remainingDecorated = document.querySelectorAll(
      '[data-bale-enc-decorated="1"], [data-bale-enc-failed="true"]'
    );
    for (const el of remainingDecorated) {
      if (!MessageDecorator.cleanupIfRecycled(el)) {
        elements.add(el);
      }
    }

    const result = Array.from(elements);
    for (const el of result) {
      if (this.isChatListPreviewElement(el)) {
        el.dataset.baleEncPreview = "1";
      } else {
        delete el.dataset.baleEncPreview;
      }
    }

    return result;
  }

  getInputValue(inputEl) {
    if (!inputEl) return "";
    if (inputEl.tagName === "TEXTAREA" || inputEl.tagName === "INPUT") {
      return inputEl.value;
    }
    return inputEl.innerText ? inputEl.innerText.replace(/\u00A0/g, " ").trim() : "";
  }

  setInputValue(inputEl, text) {
    if (!inputEl) return;
    inputEl.focus();

    if (inputEl.tagName === "TEXTAREA" || inputEl.tagName === "INPUT") {
      const proto =
        inputEl.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) {
        setter.call(inputEl, text);
      } else {
        inputEl.value = text;
      }
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    inputEl.focus();
    document.execCommand("selectAll", false, null);

    let success = false;
    try {
      success = text
        ? document.execCommand("insertText", false, text)
        : document.execCommand("delete", false, null);
    } catch {}

    const current = (this.getInputValue(inputEl) || "").trim();
    const expected = (text || "").trim();

    if (!text || !success || current !== expected) {
      const inputType = text ? "insertText" : "deleteContentBackward";
      const dt = new DataTransfer();
      if (text) dt.setData("text/plain", text);

      inputEl.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType,
          data: text || null,
          dataTransfer: dt
        })
      );

      inputEl.textContent = text;

      inputEl.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType,
          data: text || null
        })
      );
    }
  }
}
