import { CryptoEngine } from '../../src/content/crypto/crypto.js';

const cache = new Map();

/** هویت‌های آزمایشی (تولید کلید RSA کند است؛ هر نام فقط یک بار ساخته می‌شود). */
export async function identityFor(name) {
  if (!cache.has(name)) cache.set(name, CryptoEngine.generateIdentity());
  return cache.get(name);
}

export function chatWithPeer(peer, extra = {}) {
  return {
    messenger: "bale",
    uid: extra.uid || "100",
    displayName: extra.displayName || "peer",
    mode: "rsa",
    enabled: true,
    handshakeState: "active",
    sessionId: extra.sessionId || "S-ACTIVE",
    peerPublicKey: peer.encryption.publicKeySpki,
    peerSigningPublicKey: peer.signing.publicKeySpki,
    peerEcdhPublicKey: peer.ecdh?.publicKeySpki || null,
    peerFingerprint: peer.fingerprint,
    peerKeyTimestamp: extra.peerKeyTimestamp || Date.now() - 60_000,
    peerKeyHistory: [],
    ...extra
  };
}
