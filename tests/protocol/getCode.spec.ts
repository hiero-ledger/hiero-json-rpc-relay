// SPDX-License-Identifier: Apache-2.0

import { ContractId } from '@hiero-ledger/sdk';
import { expect } from 'chai';
import { ethers } from 'ethers';

import { numberTo0x } from '../../src/relay/formatters';
import relayConstants from '../../src/relay/lib/constants';
import { CommonService } from '../../src/relay/lib/services';
import type MirrorClient from '../server/clients/mirrorClient';
import type RelayClient from '../server/clients/relayClient';
import type ServicesClient from '../server/clients/servicesClient';
import basicContractJson from '../server/contracts/Basic.json';
import TokenCreateJson from '../server/contracts/TokenCreateContract.json';
import Address from '../server/helpers/constants';
import Helper from '../server/helpers/constants';
import RelayCalls from '../server/helpers/constants';
import constants from '../server/helpers/constants';
import { Utils } from '../server/helpers/utils';
import { type AliasAccount } from '../server/types/AliasAccount';
import { ALL_PROTOCOL_CLIENTS } from './helpers/protocolClient';

describe('@release @protocol-acceptance @protocol-acceptance-contract-service eth_getCode', async function () {
  this.timeout(240 * 1000);
  const METHOD_NAME = 'eth_getCode';

  // @ts-ignore
  const {
    mirrorNode,
    relay,
    servicesNode,
    initialBalance,
  }: {
    mirrorNode: MirrorClient;
    relay: RelayClient;
    servicesNode: ServicesClient;
    initialBalance: string;
  } = global;

  const accounts: AliasAccount[] = [];
  let basicContractAddress: string;
  let mainContractAddress: string;
  let NftHTSTokenContractAddress: string;
  let blockBeforeContractCreation: number;

  async function createNftHTSToken(account: AliasAccount): Promise<string> {
    const main = new ethers.Contract(mainContractAddress, TokenCreateJson.abi, accounts[0].wallet);
    const tx = await main.getFunction('createNonFungibleTokenPublic')(account.wallet.address, {
      value: BigInt('30000000000000000000'),
      ...Helper.GAS.LIMIT_5_000_000,
    });
    const receipt = await tx.wait();
    if (receipt === null) {
      throw new Error('createNonFungibleTokenPublic did not produce a receipt');
    }
    await relay.pollForValidTransactionReceipt(receipt.hash);

    const { tokenAddress } = (receipt.logs as ethers.EventLog[]).filter(
      (e) => e.fragment?.name === RelayCalls.HTS_CONTRACT_EVENTS.CreatedToken,
    )[0].args;

    return tokenAddress;
  }

  before(async () => {
    accounts.push(...(await Utils.createMultipleAliasAccounts(mirrorNode, global.accounts[0], 4, initialBalance)));
    global.accounts.push(...accounts);

    const basicContract = await Utils.deployContract(
      basicContractJson.abi,
      basicContractJson.bytecode,
      accounts[0].wallet,
    );
    basicContractAddress = basicContract.target as string;

    blockBeforeContractCreation = (await mirrorNode.get(`/blocks?limit=1&order=desc`)).blocks[0].number;

    const mainContract = await Utils.deployContract(TokenCreateJson.abi, TokenCreateJson.bytecode, accounts[3].wallet);
    mainContractAddress = mainContract.target as string;

    const accountWithContractIdKey = await servicesNode.createAccountWithContractIdKey(
      ContractId.fromEvmAddress(0, 0, mainContractAddress),
      60,
      relay.provider,
    );
    NftHTSTokenContractAddress = await createNftHTSToken(accountWithContractIdKey);
  });

  after(async () => {
    if (global?.socketServer) {
      expect(global.socketServer._connections).to.eq(0);
    }
  });

  for (const client of ALL_PROTOCOL_CLIENTS) {
    describe(client.label, () => {
      it('should execute "eth_getCode" for hts token', async () => {
        const res = (await client.call(METHOD_NAME, [NftHTSTokenContractAddress, 'latest'])) as string;
        expect(res).to.be.equal(CommonService.getDelegationDesignator(relayConstants.HTS_ADDRESS));
      });

      it('@release should return empty bytecode for HTS token when a block earlier than the token creation is passed', async () => {
        const earlierBlock = numberTo0x(blockBeforeContractCreation);
        const res = (await client.call(METHOD_NAME, [NftHTSTokenContractAddress, earlierBlock])) as string;
        expect(res).to.equal(constants.EMPTY_HEX);
      });

      it('@release should return empty bytecode for contract when a block earlier than the contract creation is passed', async () => {
        const earlierBlock = numberTo0x(blockBeforeContractCreation);
        const res = (await client.call(METHOD_NAME, [mainContractAddress, earlierBlock])) as string;
        expect(res).to.equal(constants.EMPTY_HEX);
      });

      it('should return an error when "eth_getCode" is called with a block number beyond the latest block', async () => {
        const latestBlock = (await mirrorNode.get(`/blocks?limit=1&order=desc`)).blocks[0];
        const futureBlock = numberTo0x(latestBlock.number + 100);
        const response = await client.callRaw(METHOD_NAME, [basicContractAddress, futureBlock]);

        expect(response.error).to.exist;
        expect(response.error!.code).to.eq(-32001);
        expect(response.error!.message).to.include(`Requested resource not found. block '${futureBlock}'.`);
      });

      it('@release should execute "eth_getCode" for contract evm_address', async () => {
        const res = (await client.call(METHOD_NAME, [basicContractAddress, 'latest'])) as string;
        expect(res).to.eq(basicContractJson.deployedBytecode);
      });

      it('@release should execute "eth_getCode" for contract with id converted to evm_address', async () => {
        const mirrorNodeContractRes = await mirrorNode.get(`/contracts/${basicContractAddress}`);
        const contractId = ContractId.fromString(mirrorNodeContractRes.contract_id);
        const res = (await client.call(METHOD_NAME, [`0x${contractId.toEvmAddress()}`, 'latest'])) as string;
        expect(res).to.eq(basicContractJson.deployedBytecode);
      });

      it('should return 0x0 for non-existing contract on eth_getCode', async () => {
        const res = (await client.call(METHOD_NAME, [Address.NON_EXISTING_ADDRESS, 'latest'])) as string;
        expect(res).to.eq(constants.EMPTY_HEX);
      });

      it('should return 0x0 for account evm_address on eth_getCode', async () => {
        const evmAddress = Utils.idToEvmAddress(accounts[2].accountId.toString());
        const res = (await client.call(METHOD_NAME, [evmAddress, 'latest'])) as string;
        expect(res).to.eq(constants.EMPTY_HEX);
      });

      it('should return 0x0 for account alias on eth_getCode', async () => {
        const alias = Utils.idToEvmAddress(accounts[2].accountId.toString());
        const res = (await client.call(METHOD_NAME, [alias, 'latest'])) as string;
        expect(res).to.eq(constants.EMPTY_HEX);
      });

      // Issue # 2619 https://github.com/hiero-ledger/hiero-json-rpc-relay/issues/2619
      // Refactor to consider HIP-868
      xit('should not return contract bytecode after sefldestruct', async () => {
        const bytecodeBefore = (await client.call(METHOD_NAME, [basicContractAddress, 'latest'])) as string;
        // When this test is un-skipped, re-add the selfdestruct call here using a fresh
        // ethers.Contract handle:
        //   const basic = new ethers.Contract(basicContractAddress, basicContractJson.abi, accounts[0].wallet);
        //   await (basic as any).destroy();
        // Skipped pending #2619 / HIP-868.
        const bytecodeAfter = (await client.call(METHOD_NAME, [basicContractAddress, 'latest'])) as string;
        expect(bytecodeAfter).to.not.eq(bytecodeBefore);
        expect(bytecodeAfter).to.eq('0x');
      });
    });
  }
});
