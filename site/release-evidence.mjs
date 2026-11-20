import { verifyRelease } from './chain.mjs';
import { verifyExistingRights } from './existing-rights.mjs';

export async function verifyEvidence({ evidence, tx, file, creator, licensee, channel, territory, start, endExclusive, agreementRef }, options) {
  const intended = { file, creator, licensee, channel, territory, start, endExclusive, agreementRef };
  if (evidence && tx) throw new Error('Choose either a purchase transaction or a rights evidence file.');
  const packet = evidence?.format === 'cleared.release/1' ? evidence : null;
  const authorization = packet ? packet.authorization : evidence;
  const purchaseTx = packet ? packet.purchaseTx : tx;
  if (packet && Boolean(authorization) === Boolean(purchaseTx)) {
    throw new Error('The release package must identify exactly one purchase or signed approval.');
  }
  if (authorization) {
    const proof = await verifyExistingRights({ ...intended, evidence: authorization }, options);
    return { proof, authorization, evidence: 'signed existing rights' };
  }
  if (purchaseTx) {
    if (typeof purchaseTx !== 'string' || !/^[0-9a-fA-F]{64}$/.test(purchaseTx)) {
      throw new Error('Enter a valid Concordium purchase transaction hash.');
    }
    const proof = await verifyRelease({ ...intended, tx: purchaseTx.toLowerCase() }, options);
    return { proof, evidence: 'finalized purchase' };
  }
  return null;
}
