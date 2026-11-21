import { AccountAddress } from '@concordium/web-sdk';
import { TESTNET_GENESIS } from './chain.mjs';
import { TESTNET_REGISTRY } from './deployments.mjs';
import { ensure, plainObject, VerificationError } from './rights-scope.mjs';

export const BINDING_REQUEST = 'cleared.registry-binding-request/1';
export const BINDING_PROOF = 'cleared.registry-binding-proof/1';
export const BINDING_REQUEST_BYTES = 4096;
const proofLifetime = 15 * 60_000;
const maxU64 = (1n << 64n) - 1n;
const tag = new TextEncoder().encode('CIS-8004/v1/setAgentWallet');
const registry = `${TESTNET_REGISTRY.index}/${TESTNET_REGISTRY.subindex}`;

function account(value) {
  try { return AccountAddress.toBase58(AccountAddress.fromBase58(value)); }
  catch { throw new VerificationError('INVALID_BINDING_ACCOUNT', 'Choose a valid Concordium testnet account.'); }
}

function uint64(value) {
  ensure(typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= maxU64,
    'INVALID_BINDING_REQUEST', 'The registry agent ID or wallet nonce is invalid.');
  return value;
}

function hexBytes(value) {
  return Uint8Array.from(value.match(/../g), (byte) => Number.parseInt(byte, 16));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function readBindingRequest(value, now = Date.now()) {
  ensure(plainObject(value) && value.format === BINDING_REQUEST && value.genesis === TESTNET_GENESIS &&
    value.registry === registry, 'INVALID_BINDING_REQUEST', 'Use a Cleared request for the supported testnet registry.');
  const { format, genesis, deadline } = value;
  ensure(Number.isSafeInteger(deadline) && deadline > now && deadline <= now + proofLifetime,
    'EXPIRED_BINDING_REQUEST', 'Create a fresh delegate request that expires within 15 minutes.');
  const owner = account(value.owner);
  const delegate = account(value.delegate);
  return { format, genesis, registry, tokenId: uint64(value.tokenId), owner, delegate, nonce: uint64(value.nonce), deadline };
}

export function createBindingRequest({ tokenId, owner, delegate, nonce }, now = Date.now()) {
  return readBindingRequest({ format: BINDING_REQUEST, genesis: TESTNET_GENESIS, registry, tokenId,
    owner, delegate, nonce, deadline: now + 10 * 60_000 }, now);
}

export function bindingSigningBytes(request, now = Date.now()) {
  const { tokenId, owner, delegate, nonce, deadline, genesis } = readBindingRequest(request, now);
  const bytes = new Uint8Array(162);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  const copy = (section) => { bytes.set(section, offset); offset += section.length; };
  const writeU64 = (value) => { view.setBigUint64(offset, BigInt(value), true); offset += 8; };
  copy(tag);
  writeU64(tokenId);
  copy(AccountAddress.toBuffer(AccountAddress.fromBase58(owner)));
  copy(AccountAddress.toBuffer(AccountAddress.fromBase58(delegate)));
  writeU64(nonce);
  writeU64(deadline);
  writeU64(TESTNET_REGISTRY.index);
  writeU64(TESTNET_REGISTRY.subindex);
  copy(hexBytes(genesis));
  return bytes;
}

export function readBindingProof(value, now = Date.now()) {
  ensure(plainObject(value) && value.format === BINDING_PROOF && typeof value.signature === 'string' &&
    /^[a-f0-9]{128}$/i.test(value.signature), 'INVALID_BINDING_PROOF',
  'Choose a Cleared binding proof with the delegate’s raw Ed25519 signature.');
  return { format: BINDING_PROOF, request: readBindingRequest(value.request, now), signature: value.signature.toLowerCase() };
}

export function bindingParameter(proof, now = Date.now()) {
  const { request, signature } = readBindingProof(proof, now);
  const bytes = new Uint8Array(122);
  const view = new DataView(bytes.buffer);
  bytes[0] = 8;
  view.setBigUint64(1, BigInt(request.tokenId), true);
  bytes.set(AccountAddress.toBuffer(AccountAddress.fromBase58(request.delegate)), 9);
  view.setBigUint64(41, BigInt(request.deadline), true);
  view.setUint32(49, 69, true);
  // One credential at index zero and one Ed25519 signature at key zero.
  bytes.set([1, 0, 1, 0, 0], 53);
  bytes.set(hexBytes(signature), 58);
  return toHex(bytes);
}
