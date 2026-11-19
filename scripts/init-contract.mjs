import { AccountTransactionType, ModuleReference, ContractName, CcdAmount, Parameter } from '@concordium/web-sdk';
import { send } from './tx.mjs';

const moduleHex = process.env.MODULE ?? '67026c29ba1863377e9a6682a664b9c4c2dc27cd67a974b90baf6ed453fe97ff';
const registryIndex = BigInt(process.env.REGISTRY_INDEX ?? '12802');
const registryName = process.env.REGISTRY_NAME ?? 'CIS-8004';

const head = Buffer.alloc(16);
head.writeBigUInt64LE(registryIndex, 0);
head.writeBigUInt64LE(0n, 8);
const nameBytes = Buffer.from(registryName, 'utf8');
const len = Buffer.alloc(4); len.writeUInt32LE(nameBytes.length);
const param = Buffer.concat([head, len, nameBytes]);

const payload = {
  amount: CcdAmount.zero(),
  moduleRef: ModuleReference.fromHexString(moduleHex),
  initName: ContractName.fromStringUnchecked('cleared'),
  param: Parameter.fromBuffer(param),
  maxContractExecutionEnergy: { value: 20000n },
};
const hash = await send(AccountTransactionType.InitContract, payload, BigInt(process.env.TX_NONCE ?? '6'));
console.log('init submitted:', hash);
