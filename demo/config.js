// Set these once the contract is deployed. Leave empty until then: the page
// says it is not deployed rather than pretending a purchase works.
window.CLEARED_CONFIG = {
  network: "testnet",
  contract: "<13087,0>",
  registry: "<12802,0>", // testnet CIS-8004, verified on chain
  // The preview starts with nothing bought. A grant appears only when the page
  // recovers it from this session's own finalized purchase: never shipped here,
  // never carried over from an earlier run.
  grants: {},
};
