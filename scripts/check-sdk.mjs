// Non-signing verification: the script dependencies resolve and import.
// No keys, no network writes, no account material.
const checks = [];
const { ConcordiumHdWallet } = await import('@concordium/web-sdk');
checks.push(['@concordium/web-sdk', typeof ConcordiumHdWallet?.fromHex === 'function']);
const nodeSdk = await import('@concordium/node-sdk');
checks.push(['@concordium/node-sdk', typeof nodeSdk.createConcordiumClient === 'function']);
const grpc = await import('@grpc/grpc-js');
checks.push(['@grpc/grpc-js', typeof grpc.credentials?.createSsl === 'function']);

let failed = false;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) failed = true;
}
if (failed) process.exit(1);
console.log('script dependencies import cleanly; nothing was signed');
