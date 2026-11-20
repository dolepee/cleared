import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createConcordiumClient } from '@concordium/node-sdk';
import { AccountAddress, ContractAddress } from '@concordium/web-sdk';
import { credentials } from '@grpc/grpc-js';
import { canonicalTerms, decodeGrant } from './cleared-v2-codec.mjs';

// The receiver trusts this deployment, never an address or module from the bundle.
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const MODULE = 'a975493e9f2141ec98379363d628540e8eb8880c71c6b147ef326164409b2fa1';
const INSTANCE = ContractAddress.create(13096, 0);

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sameInstance = (address) => address &&
  String(address.index) === String(INSTANCE.index) && String(address.subindex) === String(INSTANCE.subindex);

function day(value) {
  requireMatch(/^\d{4}-\d{2}-\d{2}$/.test(value), 'Campaign dates must use YYYY-MM-DD');
  const date = new Date(`${value}T00:00:00.000Z`);
  requireMatch(Number.isFinite(+date) && date.toISOString().startsWith(value), 'Campaign date is invalid');
  return BigInt(+date);
}

async function verify() {
  const required = ['bundle', 'file', 'creator', 'licensee', 'channel', 'territory', 'start', 'end-exclusive'];
  const { values } = parseArgs({ options: Object.fromEntries(required.map((name) => [name, { type: 'string' }])) });
  for (const name of required) requireMatch(values[name]?.trim(), `Supply --${name}`);

  const start = day(values.start);
  const end = day(values['end-exclusive']);
  requireMatch(start < end, 'Campaign must end after it starts');
  const creator = AccountAddress.fromBase58(values.creator).address;
  const [bundle, file] = await Promise.all([
    readFile(values.bundle, 'utf8').then(JSON.parse),
    readFile(values.file),
  ]);
  requireMatch(/^[0-9a-f]{64}$/.test(bundle.purchaseTx ?? ''), 'Invalid purchase transaction hash');
  requireMatch(/^(?:[0-9a-f]{2})+$/.test(bundle.termsDocumentHex ?? ''), 'Invalid approved terms bytes');

  const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
  try {
    const [chain, status] = await Promise.all([
      client.getConsensusStatus(), client.getBlockItemStatus(bundle.purchaseTx),
    ]);
    requireMatch(chain.genesisBlock === TESTNET_GENESIS, 'Unexpected Concordium network');
    requireMatch(status?.status === 'finalized', 'Purchase is not finalized');
    const { blockHash, summary } = status.outcome;
    requireMatch(summary.hash === bundle.purchaseTx && summary.transactionType === 'update',
      'Purchase was not a successful contract update');
    const redemption = summary.events.find((event) => event.tag === 'Updated' &&
      event.receiveName === 'cleared.redeem' && sameInstance(event.address));
    requireMatch(redemption?.instigator?.type === 'AddressAccount' &&
      redemption.instigator.address === summary.sender, 'Transaction did not redeem on the trusted contract');
    const params = Buffer.from(redemption.message, 'hex');
    requireMatch(params.length === 16, 'Unexpected redeem parameter');

    const [instance, result] = await Promise.all([
      client.getInstanceInfo(INSTANCE, blockHash),
      client.invokeContract({ contract: INSTANCE, method: 'cleared.getGrant', parameter: params.subarray(8) }, blockHash),
    ]);
    const moduleRef = String(instance?.sourceModule?.toJSON?.() ?? instance?.sourceModule);
    requireMatch(moduleRef === MODULE || moduleRef === `00000020${MODULE}`, 'Unexpected contract module');
    requireMatch(result.tag === 'success' && result.returnValue, 'No grant in the finalized purchase block');
    const grant = decodeGrant(result.returnValue);
    requireMatch(grant.mandateId === params.readBigUInt64LE() && grant.offerId === params.readBigUInt64LE(8) &&
      grant.agent === summary.sender, 'Grant belongs to another purchase');
    requireMatch(grant.creator === creator, 'Grant does not come from the expected creator');
    const terms = Buffer.from(bundle.termsDocumentHex, 'hex');
    requireMatch(terms.equals(canonicalTerms(grant)) && sha256(terms) === grant.termsDigest,
      'Approved terms do not match the finalized grant');
    requireMatch(sha256(file) === grant.assetHash, 'Video differs from the approved file');
    requireMatch(sha256(values.licensee) === grant.licensee, 'Campaign licensee differs from the grant');
    requireMatch(values.channel === grant.channel, 'Campaign channel differs from the grant');
    requireMatch(values.territory === grant.territory, 'Campaign territory differs from the grant');
    requireMatch(start >= grant.runStart && end <= grant.runEnd, 'Campaign dates exceed the approved term');

    console.log(JSON.stringify({
      status: 'verified', network: 'Concordium testnet', purchaseTx: bundle.purchaseTx,
      blockHash, assetHash: grant.assetHash, creator, licensee: values.licensee,
      channel: grant.channel, territory: grant.territory, start: values.start,
      endExclusive: values['end-exclusive'], paidMicroCcd: String(grant.paid),
    }, null, 2));
  } finally {
    client.close?.();
  }
}

verify().catch((error) => {
  console.error(`Release check failed: ${error.message}`);
  process.exitCode = 1;
});
