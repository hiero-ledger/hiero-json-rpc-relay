// SPDX-License-Identifier: Apache-2.0

import type MockAdapter from 'axios-mock-adapter';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon, { stub } from 'sinon';

import { ConfigService } from '../../../../src/config-service/services';
import { predefined } from '../../../../src/relay';
import { numberTo0x } from '../../../../src/relay/formatters';
import { SDKClient } from '../../../../src/relay/lib/clients';
import type { ICacheClient } from '../../../../src/relay/lib/clients/cache/ICacheClient';
import constants from '../../../../src/relay/lib/constants';
import { type EthImpl } from '../../../../src/relay/lib/eth';
import { type AccountService } from '../../../../src/relay/lib/services';
import type HAPIService from '../../../../src/relay/lib/services/hapiService/hapiService';
import { RequestDetails } from '../../../../src/relay/lib/types';
import { type TransactionPoolService } from '../../../../src/relay/lib/types/transactionPool';
import RelayAssertions from '../../assertions';
import { defaultDetailedContractResults, mockData, overrideEnvsInMochaDescribe } from '../../helpers';
import { DEFAULT_NETWORK_FEES, NO_TRANSACTIONS } from './eth-config';
import { asSdkClientProvider, generateEthTestEnv } from './eth-helpers';

use(chaiAsPromised);

let sdkClientStub: sinon.SinonStubbedInstance<SDKClient>;
let getSdkClientStub: sinon.SinonStub;

