import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CryptoEngine } from '../../src/content/crypto/crypto.js';
import { CONSTANTS } from '../../src/shared/constants.js';
import { identityFor } from './helpers.js';

test('password mode round trip and wrong password fails', async () => {
  const ct = await CryptoEngine.encrypt('سلام دنیا', 'correct horse battery');
  assert.ok(ct.startsWith('PARDAG1:'));
  assert.equal(await CryptoEngine.decrypt(ct, 'correct horse battery'), 'سلام دنیا');
  await assert.rejects(CryptoEngine.decrypt(ct, 'wrong password 123'));
});

test('hybrid message round trip for peer and for sender', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const ct = await CryptoEngine.encryptHybrid('hello bob', {
    peerEncryptionPublicKeySpki: bob.encryption.publicKeySpki,
    ownEncryptionPublicKeySpki: alice.encryption.publicKeySpki,
    ownSigningPrivateKeyJwk: alice.signing.privateKeyJwk,
    senderFingerprint: alice.fingerprint
  });
  for (const reader of [bob, alice]) {
    const r = await CryptoEngine.decryptHybrid(ct, {
      privateKeyJwks: [reader.encryption.privateKeyJwk],
      signingPublicKeySpki: alice.signing.publicKeySpki
    });
    assert.equal(r.plaintext, 'hello bob');
  }
  await assert.rejects(
    CryptoEngine.decryptHybrid(ct, {
      privateKeyJwks: [bob.encryption.privateKeyJwk],
      signingPublicKeySpki: bob.signing.publicKeySpki
    }),
    /INVALID_SIGNATURE/
  );
});

test('signed key exchange round trip keeps role, session and target', async () => {
  const alice = await identityFor('alice');
  const now = Date.now();
  const text = await CryptoEngine.formatSignedKeyExchange(alice, '123', {
    timestamp: now, role: 'ACK', sessionId: 'ABC123', ackForFingerprint: 'deadbeef'
  });
  const v = await CryptoEngine.verifyKeyExchange(text);
  assert.equal(v.role, 'ACK');
  assert.equal(v.sessionId, 'ABC123');
  assert.equal(v.ackForFingerprint, 'DEADBEEF');
  assert.equal(v.fingerprint, alice.fingerprint);
  assert.equal(v.signatureVerified, true);
});

test('tampered key exchange is rejected', async () => {
  const alice = await identityFor('alice');
  const text = await CryptoEngine.formatSignedKeyExchange(alice, '123', {
    timestamp: Date.now(), role: 'SYN', sessionId: 'ABC123'
  });
  const tampered = text.replace(':SYN:ABC123:', ':SYN:ABC124:');
  await assert.rejects(CryptoEngine.verifyKeyExchange(tampered), /INVALID_SIGNATURE/);
});

test('future timestamps beyond the allowed clock skew count as expired', () => {
  const now = Date.now();
  const ttl = CONSTANTS.KEY_EXCHANGE_TTL_MS;
  assert.equal(CryptoEngine.isKeyExchangeExpired({ timestamp: now + 30 * 24 * 3600e3 }, ttl, now), true);
  assert.equal(CryptoEngine.isKeyExchangeFromFuture({ timestamp: now + 30 * 24 * 3600e3 }, now), true);
  // small skew is tolerated
  assert.equal(CryptoEngine.isKeyExchangeExpired({ timestamp: now + 5 * 60e3 }, ttl, now), false);
  assert.equal(CryptoEngine.isKeyExchangeExpired({ timestamp: now - ttl - 1 }, ttl, now), true);
  assert.equal(CryptoEngine.isKeyExchangeExpired({ timestamp: null }, ttl, now), true);
});

test('PARDAG3 sending code was removed (read-only legacy format)', () => {
  assert.equal(typeof CryptoEngine.encryptEcdh, 'undefined');
  assert.equal(typeof CryptoEngine.decryptEcdh, 'function');
});
