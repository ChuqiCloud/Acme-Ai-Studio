import test from 'node:test';
import assert from 'node:assert/strict';
import { isTunnelPathAllowed, TUNNEL_ALLOWED_PREFIXES } from '../dist/p2p/host.js';
import { isLoopbackAddress, safeKeyEqual } from '../dist/embedded-main.js';
import { encodeTunnelPayloads, decodeTunnelMessage, TunnelRequestAssembler, TunnelResponseAssembler, TUNNEL_BODY_SLICE_BYTES } from '../dist/p2p/shared/protocol.js';
import { encryptPacket, decryptPacket, linkPreKey, generateTunnelKeyPair, deriveAuthenticatedSessionKey } from '../dist/p2p/shared/crypto.js';

test('P2P tunnel route allowlist exposes phone/project routes and blocks admin & local session endpoints', () => {
  assert.equal(isTunnelPathAllowed('GET', '/v1/projects'), true);
  assert.equal(isTunnelPathAllowed('POST', '/v1/projects/abc/image-generations?x=1'), true);
  assert.equal(isTunnelPathAllowed('POST', '/v1/auth/pairing/claim'), true, 'anonymous pairing claim allowed over tunnel');
  assert.equal(isTunnelPathAllowed('GET', '/v1/projects/abc/jobs'), true);
  assert.equal(isTunnelPathAllowed('GET', '/v1/jobs/123'), true);
  assert.equal(isTunnelPathAllowed('GET', '/v1/admin/users'), false, '/v1/admin is never exposed over P2P tunnel');
  assert.equal(isTunnelPathAllowed('POST', '/v1/admin/channels'), false);
  assert.equal(isTunnelPathAllowed('POST', '/__acme_local/session'), false, 'local session endpoint NEVER exposed over tunnel');
  assert.equal(isTunnelPathAllowed('GET', '/__acme_local/status'), false);
  assert.ok(TUNNEL_ALLOWED_PREFIXES.every((p) => p.startsWith('/')));
});

test('P2P tunnel allowlist blocks dot-segment and encoded traversal toward /v1/admin and /__acme_local', () => {
  assert.equal(isTunnelPathAllowed('GET', '/v1/projects/../admin/users'), false);
  assert.equal(isTunnelPathAllowed('GET', '/v1/projects/%2e%2e/admin/users'), false);
  assert.equal(isTunnelPathAllowed('GET', '/v1/projects/../__acme_local/session'), false);
  assert.equal(isTunnelPathAllowed('GET', '/v1/\u002e\u002e/admin/users'), false);
  assert.equal(isTunnelPathAllowed('GET', 'http://evil.example.com/v1/projects'), false);
});

test('tunnel protocol slices and reassembles large bidirectional payloads identically', () => {
  const big = new Uint8Array(TUNNEL_BODY_SLICE_BYTES * 5 + 777);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
  const b64 = Buffer.from(big).toString('base64');

  const reqFrames = encodeTunnelPayloads({ t: 'req', id: 'req-1', method: 'PUT', path: '/v1/projects/p/uploads/u/parts/1', headers: { 'content-type': 'application/json', authorization: 'Bearer t' }, bodyB64: b64 });
  assert.ok(reqFrames.length > 1, 'large upload produces multiple frames');
  const reqAsm = new TunnelRequestAssembler();
  let gotReq = null;
  for (const f of reqFrames) {
    const r = reqAsm.feed(decodeTunnelMessage(f));
    if (r) gotReq = r;
  }
  assert.ok(gotReq);
  assert.equal(gotReq.method, 'PUT');
  assert.equal(gotReq.headers.authorization, 'Bearer t');
  assert.ok(Buffer.compare(Buffer.from(gotReq.bodyBytes), Buffer.from(big)) === 0, 'uploaded bytes reassembled byte-identically');
  // Duplicate re-delivery of already completed request id is ignored (exactly-once guard)
  assert.equal(reqAsm.feed(decodeTunnelMessage(reqFrames[0])), null);

  const resFrames = encodeTunnelPayloads({ t: 'res', id: 'req-1', status: 200, headers: { 'content-type': 'video/mp4' }, bodyB64: b64 });
  const resAsm = new TunnelResponseAssembler();
  let gotRes = null;
  for (const f of resFrames) {
    const r = resAsm.feed(decodeTunnelMessage(f));
    if (r) gotRes = r;
  }
  assert.ok(gotRes);
  assert.equal(gotRes.status, 200);
  assert.equal(gotRes.headers['content-type'], 'video/mp4');
  assert.ok(Buffer.compare(Buffer.from(gotRes.bodyBytes), Buffer.from(big)) === 0, 'downloaded bytes reassembled byte-identically');
});

test('relay encryption binds AAD domain so packets cannot be replayed across directions or peers', () => {
  const linkSecret = 'unit-test-link-secret-0123456789';
  const a = generateTunnelKeyPair();
  const b = generateTunnelKeyPair();
  const ka = deriveAuthenticatedSessionKey(a.secretKey, b.publicKeyBase64, linkSecret);
  const kb = deriveAuthenticatedSessionKey(b.secretKey, a.publicKeyBase64, linkSecret);
  assert.equal(Buffer.compare(Buffer.from(ka), Buffer.from(kb)), 0, 'ECDH shared session keys match');

  const nonceMsg = new TextEncoder().encode('hello tunnel');
  const pkt = encryptPacket(nonceMsg, ka, 'relay:peer1->host');
  assert.throws(() => decryptPacket(pkt, ka, 'relay:host->peer1'), 'wrong direction AAD rejected');
  assert.throws(() => decryptPacket(pkt, linkPreKey(linkSecret), 'relay:peer1->host'), 'preKey cannot decrypt session traffic');
  assert.deepEqual(new Uint8Array(decryptPacket(pkt, ka, 'relay:peer1->host')), nonceMsg);
});

test('embedded local session helpers enforce loopback IPs and strong constant-time keys', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.10'), false);
  assert.equal(isLoopbackAddress('10.0.0.5'), false);
  assert.equal(isLoopbackAddress(undefined), false);
  const key = 'a-strong-random-setup-key-0123456789';
  assert.equal(safeKeyEqual(key, key), true);
  assert.equal(safeKeyEqual(key, key.slice(0, -1) + 'x'), false);
  assert.equal(safeKeyEqual('short', 'short'), false, 'short keys rejected');
});
