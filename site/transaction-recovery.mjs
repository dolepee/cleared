import { AccountAddress, BlockHash, ContractAddress, Parameter, ReceiveName, TransactionHash } from '@concordium/web-sdk';

const HASH = /^[a-f0-9]{64}$/;
const HEX = /^(?:[a-f0-9]{2})+$/;
const UNSIGNED = /^(?:0|[1-9]\d*)$/;
const MAX_SENDER_TRANSACTIONS = 64n;
const NOT_PAYABLE_REJECT = -2147483636;
const kinds = {
  createMandate: 'mandate', createOffer: 'offer', redeem: 'redeem',
  cancel: 'cancel', refund: 'refund', revokeOffer: 'revokeOffer',
};

export class RecoveryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RecoveryError';
    this.code = code;
  }
}

function requireThat(condition, code, message) {
  if (!condition) throw new RecoveryError(code, message);
}

export function isRepeatableTerminalApproval(intent) {
  return ['cancel', 'refund', 'revokeOffer'].includes(intent.kind) &&
    intent.entrypoint === intent.kind && intent.amountMicroCcd === '0' &&
    UNSIGNED.test(intent.targetId ?? '') && HEX.test(intent.parameter) && intent.parameter.length === 16;
}

export async function recordApproval({ client, deployment, snapshot, sender, entrypoint, parameter, attached, targetId, expiresAtMs }) {
  const account = AccountAddress.fromBase58(sender);
  const info = await client.getAccountInfo(account, snapshot.block);
  const intent = {
    version: 1,
    kind: kinds[entrypoint],
    entrypoint,
    deployment: deployment.id,
    sender,
    parameter,
    amountMicroCcd: String(attached),
    blockHash: snapshot.hash,
    blockTimeMs: snapshot.blockTimeMs,
    accountNonce: String(info.accountNonce),
    targetId: targetId == null ? null : String(targetId),
    expiresAtMs: expiresAtMs == null ? null : Number(expiresAtMs),
  };
  validateApproval(intent, deployment);
  return Object.freeze(intent);
}

export function validateApproval(intent, deployment) {
  const validTime = (value) => Number.isSafeInteger(value) && value >= 0;
  const validUint = (value) => typeof value === 'string' && UNSIGNED.test(value);
  const validHex = (value, pattern) => typeof value === 'string' && pattern.test(value);
  requireThat(intent?.version === 1 && intent.deployment === deployment.id &&
    Object.hasOwn(kinds, intent.entrypoint) && kinds[intent.entrypoint] === intent.kind &&
    typeof intent.sender === 'string' && validHex(intent.blockHash, HASH) && validHex(intent.parameter, HEX) &&
    validUint(intent.accountNonce) && validUint(intent.amountMicroCcd) && validTime(intent.blockTimeMs) &&
    (intent.targetId === null || validUint(intent.targetId)) &&
    (intent.expiresAtMs === null || (validTime(intent.expiresAtMs) && intent.expiresAtMs > intent.blockTimeMs)),
  'INVALID_APPROVAL', 'The saved wallet approval is missing or invalid.');
  try {
    return AccountAddress.fromBase58(intent.sender);
  } catch {
    throw new RecoveryError('INVALID_APPROVAL', 'The saved wallet approval has an invalid sender.');
  }
}

export function matchesApproval(summary, intent, deployment) {
  const account = AccountAddress.fromBase58(intent.sender);
  if (summary?.transactionType !== 'update' || !summary.sender || !AccountAddress.equals(summary.sender, account)) return false;
  return summary.events.some((entry) => entry?.tag === 'Updated' &&
    ContractAddress.equals(entry.address, deployment.contract) &&
    ReceiveName.toString(entry.receiveName) === `cleared.${intent.entrypoint}` &&
    entry.instigator?.type === 'AddressAccount' && AccountAddress.equals(entry.instigator.address, account) &&
    String(entry.amount.microCcdAmount) === intent.amountMicroCcd && Parameter.toHexString(entry.message) === intent.parameter);
}

export function matchesApprovalRejection(summary, intent, deployment) {
  const reject = summary?.rejectReason;
  return summary?.transactionType === 'failed' && summary.failedTransactionType === 'update' &&
    AccountAddress.instanceOf(summary.sender) &&
    AccountAddress.equals(summary.sender, AccountAddress.fromBase58(intent.sender)) &&
    reject?.tag === 'RejectedReceive' && ContractAddress.instanceOf(reject.contractAddress) &&
    ReceiveName.instanceOf(reject.receiveName) && Parameter.instanceOf(reject.parameter) &&
    ContractAddress.equals(reject.contractAddress, deployment.contract) &&
    ReceiveName.toString(reject.receiveName) === `cleared.${intent.entrypoint}` &&
    Parameter.toHexString(reject.parameter) === intent.parameter;
}

