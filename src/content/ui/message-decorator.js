import { CONSTANTS } from '../../shared/constants.js';
import { StorageManager } from '../../shared/storage.js';
import { IdentityManager } from '../../shared/identity.js';
import { decryptMessage, decryptErrorMessage, trustBadge, TRUST } from '../../shared/keys.js';

/**
 * نمایش پیام‌های رمزنگاری‌شده داخل حباب‌های پیام بله.
 *
 * حالت محافظت‌شده: متن رمزگشایی‌شده هرگز وارد DOM بله نمی‌شود؛ به جای آن یک قاب متعلق به افزونه
 * (reader.html) در حباب قرار می‌گیرد که خودش پیام را رمزگشایی و نمایش می‌دهد.
 * حالت کلاسیک: متن رمزگشایی‌شده مثل نسخه‌های قبلی داخل DOM صفحه درج می‌شود.
 */
export class MessageDecorator {
  // کش متن رمزگشایی‌شده؛ کلید آن شامل شناسه چت است تا نتیجه یک چت در چت دیگر استفاده نشود.
  static sessionCache = new Map();
  static options = {
    protectedMode: false,
    getChat: () => ({ messenger: "bale", uid: null }),
    mountReader: null
  };

  static configure(options) {
    this.options = { ...this.options, ...options };
  }

  static cacheKey(ciphertext, uid) {
    return `${uid || ""}|${ciphertext}`;
  }

  static cachePlaintext(ciphertext, plaintext, uid = null) {
    if (!ciphertext || !plaintext) return;
    const key = CONSTANTS.extractCiphertext(ciphertext) || ciphertext.trim();
    this.sessionCache.set(this.cacheKey(key, uid ?? this.options.getChat().uid), {
      plaintext,
      trust: TRUST.OWN
    });
  }

  static clearCache() {
    this.sessionCache.clear();
  }

  static getRawText(el) {
    if (!el) return "";
    let text = "";
    for (const node of el.childNodes) {
      if (
        node.nodeType === Node.ELEMENT_NODE &&
        (node.classList?.contains("bale-enc-ui-root") ||
          node.dataset?.baleEncUi === "1")
      ) {
        continue;
      }
      text += node.textContent || "";
    }
    return text;
  }

  static cleanupIfRecycled(el) {
    if (!el || el.dataset?.baleEncDecorated !== "1") return false;
    const raw = this.getRawText(el);

    const stillEncrypted =
      CONSTANTS.containsReservedPrefix(raw) ||
      CONSTANTS.isKeyExchangeMessage(raw) ||
      Boolean(CONSTANTS.extractCiphertext(raw));

    if (!stillEncrypted) {
      this.unmountUI(el);
      return true;
    }
    return false;
  }

  static unmountUI(el) {
    if (!el) return;
    const roots = el.querySelectorAll('.bale-enc-ui-root, [data-bale-enc-ui="1"]');
    for (const r of roots) {
      r.remove();
    }
    el.classList.remove("bale-enc-host");
    delete el.dataset.baleEncDecorated;
    delete el.dataset.baleEncProcessed;
    delete el.dataset.baleEncKeyProcessed;
    delete el.dataset.baleEncFailed;
    delete el.dataset.baleEncCiphertext;
    delete el.dataset.baleEncPreview;
  }

