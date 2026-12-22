import { CONSTANTS } from './constants.js';

/**
 * قواعد پروتکل تبادل کلید، بدون وابستگی به DOM یا chrome.* تا بتوان آن را مستقل آزمایش کرد.
 *
 * مدل وضعیت هر چت RSA:
 *   - peerPublicKey / peerSigningPublicKey / peerFingerprint: کلید تأییدشده فعلی مخاطب
 *   - sessionId: نشستی که کلید فعلی با آن برقرار شد
 *   - ownSessionId / ownSessionStartedAt: درخواست (SYN) باز ما که منتظر پاسخ است
 *   - pendingCandidate: درخواست دریافتی از مخاطب که منتظر تصمیم ماست
 *
 * قاعده‌های اصلی:
 *   - ACK فقط وقتی پذیرفته می‌شود که پاسخ همان درخواست باز ما باشد (شناسه نشست یکسان)
 *     و صراحتاً به اثرانگشت ما اشاره کند. پاسخ بی‌درخواست هرگز کلید را عوض نمی‌کند.
 *   - REJECT فقط درخواست باز ما یا درخواست باز همان فرستنده را می‌بندد.
 *   - بسته‌ای که زمانش بیش از MAX_CLOCK_SKEW_MS در آینده باشد رد می‌شود.
 *   - درخواست دوباره با همان کلید قبلی «تغییر کلید» حساب نمی‌شود.
 */

const ROLES = CONSTANTS.HANDSHAKE_ROLES;
const STATES = CONSTANTS.HANDSHAKE_STATES;
const MSG = CONSTANTS.MESSAGES;

export const KX_ACTIONS = Object.freeze({
  OWN: "own",
  FUTURE: "future",
  EXPIRED: "expired",
  TERMINATED: "terminated",
  HISTORICAL: "historical",
  SYN_NEW: "syn_new",
  SYN_SAME_KEY: "syn_same_key",
  SYN_KEY_CHANGED: "syn_key_changed",
  ACK_ACCEPT: "ack_accept",
  ACK_IGNORED: "ack_ignored",
  REJECT_OUR_REQUEST: "reject_our_request",
  REJECT_THEIR_REQUEST: "reject_their_request",
  REJECT_IGNORED: "reject_ignored"
});

function clean(value) {
  return String(value || "").replace(/\s+/g, "");
}

/** مقایسه کامل کلیدهای عمومی (نه فقط اثرانگشت کوتاه ۸ کاراکتری). */
export function samePublicKeys(a, b) {
  if (!a || !b) return false;
  const aEnc = clean(a.encryptionPublicKeySpki ?? a.peerPublicKey);
  const aSig = clean(a.signingPublicKeySpki ?? a.peerSigningPublicKey);
  const bEnc = clean(b.encryptionPublicKeySpki ?? b.peerPublicKey);
  const bSig = clean(b.signingPublicKeySpki ?? b.peerSigningPublicKey);
  return Boolean(aEnc && aSig && aEnc === bEnc && aSig === bSig);
}

/** آیا این بسته را خود ما (با کلید فعلی یا یکی از کلیدهای قبلی) فرستاده‌ایم؟ */
export function isOwnBundle(bundle, identity) {
  if (!bundle || !identity) return false;
  const sig = clean(bundle.signingPublicKeySpki);
  if (!sig) return false;
  if (clean(identity.signing?.publicKeySpki) === sig) return true;
  return Array.isArray(identity.history)
    ? identity.history.some((h) => h && clean(h.signing?.publicKeySpki) === sig)
    : false;
}

export function terminationKeys(uid, fingerprint, sessionId) {
  const keys = [`${uid}:${fingerprint || ""}:${sessionId || ""}`];
  if (sessionId) keys.push(`${uid}:SESSION:${sessionId}`);
  return keys;
}

/**
 * درخواست باز ما (اگر هنوز در مهلت است). با پیکربندی‌های نسخه‌های قبلی هم سازگار است که
 * شناسه درخواست باز را در sessionId و وضعیت awaiting_ack نگه می‌داشتند.
 */
export function getOwnOutstandingSession(chat, now = Date.now(), ttlMs = CONSTANTS.KEY_EXCHANGE_TTL_MS) {
  if (!chat) return null;
  let sessionId = chat.ownSessionId || null;
  let startedAt = Number(chat.ownSessionStartedAt) || 0;

  if (!sessionId && chat.handshakeState === STATES.AWAITING_ACK && chat.sessionId) {
    sessionId = chat.sessionId;
    startedAt = Number(chat.lastAnnouncedAt) || 0;
  }

  if (!sessionId) return null;
  if (!startedAt || now - startedAt > ttlMs) return null;
  return { sessionId, startedAt };
}

export function getPendingCandidate(chat, pendingPeer) {
  return (chat && chat.pendingCandidate) || pendingPeer || null;
}

