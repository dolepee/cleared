// Set these once the contract is deployed. Leave empty until then: the page
// says it is not deployed rather than pretending a purchase works.
window.CLEARED_CONFIG = {
  network: "testnet",
  contract: "<13087,0>",
  registry: "<12802,0>", // testnet CIS-8004, verified on chain
  // Filled in only from a verified on-chain grant, never by hand-waving.
  // grants: { clip: { offerId, buyer, paidMicroCcd, scope, grantedAt, expiry, transaction } },
  grants: {
    clip: {
      offerId: 0,
      buyer: "4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy",
      paidMicroCcd: 1000000,
      scope: "paid-social:EU:30d",
      grantedAt: "2026-11-19T15:37:06.939Z",
      expiry: "2026-12-19T15:37:06.939Z",
      assetHash:
        "a6f5294e3b41d19791f9fb307ddbaa7747b1911c70e714fbaf44be441a56d943",
      transaction:
        "5a7a744b80085412514f5cc23eb29d116d7baa11a0fa24a410a67d85c18c6e2f",
    },
  },
};
