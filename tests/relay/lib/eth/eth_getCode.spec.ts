// SPDX-License-Identifier: Apache-2.0

import { ContractId } from '@hiero-ledger/sdk';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';

import { JsonRpcError, predefined } from '../../../../src/relay';
import constants from '../../../../src/relay/lib/constants';
import { CommonService } from '../../../../src/relay/lib/services';
import { RequestDetails } from '../../../../src/relay/lib/types';
import { overrideEnvsInMochaDescribe } from '../../helpers';
import {
  BLOCK_TS_AT_OR_AFTER_ACCOUNT,
  CONTRACT_ADDRESS_1,
  DEFAULT_CONTRACT,
  DEFAULT_HSS_SCHEDULE,
  DEFAULT_HTS_TOKEN,
  DEFAULT_NETWORK_FEES,
  DELEGATED_EOA_ADDRESS,
  EIP7702_DELEGATION_TARGET,
  HSS_SCHEDULE_ADDRESS,
  HTS_TOKEN_ADDRESS,
  MIRROR_NODE_DEPLOYED_BYTECODE,
  NO_TRANSACTIONS,
} from './eth-config';
import { generateEthTestEnv } from './eth-helpers';

use(chaiAsPromised);

function entityIdToEvmAddress(entityId: string): string {
  const pad = (num: string, n: number): string =>
    Number(num)
      .toString(16)
      .padStart(n * 2, '0');
  const [shardNum, realmNum, accountNum] = entityId.split('.');

  return `0x${pad(shardNum, 4)}${pad(realmNum, 8)}${pad(accountNum, 8)}`;
}

