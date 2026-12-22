import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CryptoEngine } from '../../src/content/crypto/crypto.js';
import { decryptMessage, encryptForChat, TRUST } from '../../src/shared/keys.js';
import { identityFor, chatWithPeer } from './helpers.js';

async function hybridFrom(sender, recipient, text) {
  return CryptoEngine.encryptHybrid(text, {
    peerEncryptionPublicKeySpki: recipient.encryption.publicKeySpki,
    ownEncryptionPublicKeySpki: sender.encryption.publicKeySpki,
    ownSigningPrivateKeyJwk: sender.signing.privateKeyJwk,
    senderFingerprint: sender.fingerprint
  });
}

test('message from the chat contact decrypts as trusted', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const ct = await hybridFrom(bob, alice, 'hi alice');
  const r = await decryptMessage(ct, { identity: alice, chat: chatWithPeer(bob) });
  assert.equal(r.ok, true);
  assert.equal(r.plaintext, 'hi alice');
  assert.equal(r.trust, TRUST.PEER);
});

test('own sent messages decrypt and are marked as own', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const chat = chatWithPeer(bob);
  const ct = await encryptForChat('from me', { identity: alice, chat });
  const r = await decryptMessage(ct, { identity: alice, chat });
  assert.equal(r.plaintext, 'from me');
  assert.equal(r.trust, TRUST.OWN);
});

test('a key from another chat is not accepted in this chat (bug #2)', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const mallory = await identityFor('mallory');
  const ct = await hybridFrom(mallory, alice, 'forged');
  // Mallory is a known contact elsewhere, but this is Bob's chat
  const r = await decryptMessage(ct, { identity: alice, chat: chatWithPeer(bob) });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'UNKNOWN_SENDER');
});

test('keys only seen in chat history are flagged as unconfirmed', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const mallory = await identityFor('mallory');
  const ct = await hybridFrom(mallory, alice, 'seen but not approved');
  const recovered = [{ fingerprint: mallory.fingerprint, signingPublicKeySpki: mallory.signing.publicKeySpki }];
  const r = await decryptMessage(ct, { identity: alice, chat: chatWithPeer(bob), recovered });
  assert.equal(r.ok, true);
  assert.equal(r.trust, TRUST.UNCONFIRMED);
});

test('approved previous keys of the same contact still verify', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const bobNew = await identityFor('bob-new');
  const ct = await hybridFrom(bob, alice, 'old message');
  const chat = chatWithPeer(bobNew, {
    peerKeyHistory: [{ fingerprint: bob.fingerprint, signingPublicKeySpki: bob.signing.publicKeySpki }]
  });
  const r = await decryptMessage(ct, { identity: alice, chat });
  assert.equal(r.ok, true);
  assert.equal(r.trust, TRUST.PEER);
});

test('password messages use only this chat\'s passwords', async () => {
  const ct = await CryptoEngine.encrypt('group secret', 'group-pass-A');
  const chatB = { mode: 'password', password: 'group-pass-B', passwordHistory: [] };
  const r1 = await decryptMessage(ct, { identity: null, chat: chatB });
  assert.equal(r1.ok, false);
  const chatA = { mode: 'password', password: 'new-pass-A2', passwordHistory: ['group-pass-A'] };
  const r2 = await decryptMessage(ct, { identity: null, chat: chatA });
  assert.equal(r2.plaintext, 'group secret');
});