function matchesRejectedHistory(summary, intent, deployment) {
  // RejectedReceive omits the attached CCD. A nonpayable Cleared entrypoint
  // only reaches its logic if zero CCD was attached. Funding needs a wallet hash.
  return intent.entrypoint !== 'createMandate' && intent.amountMicroCcd === '0' &&
    matchesApprovalRejection(summary, intent, deployment) &&
    Number.isInteger(summary.rejectReason.rejectReason) && summary.rejectReason.rejectReason < 0 &&
    summary.rejectReason.rejectReason !== NOT_PAYABLE_REJECT;
}

async function finalizedBlockAt(client, height) {
  const hashes = await client.getBlocksAtHeight(height);
  const blocks = await Promise.all(hashes.map((hash) => client.getBlockInfo(hash)));
  const finalized = blocks.filter((block) => block.finalized && block.blockHeight === height);
  requireThat(finalized.length === 1, 'HISTORY_UNAVAILABLE', 'The node could not prove the finalized account history. Keep this approval.');
  return finalized[0];
}

async function accountNonce(client, account, block) {
  const info = await client.getAccountInfo(account, block.blockHash);
  return BigInt(String(info.accountNonce));
}

async function findNextSenderBlock({ client, account, after, head, nonce }) {
  let first = after + 1n;
  let last = head.blockHeight;
  // The finalized sender nonce is monotonic and changes in every block
  // containing one of its account transactions, even a rejected one.
  while (first < last) {
    const height = (first + last) / 2n;
    const candidate = await finalizedBlockAt(client, height);
    if (await accountNonce(client, account, candidate) > nonce) last = height;
    else first = height + 1n;
  }
  return first === head.blockHeight ? head : finalizedBlockAt(client, first);
}

export async function searchApprovalHistory({ client, deployment, intent, latest }) {
  const account = validateApproval(intent, deployment);
  const anchorHash = BlockHash.fromHexString(intent.blockHash);
  const [anchor, head] = await Promise.all([client.getBlockInfo(anchorHash), client.getBlockInfo(latest.block)]);
  requireThat(anchor.finalized && head.finalized && BlockHash.equals(anchorHash, anchor.blockHash) &&
    BlockHash.equals(latest.block, head.blockHash) && anchor.blockSlotTime.getTime() === intent.blockTimeMs &&
    head.blockHeight >= anchor.blockHeight,
  'HISTORY_UNAVAILABLE', 'The node could not confirm the saved approval block and finalized head.');
  const [recordedNonce, headNonce] = await Promise.all([accountNonce(client, account, anchor), accountNonce(client, account, head)]);
  requireThat(recordedNonce === BigInt(intent.accountNonce) && headNonce >= recordedNonce,
    'HISTORY_UNAVAILABLE', 'The node could not reconcile the saved approval with the sender’s account history.');

  if (headNonce - recordedNonce > MAX_SENDER_TRANSACTIONS) {
    return { status: 'pending', reason: 'This account has too many transactions since approval. Recover the reference from your wallet.' };
  }
  let after = anchor.blockHeight;
  let nonce = recordedNonce;
  const matches = [];
  const successes = [];
  while (nonce < headNonce) {
    const block = await findNextSenderBlock({ client, account, after, head, nonce });
    const nextNonce = await accountNonce(client, account, block);
    requireThat(nextNonce > nonce && nextNonce <= headNonce, 'HISTORY_UNAVAILABLE',
      'The sender account history is incomplete. Keep this approval.');
    let seen = 0n;
    for await (const summary of client.getBlockTransactionEvents(block.blockHash)) {
      if (typeof summary?.transactionType !== 'string' || !summary.sender ||
        !AccountAddress.isAlias(summary.sender, account)) continue;
      seen += 1n;
      if (matchesApproval(summary, intent, deployment)) {
        const hash = TransactionHash.toHexString(summary.hash);
        matches.push(hash);
        successes.push(hash);
      } else if (matchesRejectedHistory(summary, intent, deployment)) {
        matches.push(TransactionHash.toHexString(summary.hash));
      }
    }
    requireThat(seen === nextNonce - nonce, 'HISTORY_UNAVAILABLE', 'The node returned incomplete sender transactions. Keep this approval.');
    after = block.blockHeight;
    nonce = nextNonce;
  }

  if (matches.length === 1) return { status: 'found', txHash: matches[0] };
  if (isRepeatableTerminalApproval(intent) && successes.length === 1) {
    return { status: 'found', txHash: successes[0] };
  }
  if (matches.length > 1) {
    return { status: 'pending', reason: 'Several identical approvals finalized. Supply the transaction reference from your wallet.' };
  }
  // A missing hash alone never proves a dropped transaction. An exhaustive
  // scan plus a finalized slot past the contract deadline proves it can no
  // longer take effect, even if the wallet was still able to broadcast it.
  if (intent.expiresAtMs !== null && head.blockSlotTime.getTime() > intent.expiresAtMs) {
    return { status: 'expired', blockHash: BlockHash.toHexString(head.blockHash) };
  }
  return { status: 'pending', reason: 'There is no matching finalized update yet. Check this approval again before retrying.' };
}
