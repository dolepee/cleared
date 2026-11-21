import { BINDING_REQUEST_BYTES } from './registry-binding.mjs';

const transactionHash = /^[a-f0-9]{64}$/i;
const accountAddress = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const attemptKey = (owner) => 'cleared.registry.pending/1/' + owner;
const roleKey = (role) => 'cleared.registry.owner/1/' + role;

function readAttempt(owner) {
  if (!accountAddress.test(owner)) return null;
  let raw;
  try { raw = localStorage.getItem(attemptKey(owner)); }
  catch { badInput('Enable local browser storage to check pending registry approvals.'); }
  if (raw == null) return null;
  try {
    const saved = JSON.parse(raw);
    if (saved?.owner === owner && ['register', 'bind'].includes(saved.kind) &&
        (saved.txHash == null || transactionHash.test(saved.txHash))) return saved;
  } catch { /* A malformed reservation still needs to be resolved. */ }
  badInput('The saved registry approval cannot be read. Check its transaction in wallet activity.');
}

function writeAttempt(attempt) {
  try { localStorage.setItem(attemptKey(attempt.owner), JSON.stringify(attempt)); }
  catch { return false; }
  return true;
}

function readRoleAttempt(role) {
  let owner;
  try { owner = sessionStorage.getItem(roleKey(role)); }
  catch { return null; }
  return readAttempt(owner);
}

function clearAttempt(owner) {
  try { localStorage.removeItem(attemptKey(owner)); }
  catch { badInput('Enable local browser storage to clear the resolved registry approval.'); }
}

function withOwnerLock(owner, work) {
  if (!navigator.locks) return work();
  return navigator.locks.request(attemptKey(owner), { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error('Another tab is handling a registry approval for this wallet. Check its transaction first.');
    return work();
  });
}

function rows(list, entries) {
  list.replaceChildren(...entries.map(([label, value]) => {
    const row = document.createElement('div');
    const name = document.createElement('dt');
    const detail = document.createElement('dd');
    name.textContent = label;
    detail.textContent = value;
    row.append(name, detail);
    return row;
  }));
}

function ccd(micro) {
  const amount = BigInt(micro);
  const fractional = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return (amount / 1_000_000n).toString() + (fractional ? '.' + fractional : '') + ' test CCD';
}

function badInput(message) { throw new Error(message); }