  static mountUI(el, contentNode, ciphertext = "") {
    if (!el) return;

    if (!el.classList.contains("bale-enc-host") && typeof window !== "undefined" && window.getComputedStyle) {
      try {
        const computed = window.getComputedStyle(el);
        if (computed.fontSize && computed.fontSize !== "0px") {
          el.dataset.baleEncOrigFontSize = computed.fontSize;
        }
        if (computed.color && computed.color !== "rgba(0, 0, 0, 0)") {
          el.dataset.baleEncOrigColor = computed.color;
        }
      } catch {}
    }

    let uiRoot = el.querySelector(':scope > .bale-enc-ui-root');
    if (!uiRoot) {
      uiRoot = document.createElement("span");
      uiRoot.className = "bale-enc-ui-root";
      uiRoot.dataset.baleEncUi = "1";
      el.appendChild(uiRoot);
    }

    if (el.dataset.baleEncOrigFontSize) {
      uiRoot.style.setProperty("--bale-enc-font-size", el.dataset.baleEncOrigFontSize);
    }
    if (el.dataset.baleEncOrigColor) {
      uiRoot.style.setProperty("--bale-enc-text-color", el.dataset.baleEncOrigColor);
    }

    uiRoot.textContent = "";
    uiRoot.appendChild(contentNode);

    el.classList.add("bale-enc-host");
    el.dataset.baleEncDecorated = "1";
    if (ciphertext) {
      el.dataset.baleEncCiphertext = ciphertext;
    }
  }

  static async processElement(el, chatConfig, ciphertextOverride = null) {
    if (!el) return;

    if (!ciphertextOverride && this.cleanupIfRecycled(el)) {
      return;
    }

    const rawContent = this.getRawText(el);

    if (el.dataset.baleEncPreview === "1") {
      if (CONSTANTS.isKeyExchangePreview(rawContent)) {
        this.renderPreview(el, CONSTANTS.MESSAGES.KEY_EXCHANGE_PREVIEW, rawContent);
        return;
      }
      if (
        CONSTANTS.isCiphertextPreview(rawContent) ||
        CONSTANTS.containsReservedPrefix(rawContent) ||
        ciphertextOverride
      ) {
        this.renderPreview(
          el,
          CONSTANTS.MESSAGES.DECRYPTED_BADGE,
          ciphertextOverride || rawContent
        );
        return;
      }
      return;
    }

    if (!ciphertextOverride && CONSTANTS.isKeyExchangeMessage(rawContent)) return;

    if (!ciphertextOverride && CONSTANTS.isKeyExchangePreview(rawContent)) {
      this.renderPreview(el, CONSTANTS.MESSAGES.KEY_EXCHANGE_PREVIEW, rawContent);
      return;
    }

    const ciphertext =
      ciphertextOverride ||
      CONSTANTS.extractCiphertext(rawContent) ||
      el.dataset.baleEncCiphertext;
    if (!ciphertext) return;

    const { messenger, uid } = this.options.getChat();
    const protectedMode = Boolean(this.options.protectedMode && this.options.mountReader);

    if (protectedMode) {
      // قاب خواننده خودش کلیدها را می‌خواند و با تغییر آن‌ها دوباره تلاش می‌کند؛ نیازی به خواندن حافظه در اینجا نیست
      const marker = `P|${uid}|${ciphertext}`;
      if (el.dataset.baleEncProcessed === marker && el.querySelector(".bale-enc-reader-frame")) return;
      el.dataset.baleEncProcessed = marker;
      this.options.mountReader(el, ciphertext);
      delete el.dataset.baleEncFailed;
      return;
    }

    const recovered = uid ? await StorageManager.getRecoveredPeerKeys(messenger, uid) : [];
    const peerMarker = chatConfig
      ? `${chatConfig.mode || "rsa"}:${chatConfig.peerFingerprint || "none"}:${(chatConfig.peerKeyHistory || []).length}:${(chatConfig.passwordHistory || []).length}:${recovered.length}:${chatConfig.updatedAt || 0}`
      : `none:${recovered.length}`;
    const marker = `C|${uid}|${ciphertext}|${peerMarker}`;

    if (el.dataset.baleEncProcessed === marker && el.dataset.baleEncFailed !== "true") {
      return;
    }
    el.dataset.baleEncProcessed = marker;

    const cacheKey = this.cacheKey(ciphertext, uid);
    if (this.sessionCache.has(cacheKey)) {
      const cached = this.sessionCache.get(cacheKey);
      this.renderSuccess(el, cached.plaintext, ciphertext, cached.trust);
      return;
    }

    let identity = null;
    try {
      identity = await IdentityManager.getIdentity();
    } catch {
      // بدون هویت فقط پیام‌های پسوردی قابل خواندن‌اند
    }

    const result = await decryptMessage(ciphertext, { identity, chat: chatConfig, recovered });
    if (result.ok) {
      this.sessionCache.set(cacheKey, { plaintext: result.plaintext, trust: result.trust });
      this.renderSuccess(el, result.plaintext, ciphertext, result.trust);
    } else {
      this.renderWarning(el, decryptErrorMessage(result.error), ciphertext);
    }
  }

