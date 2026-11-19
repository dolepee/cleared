import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
const c = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const cs = await c.getConsensusStatus();
const contract = { index: 12802n, subindex: 0n };
for (const id of [0n, 1n]) {
  const p = Buffer.alloc(8); p.writeBigUInt64LE(id);
  for (const method of ['CIS-8004.agentOf', 'CIS-8004.getAgentWalletNonce']) {
    try {
      const r = await c.invokeContract({ contract, method, parameter: p }, cs.bestBlock);
      const hex = r.returnValue ? Buffer.from(r.returnValue).toString('hex') : null;
      console.log(`token ${id} ${method}:`, r.tag, hex ? hex.slice(0, 140) : JSON.stringify(r.reason).slice(0, 80));
    } catch (e) { console.log(`token ${id} ${method}: ERR`, String(e.message).slice(0, 60)); }
  }
}
process.exit(0);
