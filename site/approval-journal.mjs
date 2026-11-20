import { AccountAddress } from '@concordium/web-sdk';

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
    if (read(key)) throw new Error('An approval for this action is already recorded. Check its outcome before signing again.');
    const record = { key, group, intent, description, id: crypto.randomUUID(), createdAt: Date.now() };
    storage.setItem(key, JSON.stringify(record));
    return record;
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

  return { read, reserve, attach, clear, list };
}