describe('@ethGetCode using MirrorNode', async function () {
  this.timeout(10000);
  const { restMock, ethImpl, cacheService } = generateEthTestEnv();
  const earlyBlockParams = ['0x0', '0x369ABF', 'earliest'];
  const otherValidBlockParams = [null, 'latest', 'pending', 'finalized', 'safe'];
  const invalidBlockParam = ['hedera', 'ethereum', '0xhbar', '0x369ABF369ABF369ABF'];

  const requestDetails = new RequestDetails({ requestId: 'eth_getCodeTest', ipAddress: '0.0.0.0' });

  overrideEnvsInMochaDescribe({ ETH_GET_TRANSACTION_COUNT_MAX_BLOCK_RANGE: 1 });

  this.beforeEach(async () => {
    // reset cache and restMock
    await cacheService.clear();
    restMock.reset();

    restMock.onGet('network/fees').reply(200, JSON.stringify(DEFAULT_NETWORK_FEES));

    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?limit=100`).reply(404, null);
    restMock.onGet(`tokens/0.0.${parseInt(CONTRACT_ADDRESS_1, 16)}`).reply(404, null);
    restMock.onGet(`schedules/0.0.${parseInt(CONTRACT_ADDRESS_1, 16)}`).reply(404, null);
    restMock.onGet(`contracts/${CONTRACT_ADDRESS_1}`).reply(200, JSON.stringify(DEFAULT_CONTRACT));
    restMock.onGet(`blocks?limit=1&order=desc`).reply(
      200,
      JSON.stringify({
        blocks: [
          {
            number: '0x555555',
            timestamp: {
              from: '1718000000',
              to: '1718000000',
            },
          },
        ],
      }),
    );
  });

  this.afterEach(() => {
    restMock.resetHandlers();
  });

  describe('eth_getCode', async function () {
    it('should return non cached value for not found contract', async () => {
      restMock.onGet(`contracts/${CONTRACT_ADDRESS_1}`).reply(404, JSON.stringify(DEFAULT_CONTRACT));
      const resNoCache = await ethImpl.getCode(CONTRACT_ADDRESS_1, null, requestDetails);
      const resCached = await ethImpl.getCode(CONTRACT_ADDRESS_1, null, requestDetails);
      expect(resNoCache).to.equal(constants.EMPTY_HEX);
      expect(resCached).to.equal(constants.EMPTY_HEX);
    });

    it('should return the runtime_bytecode from the mirror node', async () => {
      const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, null, requestDetails);
      expect(res).to.equal(MIRROR_NODE_DEPLOYED_BYTECODE);
    });

    it('should return empty bytecode if Mirror Node returns 404', async () => {
      restMock.onGet(`contracts/${CONTRACT_ADDRESS_1}`).reply(404, JSON.stringify(DEFAULT_CONTRACT));
      const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, null, requestDetails);
      expect(res).to.equal(constants.EMPTY_HEX);
    });

    it('should return empty bytecode if Mirror Node returns empty runtime_bytecode', async () => {
      restMock.onGet(`contracts/${CONTRACT_ADDRESS_1}`).reply(200, {
        ...DEFAULT_CONTRACT,
        runtime_bytecode: constants.EMPTY_HEX,
      });
      const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, null, requestDetails);
      expect(res).to.equal(constants.EMPTY_HEX);
    });

    it('should return delegation designator pointing to HTS for token address', async () => {
      restMock.onGet(`contracts/${HTS_TOKEN_ADDRESS}`).reply(404, JSON.stringify(null));
      restMock.onGet(`accounts/${HTS_TOKEN_ADDRESS}?limit=100`).reply(404, JSON.stringify(null));
      restMock.onGet(`tokens/0.0.${parseInt(HTS_TOKEN_ADDRESS, 16)}`).reply(200, JSON.stringify(DEFAULT_HTS_TOKEN));
      restMock.onGet(`schedules/0.0.${parseInt(HTS_TOKEN_ADDRESS, 16)}`).reply(404, JSON.stringify(null));
      const res = await ethImpl.getCode(HTS_TOKEN_ADDRESS, null, requestDetails);
      expect(res).to.be.equal(CommonService.getDelegationDesignator(constants.HTS_ADDRESS));
    });

    it('should return delegation designator pointing to HSS for schedule address', async () => {
      restMock.onGet(`contracts/${HSS_SCHEDULE_ADDRESS}`).reply(404, JSON.stringify(null));
      restMock.onGet(`accounts/${HSS_SCHEDULE_ADDRESS}?limit=100`).reply(404, JSON.stringify(null));
      restMock.onGet(`tokens/0.0.${parseInt(HSS_SCHEDULE_ADDRESS, 16)}`).reply(404, JSON.stringify(null));
      restMock
        .onGet(`schedules/0.0.${parseInt(HSS_SCHEDULE_ADDRESS, 16)}`)
        .reply(200, JSON.stringify(DEFAULT_HSS_SCHEDULE));
      const res = await ethImpl.getCode(HSS_SCHEDULE_ADDRESS, null, requestDetails);
      expect(res).to.be.equal(CommonService.getDelegationDesignator(constants.HSS_ADDRESS));
    });

    it('should return the static bytecode for address(0x167) call', async () => {
      restMock.onGet(`contracts/${constants.HTS_ADDRESS}`).reply(200, JSON.stringify(DEFAULT_CONTRACT));
      restMock.onGet(`accounts/${constants.HTS_ADDRESS}${NO_TRANSACTIONS}`).reply(404, JSON.stringify(null));

      const res = await ethImpl.getCode(constants.HTS_ADDRESS, null, requestDetails);
      expect(res).to.equal(constants.INVALID_EVM_INSTRUCTION);
    });

    it('should return the static bytecode for address(0x16b) call', async () => {
      restMock.onGet(`contracts/${constants.HSS_ADDRESS}`).reply(200, JSON.stringify(DEFAULT_CONTRACT));
      restMock.onGet(`accounts/${constants.HSS_ADDRESS}${NO_TRANSACTIONS}`).reply(404, JSON.stringify(null));

      const res = await ethImpl.getCode(constants.HSS_ADDRESS, null, requestDetails);
      expect(res).to.equal(constants.INVALID_EVM_INSTRUCTION);
    });

    earlyBlockParams.forEach((blockParam) => {
      it(`should return empty bytecode for early block param ${blockParam}`, async () => {
        const paramAsInt = blockParam === 'earliest' ? 0 : parseInt(blockParam, 16);
        restMock.onGet(`blocks/${paramAsInt}`).reply(
          200,
          JSON.stringify({
            timestamp: { to: '1532175203.847228000' },
          }),
        );
        const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, blockParam, requestDetails);
        expect(res).to.equal(constants.EMPTY_HEX);
      });
    });

    otherValidBlockParams.forEach((blockParam) => {
      it(`should return deployed bytecode for block param ${blockParam}`, async () => {
        const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, blockParam, requestDetails);
        expect(res).to.equal(MIRROR_NODE_DEPLOYED_BYTECODE);
      });
    });

    invalidBlockParam.forEach((blockParam) => {
      it(`should throw INVALID_PARAMETER JsonRpcError with invalid blockParam=${blockParam}`, async () => {
        try {
          await ethImpl.getCode(constants.HTS_ADDRESS, blockParam, requestDetails);
          expect(true).to.eq(false);
        } catch (error) {
          const expectedError = predefined.UNKNOWN_BLOCK(
            `The value passed is not a valid blockHash/blockNumber/blockTag value: ${blockParam}`,
          );
          const thrown = error as JsonRpcError;

          expect(thrown).to.exist;
          expect(thrown instanceof JsonRpcError);
          expect(thrown.code).to.eq(expectedError.code);
          expect(thrown.message).to.eq(expectedError.message);
        }
      });
    });

    it('should return empty bytecode for HTS token before creation block', async () => {
      const blockNumberBeforeCreation = '0x152a4aa';
      const blockToTimestamp = '1632175203.847228000';

      restMock.onGet(`tokens/0.0.${parseInt(HTS_TOKEN_ADDRESS, 16)}`).reply(
        200,
        JSON.stringify({
          ...DEFAULT_HTS_TOKEN,
          created_timestamp: '1632175205.855270000',
        }),
      );
      restMock.onGet(`schedules/0.0.${parseInt(HTS_TOKEN_ADDRESS, 16)}`).reply(404, JSON.stringify(null));
      restMock.onGet(`blocks/${parseInt(blockNumberBeforeCreation, 16)}`).reply(
        200,
        JSON.stringify({
          timestamp: { to: blockToTimestamp },
        }),
      );

      const res = await ethImpl.getCode(HTS_TOKEN_ADDRESS, blockNumberBeforeCreation, requestDetails);
      expect(res).to.equal(constants.EMPTY_HEX);
    });

    it('should return empty bytecode for contract before creation block', async () => {
      const blockNumberBeforeCreation = '0x152a4aa';
      const blockToTimestamp = '1632175203.847228000';
      const contractId = ContractId.fromEvmAddress(0, 0, CONTRACT_ADDRESS_1);

      restMock.onGet(`contracts/${contractId.toString()}`).reply(
        200,
        JSON.stringify({
          ...DEFAULT_CONTRACT,
          created_timestamp: '1632175205.855270000',
        }),
      );
      restMock.onGet(`blocks/${parseInt(blockNumberBeforeCreation, 16)}`).reply(
        200,
        JSON.stringify({
          timestamp: { to: blockToTimestamp },
        }),
      );

      const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, blockNumberBeforeCreation, requestDetails);
      expect(res).to.equal(constants.EMPTY_HEX);
    });

    it('should return delegation designator for HTS token after creation block', async () => {
      const blockNumberAfterCreation = '0x152a4ab';
      const blockToTimestamp = '1632175206.000000000';

      restMock.onGet(`tokens/0.0.${parseInt(HTS_TOKEN_ADDRESS, 16)}`).reply(
        200,
        JSON.stringify({
          ...DEFAULT_HTS_TOKEN,
          created_timestamp: '1632175205.855270000',
        }),
      );
      restMock.onGet(`schedules/0.0.${parseInt(HTS_TOKEN_ADDRESS, 16)}`).reply(404, JSON.stringify(null));

      restMock.onGet(`blocks/${parseInt(blockNumberAfterCreation, 16)}`).reply(
        200,
        JSON.stringify({
          timestamp: { to: blockToTimestamp },
        }),
      );

      const res = await ethImpl.getCode(HTS_TOKEN_ADDRESS, blockNumberAfterCreation, requestDetails);
      expect(res).to.be.equal(CommonService.getDelegationDesignator(constants.HTS_ADDRESS));
    });

    it('should throw error for invalid block number', async () => {
      const invalidBlockNumber = '0xinvalid';

      await expect(
        ethImpl.getCode(HTS_TOKEN_ADDRESS, invalidBlockNumber, requestDetails),
      ).to.eventually.be.rejectedWith(
        `The value passed is not a valid blockHash/blockNumber/blockTag value: ${invalidBlockNumber}`,
      );
    });

    describe('block that does not exist', () => {
      const LATEST_BLOCK_NUMBER = 100;

      const expectNotFound = async (blockParam: string): Promise<void> => {
        const expectedError = predefined.RESOURCE_NOT_FOUND(`block '${blockParam}'.`);

        await expect(ethImpl.getCode(HTS_TOKEN_ADDRESS, blockParam, requestDetails))
          .to.eventually.be.rejectedWith(JsonRpcError)
          .and.include({ code: expectedError.code, message: expectedError.message });
      };

      const entityLookups = (): string[] =>
        restMock.history.get
          .map((request) => request.url ?? '')
          .filter((url) => /^(contracts|accounts|tokens|schedules)\//.test(url));

      beforeEach(() => {
        restMock.onGet(`contracts/${HTS_TOKEN_ADDRESS}`).reply(404, null);
        restMock.onGet(`accounts/${HTS_TOKEN_ADDRESS}?limit=100`).reply(404, null);
        restMock.onGet(`tokens/0.0.${parseInt(HTS_TOKEN_ADDRESS, 16)}`).reply(200, JSON.stringify(DEFAULT_HTS_TOKEN));
        restMock.onGet(`schedules/0.0.${parseInt(HTS_TOKEN_ADDRESS, 16)}`).reply(404, null);
        restMock
          .onGet(`blocks?limit=1&order=desc`)
          .reply(200, JSON.stringify({ blocks: [{ number: LATEST_BLOCK_NUMBER, timestamp: { to: '1718000000' } }] }));
      });

      it('should return not found for a block number far beyond the latest block', async () => {
        await expectNotFound('0x1000000');
      });

      it('should return not found for a block number just beyond the latest block', async () => {
        const nextBlockNumber = `0x${(LATEST_BLOCK_NUMBER + 1).toString(16)}`;
        restMock.onGet(`blocks/${LATEST_BLOCK_NUMBER + 1}`).reply(404, null);

        await expectNotFound(nextBlockNumber);
      });

      it('should return not found for a block number the mirror node does not have', async () => {
        restMock.onGet('blocks/50').reply(404, null);

        await expectNotFound('0x32');
      });

      it('should return not found for the earliest block when the mirror node does not have it', async () => {
        restMock.onGet('blocks/0').reply(404, null);

        await expectNotFound('earliest');
      });

      it('should not look up the address for a block that does not exist', async () => {
        restMock.resetHistory();

        await expectNotFound('0x1000000');

        expect(entityLookups()).to.be.empty;
      });
    });

    describe('block hash', () => {
      const BLOCK_HASH = `0x${'ab'.repeat(32)}`;
      const createdSeconds = Math.floor(Number(DEFAULT_CONTRACT.created_timestamp));

      it('should return empty bytecode for a block hash before the contract was created', async () => {
        const blockEnd = `${createdSeconds - 1}.000000000`;
        restMock.onGet(`blocks/${BLOCK_HASH}`).reply(200, JSON.stringify({ timestamp: { to: blockEnd } }));

        const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, BLOCK_HASH, requestDetails);

        expect(res).to.equal(constants.EMPTY_HEX);
      });

      it('should return the bytecode for a block hash after the contract was created', async () => {
        const blockEnd = `${createdSeconds + 1}.000000000`;
        restMock.onGet(`blocks/${BLOCK_HASH}`).reply(200, JSON.stringify({ timestamp: { to: blockEnd } }));

        const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, BLOCK_HASH, requestDetails);

        expect(res).to.equal(MIRROR_NODE_DEPLOYED_BYTECODE);
      });
    });

    it('should return empty bytecode for contract when earliest block is queried', async () => {
      const blockToTimestamp = '1632175203.847228000';
      const contractId = ContractId.fromEvmAddress(0, 0, CONTRACT_ADDRESS_1);

      restMock.onGet(`contracts/${contractId.toString()}`).reply(
        200,
        JSON.stringify({
          ...DEFAULT_CONTRACT,
          created_timestamp: '1632175205.855270000',
        }),
      );
      restMock.onGet('blocks/0').reply(
        200,
        JSON.stringify({
          timestamp: { to: blockToTimestamp },
        }),
      );

      const res = await ethImpl.getCode(CONTRACT_ADDRESS_1, 'earliest', requestDetails);
      expect(res).to.equal(constants.EMPTY_HEX);
    });

    it('should return delegation designator for HTS when accountId has non-zero shard/realm', async function () {
      const accountId = '1.2.3';
      const addr = entityIdToEvmAddress(accountId);

      restMock.onGet(`contracts/${addr}`).reply(404, JSON.stringify(null));
      restMock.onGet(`accounts/${addr}?limit=100`).reply(404, JSON.stringify(null));
      restMock.onGet(`tokens/${accountId}`).reply(200, JSON.stringify(DEFAULT_HTS_TOKEN));
      restMock.onGet(`schedules/${accountId}`).reply(404, JSON.stringify(null));
      const res = await ethImpl.getCode(addr, null, requestDetails);
      expect(res).to.be.equal(CommonService.getDelegationDesignator(constants.HTS_ADDRESS));
    });

    it('should return EIP-7702 / HIP-1340 delegation designator when mirror account has delegation_address', async () => {
      restMock.onGet(`contracts/${DELEGATED_EOA_ADDRESS}`).reply(404, null);
      restMock.onGet(/tokens\/0\.0\.\d+/).reply(404, null);
      restMock.onGet(new RegExp(`accounts/${DELEGATED_EOA_ADDRESS}\\?`)).reply(
        200,
        JSON.stringify({
          account: '0.0.12345',
          evm_address: DELEGATED_EOA_ADDRESS,
          created_timestamp: '1718000000.000000000',
          delegation_address: EIP7702_DELEGATION_TARGET,
        }),
      );

      const res = await ethImpl.getCode(DELEGATED_EOA_ADDRESS, null, requestDetails);
      const expected =
        constants.EOA_DELEGATION_DESIGNATOR_PREFIX + EIP7702_DELEGATION_TARGET.replace(/^0x/i, '').toLowerCase();
      expect(res).to.equal(expected);
    });

    it('should return empty bytecode for account without delegation when not a contract or token', async () => {
      restMock.onGet(`contracts/${DELEGATED_EOA_ADDRESS}`).reply(404, null);
      restMock.onGet(/tokens\/0\.0\.\d+/).reply(404, null);
      restMock.onGet(new RegExp(`accounts/${DELEGATED_EOA_ADDRESS}\\?`)).reply(
        200,
        JSON.stringify({
          account: '0.0.12345',
          evm_address: DELEGATED_EOA_ADDRESS,
          created_timestamp: BLOCK_TS_AT_OR_AFTER_ACCOUNT,
        }),
      );

      const res = await ethImpl.getCode(DELEGATED_EOA_ADDRESS, null, requestDetails);
      expect(res).to.equal(constants.EMPTY_HEX);
    });

    it('should return empty bytecode when delegation_address is present but invalid', async () => {
      restMock.onGet(`contracts/${DELEGATED_EOA_ADDRESS}`).reply(404, null);
      restMock.onGet(/tokens\/0\.0\.\d+/).reply(404, null);
      restMock.onGet(new RegExp(`accounts/${DELEGATED_EOA_ADDRESS}\\?`)).reply(
        200,
        JSON.stringify({
          account: '0.0.12345',
          evm_address: DELEGATED_EOA_ADDRESS,
          created_timestamp: BLOCK_TS_AT_OR_AFTER_ACCOUNT,
          delegation_address: '0xbad',
        }),
      );

      const res = await ethImpl.getCode(DELEGATED_EOA_ADDRESS, null, requestDetails);
      expect(res).to.equal(constants.EMPTY_HEX);
    });
  });
});
