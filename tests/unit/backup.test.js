import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CryptoEngine } from '../../src/content/crypto/crypto.js';
import { createBackupFile, readBackupFile, mergeBackup } from '../../src/shared/backup.js';
import { identityFor, chatWithPeer } from './helpers.js';

test('v2 backup round trip uses a random salt per file', async () => {
  const alice = await identityFor('alice');
  const payload = { identity: alice, encryptedChats: { bale_1: { uid: '1' } }, recoveredPeerKeys: {} };
  const a = JSON.parse(await createBackupFile(payload, 'backup-pass-1'));
  const b = JSON.parse(await createBackupFile(payload, 'backup-pass-1'));
  assert.equal(a.version, 2);
  assert.notEqual(a.kdf.salt, b.kdf.salt);
  const restored = await readBackupFile(JSON.stringify(a), 'backup-pass-1');
  assert.equal(restored.identity.fingerprint, alice.fingerprint);
  await assert.rejects(readBackupFile(JSON.stringify(a), 'wrong-pass-xx'));
});

test('v1 backups (fixed salt) can still be read', async () => {
  const alice = await identityFor('alice');
  const raw = JSON.stringify({ format: 'pardag-backup-v1', identity: alice, encryptedChats: {}, recoveredPeerKeys: {} });
  const file = JSON.stringify({ app: 'Pardag E2EE', version: 1, payload: await CryptoEngine.encrypt(raw, 'old-pass-123') });
  const restored = await readBackupFile(file, 'old-pass-123');
  assert.equal(restored.identity.fingerprint, alice.fingerprint);
});

test('restoring an older backup keeps the current private key (bug #3)', async () => {
  const oldId = await identityFor('alice');
  const currentId = { ...(await identityFor('alice-reinstalled')), history: [] };
  const bob = await identityFor('bob');
  const carol = await identityFor('carol');

  const current = {
    identity: currentId,
    encryptedChats: {
      bale_carol: chatWithPeer(carol, { uid: 'carol', updatedAt: 200 }),
      bale_group: { mode: 'password', password: 'group-pass-new', passwordHistory: [], updatedAt: 300 }
    },
    recoveredPeerKeys: {}
  };
  const backup = {
    identity: { ...oldId, history: [] },
    encryptedChats: {
      bale_bob: chatWithPeer(bob, { uid: 'bob', updatedAt: 100 }),
      bale_group: { mode: 'password', password: 'group-pass-old', passwordHistory: [], updatedAt: 100 }
    },
    recoveredPeerKeys: {}
  };

  const merged = mergeBackup(current, backup);
  assert.equal(merged.identity.fingerprint, oldId.fingerprint);
  const archived = merged.identity.history.find((h) => h.fingerprint === currentId.fingerprint);
  assert.ok(archived, 'current identity must be archived, not dropped');
  assert.deepEqual(archived.encryption.privateKeyJwk, currentId.encryption.privateKeyJwk);

  // chats from both sides survive
  assert.ok(merged.encryptedChats.bale_bob.peerPublicKey);
  assert.ok(merged.encryptedChats.bale_carol, 'chats added after the backup are kept');
  // carol's session was made with the other identity, so it needs a new key exchange,
  // but her key is kept in history so old messages still verify
  assert.equal(merged.encryptedChats.bale_carol.peerPublicKey, null);
  assert.equal(merged.encryptedChats.bale_carol.peerKeyHistory[0].fingerprint, carol.fingerprint);
  // newer group password wins, older one is kept for old messages
  assert.equal(merged.encryptedChats.bale_group.password, 'group-pass-new');
  assert.deepEqual(merged.encryptedChats.bale_group.passwordHistory, ['group-pass-old']);
  assert.equal(merged.summary.identityChanged, true);
  assert.equal(merged.summary.chatsReset, 1);
});

test('restoring a backup of the same identity merges history without resets', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const merged = mergeBackup(
    { identity: alice, encryptedChats: { bale_bob: chatWithPeer(bob, { updatedAt: 5 }) }, recoveredPeerKeys: {} },
    { identity: alice, encryptedChats: {}, recoveredPeerKeys: { bale_bob: [{ fingerprint: 'AA', signingPublicKeySpki: 'x' }] } }
  );
  assert.equal(merged.summary.identityChanged, false);
  assert.ok(merged.encryptedChats.bale_bob.peerPublicKey);
  assert.equal(merged.recoveredPeerKeys.bale_bob.length, 1);
});
