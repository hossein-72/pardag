import { BaleAdapter } from './adapters/adapter-bale.js';
import { StorageManager } from '../shared/storage.js';
import { IdentityManager } from '../shared/identity.js';
import { CryptoEngine } from './crypto/crypto.js';
import { CONSTANTS } from '../shared/constants.js';
import { LockButtonUI } from './ui/lock-button.js';
import { MessageDecorator } from './ui/message-decorator.js';
import { ToastUI } from './ui/toast.js';
import { ProtectedFrames } from './ui/protected-frames.js';
import {
  evaluateKeyExchange,
  KX_ACTIONS,
  sendPermission,
  sendBlockedMessage,
  getOwnOutstandingSession,
  samePublicKeys
} from '../shared/handshake.js';

class ContentController {
  constructor(adapter) {
    this.adapter = adapter;
    this.currentChatId = null;
    this.currentChatType = "none";
    this.currentChatConfig = null;
    this.currentChatDisplayName = "";
    this.pendingPeer = null;
    this.isEncryptingAndSending = false;
    this.isSendingControl = false;
    this.handshakeInFlight = false;
    this.retryInFlight = false;
    this.lastUrl = window.location.href;
    this.lastHandshakeAttempt = 0;
    this.pendingNotified = new Set();
    this.rejectedHandshakes = new Set();
    this.terminatedSessions = {};
    this.editRestoreTimer = null;
    this.editRestoreInFlight = false;
    this.lastSendAt = 0;
    this.lastUserTypingAt = 0;
    this.keyExchangeChain = Promise.resolve();
    this.keyExchangeTtlMs = CONSTANTS.KEY_EXCHANGE_TTL_MS;

    // وضعیت پیش‌نویس محلی
    this.draftSaveTimer = null;
    this.pendingDraftSave = null;
    this.draftWriteChain = Promise.resolve();
    this.draftRestoreTimer = null;
    this.draftEscapeRestoreTimer = null;
    this.draftSnapshotPending = false;
    this.draftPendingSnapshot = null;
    this.draftStateInFlight = false;
    this.draftStateChatId = null;
    this.draftStateLoadedFor = null;
    this.draftStateLocal = null;
    this.draftStateObserveAfter = 0;
    this.draftStateRestoreSuppressUntil = 0;
    this.suppressDraftInput = false;
    this.draftInputSuppressedUntil = 0;
    this.draftUserTypedSinceOpen = false;
    this.draftEditModeActive = false;
    this.draftLastKnown = { chatId: null, text: "", displayName: "" };
    this.navIntervalId = null;
    this.messageObserver = null;
    this.contextInvalidated = false;

    // حالت محافظت‌شده و قاب‌های افزونه
    this.settings = { ...CONSTANTS.DEFAULT_SETTINGS };
    this.frames = null;
    this.programmaticInput = false;
    this.protectedEditCiphertext = null;
    this.autoAckInFlight = new Set();
    this.lastFocusRedirectAt = 0;
  }

  isContextInvalidated(err = null) {
    const msg = String(err?.message || err || "");
    if (
      this.contextInvalidated ||
      !chrome?.runtime?.id ||
      msg.includes("Extension context invalidated")
    ) {
      this.contextInvalidated = true;
      if (this.navIntervalId) {
        clearInterval(this.navIntervalId);
        this.navIntervalId = null;
      }
      if (this.messageObserver) {
        this.messageObserver.disconnect();
        this.messageObserver = null;
      }
      return true;
    }
    return false;
  }

  async init() {
    this.draftWriteChain = StorageManager.pruneDrafts().catch((err) =>
      console.warn("[Pardag E2EE] draft prune failed:", err)
    );

    this.settings = await StorageManager.getSettings();
    this.frames = new ProtectedFrames(this);
    MessageDecorator.configure({
      protectedMode: Boolean(this.settings.protectedMode),
      getChat: () => this.getChatIdentity(),
      mountReader: (el, ciphertext) => this.frames.mountReader(el, ciphertext)
    });

    await this.loadTerminatedSessions();
    this.keyExchangeTtlMs = await StorageManager.getKeyExchangeTtlMs();
    this.publishDraftGuardChats();
    await this.syncChatState();
    this.setupNavigationObservers();
    this.setupMessageObserver();
    this.setupSendInterceptors();
    this.setupEditModeRestorer();
    this.setupDraftGuard();
    this.setupStorageListener();
    this.setupMessageListener();
    this.setupProtectedInputGuard();
  }

  getChatIdentity() {
    return { messenger: this.getMessenger(), uid: this.currentChatId };
  }

  isProtectedMode() {
    return Boolean(this.settings && this.settings.protectedMode);
  }

  /**
   * محدوده کادر پیام بله برای قرار دادن قاب نوشتن محافظت‌شده روی آن.
   * عرض از کامپوزر و ارتفاع از خود کادر ورودی گرفته می‌شود تا نوار پاسخ/ویرایش بله پوشانده نشود.
   */
  getComposerRect() {
    const inputEl = this.adapter.getInputElement();
    if (!inputEl || !this.adapter.isElementVisible?.(inputEl)) return null;
    const inputRect = inputEl.getBoundingClientRect();
    if (inputRect.width <= 0 || inputRect.height <= 0) return null;

    // اگر نوار پیام بله (کامپوزر) پیدا شد، قاب دقیقاً روی کل نوار قرار می‌گیرد تا آیکون‌ها هم کپی شوند
    const composer = this.adapter.getComposerElement();
    if (composer && composer.contains(inputEl)) {
      const c = composer.getBoundingClientRect();
      if (c.width > 120 && c.height > 0 && c.height < 220) {
        return { left: c.left, right: c.right, top: c.top, bottom: c.bottom, width: c.width, height: c.height, bar: true };
      }
    }

    const left = inputRect.left;
    const right = inputRect.right;
    const top = inputRect.top - 6;
    const bottom = Math.min(window.innerHeight, inputRect.bottom + 6);
    return { left, right, top, bottom, width: right - left, height: bottom - top };
  }

  /** نمایش یا حذف قاب نوشتن محافظت‌شده متناسب با وضعیت چت فعلی. */
  updateProtectedCompose() {
    if (!this.frames) return;
    const config = this.currentChatConfig;
    const shouldShow =
      this.isProtectedMode() &&
      this.currentChatId &&
      config &&
      config.enabled !== false &&
      this.currentChatType !== "channel" &&
      this.currentChatType !== "bot" &&
      !this.adapter.isNonChatView?.();

    if (!shouldShow) {
      this.frames.removeCompose();
      this.protectedEditCiphertext = null;
      return;
    }

    this.frames.ensureCompose({
      messenger: this.getMessenger(),
      uid: this.currentChatId,
      displayName: this.getDraftDisplayName(),
      chatType: this.currentChatType,
      editing: this.protectedEditCiphertext
    });
  }

