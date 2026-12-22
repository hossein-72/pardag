import { CONSTANTS } from './constants.js';
import { CryptoEngine } from '../content/crypto/crypto.js';

/**
 * رمزگشایی پیام‌ها با کلیدهای محدود به همان چت.
 *
 * امضای هر پیام فقط با این کلیدها بررسی می‌شود:
 *   - کلیدهای خود ما (فعلی و قبلی) → پیام ارسالی خودمان
 *   - کلید تأییدشده فعلی مخاطب این چت و کلیدهای قبلی تأییدشده او → فرستنده معتبر
 *   - کلیدهایی که در تاریخچه همین چت دیده شده ولی هرگز تأیید نشده‌اند → «فرستنده تأییدنشده»
 *
 * کلید چت‌های دیگر و درخواست‌های تأییدنشده هرگز برای اعتبارسنجی پیام این چت استفاده نمی‌شوند.
 */

export const TRUST = Object.freeze({
  OWN: "own",
  PEER: "peer",
  UNCONFIRMED: "unconfirmed"
});

export function chatKey(messenger, uid) {
  return `${messenger}_${uid}`;
}

function modeOf(chat) {
  if (!chat) return null;
  return chat.mode || (chat.password ? "password" : "rsa");
}

/**
 * فهرست کلیدهای امضای قابل قبول برای یک شناسه فرستنده (kid) در یک چت.
 */
export function collectSenderCandidates(kid, { identity, chat, recovered = [] } = {}) {
  const out = [];
  const seen = new Set();
  const add = (fingerprint, signingPublicKeySpki, extra) => {
    if (!signingPublicKeySpki || seen.has(signingPublicKeySpki)) return;
    if (kid && fingerprint !== kid) return;
    seen.add(signingPublicKeySpki);
    out.push({ fingerprint, signingPublicKeySpki, ...extra });
  };

  if (identity) {
    add(identity.fingerprint, identity.signing?.publicKeySpki, {
      trust: TRUST.OWN,
      ecdhPrivateKeyJwk: identity.ecdh?.privateKeyJwk || null
    });
    for (const h of Array.isArray(identity.history) ? identity.history.slice().reverse() : []) {
      add(h?.fingerprint, h?.signing?.publicKeySpki, {
        trust: TRUST.OWN,
        ecdhPrivateKeyJwk: h?.ecdh?.privateKeyJwk || null
      });
    }
  }

  if (chat?.peerSigningPublicKey) {
    add(chat.peerFingerprint, chat.peerSigningPublicKey, {
      trust: TRUST.PEER,
      ecdhPublicKeySpki: chat.peerEcdhPublicKey || null
    });
  }
  for (const entry of Array.isArray(chat?.peerKeyHistory) ? chat.peerKeyHistory.slice().reverse() : []) {
    add(entry?.fingerprint, entry?.signingPublicKeySpki, {
      trust: TRUST.PEER,
      ecdhPublicKeySpki: entry?.ecdhPublicKeySpki || null
    });
  }

  for (const entry of Array.isArray(recovered) ? recovered.slice().reverse() : []) {
    add(entry?.fingerprint, entry?.signingPublicKeySpki, {
      trust: TRUST.UNCONFIRMED,
      ecdhPublicKeySpki: entry?.ecdhPublicKeySpki || null
    });
  }

  return out;
}

export function ownPrivateKeys(identity) {
  const list = [];
  if (identity?.encryption?.privateKeyJwk) list.push(identity.encryption.privateKeyJwk);
  for (const h of Array.isArray(identity?.history) ? identity.history.slice().reverse() : []) {
    if (h?.encryption?.privateKeyJwk) list.push(h.encryption.privateKeyJwk);
  }
  return list;
}

function ownEcdhPrivateKeys(identity) {
  const list = [];
  if (identity?.ecdh?.privateKeyJwk) list.push(identity.ecdh.privateKeyJwk);
  for (const h of Array.isArray(identity?.history) ? identity.history.slice().reverse() : []) {
    if (h?.ecdh?.privateKeyJwk) list.push(h.ecdh.privateKeyJwk);
  }
  return list;
}

function peerEcdhPublicKeys({ chat, recovered = [] }) {
  const list = [];
  const add = (k) => {
    if (k && !list.includes(k)) list.push(k);
  };
  add(chat?.peerEcdhPublicKey);
  for (const e of Array.isArray(chat?.peerKeyHistory) ? chat.peerKeyHistory.slice().reverse() : []) {
    add(e?.ecdhPublicKeySpki);
  }
  for (const e of Array.isArray(recovered) ? recovered.slice().reverse() : []) {
    add(e?.ecdhPublicKeySpki);
  }
  return list;
}

export function chatPasswords(chat) {
  const passwords = [];
  const add = (p) => {
    if (typeof p === "string" && p.length > 0 && !passwords.includes(p)) passwords.push(p);
  };
  add(chat?.password);
  const history = Array.isArray(chat?.passwordHistory) ? chat.passwordHistory : [];
  for (let i = history.length - 1; i >= 0; i--) add(history[i]);
  return passwords;
}

function prefixKind(token) {
  if (token.startsWith(CONSTANTS.PREFIXES.HYBRID) || token.startsWith(CONSTANTS.LEGACY_PREFIXES.HYBRID)) {
    return "hybrid";
  }
  if (token.startsWith(CONSTANTS.PREFIXES.ECDH) || token.startsWith(CONSTANTS.LEGACY_PREFIXES.ECDH)) {
    return "ecdh";
  }
  return "password";
}

