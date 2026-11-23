import { AccountAddress } from '@concordium/web-sdk';
import { readSellerAuthority, sha256Hex } from './buyer.mjs';
import { createReadClient, invokeBytes } from './chain.mjs';
import { TESTNET_REGISTRY } from './deployments.mjs';
import { ensure, plainObject } from './rights-scope.mjs';

const MAX_CARD_BYTES = 64 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const uint64Pattern = /^(0|[1-9]\d{0,19})$/;
const decoder = new TextDecoder('utf-8', { fatal: true });

function readCardAnchor(record, token) {
  const bytes = new Uint8Array(record);
  const fields = new DataView(bytes.buffer);
  // The live registry has returned both bare and versioned AgentView records.
  const start = bytes[0] === 1 ? 1 : 0;
  const uriOption = start + 1 + 8 + 32;
  ensure(bytes.length > uriOption && bytes[start] === 8 && fields.getBigUint64(start + 1, true) === token,
    'REGISTRY_RESPONSE', 'The registry could not verify this agent’s card record.');
  if (bytes[uriOption] === 0) return null;
  const uriSizeOffset = uriOption + 1;
  const uriStart = uriSizeOffset + 4;
  ensure(bytes[uriOption] === 1 && bytes.length >= uriStart,
    'REGISTRY_RESPONSE', 'The registry returned an invalid Agent Card URI field.');
  const uriLength = fields.getUint32(uriSizeOffset, true);
  const hashOption = uriStart + uriLength;
  ensure(uriLength > 0 && bytes.length > hashOption,
    'REGISTRY_RESPONSE', 'The registry returned an incomplete Agent Card URI field.');
  if (bytes[hashOption] === 0) return null;
  const hashEnd = hashOption + 1 + 32;
  ensure(bytes[hashOption] === 1 && bytes.length >= hashEnd,
    'REGISTRY_RESPONSE', 'The registry returned an invalid Agent Card digest field.');
  let uri;
  try { uri = decoder.decode(bytes.subarray(uriStart, hashOption)); }
  catch { ensure(false, 'REGISTRY_RESPONSE', 'The registry returned an invalid Agent Card URI.'); }
  const digest = Array.from(bytes.subarray(hashOption + 1, hashEnd), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { uri, digest };
}

async function readLocalCard(card) {
  ensure(card instanceof Blob && card.size > 0 && card.size <= MAX_CARD_BYTES,
    'INVALID_AGENT_CARD', 'Provide a nonempty Agent Card JSON file of at most 64 KiB.');
  const bytes = new Uint8Array(await card.arrayBuffer());
  let document;
  try { document = JSON.parse(decoder.decode(bytes)); }
  catch { ensure(false, 'INVALID_AGENT_CARD', 'Provide a valid UTF-8 Agent Card JSON file.'); }
  ensure(plainObject(document) && typeof document.name === 'string' && document.name.trim(),
    'INVALID_AGENT_CARD', 'Provide an Agent Card JSON object with an agent name.');
  return bytes;
}

export async function verifyFinishedReleaseAuthority({ grant, card, expected }, { client = createReadClient() } = {}) {
  ensure(plainObject(expected) && typeof expected.principal === 'string' && typeof expected.cardSha256 === 'string' &&
    hashPattern.test(expected.cardSha256) && typeof expected.buyerTokenId === 'string' &&
    uint64Pattern.test(expected.buyerTokenId) && BigInt(expected.buyerTokenId) < 2n ** 64n,
  'INVALID_BRIEF', 'Pin the agency principal, buyer agent token ID, and exact Agent Card SHA-256 in the brand destination.');
  ensure(plainObject(grant) && typeof grant.blockHash === 'string' && hashPattern.test(grant.blockHash) &&
    typeof grant.agent === 'string' && typeof grant.buyerWalletNonce === 'string' &&
    uint64Pattern.test(grant.buyerWalletNonce) && grant.buyerTokenId === expected.buyerTokenId &&
    grant.principal === expected.principal,
  'AGENT_AUTHORITY_MISMATCH', 'The finalized settlement does not come from the agency and registered agent the brand expects.');

  const cardBytes = await readLocalCard(card);
  const cardSha256 = await sha256Hex(cardBytes);
  ensure(cardSha256 === expected.cardSha256,
    'AGENT_CARD_MISMATCH', 'The supplied Agent Card differs from the card pinned by the brand.');

  const buyerTokenId = grant.buyerTokenId;
  const block = grant.blockHash;
  const token = BigInt(buyerTokenId);
  const parameter = new Uint8Array(9);
  parameter[0] = 8;
  new DataView(parameter.buffer).setBigUint64(1, token, true);
  const [authority, record] = await Promise.all([
    readSellerAuthority(buyerTokenId, { block, client }),
    invokeBytes({ contract: TESTNET_REGISTRY, method: 'CIS-8004.agentOf', parameter, block, client }),
  ]);
  const sameOwner = AccountAddress.isAlias(AccountAddress.fromBase58(authority.owner), AccountAddress.fromBase58(grant.principal));
  ensure(authority.status === 0 && sameOwner && authority.wallet === grant.agent && authority.nonce === grant.buyerWalletNonce,
    'AGENT_AUTHORITY_MISMATCH', 'The registry at the finalized settlement block does not match this agency and delegate.');
  const onChainCard = readCardAnchor(record, token);
  ensure(onChainCard !== null, 'AGENT_CARD_UNANCHORED', 'This agent had no registered Agent Card digest at the finalized settlement block.');
  ensure(onChainCard.digest === cardSha256, 'AGENT_CARD_MISMATCH',
    'The Agent Card digest registered at the finalized settlement block differs from the brand’s pin.');
  if (onChainCard.uri.slice(0, 5).toLowerCase() === 'data:') {
    const base64 = btoa(Array.from(cardBytes, (byte) => String.fromCharCode(byte)).join(''));
    ensure(onChainCard.uri === `data:application/json;base64,${base64}`,
      'AGENT_CARD_MISMATCH', 'The registered inline Agent Card differs from the exact approved JSON bytes.');
  }

  return {
    registry: `${TESTNET_REGISTRY.index},${TESTNET_REGISTRY.subindex}`,
    principal: grant.principal,
    delegate: grant.agent,
    buyerTokenId,
    buyerWalletNonce: authority.nonce,
    cardSha256,
  };
}
