import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CryptoEngine } from '../../src/content/crypto/crypto.js';
import { evaluateKeyExchange, KX_ACTIONS, sendPermission, getOwnOutstandingSession } from '../../src/shared/handshake.js';
import { identityFor, chatWithPeer } from './helpers.js';

const TTL = 24 * 3600e3;

async function bundle(identity, opts) {
  const text = await CryptoEngine.formatSignedKeyExchange(identity, '1', {
    timestamp: Date.now(), ...opts
  });
  return CryptoEngine.verifyKeyExchange(text);
}

function evaluate(b, identity, chat = null, extra = {}) {
  return evaluateKeyExchange({ bundle: b, identity, chat, now: Date.now(), ttlMs: TTL, ...extra });
}

test('own messages are only ever notices', async () => {
  const alice = await identityFor('alice');
  const b = await bundle(alice, { role: 'SYN', sessionId: 'S1' });
  assert.equal(evaluate(b, alice).action, KX_ACTIONS.OWN);
});

test('an ACK without a matching open request is ignored (bug #1)', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const mallory = await identityFor('mallory');
  const chat = chatWithPeer(bob);

  // empty session and empty target, like the old code accepted
  const stray = await bundle(mallory, { role: 'ACK', sessionId: '', ackForFingerprint: '' });
  assert.equal(evaluate(stray, alice, chat).action, KX_ACTIONS.ACK_IGNORED);

  // addressed to us but we have no open request
  const unsolicited = await bundle(mallory, { role: 'ACK', sessionId: 'X', ackForFingerprint: alice.fingerprint });
  assert.equal(evaluate(unsolicited, alice, chat).action, KX_ACTIONS.ACK_IGNORED);
  assert.equal(evaluate(unsolicited, alice, null).action, KX_ACTIONS.ACK_IGNORED);
});

test('an ACK for our open request is accepted', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const chat = { mode: 'rsa', handshakeState: 'awaiting_ack', ownSessionId: 'S1', ownSessionStartedAt: Date.now() - 1000 };
  const ack = await bundle(bob, { role: 'ACK', sessionId: 'S1', ackForFingerprint: alice.fingerprint });
  const d = evaluate(ack, alice, chat);
  assert.equal(d.action, KX_ACTIONS.ACK_ACCEPT);
  assert.equal(d.keyDiffersFromPrevious, false);

  // wrong session
  const other = await bundle(bob, { role: 'ACK', sessionId: 'S2', ackForFingerprint: alice.fingerprint });
  assert.equal(evaluate(other, alice, chat).action, KX_ACTIONS.ACK_IGNORED);
  // addressed to someone else (e.g. our other device)
  const notUs = await bundle(bob, { role: 'ACK', sessionId: 'S1', ackForFingerprint: 'ABCDEF01' });
  assert.equal(evaluate(notUs, alice, chat).action, KX_ACTIONS.ACK_IGNORED);
});

test('old-format awaiting state (session kept in sessionId) still accepts its ACK', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const chat = { mode: 'rsa', handshakeState: 'awaiting_ack', sessionId: 'OLD1', lastAnnouncedAt: Date.now() - 1000 };
  assert.equal(getOwnOutstandingSession(chat, Date.now(), TTL).sessionId, 'OLD1');
  const ack = await bundle(bob, { role: 'ACK', sessionId: 'OLD1', ackForFingerprint: alice.fingerprint });
  assert.equal(evaluate(ack, alice, chat).action, KX_ACTIONS.ACK_ACCEPT);
});

test('an expired open request no longer accepts ACKs', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const chat = { mode: 'rsa', ownSessionId: 'S1', ownSessionStartedAt: Date.now() - TTL - 1000 };
  const ack = await bundle(bob, { role: 'ACK', sessionId: 'S1', ackForFingerprint: alice.fingerprint });
  assert.equal(evaluate(ack, alice, chat).action, KX_ACTIONS.ACK_IGNORED);
});

test('re-request with the same key is not a key change (bug #7)', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const chat = chatWithPeer(bob, { sessionId: 'S1' });
  const again = await bundle(bob, { role: 'SYN', sessionId: 'S2' });
  assert.equal(evaluate(again, alice, chat).action, KX_ACTIONS.SYN_SAME_KEY);
  const same = await bundle(bob, { role: 'SYN', sessionId: 'S1' });
  assert.equal(evaluate(same, alice, chat).action, KX_ACTIONS.HISTORICAL);
});

test('a different key from the contact is a key change', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const mallory = await identityFor('mallory');
  const chat = chatWithPeer(bob);
  const b = await bundle(mallory, { role: 'SYN', sessionId: 'S9' });
  assert.equal(evaluate(b, alice, chat).action, KX_ACTIONS.SYN_KEY_CHANGED);
  assert.equal(evaluate(b, alice, null).action, KX_ACTIONS.SYN_NEW);
});

test('future-dated requests are refused (bug #6)', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const b = await bundle(bob, { role: 'SYN', sessionId: 'S1', timestamp: Date.now() + 3 * 24 * 3600e3 });
  assert.equal(evaluate(b, alice, null).action, KX_ACTIONS.FUTURE);
});

test('expired and terminated requests have no effect', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const old = await bundle(bob, { role: 'SYN', sessionId: 'S1', timestamp: Date.now() - TTL - 5000 });
  assert.equal(evaluate(old, alice, null).action, KX_ACTIONS.EXPIRED);
  const fresh = await bundle(bob, { role: 'SYN', sessionId: 'S2' });
  const d = evaluate(fresh, alice, null, { terminated: (fp, sid) => (sid === 'S2' ? { reason: 'rejected_by_target' } : null) });
  assert.equal(d.action, KX_ACTIONS.TERMINATED);
});

test('REJECT only closes the request it belongs to', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const chat = { mode: 'rsa', ownSessionId: 'MINE', ownSessionStartedAt: Date.now() - 1000 };
  const rejectMine = await bundle(bob, { role: 'REJECT', sessionId: 'MINE', ackForFingerprint: alice.fingerprint });
  assert.equal(evaluate(rejectMine, alice, chat).action, KX_ACTIONS.REJECT_OUR_REQUEST);

  const pending = {
    peerPublicKey: bob.encryption.publicKeySpki,
    peerSigningPublicKey: bob.signing.publicKeySpki,
    sessionId: 'THEIRS'
  };
  const cancelTheirs = await bundle(bob, { role: 'REJECT', sessionId: 'THEIRS' });
  assert.equal(evaluate(cancelTheirs, alice, null, { pendingPeer: pending }).action, KX_ACTIONS.REJECT_THEIR_REQUEST);

  const unrelated = await bundle(bob, { role: 'REJECT', sessionId: 'OTHER' });
  assert.equal(evaluate(unrelated, alice, chat, { pendingPeer: pending }).action, KX_ACTIONS.REJECT_IGNORED);
});

test('sending is allowed only in a clearly usable state', async () => {
  const bob = await identityFor('bob');
  assert.equal(sendPermission(null).ok, false);
  assert.equal(sendPermission(chatWithPeer(bob)).ok, true);
  assert.equal(sendPermission(chatWithPeer(bob), 'group').reason, 'wrong_chat_type');
  assert.equal(sendPermission({ ...chatWithPeer(bob), keyChanged: true }).reason, 'key_changed');
  assert.equal(sendPermission({ mode: 'rsa', handshakeState: 'awaiting_ack' }).reason, 'no_peer');
  assert.equal(sendPermission({ mode: 'password', password: '12345678' }, 'group').ok, true);
  assert.equal(sendPermission({ ...chatWithPeer(bob), enabled: false }).reason, 'disabled');
});