describe('@ethGetTransactionCount eth_getTransactionCount spec', async function () {
  this.timeout(10000);
  const {
    restMock,
    hapiServiceInstance,
    ethImpl,
    cacheService,
    transactionPoolService,
  }: {
    restMock: MockAdapter;
    hapiServiceInstance: HAPIService;
    ethImpl: EthImpl;
    cacheService: ICacheClient;
    transactionPoolService: TransactionPoolService;
  } = generateEthTestEnv();

  const requestDetails = new RequestDetails({ requestId: 'eth_getTransactionCountTest', ipAddress: '0.0.0.0' });
  const blockNumber = mockData.blocks.blocks[2].number;
  const blockNumberHex = numberTo0x(blockNumber);
  const MOCK_ACCOUNT_ADDR = mockData.account.evm_address;

  const accountPath = `accounts/${MOCK_ACCOUNT_ADDR}${NO_TRANSACTIONS}`;
  const contractPath = `contracts/${MOCK_ACCOUNT_ADDR}`;
  const earliestBlockPath = `blocks?limit=1&order=asc`;
  const blockPath = `blocks/${blockNumber}`;
  const latestBlockPath = `blocks?limit=1&order=desc`;

  function sentResultsPath(address: string): string {
    return `contracts/results?from=${address}&timestamp=lte:${mockData.blocks.blocks[2].timestamp.to}&limit=${ConfigService.get('MIRROR_NODE_LIMIT_PARAM')}&order=desc&hbar=false`;
  }

  function sentResults(...results: object[]): string {
    return JSON.stringify({ results, links: { next: null } });
  }

  overrideEnvsInMochaDescribe({ ETH_GET_TRANSACTION_COUNT_MAX_BLOCK_RANGE: 1 });

  this.beforeEach(() => {
    restMock.onGet('network/fees').reply(200, JSON.stringify(DEFAULT_NETWORK_FEES));
    restMock.onGet(blockPath).reply(200, JSON.stringify(mockData.blocks.blocks[2]));
    restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));
    restMock.onGet(latestBlockPath).reply(
      202,
      JSON.stringify({
        blocks: [
          {
            ...mockData.blocks.blocks[2],
            number: blockNumber + constants.MAX_BLOCK_RANGE + 1,
          },
        ],
      }),
    );
    restMock.onGet(sentResultsPath(MOCK_ACCOUNT_ADDR)).reply(200, sentResults(defaultDetailedContractResults));
  });

  this.afterEach(async () => {
    getSdkClientStub.restore();
    restMock.resetHandlers();
    // reset cache and restMock
    await cacheService.clear();
    restMock.reset();
  });

  this.beforeAll(async () => {
    sdkClientStub = sinon.createStubInstance(SDKClient);
    getSdkClientStub = sinon.stub(asSdkClientProvider(hapiServiceInstance), 'getSDKClient').returns(sdkClientStub);
  });

  it('should return 0x0 nonce for latest block with not found account', async () => {
    restMock.onGet(contractPath).reply(404, JSON.stringify(mockData.notFound));
    restMock.onGet(accountPath).reply(404, JSON.stringify(mockData.notFound));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, 'latest', requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(constants.ZERO_HEX);
  });

  it('should return latest nonce for latest block but valid account', async () => {
    restMock.onGet(contractPath).reply(404, JSON.stringify(mockData.notFound));
    restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, 'latest', requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(numberTo0x(mockData.account.ethereum_nonce));
  });

  it('should return 0x0 nonce for block 0 consideration', async () => {
    restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, '0', requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(constants.ZERO_HEX);
  });

  it('should return 0x0 nonce for block 1 consideration', async () => {
    restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, '1', requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(constants.ZERO_HEX);
  });

  it('should return latest nonce for latest block', async () => {
    restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, constants.BLOCK_LATEST, requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(numberTo0x(mockData.account.ethereum_nonce));
  });

  it('should return latest nonce for finalized block', async () => {
    restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, constants.BLOCK_FINALIZED, requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(numberTo0x(mockData.account.ethereum_nonce));
  });

  it('should return latest nonce for latest block', async () => {
    restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, constants.BLOCK_SAFE, requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(numberTo0x(mockData.account.ethereum_nonce));
  });

  describe('ENABLE_TX_POOL = true', () => {
    overrideEnvsInMochaDescribe({ ENABLE_TX_POOL: true });
    it('should return pending nonce for pending block', async () => {
      const pendingTxs: number = 2;
      stub((ethImpl['accountService'] as AccountService)['transactionPoolService'], 'getPendingCount').resolves(
        pendingTxs,
      );
      restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));
      const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, constants.BLOCK_PENDING, requestDetails);
      expect(nonce).to.exist;
      expect(nonce).to.equal(numberTo0x(mockData.account.ethereum_nonce + pendingTxs));
    });

    after(() => {
      sinon.restore();
    });
  });

  it('should return 0x0 nonce for earliest block with valid block', async () => {
    restMock.onGet(earliestBlockPath).reply(200, JSON.stringify({ blocks: [mockData.blocks.blocks[0]] }));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, constants.BLOCK_EARLIEST, requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(constants.ZERO_HEX);
  });

  it('should throw error for earliest block with invalid block', async () => {
    restMock.onGet(earliestBlockPath).reply(200, JSON.stringify({ blocks: [] }));
    const args = [MOCK_ACCOUNT_ADDR, constants.BLOCK_EARLIEST, requestDetails];

    await RelayAssertions.assertRejection(
      predefined.INTERNAL_ERROR('No network blocks found'),
      ethImpl.getTransactionCount,
      true,
      ethImpl,
      args,
    );
  });

  it('should throw error for earliest block with non 0 or 1 block', async () => {
    restMock.onGet(earliestBlockPath).reply(200, JSON.stringify({ blocks: [mockData.blocks.blocks[2]] }));

    const args = [MOCK_ACCOUNT_ADDR, constants.BLOCK_EARLIEST, requestDetails];

    const errMessage = `Partial mirror node encountered, earliest block number is ${mockData.blocks.blocks[2].number}`;

    await RelayAssertions.assertRejection(
      predefined.INTERNAL_ERROR(errMessage),
      ethImpl.getTransactionCount,
      true,
      ethImpl,
      args,
    );
  });

  it('should return the nonce after the newest transaction the address sent for a historical numerical block', async () => {
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, blockNumberHex, requestDetails);

    expect(nonce).to.equal(numberTo0x(defaultDetailedContractResults.nonce + 1));
  });

  it('should throw error for account historical numerical block tag with missing block', async () => {
    restMock.onGet(blockPath).reply(404, JSON.stringify(mockData.notFound));

    const args = [MOCK_ACCOUNT_ADDR, blockNumberHex, requestDetails];

    await RelayAssertions.assertRejection(predefined.UNKNOWN_BLOCK(), ethImpl.getTransactionCount, true, ethImpl, args);
  });

  it('should throw error for account historical numerical block tag with error on latest block', async () => {
    restMock.onGet(blockPath).reply(404, JSON.stringify(mockData.notFound));
    restMock.onGet(latestBlockPath).reply(404, JSON.stringify(mockData.notFound));

    const args = [MOCK_ACCOUNT_ADDR, blockNumberHex, requestDetails];

    await RelayAssertions.assertRejection(predefined.UNKNOWN_BLOCK(), ethImpl.getTransactionCount, true, ethImpl, args);
  });

  it('should return valid nonce for historical numerical block close to latest', async () => {
    restMock.onGet(latestBlockPath).reply(
      202,
      JSON.stringify({
        blocks: [
          {
            ...mockData.blocks.blocks[2],
            number: blockNumber + 1,
          },
        ],
      }),
    );
    restMock.onGet(accountPath).reply(200, JSON.stringify(mockData.account));

    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, blockNumberHex, requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(numberTo0x(mockData.account.ethereum_nonce));
  });

  it('should return 0x0 for a historical numerical block when the address sent no transactions', async () => {
    restMock.onGet(sentResultsPath(MOCK_ACCOUNT_ADDR)).reply(200, sentResults());

    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, blockNumberHex, requestDetails);

    expect(nonce).to.equal(constants.ZERO_HEX);
  });

  it('should return the same nonce for the long-zero address as for the EVM alias', async () => {
    const longZeroAddress = '0x0000000000000000000000000000000000000409';
    restMock.onGet(sentResultsPath(longZeroAddress)).reply(200, sentResults(defaultDetailedContractResults));

    const aliasNonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, blockNumberHex, requestDetails);
    const longZeroNonce = await ethImpl.getTransactionCount(longZeroAddress, blockNumberHex, requestDetails);

    expect(longZeroNonce).to.equal(aliasNonce);
    expect(longZeroNonce).to.equal(numberTo0x(defaultDetailedContractResults.nonce + 1));
  });

  it('should skip a newest transaction with a null nonce', async () => {
    restMock
      .onGet(sentResultsPath(MOCK_ACCOUNT_ADDR))
      .reply(
        200,
        sentResults(
          { ...defaultDetailedContractResults, nonce: null },
          { ...defaultDetailedContractResults, nonce: 4 },
        ),
      );

    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, blockNumberHex, requestDetails);

    expect(nonce).to.equal(numberTo0x(5));
  });

  it('should skip a newest transaction rejected before execution', async () => {
    restMock
      .onGet(sentResultsPath(MOCK_ACCOUNT_ADDR))
      .reply(
        200,
        sentResults(
          { ...defaultDetailedContractResults, nonce: 9, result: 'WRONG_NONCE' },
          { ...defaultDetailedContractResults, nonce: 4 },
        ),
      );

    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, blockNumberHex, requestDetails);

    expect(nonce).to.equal(numberTo0x(5));
  });

  it('should throw for -1 invalid block tag', async () => {
    const args = [MOCK_ACCOUNT_ADDR, '-1', requestDetails];

    await RelayAssertions.assertRejection(predefined.UNKNOWN_BLOCK(), ethImpl.getTransactionCount, true, ethImpl, args);
  });

  it('should throw for invalid block tag', async () => {
    const args = [MOCK_ACCOUNT_ADDR, 'notablock', requestDetails];

    await RelayAssertions.assertRejection(predefined.UNKNOWN_BLOCK(), ethImpl.getTransactionCount, true, ethImpl, args);
  });

  it('should return 0x1 for pre-hip-729 contracts with nonce=null', async () => {
    restMock.onGet(accountPath).reply(200, JSON.stringify({ ...mockData.account, ethereum_nonce: null }));
    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, constants.BLOCK_LATEST, requestDetails);
    expect(nonce).to.exist;
    expect(nonce).to.equal(constants.ONE_HEX);
  });

  it('should return nonce when block hash is passed', async () => {
    const blockHash = mockData.blocks.blocks[2].hash;
    restMock.onGet(`blocks/${blockHash}`).reply(200, JSON.stringify(mockData.blocks.blocks[2]));

    const nonce = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, blockHash, requestDetails);

    expect(nonce).to.equal(numberTo0x(defaultDetailedContractResults.nonce + 1));
  });

  describe('getTransactionCounts (pending)', () => {
    const accountUrl = `accounts/${MOCK_ACCOUNT_ADDR}?transactions=false`;

    beforeEach(async () => {
      restMock.resetHandlers();
      restMock.onGet('network/fees').reply(200, JSON.stringify({}));
    });

    afterEach(async () => {
      sinon.restore();
      restMock.resetHandlers();
    });

    it('uses transactionPoolService counts when confirmedCount is available (no MN call needed)', async () => {
      const confirmed = 5;
      const pending = 3;

      const getConfirmedStub = sinon.stub(transactionPoolService, 'getConfirmedCount').resolves(confirmed);
      const getPendingStub = sinon.stub(transactionPoolService, 'getPendingCount').resolves(pending);

      restMock.onGet(accountUrl).reply(404, JSON.stringify(mockData.notFound));

      const result = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, 'pending', requestDetails);

      expect(result).to.equal(numberTo0x(confirmed + pending));
      expect(getConfirmedStub.calledOnceWithExactly(MOCK_ACCOUNT_ADDR)).to.be.true;
      expect(getPendingStub.calledOnceWithExactly(MOCK_ACCOUNT_ADDR)).to.be.true;
    });

    it('falls back to MN: account not found -> confirmed=0 then add pending', async () => {
      const pending = 2;

      sinon.stub(transactionPoolService, 'getConfirmedCount').resolves(null);
      sinon.stub(transactionPoolService, 'getPendingCount').resolves(pending);

      restMock.onGet(accountUrl).reply(404, JSON.stringify(mockData.notFound));

      const result = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, 'pending', requestDetails);

      expect(result).to.equal(numberTo0x(pending));
    });

    it('falls back to MN: account found with null ethereum_nonce -> treat confirmed as 1', async () => {
      const pending = 4;

      sinon.stub(transactionPoolService, 'getConfirmedCount').resolves(null);
      sinon.stub(transactionPoolService, 'getPendingCount').resolves(pending);

      const accountWithNullNonce = { ...mockData.account, ethereum_nonce: null };
      restMock.onGet(accountUrl).reply(200, JSON.stringify(accountWithNullNonce));

      const result = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, 'pending', requestDetails);

      expect(result).to.equal(numberTo0x(1 + pending));
    });

    it('falls back to MN: account found with numeric ethereum_nonce -> use that confirmed value', async () => {
      const pending = 1;
      const ethereumNonce = 7;

      sinon.stub(transactionPoolService, 'getConfirmedCount').resolves(null);
      sinon.stub(transactionPoolService, 'getPendingCount').resolves(pending);

      const accountWithNonce = { ...mockData.account, ethereum_nonce: ethereumNonce };
      restMock.onGet(accountUrl).reply(200, JSON.stringify(accountWithNonce));

      const result = await ethImpl.getTransactionCount(MOCK_ACCOUNT_ADDR, 'pending', requestDetails);

      expect(result).to.equal(numberTo0x(ethereumNonce + pending));
    });
  });
});