  /**
   * در حالت محافظت‌شده نباید متنی در کادر پیام خود بله تایپ شود (اسکریپت‌های بله هر کلید را می‌بینند).
   * تایپ و چسباندن در کادر بله متوقف و تمرکز به قاب محافظت‌شده منتقل می‌شود.
   */
  setupProtectedInputGuard() {
    const isBaleInput = (target) => {
      const inputEl = this.adapter.getInputElement();
      return Boolean(inputEl && target && (inputEl === target || inputEl.contains(target)));
    };

    const guard = (e) => {
      if (!e.isTrusted || this.programmaticInput) return;
      if (!this.frames || !this.frames.isComposeActive()) return;
      if (!isBaleInput(e.target)) return;
      if (e.type === "keydown") {
        const producesInput = e.key.length === 1 || e.key === "Enter" || e.key === "Backspace" || e.key === "Delete";
        if (!producesInput || ((e.ctrlKey || e.metaKey) && !["v", "V", "x", "X"].includes(e.key))) return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      this.frames.focusCompose();
    };

    for (const type of ["keydown", "keypress", "beforeinput", "paste", "drop", "cut"]) {
      document.addEventListener(type, guard, true);
    }

    document.addEventListener(
      "focusin",
      (e) => {
        if (this.programmaticInput || !this.frames || !this.frames.isComposeActive()) return;
        if (!isBaleInput(e.target)) return;
        const now = Date.now();
        if (now - this.lastFocusRedirectAt < 250) return;
        this.lastFocusRedirectAt = now;
        this.frames.focusCompose();
      },
      true
    );
  }
  async loadTerminatedSessions() {
    try {
      this.terminatedSessions = (await StorageManager.getTerminatedSessions()) || {};
      for (const key of Object.keys(this.terminatedSessions)) {
        this.rejectedHandshakes.add(key);
      }
    } catch {
      this.terminatedSessions = {};
    }
  }

  isSessionTerminated(uid, fingerprint, sessionId) {
    const specificKey = `${uid}:${fingerprint || ""}:${sessionId || ""}`;
    if (this.rejectedHandshakes.has(specificKey) || this.terminatedSessions[specificKey]) {
      return true;
    }
    if (sessionId) {
      const sessionOnlyKey = `${uid}:SESSION:${sessionId}`;
      if (this.rejectedHandshakes.has(sessionOnlyKey) || this.terminatedSessions[sessionOnlyKey]) {
        return true;
      }
    }
    return false;
  }

  async recordSessionTerminated(uid, fingerprint, sessionId, reason = "expired") {
    const specificKey = `${uid}:${fingerprint || ""}:${sessionId || ""}`;
    this.rejectedHandshakes.add(specificKey);
    this.terminatedSessions[specificKey] = { reason, terminatedAt: Date.now() };
    await StorageManager.markSessionTerminated(specificKey, reason);

    if (sessionId) {
      const sessionOnlyKey = `${uid}:SESSION:${sessionId}`;
      this.rejectedHandshakes.add(sessionOnlyKey);
      this.terminatedSessions[sessionOnlyKey] = { reason, terminatedAt: Date.now() };
      await StorageManager.markSessionTerminated(sessionOnlyKey, reason);
    }
  }

  getMessenger() {
    return this.adapter.getName();
  }

  async publishDraftGuardChats() {
    try {
      const chats = await StorageManager.getEncryptedChats();
      const prefix = `${this.getMessenger()}_`;
      const uids = [];

      for (const [key, config] of Object.entries(chats || {})) {
        if (!key.startsWith(prefix)) continue;
        if (config && config.enabled === false) continue;

        const uid = String(config?.uid || key.slice(prefix.length)).trim();
        if (uid) uids.push(uid);
      }

      window.postMessage(
        { type: "BALE_ENC_DRAFT_UIDS", uids },
        window.location.origin
      );
    } catch (err) {
      console.warn("[Pardag E2EE] draft guard UID publish failed:", err);
    }
  }

  getMode(config) {
    if (!config) return null;
    return config.mode || (config.password ? "password" : "rsa");
  }

  // ---------------------------------------------------------------------------
  // همگام‌سازی وضعیت چت و بررسی انقضای زمانی درخواست‌های تبادل کلید
  // ---------------------------------------------------------------------------

  async syncChatState() {
    const previousUid = this.currentChatId;
    const uid = this.adapter.getActiveChatId();
    this.currentChatId = uid;
    this.currentChatType = uid ? (this.adapter.getChatType?.() || "private") : "none";
    const isChatSwitch = previousUid !== uid;

    await this.loadTerminatedSessions();
    this.keyExchangeTtlMs = await StorageManager.getKeyExchangeTtlMs();

    if (uid) {
      this.currentChatConfig = await StorageManager.getChatConfig(
        this.getMessenger(),
        uid
      );
      this.pendingPeer = await StorageManager.getPendingPeer(
        this.getMessenger(),
        uid
      );
      await this.checkPendingHandshakeExpiration();
    } else {
      this.currentChatConfig = null;
      this.pendingPeer = null;
    }

    this.currentChatDisplayName = uid
      ? (this.currentChatConfig && this.currentChatConfig.displayName) ||
        this.adapter.getActiveChatDisplayName() ||
        ""
      : "";

    if (isChatSwitch) this.protectedEditCiphertext = null;
    this.handleDraftChatChange(previousUid, uid);

    this.renderLockUI();
    this.updateProtectedCompose();
    this.notifyPendingPeer();
    this.scanAllMessages({ isInitialHistoryScan: isChatSwitch });

    if (uid) {
      this.scheduleDraftRestore(uid);
    }
  }

  async checkPendingHandshakeExpiration() {
    if (!this.currentChatId || this.currentChatType === "group") return;
    if (this.expirationCheckInFlight) return;
    this.expirationCheckInFlight = true;
    try {
      const messenger = this.getMessenger();
      const uid = this.currentChatId;
      const now = Date.now();

      const candidate =
        (this.currentChatConfig && this.currentChatConfig.pendingCandidate) ||
        this.pendingPeer;

      if (candidate && CryptoEngine.isKeyExchangeExpired({ timestamp: candidate.peerKeyTimestamp }, this.keyExchangeTtlMs, now)) {
        await this.expireTargetPendingRequest(candidate, false);
      }

      const config = this.currentChatConfig;
      if (!config || this.getMode(config) !== "rsa") return;

      const rawOwnSession =
        config.ownSessionId ||
        (config.handshakeState === CONSTANTS.HANDSHAKE_STATES.AWAITING_ACK ? config.sessionId : null);
      if (!rawOwnSession) return;
      if (getOwnOutstandingSession(config, now, this.keyExchangeTtlMs)) return;

      // درخواست ما بدون پاسخ منقضی شد
      await this.recordSessionTerminated(uid, "", rawOwnSession, "initiator_timeout");
      const hasKey = Boolean(config.peerPublicKey && config.peerSigningPublicKey);
      this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
        ownSessionId: null,
        ownSessionStartedAt: null,
        ...(hasKey
          ? { handshakeState: config.keyChanged ? CONSTANTS.HANDSHAKE_STATES.KEY_CHANGED : CONSTANTS.HANDSHAKE_STATES.ACTIVE }
          : { handshakeState: CONSTANTS.HANDSHAKE_STATES.EXPIRED, sessionId: null })
      });
      this.renderLockUI();
      ToastUI.show(CONSTANTS.MESSAGES.HANDSHAKE_EXPIRED_INITIATOR, "warning", 6500);
    } finally {
      this.expirationCheckInFlight = false;
    }
  }

  async expireTargetPendingRequest(candidate = null, showToast = true) {
    if (!this.currentChatId || this.currentChatType !== "private") return;
    const messenger = this.getMessenger();
    const uid = this.currentChatId;
    const targetCandidate =
      candidate ||
      (this.currentChatConfig && this.currentChatConfig.pendingCandidate) ||
      this.pendingPeer;

    if (targetCandidate) {
      await this.recordSessionTerminated(
        uid,
        targetCandidate.peerFingerprint || "",
        targetCandidate.sessionId || "",
        "target_expired"
      );
    }

    await StorageManager.removePendingPeer(messenger, uid);
    this.pendingPeer = null;

    if (this.currentChatConfig && this.getMode(this.currentChatConfig) === "rsa") {
      const cfg = this.currentChatConfig;
      const stillWaiting = Boolean(getOwnOutstandingSession(cfg, Date.now(), this.keyExchangeTtlMs));
      this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
        handshakeState: cfg.peerPublicKey
          ? CONSTANTS.HANDSHAKE_STATES.ACTIVE
          : stillWaiting
          ? CONSTANTS.HANDSHAKE_STATES.AWAITING_ACK
          : CONSTANTS.HANDSHAKE_STATES.EXPIRED,
        pendingCandidate: null,
        keyChanged: false
      });
    } else if (this.currentChatConfig && this.currentChatConfig.pendingCandidate) {
      this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
        pendingCandidate: null
      });
    }

    LockButtonUI.closeKeyExchangeModal();
    this.renderLockUI();
    if (showToast) {
      ToastUI.show(CONSTANTS.MESSAGES.HANDSHAKE_EXPIRED_TARGET, "warning", 6000);
    }
  }

  getUiCallbacks() {
    return {
      ttlMs: this.keyExchangeTtlMs,
      chatType: this.currentChatType,
      protectedComposeActive: Boolean(this.frames && this.frames.isComposeActive()),
      onToggle: (newState) => {
        if (!this.currentChatConfig) return;
        this.currentChatConfig.enabled = newState;
        this.renderLockUI();
      },
      onStartHandshake: () => {
        this.startKeyExchangeProcess().catch((err) => {
          console.warn("[Pardag E2EE] start handshake failed:", err);
          ToastUI.show("آغاز فرایند تبادل کلید ناموفق بود.", "error");
        });
      },
      onEnableRsa: () => {
        this.enableRsaForCurrentChat().catch((err) => {
          console.warn("[Pardag E2EE] enable RSA failed:", err);
          ToastUI.show("تایید تبادل کلید ناموفق بود.", "error");
        });
      },
      onApprovePeerKey: () => {
        this.approvePeerKeyAndSendAck().catch((err) => {
          console.warn("[Pardag E2EE] approve peer key failed:", err);
          ToastUI.show("تایید کلید مخاطب و ارسال پاسخ ناموفق بود.", "error");
        });
      },
      onRejectPeerKey: () => {
        this.rejectPeerKeyAndCancel().catch((err) => {
          console.warn("[Pardag E2EE] reject peer key failed:", err);
          ToastUI.show("رد درخواست تبادل کلید با خطا مواجه شد.", "error");
        });
      },
      onCancelHandshake: () => {
        this.cancelOwnHandshake().catch((err) => {
          console.warn("[Pardag E2EE] cancel handshake failed:", err);
          ToastUI.show("لغو درخواست تبادل کلید با خطا مواجه شد.", "error");
        });
      },
      onExpireHandshake: (expiredCandidate) => {
        this.expireTargetPendingRequest(expiredCandidate, true).catch((err) =>
          console.warn("[Pardag E2EE] expire handshake failed:", err)
        );
      },
      onOpenPopup: (tab) => this.openPopupForCurrentChat(tab),
      onVerify: () => {
        this.openVerifyDialog().catch((err) => console.warn("[Pardag E2EE] verify dialog failed:", err));
      },
      getSafetyNumber: async (candidate) => {
        if (!candidate || !candidate.peerPublicKey || !candidate.peerSigningPublicKey) return null;
        const identity = await IdentityManager.getIdentity();
        return CryptoEngine.computeSafetyNumber(identity, {
          encryptionPublicKeySpki: candidate.peerPublicKey,
          signingPublicKeySpki: candidate.peerSigningPublicKey
        });
      },
      onRetryHandshake: () => {
        this.startKeyExchangeProcess(true).catch((err) =>
          console.warn("[Pardag E2EE] retry handshake failed:", err)
        );
      }
    };
  }

  renderLockUI() {
    // قاب نوشتن باید پیش از دکمه‌ها به‌روز شود تا دکمه‌های داخل کادر بله در حالت محافظت‌شده ساخته نشوند
    this.updateProtectedCompose();
    const composerEl = this.adapter.getComposerElement();

    LockButtonUI.render(
      composerEl,
      this.currentChatId,
      this.currentChatConfig,
      this.pendingPeer,
      this.adapter,
      this.getUiCallbacks()
    );
  }

  openPopupForCurrentChat(tab = "add-chat") {
    if (
      !this.currentChatId ||
      (this.currentChatType !== "private" && this.currentChatType !== "group")
    ) {
      return;
    }

    try {
      chrome.runtime.sendMessage({
        action: "open_popup",
        uid: this.currentChatId,
        displayName: this.adapter.getActiveChatDisplayName(),
        tab
      });
    } catch (err) {
      console.warn("[Pardag E2EE] open popup failed:", err);
    }
  }

  notifyPendingPeer() {
    if (this.currentChatType !== "private") return;
    const candidate =
      (this.currentChatConfig && this.currentChatConfig.pendingCandidate) ||
      this.pendingPeer;
    if (!candidate) return;

    if (CryptoEngine.isKeyExchangeExpired({ timestamp: candidate.peerKeyTimestamp }, this.keyExchangeTtlMs)) {
      this.expireTargetPendingRequest(candidate, false).catch(() => {});
      return;
    }

    // تضمین نمایش فوری پنجره پاپ‌آپ روی صفحه
    LockButtonUI.renderKeyExchangeModal(
      this.currentChatId,
      this.currentChatConfig,
      this.pendingPeer,
      this.adapter,
      this.getUiCallbacks()
    );

    const key = `${this.currentChatId}:${candidate.peerFingerprint || ""}:${candidate.sessionId || ""}`;
    if (this.pendingNotified.has(key)) return;
    this.pendingNotified.add(key);

    const requesterName =
      candidate.displayName ||
      this.currentChatDisplayName ||
      this.adapter.getActiveChatDisplayName() ||
      this.currentChatId;

    ToastUI.show(
      `🔐 کاربر «${requesterName}» قصد تبادل کلید با شما را دارد.`,
      "info",
      6500
    );
  }

  // ---------------------------------------------------------------------------
  // فرایند تبادل کلید RSA
  // ---------------------------------------------------------------------------

  async startKeyExchangeProcess(isRetry = false) {
    if (!this.currentChatId) return false;
    if (this.currentChatType !== "private") {
      ToastUI.show("تبادل کلید RSA فقط در چت‌های خصوصی ۱:۱ پشتیبانی می‌شود. در گروه‌ها از کلید مشترک استفاده کنید.", "warning", 5500);
      return false;
    }
    if (this.handshakeInFlight || this.isSendingControl || this.isEncryptingAndSending) {
      return false;
    }

    const existingPending =
      this.pendingPeer ||
      (await StorageManager.getPendingPeer(this.getMessenger(), this.currentChatId));
    if (
      !isRetry &&
      existingPending &&
      existingPending.peerPublicKey &&
      !CryptoEngine.isKeyExchangeExpired({ timestamp: existingPending.peerKeyTimestamp }, this.keyExchangeTtlMs)
    ) {
      return this.approvePeerKeyAndSendAck(existingPending);
    }

    const messenger = this.getMessenger();
    const uid = this.currentChatId;
    const displayName =
      (this.currentChatConfig && this.currentChatConfig.displayName) ||
      this.adapter.getActiveChatDisplayName() ||
      this.currentChatDisplayName ||
      uid;
    const identity = await IdentityManager.getIdentity();
    const sessionId = CryptoEngine.generateSessionId();
    const now = Date.now();
    const existing = await StorageManager.getChatConfig(messenger, uid);
    const keepActiveKey =
      existing &&
      this.getMode(existing) === "rsa" &&
      existing.peerPublicKey &&
      existing.peerSigningPublicKey &&
      !existing.keyChanged;

    // درخواست قبلی ما (اگر باز بود) دیگر پاسخی نمی‌پذیرد
    if (existing?.ownSessionId) {
      await this.recordSessionTerminated(uid, "", existing.ownSessionId, "superseded");
    }

    // اگر کلید فعالی داریم، تا رسیدن پاسخ همان کلید برای ارسال پیام استفاده می‌شود
    const extra = keepActiveKey
      ? {
          mode: "rsa",
          handshakeState: CONSTANTS.HANDSHAKE_STATES.ACTIVE,
          ownSessionId: sessionId,
          ownSessionStartedAt: now,
          announcedFor: identity.fingerprint,
          lastAnnouncedAt: now
        }
      : {
          mode: "rsa",
          handshakeState: CONSTANTS.HANDSHAKE_STATES.AWAITING_ACK,
          sessionId: null,
          ownSessionId: sessionId,
          ownSessionStartedAt: now,
          peerPublicKey: null,
          peerSigningPublicKey: null,
          peerEcdhPublicKey: null,
          peerFingerprint: null,
          pendingCandidate: null,
          verified: false,
          keyChanged: false,
          announcedFor: identity.fingerprint,
          lastAnnouncedAt: now
        };

    if (!keepActiveKey) {
      await StorageManager.removePendingPeer(messenger, uid);
      this.pendingPeer = null;
    }

    const config = await StorageManager.saveChatConfig(
      messenger,
      uid,
      displayName,
      undefined,
      keepActiveKey ? existing.peerFingerprint : "",
      true,
      extra
    );

    this.currentChatConfig = config;
    this.renderLockUI();
    this.publishDraftGuardChats();

    const sent = await this.ensureRsaHandshake(true, sessionId, now);
    if (sent) {
      ToastUI.show(
        "🔑 درخواست تبادل کلید ارسال شد. منتظر پاسخ کاربر هدف در پنجره پاپ‌آپ هستیم...",
        "info",
        6000
      );
    }
    return sent;
  }

  async enableRsaForCurrentChat() {
    if (!this.currentChatId || this.currentChatType !== "private") return;

    const pending =
      (this.currentChatConfig && this.currentChatConfig.pendingCandidate) ||
      this.pendingPeer ||
      (await StorageManager.getPendingPeer(this.getMessenger(), this.currentChatId));

    if (!pending) return;

    await this.approvePeerKeyAndSendAck(pending);
  }

  async rejectPeerKeyAndCancel() {
    if (!this.currentChatId) return false;
    if (this.handshakeInFlight || this.isSendingControl || this.isEncryptingAndSending) {
      return false;
    }

    const messenger = this.getMessenger();
    const uid = this.currentChatId;
    const existing =
      this.currentChatConfig || (await StorageManager.getChatConfig(messenger, uid));
    const pending =
      existing?.pendingCandidate ||
      this.pendingPeer ||
      (await StorageManager.getPendingPeer(messenger, uid));

    const peerFp = pending?.peerFingerprint || existing?.peerFingerprint || "";
    const sessionId =
      pending?.sessionId ||
      existing?.sessionId ||
      CryptoEngine.generateSessionId();

    await this.recordSessionTerminated(uid, peerFp, sessionId, "rejected_by_target");

    this.handshakeInFlight = true;
    try {
      const identity = await IdentityManager.getIdentity();
      const rejectPayload = await CryptoEngine.formatSignedKeyExchange(
        identity,
        uid,
        {
          timestamp: Date.now(),
          role: CONSTANTS.HANDSHAKE_ROLES.REJECT,
          sessionId,
          ackForFingerprint: peerFp
        }
      );

      await this.sendControlMessage(rejectPayload, {
        role: CONSTANTS.HANDSHAKE_ROLES.REJECT,
        stepLabel: "ارسال پیام رد درخواست تبادل کلید (REJECT)"
      });

      await StorageManager.removePendingPeer(messenger, uid);
      this.pendingPeer = null;

      if (existing) {
        if (existing.peerPublicKey) {
          // رد کردن کلید جدید، کلید قبلی و تأییدشده را دست‌نخورده نگه می‌دارد
          this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
            handshakeState: CONSTANTS.HANDSHAKE_STATES.ACTIVE,
            pendingCandidate: null,
            keyChanged: false
          });
        } else if (this.getMode(existing) === "rsa" && getOwnOutstandingSession(existing, Date.now(), this.keyExchangeTtlMs)) {
          this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
            handshakeState: CONSTANTS.HANDSHAKE_STATES.AWAITING_ACK,
            pendingCandidate: null,
            keyChanged: false
          });
        } else if (this.getMode(existing) === "rsa") {
          await StorageManager.removeChatConfig(messenger, uid);
          this.currentChatConfig = null;
        } else if (existing.pendingCandidate) {
          this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
            pendingCandidate: null
          });
        }
      }

      LockButtonUI.closeKeyExchangeModal();
      this.publishDraftGuardChats();
      this.renderLockUI();
      ToastUI.show(CONSTANTS.MESSAGES.HANDSHAKE_CANCELED_BY_USER, "warning", 6000);
      return true;
    } finally {
      this.handshakeInFlight = false;
    }
  }

  async cancelOwnHandshake() {
    if (!this.currentChatId) return false;
    if (this.handshakeInFlight || this.isSendingControl || this.isEncryptingAndSending) {
      return false;
    }

    const messenger = this.getMessenger();
    const uid = this.currentChatId;
    const existing =
      this.currentChatConfig || (await StorageManager.getChatConfig(messenger, uid));

    this.handshakeInFlight = true;
    try {
      const identity = await IdentityManager.getIdentity();
      const sessionId =
        existing?.ownSessionId ||
        (existing?.handshakeState === CONSTANTS.HANDSHAKE_STATES.AWAITING_ACK ? existing?.sessionId : null) ||
        CryptoEngine.generateSessionId();

      await this.recordSessionTerminated(
        uid,
        identity.fingerprint,
        sessionId,
        "canceled_by_initiator"
      );

      const rejectPayload = await CryptoEngine.formatSignedKeyExchange(
        identity,
        uid,
        {
          timestamp: Date.now(),
          role: CONSTANTS.HANDSHAKE_ROLES.REJECT,
          sessionId,
          ackForFingerprint: existing?.peerFingerprint || ""
        }
      );

      await this.sendControlMessage(rejectPayload, {
        role: CONSTANTS.HANDSHAKE_ROLES.REJECT,
        stepLabel: "پایان دادن به درخواست تبادل کلید..."
      });

      if (existing && existing.peerPublicKey && existing.peerSigningPublicKey) {
        // فقط درخواست جدید لغو می‌شود؛ کلید فعال قبلی سر جای خود می‌ماند
        this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
          ownSessionId: null,
          ownSessionStartedAt: null,
          handshakeState: existing.keyChanged
            ? CONSTANTS.HANDSHAKE_STATES.KEY_CHANGED
            : CONSTANTS.HANDSHAKE_STATES.ACTIVE
        });
      } else {
        await StorageManager.removePendingPeer(messenger, uid);
        await StorageManager.removeChatConfig(messenger, uid);
        this.pendingPeer = null;
        this.currentChatConfig = null;
      }

      this.publishDraftGuardChats();
      this.renderLockUI();
      this.updateProtectedCompose();
      ToastUI.show(CONSTANTS.MESSAGES.HANDSHAKE_CANCELED_BY_USER, "info", 5500);
      return true;
    } finally {
      this.handshakeInFlight = false;
    }
  }

  async approvePeerKeyAndSendAck(explicitCandidate = null) {
    if (!this.currentChatId) return false;
    if (this.handshakeInFlight || this.isSendingControl || this.isEncryptingAndSending) {
      return false;
    }

    const messenger = this.getMessenger();
    const uid = this.currentChatId;
    const existing =
      this.currentChatConfig || (await StorageManager.getChatConfig(messenger, uid));
    const pending =
      explicitCandidate ||
      existing?.pendingCandidate ||
      this.pendingPeer ||
      (await StorageManager.getPendingPeer(messenger, uid));

    if (!pending || !pending.peerPublicKey || !pending.peerSigningPublicKey) {
      return false;
    }

    if (CryptoEngine.isKeyExchangeExpired({ timestamp: pending.peerKeyTimestamp }, this.keyExchangeTtlMs)) {
      await this.expireTargetPendingRequest(pending, true);
      return false;
    }

    this.handshakeInFlight = true;
    try {
      const identity = await IdentityManager.getIdentity();
      const sessionId =
        pending.sessionId ||
        existing?.sessionId ||
        CryptoEngine.generateSessionId();
      const now = Date.now();

      const ackPayload = await CryptoEngine.formatSignedKeyExchange(
        identity,
        uid,
        {
          timestamp: now,
          role: CONSTANTS.HANDSHAKE_ROLES.ACK,
          sessionId,
          ackForFingerprint: pending.peerFingerprint
        }
      );

      const sent = await this.sendControlMessage(ackPayload, {
        role: CONSTANTS.HANDSHAKE_ROLES.ACK,
        stepLabel: "ارسال کلید و تکمیل تبادل کلید (ACK)"
      });

      if (!sent) {
        ToastUI.show("ارسال بسته تایید (ACK) در چت انجام نشد. دوباره تلاش کنید.", "warning");
        return false;
      }

      const displayName =
        pending.displayName ||
        existing?.displayName ||
        this.adapter.getActiveChatDisplayName() ||
        uid;

      await this.recordSessionTerminated(
        uid,
        pending.peerFingerprint || "",
        sessionId,
        "completed"
      );

      const config = await StorageManager.saveChatConfig(
        messenger,
        uid,
        displayName,
        undefined,
        pending.peerFingerprint || "",
        true,
        {
          mode: "rsa",
          handshakeState: CONSTANTS.HANDSHAKE_STATES.ACTIVE,
          sessionId,
          peerPublicKey: pending.peerPublicKey,
          peerSigningPublicKey: pending.peerSigningPublicKey,
          peerEcdhPublicKey: pending.peerEcdhPublicKey || null,
          peerFingerprint: pending.peerFingerprint,
          peerKeyTimestamp: pending.peerKeyTimestamp || now,
          peerKeyReceivedAt: now,
          pendingCandidate: null,
          verified: Boolean(existing && existing.verified && samePublicKeys(existing, pending)),
          keyChanged: false,
          announcedFor: identity.fingerprint
        }
      );

      await StorageManager.removePendingPeer(messenger, uid);
      this.pendingPeer = null;
      this.currentChatConfig = config;

      LockButtonUI.closeKeyExchangeModal();
      this.publishDraftGuardChats();
      ToastUI.show(CONSTANTS.MESSAGES.ACK_SENT_ACTIVE, "success");
      this.renderLockUI();
      this.updateProtectedCompose();
      await this.retryFailedMessages();
      return true;
    } finally {
      this.handshakeInFlight = false;
    }
  }

  async ensureRsaHandshake(force = false, customSessionId = null, customTimestamp = null) {
    if (!force) return false;
    if (this.handshakeInFlight) return false;
    if (this.isSendingControl || this.isEncryptingAndSending) return false;
    if (!this.currentChatId) return false;
    if (!this.currentChatConfig) return false;
    if (this.getMode(this.currentChatConfig) !== "rsa") return false;

    const now = customTimestamp || Date.now();
    this.lastHandshakeAttempt = now;
    this.handshakeInFlight = true;

    try {
      const identity = await IdentityManager.getIdentity();
      const sessionId =
        customSessionId ||
        this.currentChatConfig.ownSessionId ||
        CryptoEngine.generateSessionId();

      const keyExchangePayload = await CryptoEngine.formatSignedKeyExchange(
        identity,
        this.currentChatId,
        {
          timestamp: now,
          role: CONSTANTS.HANDSHAKE_ROLES.SYN,
          sessionId,
          ackForFingerprint: ""
        }
      );

      const sent = await this.sendControlMessage(keyExchangePayload, {
        role: CONSTANTS.HANDSHAKE_ROLES.SYN,
        stepLabel: "ارسال درخواست تبادل کلید (SYN)"
      });

      if (!sent) return false;

      const hasKey = Boolean(this.currentChatConfig.peerPublicKey && this.currentChatConfig.peerSigningPublicKey);
      const updated = await StorageManager.updateChatConfig(
        this.getMessenger(),
        this.currentChatId,
        {
          ...(hasKey ? {} : { handshakeState: CONSTANTS.HANDSHAKE_STATES.AWAITING_ACK }),
          ownSessionId: sessionId,
          ownSessionStartedAt: now,
          announcedFor: identity.fingerprint,
          lastAnnouncedAt: now
        }
      );

      if (updated) this.currentChatConfig = updated;
      this.renderLockUI();
      return true;
    } finally {
      this.handshakeInFlight = false;
    }
  }

  async sendControlMessage(text, meta = {}) {
    if (this.isSendingControl || this.isEncryptingAndSending) return false;

    const inputEl = this.adapter.getInputElement();
    if (!inputEl) return false;

    const composerEl = this.adapter.getComposerElement();
    const draft = this.adapter.getInputValue(inputEl) || "";
    this.isSendingControl = true;

    const blockUserInput = (e) => {
      if (e.isTrusted) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };

    const blockedEvents = ["keydown", "keypress", "beforeinput", "paste", "drop"];
    for (const evt of blockedEvents) {
      inputEl.addEventListener(evt, blockUserInput, true);
    }

    inputEl.dataset.baleEncLocked = "1";

    try {
      LockButtonUI.renderComposerLock(composerEl, {
        active: true,
        step: 1,
        total: 3,
        label: "قفل ایمن کادر پیام و حفظ پیش‌نویس..."
      });

      this.setDraftInputValue(inputEl, text);
      await new Promise((resolve) => setTimeout(resolve, 80));

      LockButtonUI.renderComposerLock(composerEl, {
        active: true,
        step: 2,
        total: 3,
        label: meta.stepLabel || "در حال ارسال بسته امضاشده تبادل کلید..."
      });

      const preSendValue = (this.adapter.getInputValue(inputEl) || "").trim();
      if (CONSTANTS.stripFormatting(preSendValue).trim() !== text.trim()) {
        this.setDraftInputValue(inputEl, text);
      }

      const sendBtn = this.adapter.getSendButtonElement();
      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute("aria-disabled") !== "true") {
        this.adapter.triggerClick(sendBtn);
        await new Promise((resolve) => setTimeout(resolve, 120));
        const activeInput = inputEl.isConnected ? inputEl : this.adapter.getInputElement();
        if (activeInput) {
          const stillInBox = (this.adapter.getInputValue(activeInput) || "").trim();
          if (CONSTANTS.stripFormatting(stillInBox).trim() === text.trim()) {
            activeInput.focus();
            this.adapter.triggerEnter(activeInput);
          }
        }
      } else {
        inputEl.focus();
        this.adapter.triggerEnter(inputEl);
      }
      this.lastSendAt = Date.now();

      await new Promise((resolve) => setTimeout(resolve, 350));

      LockButtonUI.renderComposerLock(composerEl, {
        active: true,
        step: 3,
        total: 3,
        label: "تأیید ارسال و بازیابی کادر پیام..."
      });

      const current = this.adapter.getInputValue(inputEl) || "";
      const stillContainsControl =
        current.includes(CONSTANTS.PREFIXES.KEY_EXCHANGE);

      if (stillContainsControl) {
        this.setDraftInputValue(inputEl, draft);
        return false;
      }

      if (draft && !current) {
        this.setDraftInputValue(inputEl, draft);
      }

      return true;
    } catch (err) {
      console.warn("[Pardag E2EE] sendControlMessage failed:", err);
      try {
        this.setDraftInputValue(inputEl, draft);
      } catch {}
      return false;
    } finally {
      delete inputEl.dataset.baleEncLocked;
      LockButtonUI.renderComposerLock(composerEl, null);
      for (const evt of blockedEvents) {
        inputEl.removeEventListener(evt, blockUserInput, true);
      }
      this.isSendingControl = false;
    }
  }

  queueKeyExchange(task) {
    const next = this.keyExchangeChain
      .catch(() => {})
      .then(task);
    this.keyExchangeChain = next.catch(() => {});
    return next;
  }

  /**
   * پردازش پیام‌های تبادل کلید در صفحه چت.
   * تصمیم‌گیری در src/shared/handshake.js انجام می‌شود (قابل آزمایش مستقل)؛ اینجا فقط اثر آن اعمال می‌شود.
   */
  async handleKeyExchange(text, el, options = {}) {
    if (el.dataset.baleEncPreview === "1") {
      MessageDecorator.renderPreview(el, CONSTANTS.MESSAGES.KEY_EXCHANGE_PREVIEW, text);
      return;
    }

    let bundle;
    try {
      bundle = await CryptoEngine.verifyKeyExchange(text);
    } catch {
      this.renderKeyExchangeNotice(el, CONSTANTS.MESSAGES.KEY_EXCHANGE_INVALID, text);
      return;
    }

    const identity = await IdentityManager.getIdentity();
    const messenger = this.getMessenger();
    const uid = this.currentChatId;
    const inPrivateChat = Boolean(uid) && this.currentChatType !== "group";

    const existing = uid ? await StorageManager.getChatConfig(messenger, uid) : null;
    const pendingPeer = uid ? await StorageManager.getPendingPeer(messenger, uid) : null;
    const decision = evaluateKeyExchange({
      bundle,
      identity,
      chat: existing,
      pendingPeer,
      now: Date.now(),
      ttlMs: this.keyExchangeTtlMs,
      superseded: Boolean(options.isSupersededInScan),
      terminated: (fp, sid) => {
        if (!uid) return null;
        if (!this.isSessionTerminated(uid, fp, sid)) return null;
        return (
          this.terminatedSessions[`${uid}:${fp}:${sid}`] ||
          this.terminatedSessions[`${uid}:SESSION:${sid}`] || { reason: "terminated" }
        );
      }
    });

    this.renderKeyExchangeNotice(el, decision.notice, text);
    if (decision.action === KX_ACTIONS.OWN) {
      if (bundle.role === CONSTANTS.HANDSHAKE_ROLES.SYN) await this.checkPendingHandshakeExpiration();
      return;
    }
    if (!inPrivateChat) {
      this.renderKeyExchangeNotice(el, CONSTANTS.MESSAGES.KEY_EXCHANGE_PREVIEW, text);
      return;
    }

    const fingerprint = bundle.fingerprint;
    const sessionId = bundle.sessionId || "";
    const candidate = {
      displayName:
        (existing && existing.displayName) || this.adapter.getActiveChatDisplayName() || "",
      peerPublicKey: bundle.encryptionPublicKeySpki,
      peerSigningPublicKey: bundle.signingPublicKeySpki,
      peerEcdhPublicKey: bundle.ecdhPublicKeySpki || null,
      peerFingerprint: fingerprint,
      peerKeyTimestamp: bundle.timestamp || Date.now(),
      receivedAt: Date.now(),
      sessionId: sessionId || null,
      role: bundle.role || CONSTANTS.HANDSHAKE_ROLES.SYN
    };

    // کلید دیده‌شده در تاریخچه همین چت فقط برای خواندن پیام‌های قدیمی و با برچسب «فرستنده تأییدنشده» ذخیره می‌شود
    const rememberKey = async () => {
      await StorageManager.saveRecoveredPeerKey(messenger, uid, {
        fingerprint,
        signingPublicKeySpki: bundle.signingPublicKeySpki,
        encryptionPublicKeySpki: bundle.encryptionPublicKeySpki,
        ecdhPublicKeySpki: bundle.ecdhPublicKeySpki || null,
        timestamp: bundle.timestamp || 0
      });
    };

    switch (decision.action) {
      case KX_ACTIONS.EXPIRED: {
        await this.recordSessionTerminated(uid, fingerprint, sessionId, "expired_on_view");
        if (decision.affectsCandidate) {
          await this.expireTargetPendingRequest(existing?.pendingCandidate || pendingPeer, false);
        }
        return;
      }

      case KX_ACTIONS.REJECT_OUR_REQUEST: {
        await this.recordSessionTerminated(uid, fingerprint, sessionId, "rejected_by_peer");
        const hasKey = Boolean(existing && existing.peerPublicKey && existing.peerSigningPublicKey);
        if (hasKey) {
          this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
            ownSessionId: null,
            ownSessionStartedAt: null
          });
        } else if (existing && this.getMode(existing) === "rsa") {
          await StorageManager.removeChatConfig(messenger, uid);
          this.currentChatConfig = null;
        }
        LockButtonUI.closeKeyExchangeModal();
        this.publishDraftGuardChats();
        this.renderLockUI();
        this.updateProtectedCompose();
        ToastUI.show(CONSTANTS.MESSAGES.HANDSHAKE_CANCELED_BY_PEER, "error", 7000);
        return;
      }

      case KX_ACTIONS.REJECT_THEIR_REQUEST: {
        await this.recordSessionTerminated(uid, fingerprint, sessionId, "canceled_by_peer");
        await StorageManager.removePendingPeer(messenger, uid);
        this.pendingPeer = null;
        if (existing && existing.pendingCandidate) {
          this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
            pendingCandidate: null,
            keyChanged: false,
            handshakeState: existing.peerPublicKey
              ? CONSTANTS.HANDSHAKE_STATES.ACTIVE
              : getOwnOutstandingSession(existing, Date.now(), this.keyExchangeTtlMs)
              ? CONSTANTS.HANDSHAKE_STATES.AWAITING_ACK
              : CONSTANTS.HANDSHAKE_STATES.EXPIRED
          });
        }
        LockButtonUI.closeKeyExchangeModal();
        this.renderLockUI();
        return;
      }

      case KX_ACTIONS.ACK_ACCEPT: {
        await rememberKey();
        await this.recordSessionTerminated(uid, fingerprint, sessionId, "completed");
        const displayName =
          (existing && existing.displayName) || this.adapter.getActiveChatDisplayName() || uid;
        const sameAsBefore = Boolean(existing && samePublicKeys(existing, bundle));

        if (decision.clearsCandidate && (existing?.pendingCandidate || pendingPeer)) {
          const cand = existing?.pendingCandidate || pendingPeer;
          await this.recordSessionTerminated(uid, cand.peerFingerprint || "", cand.sessionId || "", "completed");
        }

        this.currentChatConfig = await StorageManager.saveChatConfig(
          messenger,
          uid,
          displayName,
          undefined,
          fingerprint,
          true,
          {
            mode: "rsa",
            handshakeState: CONSTANTS.HANDSHAKE_STATES.ACTIVE,
            sessionId,
            ownSessionId: null,
            ownSessionStartedAt: null,
            peerPublicKey: bundle.encryptionPublicKeySpki,
            peerSigningPublicKey: bundle.signingPublicKeySpki,
            peerEcdhPublicKey: bundle.ecdhPublicKeySpki || null,
            peerFingerprint: fingerprint,
            peerKeyTimestamp: bundle.timestamp || Date.now(),
            peerKeyReceivedAt: Date.now(),
            pendingCandidate: decision.clearsCandidate ? null : existing?.pendingCandidate || null,
            verified: Boolean(existing && existing.verified && sameAsBefore),
            keyChanged: false,
            announcedFor: identity.fingerprint
          }
        );
        if (decision.clearsCandidate) {
          await StorageManager.removePendingPeer(messenger, uid);
          this.pendingPeer = null;
        }
        this.publishDraftGuardChats();
        ToastUI.show(
          decision.keyDiffersFromPrevious
            ? CONSTANTS.MESSAGES.PEER_KEY_CHANGED_ON_ACK
            : CONSTANTS.MESSAGES.KEY_RECEIVED,
          decision.keyDiffersFromPrevious ? "warning" : "success",
          decision.keyDiffersFromPrevious ? 9000 : 4500
        );
        this.renderLockUI();
        this.updateProtectedCompose();
        await this.retryFailedMessages();
        return;
      }

      case KX_ACTIONS.SYN_SAME_KEY: {
        // همان کلیدی که قبلاً تأیید شده؛ پاسخ خودکار فقط کلید عمومی ما را دوباره می‌فرستد
        await this.autoAcknowledgeSameKey(candidate);
        return;
      }

      case KX_ACTIONS.SYN_KEY_CHANGED:
      case KX_ACTIONS.SYN_NEW: {
        await rememberKey();
        if (existing && this.getMode(existing) === "rsa") {
          const isReplacingOldKey = decision.action === KX_ACTIONS.SYN_KEY_CHANGED;
          this.currentChatConfig = await StorageManager.updateChatConfig(messenger, uid, {
            handshakeState: isReplacingOldKey
              ? CONSTANTS.HANDSHAKE_STATES.KEY_CHANGED
              : CONSTANTS.HANDSHAKE_STATES.PENDING_APPROVAL,
            keyChanged: isReplacingOldKey,
            pendingCandidate: candidate
          });
        }
        this.pendingPeer = await StorageManager.savePendingPeer(messenger, uid, candidate);
        this.renderLockUI();
        this.updateProtectedCompose();
        this.notifyPendingPeer();
        return;
      }

      default:
        // FUTURE / TERMINATED / HISTORICAL / *_IGNORED: فقط اطلاع‌رسانی
        return;
    }
  }

  async autoAcknowledgeSameKey(candidate) {
    const uid = this.currentChatId;
    const key = `${uid}:${candidate.sessionId || ""}`;
    if (!candidate.sessionId || this.autoAckInFlight.has(key)) return;
    this.autoAckInFlight.add(key);
    try {
      // اگر ارسال کنترل دیگری در جریان است، کمی صبر می‌کنیم
      for (let i = 0; i < 20 && (this.handshakeInFlight || this.isSendingControl || this.isEncryptingAndSending); i++) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (this.currentChatId !== uid) return;

      this.handshakeInFlight = true;
      let sent = false;
      try {
        const identity = await IdentityManager.getIdentity();
        const ackPayload = await CryptoEngine.formatSignedKeyExchange(identity, uid, {
          timestamp: Date.now(),
          role: CONSTANTS.HANDSHAKE_ROLES.ACK,
          sessionId: candidate.sessionId,
          ackForFingerprint: candidate.peerFingerprint
        });
        sent = await this.sendControlMessage(ackPayload, {
          role: CONSTANTS.HANDSHAKE_ROLES.ACK,
          stepLabel: "پاسخ خودکار به درخواست دوباره مخاطب (همان کلید قبلی)"
        });
      } finally {
        this.handshakeInFlight = false;
      }

      if (sent) {
        await this.recordSessionTerminated(uid, candidate.peerFingerprint, candidate.sessionId, "completed");
        this.currentChatConfig = await StorageManager.updateChatConfig(this.getMessenger(), uid, {
          sessionId: candidate.sessionId,
          peerKeyTimestamp: candidate.peerKeyTimestamp
        });
        ToastUI.show(CONSTANTS.MESSAGES.SAME_KEY_REQUEST, "info", 5000);
      }
    } finally {
      this.autoAckInFlight.delete(key);
    }
  }

  renderKeyExchangeNotice(el, text, rawPayload = "") {
    MessageDecorator.renderKeyExchange(el, text, rawPayload);
  }

  async retryFailedMessages() {
    if (this.retryInFlight) return;
    this.retryInFlight = true;

    try {
      const failed = Array.from(
        document.querySelectorAll('[data-bale-enc-failed="true"]')
      );

      for (const el of failed) {
        const ciphertext = el.dataset.baleEncCiphertext;
        if (!ciphertext || CONSTANTS.isKeyExchangeMessage(ciphertext)) continue;

        delete el.dataset.baleEncProcessed;
        await MessageDecorator.processElement(
          el,
          this.currentChatConfig,
          ciphertext
        );
      }
    } finally {
      this.retryInFlight = false;
    }
  }

  // ---------------------------------------------------------------------------
  // رصد ناوبری و پیام‌ها
  // ---------------------------------------------------------------------------

  checkUrlChange() {
    if (this.isContextInvalidated()) return;
    const currentUid = this.adapter.isNonChatView?.()
      ? null
      : this.adapter.getActiveChatId();

    if (
      window.location.href !== this.lastUrl ||
      currentUid !== this.currentChatId
    ) {
      this.lastUrl = window.location.href;
      this.syncChatState().catch((err) => {
        if (this.isContextInvalidated(err)) return;
        console.warn("[Pardag E2EE] sync failed:", err);
      });
    }
  }

  setupNavigationObservers() {
    window.addEventListener("popstate", () => this.checkUrlChange());
    window.addEventListener("hashchange", () => this.checkUrlChange());
    window.addEventListener("message", (event) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || data.type !== "BALE_ENC_PEER_TYPE") return;
      if (this.currentChatId && String(data.uid) === String(this.currentChatId)) {
        if (data.chatType && data.chatType !== this.currentChatType) {
          this.currentChatType = data.chatType;
          this.renderLockUI();
        }
      }
    });

    this.navIntervalId = setInterval(() => {
      if (this.isContextInvalidated()) return;
      this.checkUrlChange();
      this.restoreEditInput().catch(() => {});
      this.ensureDraftState().catch(() => {});
      this.checkPendingHandshakeExpiration().catch(() => {});

      const hasCornerBadge = document.getElementById(
        LockButtonUI.FLOATING_BUTTON_ID
      );
      const hasSettingsBtn = document.getElementById(
        LockButtonUI.SETTINGS_BUTTON_ID
      );

      const refreshedType = this.adapter.getChatType?.() || "private";
      if (refreshedType !== this.currentChatType) {
        this.currentChatType = refreshedType;
        this.renderLockUI();
      }
      if (this.currentChatId && (this.currentChatType === "private" || this.currentChatType === "group") && (!hasCornerBadge || !hasSettingsBtn)) {
        this.renderLockUI();
      }
    }, 600);
  }

  setupMessageObserver() {
    const observer = new MutationObserver((mutations) => {
      if (this.isContextInvalidated()) return;
      this.scheduleEditRestore();

      if (window.location.href !== this.lastUrl) {
        this.checkUrlChange();
      }

      let shouldScan = false;
      for (const m of mutations) {
        const targetEl =
          m.target.nodeType === Node.ELEMENT_NODE
            ? m.target
            : m.target.parentElement;
        if (
          targetEl &&
          targetEl.closest?.('.bale-enc-ui-root, [data-bale-enc-ui="1"], #bale-enc-toast-container')
        ) {
          continue;
        }

        if (m.addedNodes.length > 0) {
          let onlyOurUi = true;
          for (const added of m.addedNodes) {
            if (
              added.nodeType === Node.ELEMENT_NODE &&
              (added.classList?.contains("bale-enc-ui-root") ||
                added.dataset?.baleEncUi === "1")
            ) {
              continue;
            }
            onlyOurUi = false;
            break;
          }
          if (!onlyOurUi) {
            shouldScan = true;
            break;
          }
        }
        if (m.type === "characterData") {
          const parent = m.target.parentElement;
          if (parent && parent.closest('[contenteditable="true"]')) continue;
          shouldScan = true;
          break;
        }
      }
      if (shouldScan) {
        this.scanAllMessages();
      }
    });

    this.messageObserver = observer;
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  setupEditModeRestorer() {
    document.addEventListener(
      "input",
      (e) => {
        const inputEl = this.adapter.getInputElement();
        if (inputEl && (inputEl === e.target || inputEl.contains(e.target))) {
          if (e.isTrusted && !this.suppressDraftInput) {
            this.lastUserTypingAt = Date.now();
          }
          this.scheduleEditRestore();
        }
      },
      true
    );

    document.addEventListener(
      "keydown",
      (e) => {
        if (!e.isTrusted) return;
        const inputEl = this.adapter.getInputElement();
        if (inputEl && (inputEl === e.target || inputEl.contains(e.target))) {
          this.lastUserTypingAt = Date.now();
        }
      },
      true
    );
  }

  // ---------------------------------------------------------------------------
  // پیش‌نویس محلی و جلوگیری از ذخیره پیش‌نویس خام در سرور بله
  // ---------------------------------------------------------------------------

  setupDraftGuard() {
    document.addEventListener(
      "input",
      (e) => {
        if (!e.isTrusted) return;
        if (this.suppressDraftInput) return;
        if (Date.now() < this.draftInputSuppressedUntil) return;
        if (this.isSendingControl || this.isEncryptingAndSending) return;

        const inputEl = this.adapter.getInputElement();
        if (
          !inputEl ||
          (inputEl !== e.target && !inputEl.contains(e.target))
        ) {
          return;
        }

        this.lastUserTypingAt = Date.now();
        this.draftUserTypedSinceOpen = true;
        this.draftEditModeActive = false;
        this.scheduleDraftSave();
      },
      true
    );

    const navigate = (e) => {
      if (this.isSendingControl || this.isEncryptingAndSending) return;
      if (e.type === "pointerdown" && e.button !== 0) return;

      const target = e.target;

      if (this.isComposerInteraction(target)) {
        this.restorePendingDraftSnapshot();
        return;
      }

      const isNavigation = Boolean(
        this.adapter.isChatNavigationTarget?.(target)
      );
      const isPotentialExit =
        isNavigation || this.isPotentialChatExitTarget(target);

      if (!isPotentialExit) {
        this.restorePendingDraftSnapshot();
        return;
      }

      this.prepareDraftExit(
        isNavigation ? "navigation" : "outside",
        700
      );
    };

    document.addEventListener(
      "keydown",
      (e) => {
        if (this.isSendingControl || this.isEncryptingAndSending) return;
        if (e.key !== "Escape") return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.isComposing) return;
        this.prepareDraftEscape();
      },
      true
    );

    document.addEventListener("pointerdown", navigate, true);
    document.addEventListener("touchstart", navigate, {
      capture: true,
      passive: true
    });
    document.addEventListener("click", navigate, true);

    window.addEventListener(
      "popstate",
      () => {
        this.prepareDraftExit("popstate", 500);
        this.checkUrlChange();
      },
      true
    );

    window.addEventListener(
      "hashchange",
      () => {
        this.prepareDraftExit("hashchange", 500);
        this.checkUrlChange();
      },
      true
    );

    window.addEventListener(
      "pagehide",
      () => this.handleDraftLeave("pagehide"),
      true
    );

    window.addEventListener(
      "beforeunload",
      () => this.handleDraftLeave("beforeunload"),
      true
    );

    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "hidden") {
          this.handleDraftLeave("hidden");
          this.cancelPendingDraftSnapshot();
          this.draftStateLoadedFor = null;
          this.draftStateLocal = null;
          this.draftUserTypedSinceOpen = false;
        } else {
          this.cancelPendingDraftSnapshot();
          this.draftStateObserveAfter = Date.now() + 150;
          this.draftStateRestoreSuppressUntil = 0;
          this.draftUserTypedSinceOpen = false;
          this.ensureDraftState().catch(() => {});
        }
      },
      true
    );
  }

  setDraftInputValue(inputEl, text) {
    if (!inputEl) return;

    this.suppressDraftInput = true;
    this.programmaticInput = true;
    this.draftInputSuppressedUntil = Date.now() + 120;
    try {
      this.adapter.setInputValue(inputEl, text);
    } finally {
      this.suppressDraftInput = false;
      this.programmaticInput = false;
    }
  }

  queueDraftWrite(operation) {
    const run = this.draftWriteChain.catch(() => {}).then(operation);
    this.draftWriteChain = run.catch(() => {});
    return run;
  }

  isComposerInteraction(target) {
    if (!target || !target.closest) return false;

    if (
      target.closest(
        '[data-bale-enc-ui="1"], #bale-enc-floating-lock-btn, #bale-enc-chat-settings-btn, ' +
          '#bale-enc-start-handshake-btn, #bale-enc-consent-prompt, #bale-enc-composer-lock-overlay, ' +
          '#bale-enc-key-request-modal-backdrop, #bale-enc-key-request-modal, ' +
          '#bale-enc-toast-container, .bale-enc-toast'
      )
    ) {
      return true;
    }

    if (
      target.closest(
        '[class*="emoji" i], [class*="attach" i], [class*="voice" i], ' +
          '[class*="record" i], [class*="micro" i], ' +
          '[aria-label*="emoji" i], [aria-label*="attach" i], ' +
          '[aria-label*="voice" i], [aria-label*="record" i], ' +
          '[aria-label*="میکروفون"], [aria-label*="پیوست"]'
      )
    ) {
      return true;
    }

    const inputEl = this.adapter.getInputElement();
    if (inputEl && (target === inputEl || inputEl.contains(target))) {
      return true;
    }

    const composer = this.adapter.getComposerElement();
    if (composer && composer.contains(target)) return true;

    const sendBtn = this.adapter.getSendButtonElement();
    if (sendBtn && (sendBtn === target || sendBtn.contains(target))) {
      return true;
    }

    if (this.adapter.isSendButton?.(target)) {
      return true;
    }

    return false;
  }

  isInChatMessageAction(target) {
    if (!target || !target.closest) return false;
    const actionEl = target.closest(
      'button, [role="button"], [role="menuitem"], li, a, div, span'
    );
    const label = [
      actionEl?.getAttribute?.("aria-label") || "",
      actionEl?.getAttribute?.("title") || "",
      (actionEl?.innerText || "").slice(0, 40)
    ].join(" ").toLowerCase();

    if (
      /(ویرایش|پاسخ|ریپلای|کپی|فوروارد|بازارسال|پین|سنجاق|edit|reply|copy|forward|pin)/i.test(
        label
      )
    ) {
      return true;
    }

    if (target.closest('[role="menu"], [class*="contextMenu" i], [class*="context-menu" i]')) {
      return true;
    }

    return false;
  }

  isPotentialChatExitTarget(target) {
    if (!target || !target.closest) return false;
    if (this.isComposerInteraction(target)) return false;
    if (this.isInChatMessageAction(target)) return false;

    if (
      target.closest(
        'a[href], button, [role="button"], [role="tab"], ' +
          '[role="menuitem"], [role="option"]'
      )
    ) {
      return true;
    }

    if (
      target.closest(
        'header, [class*="header" i], [class*="sidebar" i], ' +
          '[class*="side-bar" i], [class*="drawer" i], ' +
          '[class*="dialog" i], [class*="conversation" i], ' +
          '[class*="chat-list" i], [class*="chatList" i]'
      )
    ) {
      return true;
    }

    let node = target;
    for (
      let depth = 0;
      depth < 5 && node && node !== document.body;
      depth++, node = node.parentElement
    ) {
      if (window.getComputedStyle(node).cursor === "pointer") return true;
    }

    return false;
  }

  prepareDraftEscape() {
    this.prepareDraftExit("escape", 1000);
  }

  prepareDraftExit(reason, restoreDelayMs = 700) {
    if (!this.currentChatId || !this.shouldIntercept()) return false;
    if (this.isSendingControl || this.isEncryptingAndSending) return false;

    const inputEl = this.adapter.getInputElement();
    if (!inputEl) return false;

    const text = this.adapter.getInputValue(inputEl) || "";
    if (!text.trim()) return false;

    if (this.draftEditModeActive || this.isEncryptedPayload(text)) {
      // هنگام کلیک‌های غیرناوبری داخل چت (مثل باز کردن حالت ویرایش)، متن رمزشده بارگذاری‌شده را پاک نکنیم
      if (reason === "outside") {
        return false;
      }
      this.handleDraftLeave(reason);
      return false;
    }

    const snapshot = {
      uid: this.currentChatId,
      messenger: this.getMessenger(),
      displayName: this.getDraftDisplayName(),
      text
    };

    if (!this.handleDraftLeave(reason)) return false;

    const navigationLeave =
      reason === "navigation" ||
      reason === "outside" ||
      reason === "popstate" ||
      reason === "hashchange";

    this.draftSnapshotPending = true;
    this.draftPendingSnapshot = snapshot;
    this.draftStateRestoreSuppressUntil =
      Date.now() + (navigationLeave ? 2000 : restoreDelayMs + 200);

    if (this.draftEscapeRestoreTimer) {
      clearTimeout(this.draftEscapeRestoreTimer);
    }
    this.draftEscapeRestoreTimer = setTimeout(() => {
      this.draftEscapeRestoreTimer = null;
      if (
        !this.draftSnapshotPending ||
        this.draftPendingSnapshot !== snapshot ||
        this.currentChatId !== snapshot.uid
      ) {
        return;
      }
      this.restorePendingDraftSnapshot();
    }, restoreDelayMs);

    return true;
  }

  cancelPendingDraftSnapshot() {
    this.draftSnapshotPending = false;
    this.draftPendingSnapshot = null;
    if (this.draftEscapeRestoreTimer) {
      clearTimeout(this.draftEscapeRestoreTimer);
      this.draftEscapeRestoreTimer = null;
    }
  }

  restorePendingDraftSnapshot() {
    if (!this.draftSnapshotPending) return;

    if (this.draftEscapeRestoreTimer) {
      clearTimeout(this.draftEscapeRestoreTimer);
      this.draftEscapeRestoreTimer = null;
    }

    this.draftSnapshotPending = false;
    this.draftStateRestoreSuppressUntil = 0;
    this.draftStateObserveAfter = 0;

    const snapshot = this.draftPendingSnapshot;
    this.draftPendingSnapshot = null;

    const inputEl = this.adapter.getInputElement();
    const current = inputEl ? this.adapter.getInputValue(inputEl) || "" : "";

    if (
      inputEl &&
      snapshot &&
      snapshot.uid === this.currentChatId &&
      !current.trim() &&
      !this.draftUserTypedSinceOpen &&
      !this.draftEditModeActive &&
      !this.isSendingControl &&
      !this.isEncryptingAndSending
    ) {
      this.setDraftInputValue(inputEl, snapshot.text);
      this.draftLastKnown = {
        chatId: snapshot.uid,
        text: snapshot.text,
        displayName: snapshot.displayName
      };
      this.draftStateLocal = {
        messenger: snapshot.messenger,
        uid: snapshot.uid,
        displayName: snapshot.displayName,
        text: snapshot.text,
        updatedAt: Date.now()
      };
      this.draftStateLoadedFor = snapshot.uid;
      return;
    }

    this.ensureDraftState().catch(() => {});
  }

  getDraftDisplayName() {
    return (
      (this.currentChatConfig && this.currentChatConfig.displayName) ||
      this.currentChatDisplayName ||
      this.currentChatId ||
      ""
    );
  }

  isEncryptedPayload(text) {
    const clean = CONSTANTS.stripFormatting(text || "").trim();
    if (!clean) return false;
    if (
      clean.startsWith(CONSTANTS.PREFIXES.KEY_EXCHANGE) ||
      clean.startsWith(CONSTANTS.LEGACY_PREFIXES.KEY_EXCHANGE)
    ) {
      return true;
    }

    const ciphertext = CONSTANTS.extractCiphertext(clean);
    return Boolean(ciphertext && ciphertext === clean);
  }

  handleDraftChatChange(previousUid, uid) {
    if (previousUid === uid) return;

    this.cancelPendingDraftSnapshot();
    this.flushPendingDraftSave();

    if (this.draftRestoreTimer) {
      clearTimeout(this.draftRestoreTimer);
      this.draftRestoreTimer = null;
    }

    if (previousUid) {
      this.clearDraftFromPreviousChat(previousUid);
    }

    this.draftStateChatId = uid;
    this.draftStateLoadedFor = null;
    this.draftStateLocal = null;
    this.draftStateInFlight = false;
    this.draftStateObserveAfter = uid ? Date.now() + 350 : 0;
    if (this.draftStateRestoreSuppressUntil <= Date.now()) {
      this.draftStateRestoreSuppressUntil = 0;
    } else if (this.draftStateRestoreSuppressUntil > Date.now() + 2500) {
      this.draftStateRestoreSuppressUntil = Date.now() + 2000;
    }
    this.draftUserTypedSinceOpen = false;
    this.draftEditModeActive = false;
    this.draftLastKnown = {
      chatId: uid,
      text: "",
      displayName: uid ? this.getDraftDisplayName() : ""
    };
  }

  clearDraftFromPreviousChat(previousUid) {
    if (!previousUid) return;
    if (this.draftLastKnown.chatId !== previousUid) return;
    if (!this.draftLastKnown.text) return;
    if (this.isSendingControl || this.isEncryptingAndSending) return;

    const inputEl = this.adapter.getInputElement();
    if (!inputEl) return;

    const current = this.adapter.getInputValue(inputEl) || "";
    if (current !== this.draftLastKnown.text) return;

    this.setDraftInputValue(inputEl, "");
  }

  scheduleDraftRestore(uid) {
    if (!uid) return;

    if (this.draftRestoreTimer) {
      clearTimeout(this.draftRestoreTimer);
    }

    this.draftRestoreTimer = setTimeout(() => {
      this.draftRestoreTimer = null;
      if (this.currentChatId !== uid) return;
      this.ensureDraftState().catch((err) =>
        console.warn("[Pardag E2EE] draft restore error:", err)
      );
    }, 400);
  }

  async ensureDraftState() {
    if (this.draftStateInFlight) return;

    const uid = this.currentChatId;
    if (!uid || !this.currentChatConfig) return;
    if (this.currentChatConfig.enabled === false) return;
    if (!this.shouldIntercept()) return;
    if (this.adapter.isNonChatView?.()) return;
    if (this.isSendingControl || this.isEncryptingAndSending) return;
    if (Date.now() - this.lastSendAt < 1500) return;
    if (Date.now() < this.draftStateRestoreSuppressUntil) return;
    if (!this.draftStateObserveAfter || Date.now() < this.draftStateObserveAfter) {
      return;
    }

    this.draftStateInFlight = true;
    try {
      const inputEl = this.adapter.getInputElement();
      if (!inputEl) return;

      if (this.draftStateLoadedFor !== uid) {
        this.draftStateLocal = await StorageManager.getDraft(
          this.getMessenger(),
          uid
        );
        this.draftStateLoadedFor = uid;
      }

      if (this.currentChatId !== uid) return;

      const current = this.adapter.getInputValue(inputEl) || "";

      if (this.draftEditModeActive && !current.trim()) {
        this.draftEditModeActive = false;
      }
      if (this.draftEditModeActive) return;
      if (this.draftUserTypedSinceOpen) return;

      if (this.isEncryptedPayload(current)) {
        return;
      }

      const localText = this.draftStateLocal ? this.draftStateLocal.text : "";

      if (localText) {
        if (current === localText) {
          this.draftLastKnown = {
            chatId: uid,
            text: current,
            displayName: this.draftStateLocal.displayName || ""
          };
          return;
        }

        this.setDraftInputValue(inputEl, localText);
        this.draftLastKnown = {
          chatId: uid,
          text: localText,
          displayName: this.draftStateLocal.displayName || ""
        };
        return;
      }

      if (current.trim()) {
        const record = await this.queueDraftWrite(() =>
          StorageManager.saveDraft(
            this.getMessenger(),
            uid,
            this.getDraftDisplayName(),
            current
          )
        );
        if (record && this.currentChatId === uid) {
          this.draftStateLocal = record;
          this.draftStateLoadedFor = uid;
          this.draftLastKnown = {
            chatId: uid,
            text: current,
            displayName: record.displayName || ""
          };
        }
      }
    } finally {
      this.draftStateInFlight = false;
    }
  }

  scheduleDraftSave() {
    if (!this.currentChatId || !this.shouldIntercept()) return;
    if (this.isSendingControl || this.isEncryptingAndSending) return;

    const inputEl = this.adapter.getInputElement();
    if (!inputEl) return;

    const text = this.adapter.getInputValue(inputEl) || "";
    if (this.isEncryptedPayload(text)) return;

    const snapshot = {
      messenger: this.getMessenger(),
      uid: this.currentChatId,
      displayName: this.getDraftDisplayName(),
      text
    };

    this.pendingDraftSave = snapshot;
    this.draftLastKnown = {
      chatId: snapshot.uid,
      text,
      displayName: snapshot.displayName
    };

    if (this.draftSaveTimer) clearTimeout(this.draftSaveTimer);
    this.draftSaveTimer = setTimeout(() => {
      this.draftSaveTimer = null;
      this.flushPendingDraftSave();
    }, CONSTANTS.DRAFT_SAVE_DEBOUNCE_MS);
  }

  flushPendingDraftSave() {
    if (this.draftSaveTimer) {
      clearTimeout(this.draftSaveTimer);
      this.draftSaveTimer = null;
    }

    const snapshot = this.pendingDraftSave;
    this.pendingDraftSave = null;
    if (!snapshot || !snapshot.uid) return;

    const messenger = snapshot.messenger || this.getMessenger();

    if (!snapshot.text || !snapshot.text.trim()) {
      this.queueDraftWrite(() =>
        StorageManager.removeDraft(messenger, snapshot.uid)
      ).catch((err) =>
        console.warn("[Pardag E2EE] draft remove failed:", err)
      );
      if (this.draftStateLoadedFor === snapshot.uid) {
        this.draftStateLocal = null;
      }
      return;
    }

    this.queueDraftWrite(() =>
      StorageManager.saveDraft(
        messenger,
        snapshot.uid,
        snapshot.displayName,
        snapshot.text
      )
    )
      .then((record) => {
        if (record && this.currentChatId === snapshot.uid) {
          this.draftStateLocal = record;
          this.draftStateLoadedFor = snapshot.uid;
        }
      })
      .catch((err) =>
        console.warn("[Pardag E2EE] draft save failed:", err)
      );
  }

  handleDraftLeave(reason) {
    if (!this.currentChatId || !this.shouldIntercept()) return false;
    if (this.isSendingControl || this.isEncryptingAndSending) return false;

    const inputEl = this.adapter.getInputElement();
    if (!inputEl) return false;

    const text = this.adapter.getInputValue(inputEl) || "";
    if (!text.trim()) {
      this.flushPendingDraftSave();
      return false;
    }

    if (this.draftSaveTimer) {
      clearTimeout(this.draftSaveTimer);
      this.draftSaveTimer = null;
    }
    this.pendingDraftSave = null;

    const uid = this.currentChatId;
    const displayName = this.getDraftDisplayName();
    const isEditDraft = this.draftEditModeActive;

    if (!isEditDraft && !this.isEncryptedPayload(text)) {
      this.queueDraftWrite(() =>
        StorageManager.saveDraft(
          this.getMessenger(),
          uid,
          displayName,
          text
        )
      ).catch((err) => console.warn("[Pardag E2EE] draft save failed:", err));
    }

    this.setDraftInputValue(inputEl, "");

    const navigationLeave =
      reason === "navigation" ||
      reason === "outside" ||
      reason === "popstate" ||
      reason === "hashchange";

    this.draftLastKnown = { chatId: uid, text: "", displayName };
    this.draftStateLocal = null;
    this.draftStateLoadedFor = null;
    this.draftUserTypedSinceOpen = false;
    this.draftEditModeActive = false;
    this.draftStateObserveAfter = Date.now() + 300;

    this.draftStateRestoreSuppressUntil = navigationLeave
      ? Date.now() + 2000
      : 0;
    return true;
  }

  scheduleEditRestore() {
    if (this.editRestoreTimer) return;
    this.editRestoreTimer = setTimeout(() => {
      this.editRestoreTimer = null;
      this.restoreEditInput().catch((err) =>
        console.warn("[Pardag E2EE] edit restore error:", err)
      );
    }, 120);
  }

  async restoreEditInput() {
    if (this.isEncryptingAndSending || this.isSendingControl) return;
    if (Date.now() - this.lastSendAt < 1500) return;
    if (this.editRestoreInFlight) return;

    const inputEl = this.adapter.getInputElement();
    if (!inputEl) return;

    const raw = (this.adapter.getInputValue(inputEl) || "").trim();
    const cleanRaw = CONSTANTS.stripFormatting(raw).trim();

    // حالت محافظت‌شده: اگر بله از حالت ویرایش خارج شد (کادر خالی شد)، قاب نوشتن به حالت عادی برمی‌گردد
    if (this.protectedEditCiphertext && cleanRaw !== this.protectedEditCiphertext) {
      this.protectedEditCiphertext = null;
      this.updateProtectedCompose();
    }
    if (!cleanRaw) return;

    if (
      CONSTANTS.isKeyExchangeMessage(cleanRaw) &&
      CryptoEngine.parseKeyExchange(cleanRaw)
    ) {
      this.draftEditModeActive = false;
      this.setDraftInputValue(inputEl, "");
      this.adapter.cancelEditMode?.(inputEl);
      ToastUI.show(
        CONSTANTS.MESSAGES.EDIT_KEY_EXCHANGE_CLEARED,
        "info",
        5000
      );
      return;
    }

    if (!CONSTANTS.isExactCiphertext(cleanRaw)) return;

    const ciphertext = CONSTANTS.extractCiphertext(cleanRaw);
    if (!ciphertext) return;

    if (this.isProtectedMode() && this.shouldIntercept()) {
      // ویرایش در قاب محافظت‌شده: متن اصلی هرگز وارد کادر بله نمی‌شود
      if (this.protectedEditCiphertext !== ciphertext) {
        this.protectedEditCiphertext = ciphertext;
        this.updateProtectedCompose();
      }
      return;
    }

    this.draftEditModeActive = true;

    this.editRestoreInFlight = true;
    try {
      const plaintext = await MessageDecorator.decryptForEdit(
        ciphertext,
        this.currentChatConfig
      );

      const currentInput = this.adapter.getInputElement();
      const currentValue = currentInput
        ? (this.adapter.getInputValue(currentInput) || "").trim()
        : "";
      if (
        currentInput !== inputEl ||
        CONSTANTS.stripFormatting(currentValue).trim() !== ciphertext
      ) {
        return;
      }

      if (plaintext !== null) {
        this.setDraftInputValue(inputEl, plaintext);
      } else {
        this.setDraftInputValue(inputEl, "");
        ToastUI.show(
          CONSTANTS.MESSAGES.EDIT_TEXT_UNAVAILABLE,
          "warning",
          5000
        );
      }
    } finally {
      this.editRestoreInFlight = false;
    }
  }

  /**
   * اسکن پیام‌ها هم در داخل چت و هم در صفحه خارج از چت (برای پوشاندن پیش‌نمایش لیست چت‌ها).
   */
  scanAllMessages(scanOptions = {}) {
    if (this.isContextInvalidated()) return;
    const isOutsideChat =
      Boolean(this.adapter.isNonChatView?.()) || !this.currentChatId;

    const elements = this.adapter.getMessageElements();

    const chatKeyExchangeItems = [];
    const regularMessageElements = [];

    for (const el of elements) {
      const rawText = MessageDecorator.getRawText(el);

      if (isOutsideChat || el.dataset.baleEncPreview === "1") {
        el.dataset.baleEncPreview = "1";
        if (CONSTANTS.isKeyExchangePreview(rawText)) {
          MessageDecorator.renderPreview(
            el,
            CONSTANTS.MESSAGES.KEY_EXCHANGE_PREVIEW,
            rawText
          );
        } else {
          MessageDecorator.processElement(el, this.currentChatConfig).catch(() => {});
        }
        continue;
      }

      if (CONSTANTS.isKeyExchangeMessage(rawText)) {
        chatKeyExchangeItems.push({ el, rawText });
        continue;
      }

      regularMessageElements.push(el);
    }

    if (chatKeyExchangeItems.length > 0) {
      // یک درخواست فقط وقتی «قدیمی» حساب می‌شود که درخواست جدیدتری از همان فرستنده بعد از آن آمده باشد
      const senders = chatKeyExchangeItems.map(({ rawText }) => {
        const parsed = CryptoEngine.parseKeyExchange(rawText);
        return parsed ? parsed.signingPublicKeySpki : null;
      });

      for (let i = 0; i < chatKeyExchangeItems.length; i += 1) {
        const { el, rawText } = chatKeyExchangeItems[i];
        const isSupersededInScan =
          Boolean(senders[i]) && senders.slice(i + 1).some((sig) => sig === senders[i]);

        if (el.dataset.baleEncKeyProcessed !== rawText || el.dataset.baleEncDecorated !== "1") {
          el.dataset.baleEncKeyProcessed = rawText;
          this.queueKeyExchange(() =>
            this.handleKeyExchange(rawText, el, {
              isSupersededInScan,
              isInitialHistoryScan: Boolean(scanOptions.isInitialHistoryScan)
            })
          ).catch((err) => {
            if (this.isContextInvalidated(err)) return;
            console.warn("[Pardag E2EE] key exchange error:", err);
          });
        }
      }
    }

    for (const el of regularMessageElements) {
      MessageDecorator.processElement(el, this.currentChatConfig).catch((err) => {
        if (this.isContextInvalidated(err)) return;
        console.warn("[Pardag E2EE] message decorate error:", err);
      });
    }
  }

  // ---------------------------------------------------------------------------
  // رهگیری ارسال
  // ---------------------------------------------------------------------------

  setupSendInterceptors() {
    document.addEventListener(
      "keydown",
      async (e) => {
        if (!e.isTrusted) return;

        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          const inputEl = this.adapter.getInputElement();
          if (!inputEl || (inputEl !== e.target && !inputEl.contains(e.target))) {
            return;
          }

          if (this.isSendingControl || this.isEncryptingAndSending) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
          }

          if (this.shouldIntercept()) {
            const rawText = this.adapter.getInputValue(inputEl);
            if (!rawText) return;

            e.preventDefault();
            e.stopImmediatePropagation();
            await this.handleSendTrigger(inputEl, rawText, null);
          }
        }
      },
      true
    );

    for (const type of ["keypress", "keyup"]) {
      document.addEventListener(
        type,
        (e) => {
          if (!e.isTrusted || e.key !== "Enter" || e.shiftKey) return;
          const inputEl = this.adapter.getInputElement();
          if (!inputEl || (inputEl !== e.target && !inputEl.contains(e.target))) return;
          if (this.isSendingControl || this.isEncryptingAndSending || this.shouldIntercept()) {
            e.preventDefault();
            e.stopImmediatePropagation();
          }
        },
        true
      );
    }

    const mousePreEvents = ["pointerdown", "mousedown", "pointerup", "mouseup"];
    mousePreEvents.forEach((evtName) => {
      document.addEventListener(
        evtName,
        (e) => {
          if (!e.isTrusted) return;
          const target = e.target?.nodeType === Node.TEXT_NODE ? e.target.parentElement : e.target;
          if (!this.adapter.isSendButton(target)) return;

          if (this.isSendingControl || this.isEncryptingAndSending) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
          }

          if (this.shouldIntercept()) {
            const inputEl = this.adapter.getInputElement();
            const rawText = inputEl ? this.adapter.getInputValue(inputEl) : "";
            if (!rawText) return;
            // در mousedown از تغییر فوکوس جلوگیری می‌کنیم تا کادر متن blur نشود و click به‌درستی ثبت شود
            if (evtName === "mousedown") {
              e.preventDefault();
            }
            // فقط جلوی رسیدن رویداد به بله را می‌گیریم تا رویداد click به‌طور طبیعی تولید و رهگیری شود
            e.stopImmediatePropagation();
          }
        },
        true
      );
    });

    document.addEventListener(
      "click",
      async (e) => {
        if (!e.isTrusted) return;
        const target = e.target?.nodeType === Node.TEXT_NODE ? e.target.parentElement : e.target;
        if (!this.adapter.isSendButton(target)) return;

        if (this.isSendingControl || this.isEncryptingAndSending) {
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }

        const inputEl = this.adapter.getInputElement();
        if (!inputEl) return;

        if (this.shouldIntercept()) {
          const rawText = this.adapter.getInputValue(inputEl);
          if (!rawText) return;

          e.preventDefault();
          e.stopImmediatePropagation();
          await this.handleSendTrigger(inputEl, rawText, target);
        }
      },
      true
    );

    document.addEventListener(
      "submit",
      async (e) => {
        if (!e.isTrusted) return;
        const inputEl = this.adapter.getInputElement();
        if (!inputEl) return;
        if (e.target && e.target.contains && !e.target.contains(inputEl)) return;

        if (this.isSendingControl || this.isEncryptingAndSending) {
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }

        if (this.shouldIntercept()) {
          const rawText = this.adapter.getInputValue(inputEl);
          if (!rawText) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          await this.handleSendTrigger(inputEl, rawText, null);
        }
      },
      true
    );
  }

  // ---------------------------------------------------------------------------
  // اقدامات درخواست‌شده از قاب نوشتن محافظت‌شده
  // ---------------------------------------------------------------------------

  /**
   * قرار دادن متن رمزشده (تولیدشده در قاب نوشتن) در کادر پیام بله و ارسال آن.
   */
  async sendCiphertextFromFrame(ciphertext, isEdit) {
    if (this.isEncryptingAndSending || this.isSendingControl) return { ok: false, error: "busy" };
    const permission = sendPermission(this.currentChatConfig, this.currentChatType);
    if (!permission.ok) return { ok: false, error: permission.reason };

    const inputEl = this.adapter.getInputElement();
    if (!inputEl) return { ok: false, error: "no_input" };

    this.isEncryptingAndSending = true;
    this.programmaticInput = true;
    try {
      if (!isEdit) {
        const current = CONSTANTS.stripFormatting(this.adapter.getInputValue(inputEl) || "").trim();
        if (current && !CONSTANTS.isExactCiphertext(current)) {
          // کادر بله نباید متن خام داشته باشد؛ برای اطمینان پاک می‌شود
          this.setDraftInputValue(inputEl, "");
        }
      }
      this.setDraftInputValue(inputEl, ciphertext);
      this.programmaticInput = true;
      await new Promise((r) => setTimeout(r, 90));
      this.frames?.captureSendIcon();

      const btn = this.adapter.getSendButtonElement();
      if (btn && btn.isConnected && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
        this.adapter.triggerClick(btn);
        await new Promise((r) => setTimeout(r, 140));
      }
      const active = inputEl.isConnected ? inputEl : this.adapter.getInputElement();
      if (active && CONSTANTS.stripFormatting(this.adapter.getInputValue(active) || "").trim() === ciphertext) {
        this.adapter.triggerEnter(active);
        await new Promise((r) => setTimeout(r, 160));
      }
      this.lastSendAt = Date.now();

      const after = this.adapter.getInputElement();
      const remaining = after ? CONSTANTS.stripFormatting(this.adapter.getInputValue(after) || "").trim() : "";
      if (remaining === ciphertext) {
        // ارسال انجام نشد؛ متن رمزشده (نه متن خام) در کادر باقی مانده است
        this.setDraftInputValue(after, "");
        return { ok: false, error: "send_failed" };
      }

      if (isEdit) {
        this.protectedEditCiphertext = null;
        setTimeout(() => this.updateProtectedCompose(), 50);
      }
      return { ok: true };
    } catch (err) {
      console.warn("[Pardag E2EE] frame send failed:", err);
      return { ok: false, error: "send_failed" };
    } finally {
      this.programmaticInput = false;
      this.isEncryptingAndSending = false;
    }
  }

  cancelProtectedEdit() {
    const inputEl = this.adapter.getInputElement();
    this.programmaticInput = true;
    try {
      this.adapter.cancelEditMode?.(inputEl);
      if (inputEl && CONSTANTS.isExactCiphertext(this.adapter.getInputValue(inputEl) || "")) {
        this.setDraftInputValue(inputEl, "");
      }
    } finally {
      this.programmaticInput = false;
    }
    this.protectedEditCiphertext = null;
    this.lastSendAt = Date.now();
    this.updateProtectedCompose();
  }

  /**
   * پیوست فایل رمزنگاری‌شده (zip) به بله. فقط محتوای رمزشده به صفحه داده می‌شود.
   * @returns {Promise<string|null>} روش موفق یا null
   */
  async attachEncryptedFile(name, bytes) {
    const file = new File([bytes], name, { type: "application/zip" });
    const dt = new DataTransfer();
    dt.items.add(file);

    this.programmaticInput = true;
    try {
      const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter((inp) => {
        const accept = (inp.getAttribute("accept") || "").toLowerCase();
        return !accept || accept.includes("*") || accept.includes(".zip") || accept.includes("application");
      });
      const fileInput = inputs.find((inp) => !inp.multiple) || inputs[0];
      if (fileInput) {
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event("input", { bubbles: true }));
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        return "input";
      }

      const target = this.adapter.getInputElement() || this.adapter.getComposerElement();
      if (target) {
        const paste = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
        target.dispatchEvent(paste);
        if (paste.defaultPrevented) return "paste";

        const dropTarget = target.closest?.("main, [role='main'], section") || target;
        for (const type of ["dragenter", "dragover"]) {
          dropTarget.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
        }
        const drop = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
        dropTarget.dispatchEvent(drop);
        if (drop.defaultPrevented) return "drop";
      }
      return null;
    } catch (err) {
      console.warn("[Pardag E2EE] attach failed:", err);
      return null;
    } finally {
      this.programmaticInput = false;
    }
  }

  async handleComposeAction(action) {
    switch (action) {
      case "start_handshake":
        return { ok: await this.startKeyExchangeProcess(true).catch(() => false) };
      case "retry_handshake":
        return { ok: await this.startKeyExchangeProcess(true).catch(() => false) };
      case "cancel_handshake":
        return { ok: await this.cancelOwnHandshake().catch(() => false) };
      case "review_request":
        LockButtonUI.renderKeyExchangeModal(
          this.currentChatId,
          this.currentChatConfig,
          this.pendingPeer,
          this.adapter,
          this.getUiCallbacks()
        );
        return { ok: true };
      case "verify":
        await this.openVerifyDialog();
        return { ok: true };
      case "open_settings":
        this.openPopupForCurrentChat("add-chat");
        return { ok: true };
      default:
        return { ok: false, error: "unknown_action" };
    }
  }

  async openVerifyDialog() {
    const config = this.currentChatConfig;
    if (!config || !config.peerPublicKey || !config.peerSigningPublicKey) return;
    const identity = await IdentityManager.getIdentity();
    const safetyNumber = await CryptoEngine.computeSafetyNumber(identity, {
      encryptionPublicKeySpki: config.peerPublicKey,
      signingPublicKeySpki: config.peerSigningPublicKey
    });
    LockButtonUI.renderVerifyDialog({
      displayName: config.displayName || this.currentChatDisplayName || this.currentChatId,
      safetyNumber,
      verified: Boolean(config.verified),
      onConfirm: async () => {
        this.currentChatConfig = await StorageManager.updateChatConfig(this.getMessenger(), this.currentChatId, {
          verified: true
        });
        this.renderLockUI();
        ToastUI.show("کد امنیتی تأیید شد.", "success");
      }
    });
  }

  /**
   * «بسته‌شدن ایمن»: اگر برای این چت رمزنگاری فعال است، ارسال همیشه رهگیری می‌شود؛
   * حتی اگر نوع گفتگو هنوز تشخیص داده نشده باشد. در هر وضعیت نامشخص، پیام خام ارسال نمی‌شود.
   */
  shouldIntercept() {
    if (!this.currentChatId) return false;
    const config = this.currentChatConfig;
    if (!config || config.enabled === false) return false;
    return true;
  }

  async handleSendTrigger(inputEl, rawText, clickedTarget) {
    if (this.isEncryptingAndSending || this.isSendingControl) return;

    if (CONSTANTS.hasReservedPrefix(rawText)) {
      ToastUI.show(CONSTANTS.MESSAGES.PREFIX_COLLISION_WARN, "error", 6000);
      return;
    }

    const sendUid = this.currentChatId;
    const sendMessenger = this.getMessenger();
    const sendDisplayName = this.getDraftDisplayName();

    const mode = this.getMode(this.currentChatConfig);

    if (mode === "rsa") {
      await this.checkPendingHandshakeExpiration();
    }
    const permission = sendPermission(this.currentChatConfig, this.currentChatType);
    if (!permission.ok) {
      ToastUI.show(sendBlockedMessage(permission.reason), "warning", 7000);
      return;
    }

    try {
      this.isEncryptingAndSending = true;

      let ciphertext;

      if (mode === "rsa") {
        const identity = await IdentityManager.getIdentity();
        ciphertext = await CryptoEngine.encryptHybrid(rawText, {
          peerEncryptionPublicKeySpki: this.currentChatConfig.peerPublicKey,
          ownEncryptionPublicKeySpki: identity.encryption.publicKeySpki,
          ownSigningPrivateKeyJwk: identity.signing.privateKeyJwk,
          senderFingerprint: identity.fingerprint
        });
      } else {
        ciphertext = await CryptoEngine.encrypt(
          rawText,
          this.currentChatConfig.password
        );
      }

      MessageDecorator.cachePlaintext(ciphertext, rawText);
      this.setDraftInputValue(inputEl, ciphertext);

      await new Promise((resolve) => setTimeout(resolve, 90));

      let btn =
        clickedTarget && clickedTarget.isConnected
          ? (this.adapter.findClickableAncestor?.(clickedTarget) ||
            clickedTarget.closest?.(
              'button, [role="button"], div[class*="send" i], span[class*="send" i], [class*="send-btn" i], [data-testid*="send" i]'
            ))
          : null;
      if (!btn || !btn.isConnected) {
        btn = this.adapter.getSendButtonElement();
      }

      if (btn && btn.isConnected && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
        this.adapter.triggerClick(btn);
        await new Promise((resolve) => setTimeout(resolve, 120));
        const activeInput = inputEl.isConnected ? inputEl : this.adapter.getInputElement();
        if (activeInput) {
          const stillInBox = (this.adapter.getInputValue(activeInput) || "").trim();
          if (stillInBox === ciphertext.trim()) {
            activeInput.focus();
            this.adapter.triggerEnter(activeInput);
          }
        }
      } else {
        const activeInput = inputEl.isConnected ? inputEl : this.adapter.getInputElement();
        if (activeInput) {
          activeInput.focus();
          this.adapter.triggerEnter(activeInput);
        }
      }
      this.lastSendAt = Date.now();

      if (sendUid) {
        if (this.draftSaveTimer) {
          clearTimeout(this.draftSaveTimer);
          this.draftSaveTimer = null;
        }
        this.pendingDraftSave = null;
        this.draftStateLocal = null;
        this.draftStateLoadedFor = null;
        this.draftEditModeActive = false;
        if (this.draftPendingSnapshot?.uid === sendUid) {
          this.cancelPendingDraftSnapshot();
        }
        this.draftLastKnown = {
          chatId: sendUid,
          text: "",
          displayName: sendDisplayName
        };
        this.queueDraftWrite(() =>
          StorageManager.removeDraft(sendMessenger, sendUid)
        ).catch((err) =>
          console.warn("[Pardag E2EE] draft remove after send failed:", err)
        );
      }

      this.isEncryptingAndSending = false;
    } catch (err) {
      console.error("[Pardag E2EE] Error in handleSendTrigger:", err);
      ToastUI.show("خطا در رمزنگاری پیام. لطفاً دوباره تلاش کنید.", "error");
      this.isEncryptingAndSending = false;
    }
  }

  // ---------------------------------------------------------------------------
  // همگام‌سازی بین تب‌ها و پاپ‌آپ
  // ---------------------------------------------------------------------------

  setupStorageListener() {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;

      if (changes[CONSTANTS.STORAGE_KEYS.IDENTITY]) {
        IdentityManager.clearCache();
      }

      if (changes[CONSTANTS.STORAGE_KEYS.KEY_EXCHANGE_TTL_MINUTES]) {
        StorageManager.getKeyExchangeTtlMs()
          .then((ms) => { this.keyExchangeTtlMs = ms; })
          .catch(() => {});
      }

      if (changes[CONSTANTS.STORAGE_KEYS.SETTINGS]) {
        this.applySettings({ ...CONSTANTS.DEFAULT_SETTINGS, ...(changes[CONSTANTS.STORAGE_KEYS.SETTINGS].newValue || {}) });
      }

      if (changes[CONSTANTS.STORAGE_KEYS.RECOVERED_PEER_KEYS]) {
        this.retryFailedMessages().catch(() => {});
      }

      if (
        changes[CONSTANTS.STORAGE_KEYS.ENCRYPTED_CHATS] ||
        changes[CONSTANTS.STORAGE_KEYS.PENDING_PEERS] ||
        changes[CONSTANTS.STORAGE_KEYS.TERMINATED_SESSIONS]
      ) {
        this.syncChatState().catch((err) =>
          console.warn("[Pardag E2EE] storage sync failed:", err)
        );
      }

      if (changes[CONSTANTS.STORAGE_KEYS.ENCRYPTED_CHATS]) {
        this.publishDraftGuardChats();
      }

      if (this.currentChatId) {
        const draftKey = StorageManager.getDraftKey(
          this.getMessenger(),
          this.currentChatId
        );
        if (Object.prototype.hasOwnProperty.call(changes, draftKey)) {
          const newDraft = changes[draftKey].newValue || null;
          this.draftStateLocal = newDraft;
          this.draftStateLoadedFor = this.currentChatId;
          if (!newDraft && this.draftPendingSnapshot?.uid === this.currentChatId) {
            this.cancelPendingDraftSnapshot();
          }
        }
      }
    });
  }

  /** اعمال تغییر تنظیمات (مثلاً روشن/خاموش کردن حالت محافظت‌شده) بدون نیاز به بارگذاری مجدد صفحه. */
  applySettings(next) {
    const prevProtected = this.isProtectedMode();
    this.settings = next;
    if (prevProtected === this.isProtectedMode()) return;

    MessageDecorator.configure({ protectedMode: this.isProtectedMode() });
    MessageDecorator.clearCache();
    for (const el of document.querySelectorAll('[data-bale-enc-decorated="1"], [data-bale-enc-processed]')) {
      MessageDecorator.unmountUI(el);
    }
    this.protectedEditCiphertext = null;
    this.updateProtectedCompose();
    this.renderLockUI?.();
    this.scanAllMessages();
  }

  setupMessageListener() {
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (request && request.type === "pardag-frame") {
        if (!this.frames) {
          sendResponse({ ok: false, error: "not_ready" });
          return true;
        }
        this.frames
          .handleFrameRequest(request)
          .then((res) => sendResponse(res))
          .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
        return true;
      }

      if (request.action === "get_chat_info") {
        const activeUid = this.adapter.isNonChatView?.()
          ? null
          : this.currentChatId || this.adapter.getActiveChatId();

        sendResponse({
          uid: activeUid,
          chatType: this.currentChatType,
          displayName: this.adapter.getActiveChatDisplayName(),
          mode: this.currentChatConfig
            ? this.getMode(this.currentChatConfig)
            : null,
          handshakeState:
            (this.currentChatConfig && this.currentChatConfig.handshakeState) ||
            null,
          hasConfig: Boolean(this.currentChatConfig),
          hasPeerKey: Boolean(
            this.currentChatConfig && this.currentChatConfig.peerPublicKey
          ),
          peerFingerprint:
            (this.currentChatConfig && this.currentChatConfig.peerFingerprint) ||
            null,
          verified: Boolean(
            this.currentChatConfig && this.currentChatConfig.verified
          ),
          keyChanged: Boolean(
            this.currentChatConfig && this.currentChatConfig.keyChanged
          ),
          pendingPeer: this.pendingPeer
            ? {
                displayName: this.pendingPeer.displayName || null,
                peerFingerprint: this.pendingPeer.peerFingerprint || null,
                peerKeyTimestamp: this.pendingPeer.peerKeyTimestamp || null
              }
            : null
        });
        return true;
      }

      if (request.action === "start_handshake" || request.action === "retry_handshake") {
        if (!request.uid || request.uid === this.currentChatId) {
          this.startKeyExchangeProcess(true)
            .then((ok) => sendResponse({ ok }))
            .catch((err) =>
              sendResponse({ ok: false, error: err.message || "unknown" })
            );
          return true;
        }
        sendResponse({ ok: false, error: "chat_not_active" });
        return true;
      }

      if (request.action === "approve_peer_key") {
        if (!request.uid || request.uid === this.currentChatId) {
          this.approvePeerKeyAndSendAck()
            .then((ok) => sendResponse({ ok }))
            .catch((err) =>
              sendResponse({ ok: false, error: err.message || "unknown" })
            );
          return true;
        }
        sendResponse({ ok: false, error: "chat_not_active" });
        return true;
      }

      if (request.action === "sync_after_backup") {
        IdentityManager.clearCache();
        MessageDecorator.clearCache();
        StorageManager.getKeyExchangeTtlMs()
          .then(async (ms) => {
            this.keyExchangeTtlMs = ms;
            await this.loadTerminatedSessions();
            await this.syncChatState();
            await this.retryFailedMessages();
            sendResponse({ ok: true });
          })
          .catch((err) =>
            sendResponse({ ok: false, error: err.message || "unknown" })
          );
        return true;
      }

      if (request.action === "cancel_handshake") {
        if (!request.uid || request.uid === this.currentChatId) {
          this.cancelOwnHandshake()
            .then((ok) => sendResponse({ ok }))
            .catch((err) =>
              sendResponse({ ok: false, error: err.message || "unknown" })
            );
          return true;
        }
        sendResponse({ ok: false, error: "chat_not_active" });
        return true;
      }

      if (request.action === "reject_peer_key") {
        if (!request.uid || request.uid === this.currentChatId) {
          this.rejectPeerKeyAndCancel()
            .then((ok) => sendResponse({ ok }))
            .catch((err) =>
              sendResponse({ ok: false, error: err.message || "unknown" })
            );
          return true;
        }
        sendResponse({ ok: false, error: "chat_not_active" });
        return true;
      }

      return false;
    });
  }
}

const controller = new ContentController(new BaleAdapter());
controller.init().catch((err) => {
  console.error("[Pardag E2EE] initialization failed:", err);
});
