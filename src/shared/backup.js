import { CONSTANTS } from './constants.js';
import { CryptoEngine } from '../content/crypto/crypto.js';

/**
 * فایل پشتیبان رمزنگاری‌شده (.pardag)
 *
 * نسخه ۲: کلید با PBKDF2-SHA-256 و یک نمک تصادفی ۱۶ بایتی مخصوص همان فایل مشتق می‌شود
 * (نسخه ۱ از نمک ثابت مشترک استفاده می‌کرد و فقط برای خواندن پشتیبانی می‌شود).
 *
 * بازیابی هرگز کلید خصوصی موجود را دور نمی‌ریزد: هویت فعلی (اگر با هویت فایل فرق کند)
 * به تاریخچه منتقل می‌شود و فهرست چت‌ها با فهرست موجود ادغام می‌شود.
 */

export const BACKUP_FORMAT_V1 = "pardag-backup-v1";
export const BACKUP_FORMAT_V2 = "pardag-backup-v2";
const AAD = new TextEncoder().encode(BACKUP_FORMAT_V2);

export async function createBackupFile(payload, password) {
  if (!password || password.length < 8) throw new Error("WEAK_PASSWORD");
  const salt = CryptoEngine.randomBytes(16);
  const iv = CryptoEngine.randomBytes(CONSTANTS.IV_LENGTH);
  const iterations = CONSTANTS.PBKDF2_ITERATIONS;
  const key = await CryptoEngine.deriveKeyWithSalt(password, salt, iterations);

  const raw = JSON.stringify({
    format: BACKUP_FORMAT_V2,
    exportedAt: Date.now(),
    identity: payload.identity,
    encryptedChats: payload.encryptedChats || {},
    recoveredPeerKeys: payload.recoveredPeerKeys || {}
  });

  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: AAD, tagLength: 128 },
    key,
    CryptoEngine.encoder.encode(raw)
  );

  return JSON.stringify(
    {
      app: "Pardag E2EE",
      version: 2,
      format: BACKUP_FORMAT_V2,
      fingerprint: payload.identity?.fingerprint || "",
      createdAt: new Date().toISOString(),
      kdf: {
        name: "PBKDF2",
        hash: "SHA-256",
        iterations,
        salt: CryptoEngine.bufferToBase64(salt)
      },
      cipher: { name: "AES-GCM", iv: CryptoEngine.bufferToBase64(iv) },
      ciphertext: CryptoEngine.bufferToBase64(ciphertext)
    },
    null,
    2
  );
}

/**
 * خواندن فایل پشتیبان (نسخه ۱ یا ۲). در صورت رمز اشتباه یا فایل خراب خطا می‌دهد.
 */
export async function readBackupFile(text, password) {
  const trimmed = String(text || "").trim();
  let wrapper = null;
  if (trimmed.startsWith("{")) {
    wrapper = JSON.parse(trimmed);
  }

  let decryptedJson;
  if (wrapper && (wrapper.version === 2 || wrapper.format === BACKUP_FORMAT_V2)) {
    const iterations = Number(wrapper.kdf?.iterations);
    if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 10000000) {
      throw new Error("BAD_KDF");
    }
    const salt = CryptoEngine.base64ToBuffer(wrapper.kdf.salt);
    const iv = CryptoEngine.base64ToBuffer(wrapper.cipher?.iv);
    const key = await CryptoEngine.deriveKeyWithSalt(password, salt, iterations);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: AAD, tagLength: 128 },
      key,
      CryptoEngine.base64ToBuffer(wrapper.ciphertext)
    );
    decryptedJson = CryptoEngine.decoder.decode(plain);
  } else {
    const legacyPayload = wrapper ? wrapper.payload : trimmed;
    if (!legacyPayload) throw new Error("BAD_FORMAT");
    decryptedJson = await CryptoEngine.decrypt(legacyPayload, password);
  }

  const parsed = JSON.parse(decryptedJson);
  if (!parsed || (parsed.format !== BACKUP_FORMAT_V1 && parsed.format !== BACKUP_FORMAT_V2)) {
    throw new Error("BAD_FORMAT");
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// ادغام
// ---------------------------------------------------------------------------

function archiveIdentity(identity) {
  return {
    fingerprint: identity.fingerprint,
    encryption: identity.encryption,
    ecdh: identity.ecdh || null,
    signing: identity.signing,
    retiredAt: Date.now()
  };
}

function mergeHistory(lists, excludeFingerprint) {
  const out = [];
  const seen = new Set(excludeFingerprint ? [excludeFingerprint] : []);
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || !item.fingerprint || seen.has(item.fingerprint)) continue;
      if (!item.encryption?.privateKeyJwk && !item.signing?.publicKeySpki) continue;
      seen.add(item.fingerprint);
      out.push(item);
    }
  }
  return out;
}

