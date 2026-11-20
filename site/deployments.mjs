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

// Set the pin in a local release candidate. Publish that candidate after the test purchase in DEPLOY.md.
export const PURCHASE_DEPLOYMENT = null;
export const DEFAULT_DEPLOYMENT = PURCHASE_DEPLOYMENT ?? BUYER_AUTHORITY_DEPLOYMENT;

// Imported receipts cannot add to the trusted list.
export const TRUSTED_DEPLOYMENTS = Object.freeze([
  LEGACY_V2_DEPLOYMENT, BUYER_AUTHORITY_DEPLOYMENT,
  ...(PURCHASE_DEPLOYMENT ? [PURCHASE_DEPLOYMENT] : []),
]);
