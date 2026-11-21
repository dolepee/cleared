import { createBuyerActions, parseCcd } from '../site/buyer.mjs';
import { createCompositionPacket, verifyCompositionRelease } from '../site/composition-release.mjs';
import { renderCut } from '../site/render-cut.mjs';
import { ensure, plainObject, utcDay } from '../site/rights-scope.mjs';
import { quoteSourcePurchases, recoverSourcePurchases } from '../site/source-purchase-plan.mjs';

function validateTrack(track) {
  ensure(plainObject(track) && track.file instanceof Blob && track.file.size > 0 &&
    plainObject(track.approval) && plainObject(track.expected),
  'INVALID_JOB', 'Provide a nonempty source file, signed permission and expected creator agreement for each track.');
}

export async function planRevision({ picture, soundtracks, placement, maxSpend, agency, offerIds, selection = 'preferred' }, {
  render = renderCut, verify = verifyCompositionRelease, quote = quoteSourcePurchases, buyer = createBuyerActions(), now = Date.now,
} = {}) {
  ensure(plainObject(placement) && Array.isArray(soundtracks) && soundtracks.length >= 1 && soundtracks.length <= 3,
    'INVALID_JOB', 'Supply one intended placement and one to three acceptable soundtracks.');
  ensure(selection === 'preferred' || selection === 'lowest-new-spend',
    'INVALID_JOB', 'Choose preferred or lowest-new-spend as the soundtrack selection policy.');
  parseCcd(maxSpend);
  validateTrack(picture);
  soundtracks.forEach(validateTrack);
  const ids = soundtracks.map(({ id }) => id);
  ensure(ids.every((id) => typeof id === 'string' && /^[\w-]{1,48}$/.test(id)) && new Set(ids).size === ids.length,
    'INVALID_JOB', 'Give each soundtrack a distinct short ID.');

  const options = [];
  let choice;
  for (const soundtrack of soundtracks) {
    const { id } = soundtrack;
    try {
      const video = picture.file;
      const audio = soundtrack.file;
      const { file, recipe } = await render({ video, audio });
      const purchases = Object.fromEntries([['video', picture], ['audio', soundtrack]]
        .filter(([, track]) => track.purchaseTx !== undefined)
        .map(([role, track]) => [role, track.purchaseTx]));
      const packet = createCompositionPacket({ recipe, approvals: { video: picture.approval, audio: soundtrack.approval }, purchases });
      let request = { packet, file, video, audio, placement,
        expected: { video: picture.expected, audio: soundtrack.expected } };
      const initial = await verify(request);
      let verdict = initial;
      const recoverable = initial.status === 'incomplete' && (initial.pendingPurchases?.length || initial.recoverablePurchases?.length);
      if (agency && recoverable) {
        // The original input is identical on the first recovery read. Later
        // recovery reads carry independently verified, recovered receipts.
        const { recovered } = await recoverSourcePurchases({ request, account: agency }, {
          findMandate: buyer.findPurchaseMandate,
          verify: async (current) => {
            const unchanged = Object.entries(current.packet.purchases ?? {}).length === Object.keys(purchases).length;
            if (unchanged) return initial;
            verdict = await verify(current);
            return verdict;
          },
        });
        request = { ...request, packet: { ...packet, purchases: { ...purchases, ...recovered } } };
      }
      const missingAtStart = verdict.status === 'incomplete' && (verdict.code === 'PURCHASE_RECOVERY_REQUIRED' ||
        (verdict.code === 'MISSING_PURCHASE' && utcDay(verdict.placement.start) <= BigInt(now())));
      if (missingAtStart) {
        options.push({ id, status: 'blocked', code: 'PLACEMENT_ALREADY_STARTED', remainingMicroCcd: null, totalMicroCcd: null,
          message: 'This placement starts at 00:00 UTC on its start date. Recover grants finalized by then or choose a later start date.' });
        continue;
      }
      const priced = await quote({ request, maxSpend, offerIds }, { planOffers: buyer.plan, verify: async () => verdict });
      options.push({ id, status: priced.status, code: priced.code, message: priced.message,
        remainingMicroCcd: priced.remainingMicroCcd, totalMicroCcd: priced.totalMicroCcd });
      if (priced.status === 'blocked') continue;
      if (!choice || (selection === 'lowest-new-spend' && BigInt(priced.remainingMicroCcd) < BigInt(choice.quote.remainingMicroCcd))) {
        choice = { id, request: priced.request, quote: priced };
      }
    } catch (error) {
      options.push({ id, status: 'blocked', code: error?.code ?? 'REVISION_OPTION_FAILED',
        message: 'Could not verify this cut and its source permissions. Check the files and testnet connection.' });
    }
  }
  if (!choice) return { status: 'blocked', options };
  return { status: choice.quote.status === 'covered' ? 'covered' : 'needs-approval', choice, options };
}
