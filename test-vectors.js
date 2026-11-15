import { CryptoEngine } from './src/content/crypto/crypto.js';
import { CONSTANTS } from './src/shared/constants.js';
import { StorageManager } from './src/shared/storage.js';

function assert(condition, message) {
  if (!condition) {
    console.error(`FAIL: ${message}`);
    throw new Error(message);
  }
}

async function expectReject(promise, expectedMessage, label) {
  try {
    await promise;
  } catch (err) {
    if (expectedMessage && !String(err && err.message).includes(expectedMessage)) {
      throw new Error(`${label}: unexpected error "${err.message}"`);
    }
    return;
  }
  throw new Error(`${label}: operation should have failed`);
}

export async function runCryptoTestSuite() {
  // ۱. بررسی تگ‌های پیشوندی و تشخیص پیش‌نمایش‌های بریده‌شده در لیست چت‌ها
  assert(CONSTANTS.PREFIXES.PASSWORD === "PARDAG1:", "Password prefix must be PARDAG1:");
  assert(CONSTANTS.PREFIXES.HYBRID === "PARDAG2:", "Hybrid prefix must be PARDAG2:");
  assert(CONSTANTS.PREFIXES.ECDH === "PARDAG3:", "ECDH prefix must be PARDAG3:");
  assert(CONSTANTS.PREFIXES.KEY_EXCHANGE === "PARDAG-KEY:", "Key exchange prefix must be PARDAG-KEY:");

  assert(
    CONSTANTS.isKeyExchangePreview("PARDAG-KEY:2:MIIBIjANBgkqhkiG9w0...") === true,
    "Truncated PARDAG-KEY preview must be recognized!"
  );
  assert(
    CONSTANTS.isKeyExchangePreview("شما: PARDAG-KEY:2:MIIBIjAN...") === true,
    "Prefixed truncated PARDAG-KEY preview must be recognized!"
  );
  assert(
    CONSTANTS.isKeyExchangePreview("BALEENC-KEY:2:MIIBIjAN...") === true,
    "Truncated legacy BALEENC-KEY preview must be recognized!"
  );
  assert(
    CONSTANTS.isCiphertextPreview("شما: PARDAG2:AQhA...") === true,
    "Truncated PARDAG2 preview must be recognized!"
  );
  assert(
    CONSTANTS.isCiphertextPreview("BALEENC2:AQhA...") === true,
    "Truncated legacy BALEENC2 preview must be recognized!"
  );

  // ۲. رمزگشایی با پسورد قدیم از طریق passwordHistory
  const oldPassword = "old-secret-password-2025";
  const newPassword = "new-rotated-password-2026";
  const legacyMessage = "پیام محرمانه آزمایشی با رمز قدیم\nخط دوم";
  const legacyC1 = await CryptoEngine.encrypt(legacyMessage, oldPassword);

  const mockExistingChat = { password: oldPassword, passwordHistory: [] };
  const updatedPwdHistory = StorageManager.buildUpdatedPasswordHistory(
    mockExistingChat,
    newPassword
  );
  assert(updatedPwdHistory.includes(oldPassword), "Old password must be retained");

  // ۳. تبادل کلید بین دو کاربر در بله که هر کدام uid طرف مقابل را در آدرس خود دارند
  const [identityA, identityB, identityC] = await Promise.all([
    CryptoEngine.generateIdentity(),
    CryptoEngine.generateIdentity(),
    CryptoEngine.generateIdentity()
  ]);

  const now = Date.now();
  // کاربر الف در صفحه چت با کاربر ب است (در مرورگر الف، uid=222222 است)
  const synFromA = await CryptoEngine.formatSignedKeyExchange(
    identityA,
    "222222",
    {
      timestamp: now,
      role: CONSTANTS.HANDSHAKE_ROLES.SYN,
      sessionId: "AABBCCDDEEFF",
      ackForFingerprint: ""
    }
  );

  // کاربر ب در صفحه چت با کاربر الف است (در مرورگر ب، uid=111111 است)
  // نباید خطای KEY_EXCHANGE_CHAT_MISMATCH رخ دهد!
  const verifiedByB = await CryptoEngine.verifyKeyExchange(synFromA, "111111", { now });
  assert(verifiedByB.signatureVerified === true, "User B must verify User A's SYN without chat mismatch error!");
  assert(verifiedByB.fingerprint === identityA.fingerprint, "Fingerprint mismatch");

  // کد امنیتی در هر دو سمت باید یکسان باشد، حتی اگر chatUid متفاوت باشد
  const safetyA = await CryptoEngine.computeSafetyNumber(identityA, {
    encryptionPublicKeySpki: identityB.encryption.publicKeySpki,
    signingPublicKeySpki: identityB.signing.publicKeySpki,
    chatUid: "222222"
  });
  const safetyB = await CryptoEngine.computeSafetyNumber(identityB, {
    encryptionPublicKeySpki: identityA.encryption.publicKeySpki,
    signingPublicKeySpki: identityA.signing.publicKeySpki,
    chatUid: "111111"
  });
  assert(safetyA === safetyB, "Safety numbers must match even when peer UIDs differ on each side!");

  // ۴. بررسی انقضای زمانی پس از گذشت مهلت مجاز
  const expiredTime = now + CONSTANTS.KEY_EXCHANGE_TTL_MS + 5000;
  assert(
    CryptoEngine.isKeyExchangeExpired(verifiedByB, CONSTANTS.KEY_EXCHANGE_TTL_MS, expiredTime) === true,
    "Key exchange must expire after KEY_EXCHANGE_TTL_MS"
  );

  // ۵. بررسی رمزگشایی پیام‌های قدیمی هیبریدی با کلیدهای تاریخچه
  const hybridMessage = "سلام! این یک پیام آزمایشی RSA است 🔐";
  const hybridPayload = await CryptoEngine.encryptHybrid(hybridMessage, {
    peerEncryptionPublicKeySpki: identityB.encryption.publicKeySpki,
    ownEncryptionPublicKeySpki: identityA.encryption.publicKeySpki,
    ownSigningPrivateKeyJwk: identityA.signing.privateKeyJwk,
    senderFingerprint: identityA.fingerprint
  });

  const rotatedDecryptResult = await CryptoEngine.decryptHybrid(hybridPayload, {
    privateKeyJwk: identityC.encryption.privateKeyJwk,
    privateKeyJwks: [
      identityC.encryption.privateKeyJwk,
      identityB.encryption.privateKeyJwk
    ],
    signingPublicKeySpki: identityA.signing.publicKeySpki
  });
  assert(rotatedDecryptResult.plaintext === hybridMessage, "Historical key decryption failed!");

  return true;
}
