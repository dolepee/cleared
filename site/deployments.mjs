import { ContractAddress } from '@concordium/web-sdk';

export const TESTNET_REGISTRY = Object.freeze(ContractAddress.create(12802, 0));

export const LEGACY_V2_DEPLOYMENT = Object.freeze({
  id: 'v2',
  contract: Object.freeze(ContractAddress.create(13096, 0)),
  moduleRef: 'a975493e9f2141ec98379363d628540e8eb8880c71c6b147ef326164409b2fa1',
  buyerAuthority: false,
});

// A buyer-authority deployment is promoted here after its finalized instance
// and registry have been verified. Imported receipts cannot add to this list.
export const BUYER_AUTHORITY_DEPLOYMENT = null;

export const TRUSTED_DEPLOYMENTS = Object.freeze([LEGACY_V2_DEPLOYMENT, BUYER_AUTHORITY_DEPLOYMENT].filter(Boolean));
export const ACTIVE_DEPLOYMENT = BUYER_AUTHORITY_DEPLOYMENT ?? LEGACY_V2_DEPLOYMENT;