function mountRole(role, { actions, getWallet, download, onUse }) {
  const panel = document.getElementById(role + '-registry-setup');
  const agency = role === 'agency';
  const field = (name) => panel.querySelector('[name="registry-' + name + '"]');
  const section = (name) => panel.querySelector('[data-registry-' + name + ']');
  const button = (name) => panel.querySelector('[data-registry-action="' + name + '"]');
  const buttons = [...panel.querySelectorAll('[data-registry-action]')];
  let revision = 0;
  let busy = false;
  let agent;
  let quote;
  let pendingOwner;

  function notice(message, error = false) {
    const status = section('status');
    status.textContent = message;
    status.dataset.tone = error ? 'error' : 'info';
  }

  function inputs() {
    return {
      tokenId: field('token').value.trim(),
      delegate: field('delegate')?.value.trim(),
      proof: field('proof')?.files[0],
    };
  }

  function canUse() {
    const { tokenId, delegate } = inputs();
    return agent?.tokenId === tokenId && (!agency ||
      (agent.wallet && agent.wallet !== agent.owner && (!delegate || delegate === agent.wallet)));
  }

  function controls() {
    for (const control of buttons) control.disabled = busy;
    section('use').hidden = !canUse();
    section('review').hidden = !quote;
    button('approve').disabled = busy || !quote?.canAfford;
  }

  function showAgent(record, useBoundWallet = false) {
    agent = record;
    field('token').value = record.tokenId;
    if (agency && record.wallet && record.wallet !== record.owner && (useBoundWallet || !field('delegate').value.trim())) {
      field('delegate').value = record.wallet;
    }
    rows(section('record'), [
      ['Agent ID', record.tokenId],
      ['Owner', record.owner],
      ['Registered wallet', record.wallet ?? 'No wallet set'],
      ['Wallet nonce', record.nonce],
    ]);
    section('record').hidden = false;
  }

  function showReference(hash) {
    const reference = section('reference');
    reference.replaceChildren();
    reference.hidden = !hash;
    if (!hash) return;
    const link = document.createElement('a');
    link.href = 'https://ccdexplorer.io/testnet/transaction/' + hash;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'View registry transaction on CCDExplorer';
    reference.append(link);
  }

  function pendingFor(owner = pendingOwner) {
    const saved = readAttempt(owner);
    if (!saved && owner === pendingOwner) pendingOwner = undefined;
    return saved;
  }

  function showAttempt(next, restoreFields = true) {
    pendingOwner = next.owner;
    try { sessionStorage.setItem(roleKey(role), next.owner); }
    catch { /* The public attempt can still be looked up by the connected account. */ }
    if (agency) {
      field('kind').value = next.kind;
      if (restoreFields && next.kind === 'bind') {
        field('token').value = next.tokenId;
        field('delegate').value = next.delegate;
      }
    }
    field('tx').value = next.txHash ?? '';
    showReference(next.txHash);
  }

  function pendingNotice(saved) {
    if (saved.txHash) notice('Check the saved transaction for finality before requesting another registry approval.');
    else notice('The wallet did not return a transaction hash. Check wallet activity for this registry approval and enter its hash below.', true);
  }

  function listen(name, message, work) {
    button(name).addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      const currentRevision = revision;
      const stillCurrent = () => currentRevision === revision;
      notice(message);
      controls();
      try { await work(stillCurrent); }
      catch (error) { notice(error.message || 'The registry request could not be completed.', true); }
      finally { busy = false; controls(); }
    });
  }

  function requireCurrent(stillCurrent) {
    if (!stillCurrent()) badInput('The setup inputs changed. Check the current values before continuing.');
  }

  async function recover(owner, target, stillCurrent) {
    const saved = pendingFor(owner);
    const sameScope = saved?.owner === owner && saved.kind === target.kind && saved.tokenId === target.tokenId &&
      saved.delegate === target.delegate;
    const hashless = sameScope && !saved.txHash;
    const intent = hashless ? saved.intent : undefined;
    const outcome = await actions.recover({ ...target, owner, ...(intent && { intent }) });
    const sameAttempt = sameScope && (saved.txHash === target.txHash || (intent && outcome.matchesPending === true));
    showReference(target.txHash);
    if (outcome.status === 'pending') {
      notice('This registry transaction is still pending. Check it again after finality.');
      return;
    }
    if (hashless && !sameAttempt) {
      notice(intent ? 'The transaction could not be matched to the saved registry approval. Check the original approval in wallet activity.' :
        'This older saved approval lacks an exact recovery record. Keep its reference and check the current agent in the registry.', true);
      return;
    }
    if (sameAttempt) {
      clearAttempt(owner);
      pendingOwner = undefined;
    }
    if (outcome.status === 'rejected') {
      notice(saved && !sameAttempt ? 'This transaction was rejected. Check wallet activity for the original registry approval.' :
        'Concordium rejected this registry transaction. Check the current agent and request a new fee quote to try again.', true);
      return;
    }
    if (outcome.status === 'stale') {
      agent = null;
      section('record').hidden = true;
      notice('The transaction finalized, and the agent’s authority later changed. Check its current registry record before continuing.', true);
      return;
    }
    requireCurrent(stillCurrent);
    showAgent(outcome, target.kind === 'bind');
    if (canUse()) {
      onUse(role, outcome);
      notice(agency ? 'Delegate verified. The funding fields now use this agent and wallet.' : 'Creator agent verified and entered in the offer form.');
    } else {
      notice('Agency agent registered. Authorize the local delegate before funding a mandate.');
    }
  }

  function quoteRows(next) {
    rows(section('quote'), [
      ['Action', next.kind === 'bind' ? 'Bind local delegate' : 'Register agent'],
      ['Wallet', next.owner],
      ...(next.kind === 'bind' ? [['Agent ID', next.tokenId], ['Delegate', next.delegate]] : []),
      ['Estimated network fee', ccd(next.feeMicroCcd)],
      ['Spendable balance', ccd(next.availableMicroCcd)],
    ]);
  }

  async function review(kind, stillCurrent) {
    quote = null;
    const { tokenId, delegate, proof } = inputs();
    let binding;
    if (kind === 'bind') {
      if (!tokenId || !delegate) badInput('Enter the agency agent ID and the intended local delegate.');
      if (!proof || !proof.size || proof.size > BINDING_REQUEST_BYTES) badInput('Choose the signed binding proof JSON from the local delegate.');
      try { binding = JSON.parse(await proof.text()); }
      catch { badInput('The binding proof file is not valid JSON.'); }
    }
    const { account: owner } = await getWallet();
    requireCurrent(stillCurrent);
    const previous = pendingFor(owner);
    if (previous) {
      showAttempt(previous);
      pendingNotice(previous);
      return;
    }
    const next = await actions.quote({ owner, kind, ...(kind === 'bind' && { proof: binding, tokenId, delegate }) });
    requireCurrent(stillCurrent);
    quote = next;
    quoteRows(next);
    notice(next.canAfford ? 'Review the fee and approve this registry transaction in the wallet.' :
      'Fund the connected testnet wallet before approving this transaction.', !next.canAfford);
  }

  panel.addEventListener('input', (event) => {
    if (![field('token'), field('delegate'), field('proof')].includes(event.target)) return;
    revision += 1;
    quote = null;
    if (event.target === field('token')) {
      agent = null;
      section('record').hidden = true;
    }
    controls();
  });

  listen('check', 'Checking registry ownership…', async (stillCurrent) => {
    const { tokenId } = inputs();
    if (!tokenId) badInput('Enter your registry agent ID or check the registration fee.');
    const { account: owner } = await getWallet();
    const current = await actions.lookup({ owner, tokenId });
    requireCurrent(stillCurrent);
    showAgent(current);
    notice(agency && !canUse() ? 'Agency ownership verified. Check or authorize the intended delegate before funding.' : 'Active registry agent verified.');
  });
  listen('use', 'Checking the selected agent again…', async (stillCurrent) => {
    const selected = agent;
    if (!canUse()) badInput('Check the agent and its current registry wallet first.');
    const { account: owner } = await getWallet(selected.owner);
    const current = await actions.lookup({ owner, tokenId: selected.tokenId });
    requireCurrent(stillCurrent);
    if (agency && current.wallet !== selected.wallet) badInput('The registered delegate has changed. Check the agent again.');
    onUse(role, current);
    notice(agency ? 'The funding fields now use this agent and delegate.' : 'The offer form now uses this creator agent.');
  });
  listen('register', 'Checking the token registration fee…', (current) => review('register', current));

  if (agency) {
    listen('request', 'Preparing the binding request…', async (stillCurrent) => {
      const { tokenId, delegate } = inputs();
      if (!tokenId || !delegate) badInput('Enter the agency agent ID and the local delegate account.');
      const { account: owner } = await getWallet();
      const request = await actions.requestBinding({ owner, tokenId, delegate });
      requireCurrent(stillCurrent);
      download(new Blob([JSON.stringify(request, null, 2)], { type: 'application/json' }), 'cleared-binding-request.json');
      notice('Binding request downloaded. Ask the local delegate to sign it before ' + new Date(request.deadline).toISOString() + '.');
    });
    listen('bind', 'Checking the delegate proof and binding fee…', (current) => review('bind', current));
  }

  listen('approve', 'Opening the agency or creator wallet for approval…', async (stillCurrent) => {
    const selected = quote;
    if (!selected?.canAfford) badInput('Check a funded registry quote before approving it.');
    const { tokenId, delegate } = inputs();
    const { wallet, account: owner } = await getWallet(selected.owner);
    const target = { owner, kind: selected.kind, ...(selected.kind === 'bind' && { tokenId, delegate }) };
    const current = () => stillCurrent() && quote === selected;
    await withOwnerLock(owner, async () => {
      requireCurrent(current);
      const previous = pendingFor(owner);
      if (previous) {
        showAttempt(previous);
        pendingNotice(previous);
        quote = null;
        return;
      }
      let signed;
      let reserved = false;
      try {
        signed = await actions.submit({ wallet, quote: selected, stillCurrent: current, beforeSend: (intent) => {
          if (!intent) badInput('The approval could not be recorded for recovery. Check the fee again.');
          const saved = { ...target, intent };
          if (!writeAttempt(saved)) badInput('Enable local browser storage so a lost wallet response can be recovered.');
          showAttempt(saved, stillCurrent());
          reserved = true;
        } });
      }
      catch (error) {
        if (error.code === 'APPROVAL_UNCERTAIN') {
          pendingNotice(target);
          return;
        }
        if (reserved) {
          clearAttempt(owner);
          pendingOwner = undefined;
        }
        throw error;
      } finally {
        quote = null;
      }
      const saved = { ...target, txHash: signed.txHash };
      writeAttempt(saved);
      showAttempt(saved, stillCurrent());
      await recover(owner, saved, stillCurrent);
    });
  });

  listen('recover', 'Checking the registry transaction…', async (stillCurrent) => {
    const txHash = field('tx').value.trim().toLowerCase();
    if (!transactionHash.test(txHash)) badInput('Enter the 64-character transaction hash from the wallet.');
    const { account: owner } = await getWallet(pendingFor()?.owner);
    await withOwnerLock(owner, async () => {
      const saved = pendingFor(owner);
      if (saved?.txHash && saved.txHash !== txHash) badInput('Check the saved registry transaction for this wallet before replacing its reference.');
      const kind = saved?.kind ?? field('kind')?.value ?? 'register';
      const { tokenId, delegate } = saved ?? inputs();
      if (kind === 'bind' && (!tokenId || !delegate)) badInput('Enter the agency agent ID and the delegate account used in the binding.');
      await recover(owner, { txHash, kind, ...(kind === 'bind' && { tokenId, delegate }) }, stillCurrent);
    });
  });

  try {
    const saved = readRoleAttempt(role);
    if (saved) {
      showAttempt(saved);
      pendingNotice(saved);
    }
  } catch (error) { notice(error.message, true); }
  controls();
}

export function mountRegistrySetup(options) {
  mountRole('creator', options);
  mountRole('agency', options);
}
