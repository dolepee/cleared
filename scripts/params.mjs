// Prints the exact parameter bytes for the Cleared contract, so a deployment
// can be done from concordium-client without embedded schema.
//
//   node scripts/params.mjs init 12802 0
//   node scripts/params.mjs offer --token 1 --nonce 0 --price 1000000 --scope "paid-social:EU:30d" --expiry 2026-12-19T23:59:00Z
//   node scripts/params.mjs id 0

const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

const str = (s) => {
  const body = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
};

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? dflt : args[i + 1];
};

let out;
if (cmd === "init") {
  // InitParam is (registry: ContractAddress, registry_contract: String).
  out = Buffer.concat([
    u64(args[1] ?? 0),
    u64(args[2] ?? 0),
    str(flag("name", "CIS-8004")),
  ]);
} else if (cmd === "offer") {
  const hashByte = Number(flag("hash-byte", 0x11));
  out = Buffer.concat([
    u64(flag("token", 1)),
    u64(flag("nonce", 0)),
    Buffer.alloc(32, hashByte),
    str(flag("scope", "paid-social:EU:30d")),
    u64(flag("price", 1_000_000)),
    u64(Date.parse(flag("expiry", "2026-12-19T23:59:00Z"))),
  ]);
} else if (cmd === "id") {
  out = u64(args[1] ?? 0);
} else {
  console.error("usage: params.mjs init|offer|id [args]");
  process.exit(1);
}

console.log(out.toString("hex"));
