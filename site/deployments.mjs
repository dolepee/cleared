import { ContractAddress } from '@concordium/web-sdk';

export const TESTNET_REGISTRY = Object.freeze(ContractAddress.create(12802, 0));

export const LEGACY_V2_DEPLOYMENT = Object.freeze({
  id: 'v2',
  contract: Object.freeze(ContractAddress.create(13096, 0)),
  moduleRef: 'a975493e9f2141ec98379363d628540e8eb8880c71c6b147ef326164409b2fa1',
  buyerAuthority: false,
});

export const BUYER_AUTHORITY_DEPLOYMENT = Object.freeze({
  id: 'buyer-authority',
  contract: Object.freeze(ContractAddress.create(13097, 0)),
  moduleRef: 'fdcd89051b6892505107dd3e3605ffe9641523ce14d83ceebe58a340ed45207b',
  buyerAuthority: true,
});

const ORIGINAL_PURCHASE_DEPLOYMENT = Object.freeze({
  id: 'campaign-purchase',
  contract: Object.freeze(ContractAddress.create(13099, 0)),
  moduleRef: '8ae7275ef0a7ec343b0a94e758509999dcee71e110c5639508cf680a29705d86',
  buyerAuthority: true,
  purchaseIndex: true,
});
export const PURCHASE_DEPLOYMENT = Object.freeze({
  id: 'keyed-campaign-purchase',
  contract: Object.freeze(ContractAddress.create(13103, 0)),
  moduleRef: '88cd62c1066be71a0d44abb3ed5c5d2337b4b95a6281f3b8679ca2bc2fb975a9',
  buyerAuthority: true,
  purchaseIndex: true,
});
export const CREATOR_PERMIT_DEPLOYMENT = Object.freeze({
  id: 'creator-permit',
  contract: Object.freeze(ContractAddress.create(13226, 0)),
  moduleRef: '8b3eab47cb05b8db501a137ef10eb086bae49dbd45816ddb88cde7a75cd34c65',
  buyerAuthority: true,
  purchaseIndex: true,
  creatorPermits: true,
});
export const DEFAULT_DEPLOYMENT = PURCHASE_DEPLOYMENT ?? BUYER_AUTHORITY_DEPLOYMENT;

// Imported receipts cannot add to the trusted list.
export const TRUSTED_DEPLOYMENTS = Object.freeze([
  LEGACY_V2_DEPLOYMENT, BUYER_AUTHORITY_DEPLOYMENT, ORIGINAL_PURCHASE_DEPLOYMENT,
  CREATOR_PERMIT_DEPLOYMENT,
  ...(PURCHASE_DEPLOYMENT ? [PURCHASE_DEPLOYMENT] : []),
]);