function ownNotice(role) {
  if (role === ROLES.REJECT) return MSG.KEY_EXCHANGE_SENT_REJECT;
  if (role === ROLES.ACK) return MSG.KEY_EXCHANGE_SENT_ACK;
  if (role === ROLES.SYN) return MSG.KEY_EXCHANGE_SENT_SYN;
  return MSG.KEY_EXCHANGE_SENT;
}

function terminatedNotice(role, reason) {
  if (role === ROLES.ACK) return MSG.KEY_EXCHANGE_RECEIVED_ACK;
  if (role === ROLES.REJECT) return MSG.KEY_EXCHANGE_RECEIVED_REJECT;
  if (reason === "completed") return MSG.KEY_EXCHANGE_RECEIVED_SYN;
  if (String(reason || "").includes("expired")) return MSG.KEY_EXCHANGE_EXPIRED;
  return MSG.KEY_EXCHANGE_SENT_REJECT;
}

/**
 * تصمیم‌گیری درباره یک بسته تبادل کلید تأییدشده (امضای آن قبلاً بررسی شده است).
 *
 * @param {object} input
 * @param {object} input.bundle خروجی CryptoEngine.verifyKeyExchange
 * @param {object} input.identity هویت ما
 * @param {object|null} input.chat پیکربندی چت فعلی
 * @param {object|null} input.pendingPeer درخواست ذخیره‌شده برای این چت
 * @param {number} input.now
 * @param {number} input.ttlMs
 * @param {(fp:string, sid:string) => (null|{reason:string})} input.terminated
 * @param {boolean} [input.superseded] بسته جدیدتری از همین فرستنده در تاریخچه وجود دارد
 */
export function evaluateKeyExchange(input) {
  const {
    bundle,
    identity,
    chat = null,
    pendingPeer = null,
    now = Date.now(),
    ttlMs = CONSTANTS.KEY_EXCHANGE_TTL_MS,
    terminated = () => null,
    superseded = false
  } = input;

  const role = bundle.role || ROLES.SYN;
  const sessionId = bundle.sessionId || "";
  const fingerprint = bundle.fingerprint || "";

  if (isOwnBundle(bundle, identity)) {
    const ts = Number(bundle.timestamp) || 0;
    const expired = !ts || now - ts > ttlMs;
    if (role === ROLES.SYN && expired) {
      return { action: KX_ACTIONS.OWN, notice: MSG.KEY_EXCHANGE_EXPIRED };
    }
    return { action: KX_ACTIONS.OWN, notice: ownNotice(role) };
  }

  const ts = Number(bundle.timestamp) || 0;
  if (ts && ts - now > CONSTANTS.MAX_CLOCK_SKEW_MS) {
    return { action: KX_ACTIONS.FUTURE, notice: MSG.KEY_EXCHANGE_FUTURE };
  }

  const isRsaChat = Boolean(chat) && (chat.mode || (chat.password ? "password" : "rsa")) === "rsa";
  const hasActiveKey = isRsaChat && Boolean(chat.peerPublicKey && chat.peerSigningPublicKey);
  const matchesActive = hasActiveKey && samePublicKeys(bundle, chat);
  const own = getOwnOutstandingSession(chat, now, ttlMs);
  const candidate = getPendingCandidate(chat, pendingPeer);
  const expired = !ts || now - ts > ttlMs;
  const termination = terminated(fingerprint, sessionId);

  // ---------------------------------------------------------------- ACK
  if (role === ROLES.ACK) {
    if (matchesActive && sessionId && chat.sessionId === sessionId) {
      return { action: KX_ACTIONS.HISTORICAL, notice: MSG.KEY_EXCHANGE_RECEIVED_ACK };
    }
    if (termination) {
      return { action: KX_ACTIONS.TERMINATED, notice: terminatedNotice(role, termination.reason) };
    }
    const addressedToUs =
      Boolean(bundle.hasExplicitRole) &&
      Boolean(bundle.ackForFingerprint) &&
      bundle.ackForFingerprint === identity.fingerprint;
    const answersOurRequest = Boolean(own && sessionId && own.sessionId === sessionId);

    if (!addressedToUs || !answersOurRequest || expired) {
      return { action: KX_ACTIONS.ACK_IGNORED, notice: MSG.KEY_EXCHANGE_STRAY_ACK };
    }

    return {
      action: KX_ACTIONS.ACK_ACCEPT,
      notice: MSG.KEY_EXCHANGE_RECEIVED_ACK,
      keyDiffersFromPrevious: hasActiveKey && !matchesActive,
      clearsCandidate: Boolean(candidate && samePublicKeys(candidate, bundle))
    };
  }

  // ------------------------------------------------------------- REJECT
  if (role === ROLES.REJECT) {
    if (termination) {
      return { action: KX_ACTIONS.TERMINATED, notice: terminatedNotice(role, termination.reason) };
    }
    if (expired) {
      return { action: KX_ACTIONS.REJECT_IGNORED, notice: MSG.KEY_EXCHANGE_RECEIVED_REJECT };
    }

    const ackFor = bundle.ackForFingerprint || "";
    if (
      own &&
      sessionId &&
      own.sessionId === sessionId &&
      (!ackFor || ackFor === identity.fingerprint)
    ) {
      return { action: KX_ACTIONS.REJECT_OUR_REQUEST, notice: MSG.KEY_EXCHANGE_RECEIVED_REJECT };
    }

    if (
      candidate &&
      sessionId &&
      candidate.sessionId === sessionId &&
      samePublicKeys(candidate, bundle)
    ) {
      return { action: KX_ACTIONS.REJECT_THEIR_REQUEST, notice: MSG.KEY_EXCHANGE_RECEIVED_REJECT };
    }

    return { action: KX_ACTIONS.REJECT_IGNORED, notice: MSG.KEY_EXCHANGE_STRAY_REJECT };
  }

  // ---------------------------------------------------------------- SYN
  if (matchesActive && sessionId && chat.sessionId === sessionId) {
    return { action: KX_ACTIONS.HISTORICAL, notice: MSG.KEY_EXCHANGE_RECEIVED_SYN };
  }
  if (termination) {
    return { action: KX_ACTIONS.TERMINATED, notice: terminatedNotice(role, termination.reason) };
  }
  if (expired) {
    const affectsCandidate = Boolean(
      candidate &&
        ((sessionId && candidate.sessionId === sessionId) || samePublicKeys(candidate, bundle))
    );
    return { action: KX_ACTIONS.EXPIRED, notice: MSG.KEY_EXCHANGE_EXPIRED, affectsCandidate };
  }
  if (superseded) {
    return { action: KX_ACTIONS.HISTORICAL, notice: MSG.KEY_EXCHANGE_HISTORICAL };
  }
  if (
    hasActiveKey &&
    matchesActive &&
    Number(chat.peerKeyTimestamp) &&
    ts &&
    ts <= Number(chat.peerKeyTimestamp)
  ) {
    return { action: KX_ACTIONS.HISTORICAL, notice: MSG.KEY_EXCHANGE_HISTORICAL };
  }

  if (matchesActive) {
    return { action: KX_ACTIONS.SYN_SAME_KEY, notice: MSG.KEY_EXCHANGE_RECEIVED_SYN };
  }
  if (hasActiveKey) {
    return { action: KX_ACTIONS.SYN_KEY_CHANGED, notice: MSG.KEY_EXCHANGE_RECEIVED_SYN };
  }
  return { action: KX_ACTIONS.SYN_NEW, notice: MSG.KEY_EXCHANGE_RECEIVED_SYN };
}

