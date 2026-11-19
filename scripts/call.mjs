// Generic contract update helper: call(contractIndex, receiveName, paramBuffer, nonce, amount)
import { AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Parameter } from '@concordium/web-sdk';
import { send } from './tx.mjs';

export async function call(index, name, paramBuffer, nonce, microCcd = 0n, energy = 20000n, account, credNum = 0) {
  const payload = {
    amount: CcdAmount.fromMicroCcd(microCcd),
    address: ContractAddress.create(index, 0),
    receiveName: ReceiveName.fromString(`${name.split('.')[0]}.${name.split('.')[1]}`),
    message: Parameter.fromBuffer(paramBuffer),
    maxContractExecutionEnergy: { value: energy },
  };
  return send(AccountTransactionType.Update, payload, nonce, account, credNum);
}
