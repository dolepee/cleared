import { AccountAddress } from '@concordium/web-sdk';
import { isRepeatableTerminalApproval } from './transaction-recovery.mjs';

const prefix = 'cleared.approval/1:';
const groups = new Set(['campaign', 'creator']);
const txHashPattern = /^[0-9a-f]{64}$/;

function canonicalAccount(address) {
  return Array.from(AccountAddress.toBuffer(AccountAddress.fromBase58(address)).subarray(0, 29),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function purchaseScope(brief) {
  return [canonicalAccount(brief.creator), brief.assetHash, brief.licensee, brief.channel,
    brief.territory, String(brief.runStart), String(brief.runEnd)];
}

export async function approvalKey(intent, subject) {
  const bytes = new TextEncoder().encode(JSON.stringify([
    intent.deployment, intent.kind, canonicalAccount(intent.sender), subject,
  ]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return prefix + Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createApprovalJournal(storage) {
  function read(key) {
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const record = JSON.parse(raw);
    if (!record?.intent || !groups.has(record.group) || record.key !== key || typeof record.id !== 'string') {
      throw new Error('An approval journal entry is damaged. Check the wallet history before approving that action again.');
    }
    return record;
  }

  function reserve({ key, group, intent, description }) {
    if (!key.startsWith(prefix) || !groups.has(group)) throw new Error('Invalid approval journal scope.');
    const previous = read(key);
    if (previous && !(previous.terminalRetryAllowed === true && previous.group === group && !previous.txHash &&
        isRepeatableTerminalApproval(previous.intent) && isRepeatableTerminalApproval(intent) &&
        ['deployment', 'sender', 'entrypoint', 'parameter', 'targetId'].every((field) => previous.intent[field] === intent[field]))) {
      throw new Error('An approval for this action is already recorded. Check its outcome before signing again.');
    }
    // Wallet dismissal can race a broadcast. Keep the earliest history anchor
    // when the operator explicitly retries the same terminal action.
    const record = {
      key, group, intent: previous?.intent ?? intent, description, id: crypto.randomUUID(),
      createdAt: previous?.createdAt ?? Date.now(), ...(previous ? { repeated: true } : {}),
    };
    storage.setItem(key, JSON.stringify(record));
    return record;
  }

  function allowTerminalRetry(record, rejectedTxHash) {
    const current = read(record.key);
    if (current?.id !== record.id || current.txHash !== rejectedTxHash || !isRepeatableTerminalApproval(current.intent)) return false;
    const { txHash, ...pending } = current;
    storage.setItem(current.key, JSON.stringify({ ...pending, terminalRetryAllowed: true }));
    return true;
  }

  function attach(record, txHash) {
    if (!txHashPattern.test(txHash)) throw new Error('The wallet did not return a valid transaction hash. Check recovery before retrying.');
    const current = read(record.key);
    if (current?.id !== record.id) return null;
    const updated = { ...current, txHash };
    storage.setItem(record.key, JSON.stringify(updated));
    return updated;
  }

  function clear(record) {
    if (read(record.key)?.id === record.id) storage.removeItem(record.key);
  }

  function list(group) {
    return Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((key) => key?.startsWith(prefix))
      .flatMap((key) => {
        try { return [read(key)]; }
        catch { return []; }
      })
      .filter((record) => record?.group === group)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  return { read, reserve, allowTerminalRetry, attach, clear, list };
}