/**
 * آیا در این چت می‌توان پیام رمزنگاری‌شده فرستاد؟ اگر نه، دلیل آن (برای نمایش پیام مناسب) برگردانده می‌شود.
 * این تابع «بسته‌شدن ایمن» را تضمین می‌کند: هر وضعیت نامشخصی مانع ارسال می‌شود، نه ارسال متن خام.
 */
export function sendPermission(chat, chatType = "private") {
  if (!chat) return { ok: false, reason: "no_config" };
  if (chat.enabled === false) return { ok: false, reason: "disabled" };

  const mode = chat.mode || (chat.password ? "password" : "rsa");
  if (mode === "password") {
    return chat.password ? { ok: true, mode } : { ok: false, reason: "no_password" };
  }

  if (chatType === "group" || chatType === "channel" || chatType === "bot") {
    return { ok: false, reason: "wrong_chat_type" };
  }
  if (chat.handshakeState === STATES.KEY_CHANGED || chat.keyChanged) {
    return { ok: false, reason: "key_changed" };
  }
  if (chat.peerPublicKey && chat.peerSigningPublicKey) {
    return { ok: true, mode };
  }
  if (chat.handshakeState === STATES.PENDING_APPROVAL) {
    return { ok: false, reason: "pending_approval" };
  }
  if (chat.handshakeState === STATES.EXPIRED) {
    return { ok: false, reason: "expired" };
  }
  return { ok: false, reason: "no_peer" };
}

export function sendBlockedMessage(reason) {
  switch (reason) {
    case "key_changed":
      return MSG.SEND_BLOCKED_KEY_CHANGED;
    case "pending_approval":
      return MSG.SEND_BLOCKED_PENDING_APPROVAL;
    case "expired":
      return MSG.SEND_BLOCKED_EXPIRED;
    case "wrong_chat_type":
      return MSG.SEND_BLOCKED_WRONG_CHAT_TYPE;
    default:
      return MSG.SEND_BLOCKED_NO_PEER;
  }
}