/**
 * رمزگشایی یک پیام در بافت یک چت مشخص.
 *
 * @returns {Promise<{ok:boolean, plaintext?:string, trust?:string, error?:string, kind:string}>}
 *   error: UNKNOWN_SENDER | INVALID_SIGNATURE | KEY_UNWRAP_FAILED | DECRYPT_FAILED | NOT_CONFIGURED
 */
export async function decryptMessage(payload, { identity, chat, recovered = [] } = {}) {
  const token = CONSTANTS.extractCiphertext(payload);
  if (!token) return { ok: false, error: "DECRYPT_FAILED", kind: "unknown" };
  const kind = prefixKind(token);

  if (kind === "password") {
    const passwords = chatPasswords(chat);
    if (passwords.length === 0) return { ok: false, error: "NOT_CONFIGURED", kind };
    for (const pwd of passwords) {
      try {
        const plaintext = await CryptoEngine.decrypt(token, pwd);
        return { ok: true, plaintext, trust: TRUST.PEER, kind };
      } catch {
        // رمز بعدی
      }
    }
    return { ok: false, error: "DECRYPT_FAILED", kind };
  }

  const kid = CryptoEngine.peekHybridKid(token);
  const candidates = collectSenderCandidates(kid, { identity, chat, recovered });
  if (candidates.length === 0) return { ok: false, error: "UNKNOWN_SENDER", kind };

  let sawValidSignature = false;
  let lastError = "INVALID_SIGNATURE";

  if (kind === "hybrid") {
    const privateKeyJwks = ownPrivateKeys(identity);
    if (privateKeyJwks.length === 0) return { ok: false, error: "KEY_UNWRAP_FAILED", kind };

    for (const candidate of candidates) {
      try {
        const result = await CryptoEngine.decryptHybrid(token, {
          privateKeyJwks,
          signingPublicKeySpki: candidate.signingPublicKeySpki
        });
        return { ok: true, plaintext: result.plaintext, trust: candidate.trust, kind };
      } catch (err) {
        const msg = err?.message || "";
        if (msg !== "INVALID_SIGNATURE") {
          sawValidSignature = true;
          lastError = msg === "KEY_UNWRAP_FAILED" ? "KEY_UNWRAP_FAILED" : "DECRYPT_FAILED";
        }
      }
    }
    return { ok: false, error: sawValidSignature ? lastError : "INVALID_SIGNATURE", kind };
  }

  // PARDAG3 (فقط خواندنی برای پیام‌های قدیمی)
  const ownEcdh = ownEcdhPrivateKeys(identity);
  const peerEcdh = peerEcdhPublicKeys({ chat, recovered });
  if (identity?.ecdh?.publicKeySpki) peerEcdh.push(identity.ecdh.publicKeySpki);
  if (ownEcdh.length === 0 || peerEcdh.length === 0) {
    return { ok: false, error: "KEY_UNWRAP_FAILED", kind };
  }

  for (const candidate of candidates) {
    for (const ownPriv of ownEcdh) {
      for (const peerPub of peerEcdh) {
        try {
          const result = await CryptoEngine.decryptEcdh(token, {
            ownEcdhPrivateKeyJwk: ownPriv,
            peerEcdhPublicKeySpki: peerPub,
            signingPublicKeySpki: candidate.signingPublicKeySpki
          });
          return { ok: true, plaintext: result.plaintext, trust: candidate.trust, kind };
        } catch (err) {
          if (err?.message === "INVALID_SIGNATURE") break;
          sawValidSignature = true;
          lastError = "KEY_UNWRAP_FAILED";
        }
      }
    }
  }
  return { ok: false, error: sawValidSignature ? lastError : "INVALID_SIGNATURE", kind };
}

/** متن هشدار مناسب برای یک خطای رمزگشایی. */
export function decryptErrorMessage(error) {
  switch (error) {
    case "UNKNOWN_SENDER":
      return CONSTANTS.MESSAGES.UNKNOWN_SENDER;
    case "INVALID_SIGNATURE":
      return CONSTANTS.MESSAGES.INVALID_SIGNATURE;
    case "KEY_UNWRAP_FAILED":
      return CONSTANTS.MESSAGES.OLD_PRIVATE_KEY_LOST;
    case "NOT_CONFIGURED":
      return CONSTANTS.MESSAGES.UNCONFIGURED_CHAT_WARN;
    default:
      return CONSTANTS.MESSAGES.DECRYPT_FAILED;
  }
}

export function trustBadge(trust) {
  if (trust === TRUST.OWN) return CONSTANTS.MESSAGES.OWN_MESSAGE_BADGE;
  if (trust === TRUST.UNCONFIRMED) return CONSTANTS.MESSAGES.UNCONFIRMED_SENDER_BADGE;
  return CONSTANTS.MESSAGES.DECRYPTED_BADGE;
}

/**
 * رمزنگاری یک پیام متنی برای یک چت (در حالت محافظت‌شده داخل قاب نوشتن اجرا می‌شود).
 */
export async function encryptForChat(plaintext, { identity, chat }) {
  const mode = modeOf(chat);
  if (mode === "password") {
    if (!chat.password) throw new Error("NO_PASSWORD");
    return CryptoEngine.encrypt(plaintext, chat.password);
  }
  if (!chat?.peerPublicKey) throw new Error("NO_PEER_KEY");
  return CryptoEngine.encryptHybrid(plaintext, {
    peerEncryptionPublicKeySpki: chat.peerPublicKey,
    ownEncryptionPublicKeySpki: identity.encryption.publicKeySpki,
    ownSigningPrivateKeyJwk: identity.signing.privateKeyJwk,
    senderFingerprint: identity.fingerprint
  });
}
