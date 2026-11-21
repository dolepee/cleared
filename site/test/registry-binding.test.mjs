import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';
import { bindingParameter, bindingSigningBytes, BINDING_PROOF, createBindingRequest, readBindingRequest } from '../registry-binding.mjs';

const now = Date.parse('2026-11-21T12:00:00Z');
const account = (value) => AccountAddress.toBase58(AccountAddress.fromBuffer(Buffer.alloc(32, value)));
const request = createBindingRequest({ tokenId: '1324', owner: account(65), delegate: account(66), nonce: '4' }, now);

test('binds the raw registry signature to owner, delegate, registry, testnet, nonce and expiry', () => {
  const bytes = Buffer.from(bindingSigningBytes(request, now));
  assert.equal(bytes.length, 162);
  assert.equal(bytes.subarray(0, 26).toString(), 'CIS-8004/v1/setAgentWallet');
  assert.equal(bytes.readBigUInt64LE(26), 1324n);
  assert.deepEqual(bytes.subarray(34, 66), Buffer.alloc(32, 65));
  assert.deepEqual(bytes.subarray(66, 98), Buffer.alloc(32, 66));
  assert.equal(bytes.readBigUInt64LE(98), 4n);
  assert.equal(bytes.readBigUInt64LE(106), BigInt(request.deadline));
  assert.equal(bytes.readBigUInt64LE(114), 12802n);
  assert.equal(bytes.readBigUInt64LE(122), 0n);
  assert.equal(bytes.subarray(130).toString('hex'), request.genesis);
});

test('encodes a length-prefixed testnet token and one raw account signature', () => {
  const signature = 'ab'.repeat(64);
  const bytes = Buffer.from(bindingParameter({ format: BINDING_PROOF, request, signature }, now), 'hex');
  assert.equal(bytes.length, 122);
  assert.equal(bytes[0], 8);
  assert.equal(bytes.readBigUInt64LE(1), 1324n);
  assert.deepEqual(bytes.subarray(9, 41), Buffer.alloc(32, 66));
  assert.equal(bytes.readBigUInt64LE(41), BigInt(request.deadline));
  assert.equal(bytes.readUInt32LE(49), 69);
  assert.deepEqual([...bytes.subarray(53, 58)], [1, 0, 1, 0, 0]);
  assert.equal(bytes.subarray(58).toString('hex'), signature);
});

test('refuses wrong-chain, malformed and expired requests before any signing code runs', () => {
  for (const change of [{ genesis: '00'.repeat(32) }, { registry: '12803/0' }, { tokenId: '-1' },
    { nonce: '18446744073709551616' }, { owner: 'invalid' }]) {
    assert.throws(() => readBindingRequest({ ...request, ...change }, now));
  }
  assert.throws(() => readBindingRequest(request, request.deadline), { code: 'EXPIRED_BINDING_REQUEST' });
  assert.throws(() => readBindingRequest({ ...request, deadline: now + 900_001 }, now), { code: 'EXPIRED_BINDING_REQUEST' });
  assert.throws(() => bindingParameter({ format: BINDING_PROOF, request, signature: 'ab' }, now),
    { code: 'INVALID_BINDING_PROOF' });
});
