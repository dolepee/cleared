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

export function canonicalPurchaseApprovalKeys(keys) {
  const list = keys instanceof Set ? [...keys] : keys;
  if (!Array.isArray(list) || !list.every((key) => typeof key === 'string' && key.startsWith(prefix) &&
    txHashPattern.test(key.slice(prefix.length)))) throw new Error('Invalid related purchase approval scopes.');
  return [...new Set(list)].sort();
}

function sameMandateOwner(record, intent) {
  if (record.group !== 'campaign' || record.intent.kind !== 'mandate' || record.intent.deployment !== intent.deployment) return false;
  try { return canonicalAccount(record.intent.sender) === canonicalAccount(intent.sender); }
  catch { return false; }
}

export function createApprovalJournal(storage) {
  function read(key) {
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const record = JSON.parse(raw);
    if (!record?.intent || !groups.has(record.group) || record.key !== key || typeof record.id !== 'string') {
      throw new Error('An approval journal entry is damaged. Check the wallet history before approving that action again.');
    }
    if (record.relatedPurchaseKeys !== undefined &&
      (record.group !== 'campaign' || record.intent.kind !== 'mandate' || !canonicalPurchaseApprovalKeys(record.relatedPurchaseKeys).includes(key))) {
      throw new Error('A related purchase approval entry is damaged. Check the wallet history before approving another source.');
    }
    return record;
  }

  function reserve({ key, group, intent, description, relatedPurchaseKeys }) {
    if (!key.startsWith(prefix) || !groups.has(group)) throw new Error('Invalid approval journal scope.');
    const previous = read(key);
    if (previous && !(previous.terminalRetryAllowed === true && previous.group === group && !previous.txHash &&
        isRepeatableTerminalApproval(previous.intent) && isRepeatableTerminalApproval(intent) &&
        ['deployment', 'sender', 'entrypoint', 'parameter', 'targetId'].every((field) => previous.intent[field] === intent[field]))) {
      throw new Error('An approval for this action is already recorded. Check its outcome before signing again.');
    }
    const isPurchase = group === 'campaign' && intent.kind === 'mandate';
    if (relatedPurchaseKeys !== undefined && !isPurchase) throw new Error('Only a purchase mandate can reserve related purchase scopes.');
    const supplied = relatedPurchaseKeys === undefined ? [] : canonicalPurchaseApprovalKeys(relatedPurchaseKeys);
    const related = isPurchase ? canonicalPurchaseApprovalKeys([key, ...supplied]) : [];
    if (isPurchase) {
      const wanted = new Set(related);
      // An unreadable selected scope is still unresolved. Unrelated damaged
      // records do not block purchases. Check both directions of overlap,
      // because another tab may have reserved a different main scope.
      const direct = related.filter((candidate) => candidate !== key).map(read).filter(Boolean);
      const conflict = [...direct, ...list('campaign')].find((record) => record.key !== key && sameMandateOwner(record, intent) &&
        (wanted.has(record.key) || record.relatedPurchaseKeys?.some((candidate) => wanted.has(candidate))));
      if (conflict) {
        throw Object.assign(new Error('A related source purchase has an unresolved approval. Recover its outcome before funding another source.'),
          { code: 'RELATED_PURCHASE_PENDING', approvalKey: conflict.key });
      }
    }
    // Wallet dismissal can race a broadcast. Keep the earliest history anchor
    // when the operator explicitly retries the same terminal action.
    const record = {
      key, group, intent: previous?.intent ?? intent, description, id: crypto.randomUUID(),
      createdAt: previous?.createdAt ?? Date.now(), ...(previous ? { repeated: true } : {}),
      ...(related.length > 1 ? { relatedPurchaseKeys: related } : {}),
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

export async function followApprovalFinality(read, stillCurrent, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  for (const delay of [0, 2000, 3000, 5000, 8000, 12_000, 15_000]) {
    if (delay) await wait(delay);
    if (!stillCurrent()) return;
    const outcome = await read().catch((error) => {
      if (error?.code !== 'CHAIN_UNAVAILABLE' && stillCurrent()) throw error;
    });
    if (!stillCurrent()) return;
    if (outcome && outcome.status !== 'pending') return outcome;
  }
  return { status: 'pending' };
}