export function mergeIdentities(current, incoming) {
  if (!incoming) return { identity: current, identityChanged: false };
  if (!current) return { identity: incoming, identityChanged: false };

  if (current.fingerprint === incoming.fingerprint) {
    return {
      identity: {
        ...current,
        ecdh: current.ecdh || incoming.ecdh || null,
        history: mergeHistory([current.history, incoming.history], current.fingerprint)
      },
      identityChanged: false
    };
  }

  return {
    identity: {
      ...incoming,
      history: mergeHistory(
        [incoming.history, current.history, [archiveIdentity(current)]],
        incoming.fingerprint
      )
    },
    identityChanged: true,
    previousFingerprint: current.fingerprint
  };
}

function peerHistoryEntry(chat) {
  if (!chat?.peerFingerprint || !chat?.peerSigningPublicKey) return null;
  return {
    fingerprint: chat.peerFingerprint,
    signingPublicKeySpki: chat.peerSigningPublicKey,
    encryptionPublicKeySpki: chat.peerPublicKey || null,
    ecdhPublicKeySpki: chat.peerEcdhPublicKey || null,
    retiredAt: Date.now()
  };
}

function unionByFingerprint(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item?.fingerprint || seen.has(item.fingerprint)) continue;
      seen.add(item.fingerprint);
      out.push(item);
    }
  }
  return out;
}

function unionPasswords(...values) {
  const out = [];
  for (const v of values.flat()) {
    if (typeof v === "string" && v.length > 0 && !out.includes(v)) out.push(v);
  }
  return out;
}

function modeOf(chat) {
  return chat?.mode || (chat?.password ? "password" : "rsa");
}

function resetForReexchange(chat) {
  const archived = peerHistoryEntry(chat);
  return {
    ...chat,
    handshakeState: CONSTANTS.HANDSHAKE_STATES.EXPIRED,
    sessionId: null,
    ownSessionId: null,
    ownSessionStartedAt: null,
    peerPublicKey: null,
    peerSigningPublicKey: null,
    peerEcdhPublicKey: null,
    peerFingerprint: null,
    pendingCandidate: null,
    verified: false,
    keyChanged: false,
    peerKeyHistory: unionByFingerprint(chat.peerKeyHistory, archived ? [archived] : []),
    updatedAt: Date.now()
  };
}

function mergeChat(current, incoming, identityChanged) {
  const rsa = modeOf(incoming) === "rsa" && modeOf(current) === "rsa";
  let preferred;
  let other;
  if (identityChanged && rsa) {
    preferred = incoming;
    other = current;
  } else if ((Number(current.updatedAt) || 0) >= (Number(incoming.updatedAt) || 0)) {
    preferred = current;
    other = incoming;
  } else {
    preferred = incoming;
    other = current;
  }

  const otherPeer = peerHistoryEntry(other);
  const preferredFp = preferred.peerFingerprint || null;
  const peerKeyHistory = unionByFingerprint(
    preferred.peerKeyHistory,
    other.peerKeyHistory,
    otherPeer && otherPeer.fingerprint !== preferredFp ? [otherPeer] : []
  ).filter((h) => h.fingerprint !== preferredFp);

  const passwordHistory = unionPasswords(
    preferred.passwordHistory || [],
    other.passwordHistory || [],
    other.password && other.password !== preferred.password ? [other.password] : []
  ).filter((p) => p !== preferred.password);

  return { ...preferred, peerKeyHistory, passwordHistory };
}

/**
 * ادغام داده‌های فایل پشتیبان با داده‌های فعلی مرورگر.
 */
export function mergeBackup(current, backup) {
  const { identity, identityChanged, previousFingerprint } = mergeIdentities(
    current.identity,
    backup.identity
  );

  const currentChats = current.encryptedChats || {};
  const backupChats = backup.encryptedChats || {};
  const chats = {};
  const summary = {
    identityChanged,
    previousFingerprint: previousFingerprint || null,
    fingerprint: identity?.fingerprint || null,
    chatsAdded: 0,
    chatsMerged: 0,
    chatsReset: 0,
    chatsKept: 0
  };

  for (const key of new Set([...Object.keys(currentChats), ...Object.keys(backupChats)])) {
    const cur = currentChats[key];
    const inc = backupChats[key];
    if (cur && inc) {
      chats[key] = mergeChat(cur, inc, identityChanged);
      summary.chatsMerged += 1;
    } else if (inc) {
      chats[key] = inc;
      summary.chatsAdded += 1;
    } else if (cur) {
      const needsReset =
        identityChanged &&
        modeOf(cur) === "rsa" &&
        (cur.peerPublicKey || cur.ownSessionId || cur.handshakeState === CONSTANTS.HANDSHAKE_STATES.AWAITING_ACK);
      if (needsReset) {
        chats[key] = resetForReexchange(cur);
        summary.chatsReset += 1;
      } else {
        chats[key] = cur;
        summary.chatsKept += 1;
      }
    }
  }

  const recovered = {};
  const curRec = current.recoveredPeerKeys || {};
  const incRec = backup.recoveredPeerKeys || {};
  for (const key of new Set([...Object.keys(curRec), ...Object.keys(incRec)])) {
    recovered[key] = unionByFingerprint(curRec[key], incRec[key]).slice(-25);
  }

  return { identity, encryptedChats: chats, recoveredPeerKeys: recovered, summary };
}
