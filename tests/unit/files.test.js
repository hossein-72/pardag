import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptFile, decryptPardagFile, isPardagFileName, extractFromZip, createZip } from '../../src/shared/files.js';
import { identityFor, chatWithPeer } from './helpers.js';

const enc = new TextEncoder();

test('RSA file: recipient and sender can decrypt, original name is restored', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const data = enc.encode('hello file '.repeat(1000));
  const { zip, zipName } = await encryptFile({ bytes: data, name: 'گزارش.txt', type: 'text/plain' }, {
    identity: alice, chat: chatWithPeer(bob)
  });
  assert.ok(isPardagFileName(zipName), zipName);
  assert.ok(zip.length < data.length, 'compressible text should shrink');

  const bobChats = { bale_alice: chatWithPeer(alice, { displayName: 'Alice' }) };
  const out = await decryptPardagFile(zip, { identity: bob, chats: bobChats });
  assert.equal(out.name, 'گزارش.txt');
  assert.equal(out.type, 'text/plain');
  assert.deepEqual(Buffer.from(out.bytes), Buffer.from(data));
  assert.equal(out.sender.displayName, 'Alice');
  assert.equal(out.sender.trust, 'peer');

  const mine = await decryptPardagFile(zip, { identity: alice, chats: {} });
  assert.equal(mine.sender.trust, 'own');
});

test('RSA file from an unknown key is refused', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const mallory = await identityFor('mallory');
  const { zip } = await encryptFile({ bytes: enc.encode('x'), name: 'a.bin' }, { identity: mallory, chat: chatWithPeer(bob) });
  await assert.rejects(decryptPardagFile(zip, { identity: bob, chats: { bale_alice: chatWithPeer(alice) } }), /UNKNOWN_SENDER/);
});

test('password (group) file round trip and wrong password', async () => {
  const data = new Uint8Array(5000).map((_, i) => (i * 7) & 0xff);
  const chat = { mode: 'password', password: 'group-secret-1', displayName: 'Team' };
  const { zip } = await encryptFile({ bytes: data, name: 'photo.jpg', type: 'image/jpeg' }, { identity: null, chat });
  const out = await decryptPardagFile(zip, { identity: null, chats: { bale_g: chat } });
  assert.deepEqual(Buffer.from(out.bytes), Buffer.from(data));
  assert.equal(out.sender.displayName, 'Team');
  await assert.rejects(
    decryptPardagFile(zip, { identity: null, chats: { bale_g: { mode: 'password', password: 'other-pass-9' } } }),
    /NO_MATCHING_PASSWORD/
  );
});

test('tampering with the encrypted file is detected', async () => {
  const alice = await identityFor('alice');
  const bob = await identityFor('bob');
  const { container } = await encryptFile({ bytes: enc.encode('secret'), name: 's.txt' }, { identity: alice, chat: chatWithPeer(bob) });
  const bad = container.slice();
  bad[bad.length - 1] ^= 1;
  await assert.rejects(decryptPardagFile(bad, { identity: bob, chats: { bale_alice: chatWithPeer(alice) } }));
});

test('zip helper round trip and file name pattern', async () => {
  const zip = createZip([{ name: 'a.txt', data: enc.encode('A') }, { name: 'b.pdgf', data: enc.encode('BB') }]);
  const b = await extractFromZip(zip, (n) => n.endsWith('.pdgf'));
  assert.equal(new TextDecoder().decode(b), 'BB');
  assert.ok(isPardagFileName('pardag-0123456789ab.zip'));
  assert.ok(isPardagFileName('/home/u/Downloads/pardag-0123456789ab (1).zip'));
  assert.ok(!isPardagFileName('pardag-backup-ABC.pardag'));
  assert.ok(!isPardagFileName('holiday.zip'));
});