  static async decryptForEdit(ciphertext, chatConfig) {
    const token = CONSTANTS.extractCiphertext(ciphertext);
    if (!token) return null;
    const { messenger, uid } = this.options.getChat();

    const cacheKey = this.cacheKey(token, uid);
    if (this.sessionCache.has(cacheKey)) {
      return this.sessionCache.get(cacheKey).plaintext;
    }

    let identity = null;
    try {
      identity = await IdentityManager.getIdentity();
    } catch {
      // ادامه
    }
    const recovered = uid ? await StorageManager.getRecoveredPeerKeys(messenger, uid) : [];
    const result = await decryptMessage(token, { identity, chat: chatConfig, recovered });
    if (!result.ok) return null;
    // فقط پیام‌های خود کاربر یا فرستنده تأییدشده قابل ویرایش‌اند (بله فقط اجازه ویرایش پیام خود را می‌دهد)
    this.sessionCache.set(cacheKey, { plaintext: result.plaintext, trust: result.trust });
    return result.plaintext;
  }

  static renderPreview(el, text = CONSTANTS.MESSAGES.DECRYPTED_BADGE, ciphertext = "") {
    const badge = document.createElement("span");
    badge.className = "bale-enc-preview";
    badge.textContent = text;
    this.mountUI(el, badge, ciphertext || el.dataset.baleEncCiphertext || "");
    delete el.dataset.baleEncFailed;
  }

  static renderKeyExchange(el, text, rawPayload = "") {
    const notice = document.createElement("span");
    notice.className = "bale-enc-key-exchange";
    notice.textContent = text;
    notice.title = CONSTANTS.MESSAGES.KEEP_KEY_MSG_WARN;
    this.mountUI(el, notice, rawPayload);
    delete el.dataset.baleEncFailed;
  }

  static renderSuccess(el, plaintext, ciphertext = "", trust = TRUST.PEER) {
    const container = document.createElement("div");
    container.className = "bale-enc-container";

    const badge = document.createElement("span");
    badge.className = trust === TRUST.UNCONFIRMED ? "bale-enc-badge unconfirmed" : "bale-enc-badge";
    badge.textContent = trustBadge(trust);
    if (trust === TRUST.UNCONFIRMED) badge.title = CONSTANTS.MESSAGES.UNCONFIRMED_SENDER_HINT;

    const textNode = document.createElement("div");
    textNode.className = "bale-enc-plaintext";
    textNode.textContent = plaintext;

    container.appendChild(badge);
    container.appendChild(textNode);

    this.mountUI(el, container, ciphertext || el.dataset.baleEncCiphertext || "");
    delete el.dataset.baleEncFailed;
  }

  static renderWarning(el, warningText, ciphertext = "") {
    const errSpan = document.createElement("span");
    errSpan.className = "bale-enc-error";
    errSpan.textContent = warningText;

    if (warningText === CONSTANTS.MESSAGES.OLD_PRIVATE_KEY_LOST) {
      const restoreBtn = document.createElement("button");
      restoreBtn.type = "button";
      restoreBtn.className = "bale-enc-restore-link";
      restoreBtn.textContent = "📤 بازیابی پشتیبان";
      restoreBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          chrome.runtime.sendMessage({ action: "open_popup", tab: "keys" });
        } catch {}
      };
      errSpan.appendChild(document.createTextNode(" "));
      errSpan.appendChild(restoreBtn);
    }

    this.mountUI(el, errSpan, ciphertext || el.dataset.baleEncCiphertext || "");
    el.dataset.baleEncFailed = "true";
  }
}
