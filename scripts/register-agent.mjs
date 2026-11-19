import { call } from './call.mjs';
const param = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]); // no uri, no hash, no external ref, 0 metadata entries
const hash = await call(12802, 'CIS-8004.register', param, 3, 0n, 20000n);
console.log('register submitted:', hash);
