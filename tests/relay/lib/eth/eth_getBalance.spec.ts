// SPDX-License-Identifier: Apache-2.0

import type MockAdapter from 'axios-mock-adapter';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import { predefined } from '../../../../src/relay';
import { numberTo0x } from '../../../../src/relay/formatters';
import { type MirrorNodeClient } from '../../../../src/relay/lib/clients';
import type { ICacheClient } from '../../../../src/relay/lib/clients/cache/ICacheClient';
import constants from '../../../../src/relay/lib/constants';
import { type EthImpl } from '../../../../src/relay/lib/eth';
import { type AccountService, type CommonService } from '../../../../src/relay/lib/services';
import { RequestDetails } from '../../../../src/relay/lib/types';
import { buildCryptoTransferTransaction, mockWorkersPool, overrideEnvsInMochaDescribe } from '../../helpers';
import {
  BLOCK_TIMESTAMP,
  BLOCK_ZERO,
  BLOCKS_LIMIT_ORDER_URL,
  CONTRACT_ADDRESS_1,
  CONTRACT_ID_1,
  DEF_BALANCE,
  DEF_HEX_BALANCE,
  DEFAULT_BLOCK,
  DEFAULT_NETWORK_FEES,
  MOCK_BALANCE_RES,
  MOCK_BLOCK_NUMBER_1000_RES,
  MOCK_BLOCKS_FOR_BALANCE_RES,
  NOT_FOUND_RES,
  TINYBAR_TO_WEIBAR_COEF_BIGINT,
} from './eth-config';
import { balancesByAccountIdByTimestampURL, generateEthTestEnv } from './eth-helpers';

use(chaiAsPromised);

describe('@ethGetBalance using MirrorNode', async function () {
  this.timeout(10000);

  const {
    restMock,
    ethImpl,
    cacheService,
    commonService,
    mirrorNodeInstance,
  }: {
    restMock: MockAdapter;
    ethImpl: EthImpl;
    cacheService: ICacheClient;
    commonService: CommonService;
    mirrorNodeInstance: MirrorNodeClient;
  } = generateEthTestEnv();

  const requestDetails = new RequestDetails({ requestId: 'eth_getBalanceTest', ipAddress: '0.0.0.0' });

  const accountService = ethImpl['accountService'] as AccountService;

  overrideEnvsInMochaDescribe({ ETH_GET_TRANSACTION_COUNT_MAX_BLOCK_RANGE: 1 });

  before(async () => {
    await mockWorkersPool(mirrorNodeInstance, commonService, cacheService);
  });

  beforeEach(async () => {
    // reset cache and restMock
    await cacheService.clear();
    restMock.reset();

    restMock.onGet('network/fees').reply(200, JSON.stringify(DEFAULT_NETWORK_FEES));
  });

  afterEach(() => {
    restMock.resetHandlers();
  });

  it('should return balance from mirror node', async () => {
    restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(200, JSON.stringify(MOCK_BLOCK_NUMBER_1000_RES));
    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?transactions=false`).reply(200, JSON.stringify(MOCK_BALANCE_RES));

    const resBalance = await ethImpl.getBalance(CONTRACT_ADDRESS_1, 'latest', requestDetails);
    expect(resBalance).to.equal(DEF_HEX_BALANCE);
  });

  it('should return balance from mirror node with block number passed as param the same as latest', async () => {
    const blockNumber = '0x2710';
    restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(200, JSON.stringify(MOCK_BLOCKS_FOR_BALANCE_RES));
    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?transactions=false`).reply(200, JSON.stringify(MOCK_BALANCE_RES));

    const resBalance = await ethImpl.getBalance(CONTRACT_ADDRESS_1, blockNumber, requestDetails);
    expect(resBalance).to.equal(DEF_HEX_BALANCE);
  });

  it('should return balance from mirror node with block hash passed as param the same as latest', async () => {
    const blockHash = '0x43da6a71f66d6d46d2b487c8231c04f01b3ba3bd91d165266d8eb39de3c0152b';
    restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(200, JSON.stringify(MOCK_BLOCKS_FOR_BALANCE_RES));
    restMock.onGet(`blocks/${blockHash}`).reply(
      200,
      JSON.stringify({
        number: 10000,
      }),
    );
    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?transactions=false`).reply(200, JSON.stringify(MOCK_BALANCE_RES));

    const resBalance = await ethImpl.getBalance(CONTRACT_ADDRESS_1, blockHash, requestDetails);
    expect(resBalance).to.equal(DEF_HEX_BALANCE);
  });

  it('should return balance from mirror node with block number passed as param, one behind latest', async () => {
    const blockNumber = '0x270F';
    restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(200, JSON.stringify(MOCK_BLOCKS_FOR_BALANCE_RES));
    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?transactions=false`).reply(200, JSON.stringify(MOCK_BALANCE_RES));

    const resBalance = await ethImpl.getBalance(CONTRACT_ADDRESS_1, blockNumber, requestDetails);
    expect(resBalance).to.equal(DEF_HEX_BALANCE);
  });

  it('should return balance from mirror node with block hash passed as param, one behind latest', async () => {
    const blockHash = '0x43da6a71f66d6d46d2b487c8231c04f01b3ba3bd91d165266d8eb39de3c0152b';
    restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(200, JSON.stringify(MOCK_BLOCKS_FOR_BALANCE_RES));
    restMock.onGet(`blocks/${blockHash}`).reply(
      200,
      JSON.stringify({
        number: 9998,
        timestamp: {
          from: '1651550386',
        },
      }),
    );

    restMock.onGet(balancesByAccountIdByTimestampURL(CONTRACT_ADDRESS_1, '1651550386')).reply(
      200,
      JSON.stringify({
        account: CONTRACT_ADDRESS_1,
        balances: [
          {
            balance: DEF_BALANCE,
          },
        ],
      }),
    );

    const resBalance = await ethImpl.getBalance(CONTRACT_ADDRESS_1, blockHash, requestDetails);
    expect(resBalance).to.equal(DEF_HEX_BALANCE);
  });

  it('should return an error for a block number beyond the latest block and not cache it', async () => {
    let latestBlockNumber = 10000;
    restMock
      .onGet(BLOCKS_LIMIT_ORDER_URL)
      .reply(() => [
        200,
        JSON.stringify({ blocks: [{ ...MOCK_BLOCKS_FOR_BALANCE_RES.blocks[0], number: latestBlockNumber }] }),
      ]);
    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?transactions=false`).reply(200, JSON.stringify(MOCK_BALANCE_RES));

    // 0x2711 === 10001, one beyond the latest block
    await expect(ethImpl.getBalance(CONTRACT_ADDRESS_1, '0x2711', requestDetails)).to.be.rejectedWith(
      predefined.REQUEST_BEYOND_HEAD_BLOCK(10001, 10000).message,
    );

    // once the block is produced, the same call is answered instead of returning a cached error or balance
    latestBlockNumber = 10001;
    const balance = await ethImpl.getBalance(CONTRACT_ADDRESS_1, '0x2711', requestDetails);

    expect(balance).to.equal(DEF_HEX_BALANCE);
  });

  it('should return balance from consensus node', async () => {
    restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(200, JSON.stringify(MOCK_BLOCK_NUMBER_1000_RES));
    restMock.onGet(`contracts/${CONTRACT_ADDRESS_1}`).reply(200, JSON.stringify(null));
    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?transactions=false`).reply(404, JSON.stringify(NOT_FOUND_RES));

    const resBalance = await ethImpl.getBalance(CONTRACT_ADDRESS_1, 'latest', requestDetails);
    expect(resBalance).to.equal(constants.ZERO_HEX);
  });

  it('should return cached balance for a specific block number if mirror node is unavailable', async () => {
    const blockNumber = '0x1';
    restMock.onGet('blocks/1').reply(200, JSON.stringify(DEFAULT_BLOCK));

    restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(
      200,
      JSON.stringify({
        blocks: [
          {
            number: 3,
            timestamp: {
              from: `${BLOCK_TIMESTAMP}.060890919`,
              to: '1651560389.060890949',
            },
          },
        ],
      }),
    );

    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?limit=100`).reply(
      200,
      JSON.stringify({
        account: CONTRACT_ADDRESS_1,
        balance: {
          balance: DEF_BALANCE,
        },
        transactions: [
          buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${BLOCK_TIMESTAMP}.002391010` }),
          buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: `${BLOCK_TIMESTAMP}.002392003` }),
          buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 25, { timestamp: `${BLOCK_TIMESTAMP}.980350003` }),
        ],
        links: {
          next: null,
        },
      }),
    );

    const resNoCache = await ethImpl.getBalance(CONTRACT_ADDRESS_1, blockNumber, requestDetails);

    restMock.onGet(`accounts/${CONTRACT_ADDRESS_1}?limit=100`).reply(404, JSON.stringify(NOT_FOUND_RES));

    const resCached = await ethImpl.getBalance(CONTRACT_ADDRESS_1, blockNumber, requestDetails);
    expect(resNoCache).to.equal(DEF_HEX_BALANCE);
    expect(resCached).to.equal(DEF_HEX_BALANCE);
  });

  describe('with blockNumberOrTag filter', async function () {
    const balance1 = 99960581131;
    const balance2 = 99960581132;
    const balance3 = 99960581133;
    const timestamp1 = 1651550386;
    const timestamp2 = 1651560286;
    const timestamp3 = 1651560386;
    const timestamp4 = 1651561386;

    const hexBalance1 = numberTo0x(BigInt(balance1) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
    const hexBalance3 = numberTo0x(BigInt(balance3) * TINYBAR_TO_WEIBAR_COEF_BIGINT);

    const latestBlock = {
      ...DEFAULT_BLOCK,
      number: 4,
      timestamp: {
        from: `${timestamp3}.060890949`,
        to: `${timestamp4}.060890949`,
      },
    };

    const recentBlock = {
      ...DEFAULT_BLOCK,
      number: 2,
      timestamp: {
        from: `${timestamp2}.060890949`,
        to: `${timestamp3}.060890949`,
      },
    };

    const earlierBlock = {
      ...DEFAULT_BLOCK,
      number: 1,
      timestamp: {
        from: `${timestamp1}.060890949`,
        to: `${timestamp2}.060890949`,
      },
    };

    beforeEach(async () => {
      restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(200, JSON.stringify({ blocks: [latestBlock] }));
      restMock.onGet(`blocks/3`).reply(200, JSON.stringify(DEFAULT_BLOCK));
      restMock.onGet(`blocks/0`).reply(200, JSON.stringify(BLOCK_ZERO));
      restMock.onGet(`blocks/2`).reply(200, JSON.stringify(recentBlock));
      restMock.onGet(`blocks/1`).reply(200, JSON.stringify(earlierBlock));

      restMock.onGet(`accounts/${CONTRACT_ID_1}?transactions=false`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: `${timestamp4}.060890949`,
          },
          transactions: [],
        }),
      );

      restMock.onGet(balancesByAccountIdByTimestampURL(CONTRACT_ID_1, earlierBlock.timestamp.from)).reply(
        200,
        JSON.stringify({
          timestamp: `${timestamp1}.060890949`,
          balances: [
            {
              account: CONTRACT_ID_1,
              balance: balance1,
              tokens: [],
            },
          ],
          links: {
            next: null,
          },
        }),
      );

      restMock.onGet(balancesByAccountIdByTimestampURL(CONTRACT_ID_1, recentBlock.timestamp.from)).reply(
        200,
        JSON.stringify({
          timestamp: `${timestamp2}.060890949`,
          balances: [
            {
              account: CONTRACT_ID_1,
              balance: balance2,
              tokens: [],
            },
          ],
          links: {
            next: null,
          },
        }),
      );

      restMock.onGet(balancesByAccountIdByTimestampURL(CONTRACT_ID_1)).reply(
        200,
        JSON.stringify({
          timestamp: `${timestamp4}.060890949`,
          balances: [
            {
              account: CONTRACT_ID_1,
              balance: balance3,
              tokens: [],
            },
          ],
          links: {
            next: null,
          },
        }),
      );

      restMock.onGet(balancesByAccountIdByTimestampURL(CONTRACT_ID_1, BLOCK_ZERO.timestamp.from)).reply(
        200,
        JSON.stringify({
          timestamp: null,
          balances: [],
          links: {
            next: null,
          },
        }),
      );
    });

    it('latest', async () => {
      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, 'latest', requestDetails);
      expect(resBalance).to.equal(hexBalance3);
    });

    it('finalized', async () => {
      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, 'finalized', requestDetails);
      expect(resBalance).to.equal(hexBalance3);
    });

    it('safe', async () => {
      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, 'safe', requestDetails);
      expect(resBalance).to.equal(hexBalance3);
    });

    it('earliest', async () => {
      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, 'earliest', requestDetails);
      expect(resBalance).to.equal('0x0');
    });

    it('pending', async () => {
      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, 'pending', requestDetails);
      expect(resBalance).to.equal(hexBalance3);
    });

    it('blockNumber is in the latest 15 minutes and the block.timstamp.to is later than the consensus transactions timestamps', async () => {
      const fromTimestamp = '1651560934';
      const toTimestamp = '1651560935';
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 2,
        timestamp: {
          from: `${fromTimestamp}.002391003`,
          to: `${toTimestamp}.980351003`,
        },
      };

      restMock.onGet(`blocks/2`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));

      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: `${BLOCK_TIMESTAMP}.060890960`,
          },
          transactions: [
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${fromTimestamp}.002391010` }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: `${fromTimestamp}.002392003` }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 25, { timestamp: `${fromTimestamp}.980350003` }),
          ],
          links: {
            next: null,
          },
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '2', requestDetails);
      const historicalBalance = numberTo0x(BigInt(balance3) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
      expect(resBalance).to.equal(historicalBalance);
    });

    it('blockNumber is not in the latest 15 minutes', async () => {
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: `${timestamp4}.060890949`,
          },
          transactions: [],
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '1', requestDetails);
      expect(resBalance).to.equal(hexBalance1);
    });

    it('blockNumber is in the latest 15 minutes and there have been several debit transactions with consensus.timestamps greater the block.timestamp.to', async () => {
      const blockTimestamp = '1651560900';
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 2,
        timestamp: {
          from: '1651560899.060890921',
          to: `${blockTimestamp}.060890941`,
        },
      };
      restMock.onGet(`blocks/2`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: `${blockTimestamp}.060890960`,
          },
          transactions: [
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${blockTimestamp}.060890954` }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: `${blockTimestamp}.060890953` }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 25, { timestamp: `${blockTimestamp}.060890952` }),
          ],
          links: {
            next: null,
          },
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '2', requestDetails);
      const historicalBalance = numberTo0x(BigInt(balance3 - 175) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
      expect(resBalance).to.equal(historicalBalance);
    });

    it('blockNumber is in the latest 15 minutes and there have been several credit transactions with consensus.timestamps greater the block.timestamp.to', async () => {
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 2,
        timestamp: {
          from: '1651560899.060890921',
          to: '1651560900.060890941',
        },
      };

      restMock.onGet(`blocks/2`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: `${timestamp4}.060890960`,
          },
          transactions: [
            buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 100, { timestamp: '1651561386.060890954' }),
            buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 50, { timestamp: '1651561386.060890953' }),
            buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 25, { timestamp: '1651561386.060890952' }),
          ],
          links: {
            next: null,
          },
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '2', requestDetails);
      const historicalBalance = numberTo0x(BigInt(balance3 + 175) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
      expect(resBalance).to.equal(historicalBalance);
    });

    it('blockNumber is in the latest 15 minutes and there have been mixed credit and debit transactions with consensus.timestamps greater the block.timestamp.to', async () => {
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 2,
        timestamp: {
          from: '1651560899.060890921',
          to: '1651560900.060890941',
        },
      };

      restMock.onGet(`blocks/2`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: `${timestamp4}.060890960`,
          },
          transactions: [
            buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 100, { timestamp: '1651561386.060890954' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: '1651561386.060890953' }),
            buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 25, { timestamp: '1651561386.060890952' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 10, { timestamp: '1651561386.060890951' }),
          ],
          links: {
            next: null,
          },
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '2', requestDetails);
      const historicalBalance = numberTo0x(BigInt(balance3 + 65) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
      expect(resBalance).to.equal(historicalBalance);
    });

    it('blockNumber is in the latest 15 minutes and there have been mixed credit and debit transactions and a next pagination with a timestamp less than the block.timestamp.to', async () => {
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 1,
        timestamp: {
          from: '1651550584.060890921',
          to: '1651550585.060890941',
        },
      };
      restMock.onGet(`blocks/1`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: '1651550587.060890941',
          },
          transactions: [
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: '1651550587.060890964' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 55, { timestamp: '1651550587.060890958' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: '1651550587.060890953' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 25, { timestamp: '1651550587.060890952' }),
          ],
          links: {
            next: `/api/v1/accounts/${CONTRACT_ID_1}?limit=100&timestamp=lt:1651550575.060890941`,
          },
        }),
      );

      restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(
        200,
        JSON.stringify({
          blocks: [
            {
              ...DEFAULT_BLOCK,
              number: 4,
              timestamp: {
                from: '1651550595.060890941',
                to: '1651550597.060890941',
              },
            },
          ],
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '1', requestDetails);
      const historicalBalance = numberTo0x(BigInt(balance3 - 230) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
      expect(resBalance).to.equal(historicalBalance);
    });

    it('blockNumber is in the latest 15 minutes with debit transactions and a next pagination with a timestamp greater than the block.timestamp.to', async () => {
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 1,
        timestamp: {
          from: '1651550564.060890921',
          to: '1651550565.060890941',
        },
      };

      restMock.onGet(`blocks/1`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: '1651550587.060890941',
          },
          transactions: [
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: '1651550587.060890964' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 55, { timestamp: '1651550587.060890958' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: '1651550587.060890953' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 25, { timestamp: '1651550587.060890952' }),
          ],
          links: {
            next: `/api/v1/accounts/${CONTRACT_ID_1}?limit=100&timestamp=lt:1651550575.060890941`,
          },
        }),
      );

      restMock
        .onGet(
          `accounts/${CONTRACT_ID_1}?limit=100&timestamp=lt:1651550575.060890941&timestamp=gte:1651550565.060890941`,
        )
        .reply(
          200,
          JSON.stringify({
            account: CONTRACT_ID_1,
            balance: {
              balance: balance3,
              timestamp: '1651550587.060890941',
            },
            transactions: [
              buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 200, { timestamp: '1651550574.060890964' }),
              buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: '1651550573.060890958' }),
            ],
            links: {
              next: null,
            },
          }),
        );

      const latestBlock = {
        ...DEFAULT_BLOCK,
        number: 4,
        timestamp: {
          from: '1651550595.060890941',
          to: '1651550597.060890941',
        },
      };

      restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(
        200,
        JSON.stringify({
          blocks: [latestBlock],
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '1', requestDetails);
      const historicalBalance = numberTo0x(BigInt(balance3 - 480) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
      expect(resBalance).to.equal(historicalBalance);
    });

    it('blockNumber is in the latest 15 minutes with credit and debit transactions and a next pagination with a timestamp greater than the block.timestamp.to', async () => {
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 1,
        timestamp: {
          from: '1651550564.060890921',
          to: '1651550565.060890941',
        },
      };
      restMock.onGet(`blocks/1`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: '1651550587.060890941',
          },
          transactions: [
            buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 100, { timestamp: '1651550587.060890964' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 55, { timestamp: '1651550587.060890958' }),
            buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 50, { timestamp: '1651550587.060890953' }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 25, { timestamp: '1651550587.060890952' }),
          ],
          links: {
            next: `/api/v1/accounts/${CONTRACT_ID_1}?limit=100&timestamp=lt:1651550575.060890941`,
          },
        }),
      );

      restMock
        .onGet(
          `accounts/${CONTRACT_ID_1}?limit=100&timestamp=lt:1651550575.060890941&timestamp=gte:1651550565.060890941`,
        )
        .reply(
          200,
          JSON.stringify({
            account: CONTRACT_ID_1,
            balance: {
              balance: balance3,
              timestamp: '1651550587.060890941',
            },
            transactions: [
              buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 200, { timestamp: '1651550574.060890964' }),
              buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 50, { timestamp: '1651550573.060890958' }),
            ],
            links: {
              next: null,
            },
          }),
        );

      const latestBlock = {
        ...DEFAULT_BLOCK,
        number: 4,
        timestamp: {
          from: '1651550595.060890941',
          to: '1651550597.060890941',
        },
      };

      restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(
        200,
        JSON.stringify({
          blocks: [latestBlock],
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '1', requestDetails);
      const historicalBalance = numberTo0x(BigInt(balance3 - 80) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
      expect(resBalance).to.equal(historicalBalance);
    });

    it('blockNumber is in the latest 15 minutes and pagination is scoped to block.timestamp.to as lower bound to avoid walking full account history', async () => {
      // Without the gte: lower bound, getAccountPaginated pages through the entire account history
      // and throws PAGINATION_MAX for high-activity accounts even when only a small window is needed.
      const blockTimestampTo = '1651550565.060890941';
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 1,
        timestamp: {
          from: '1651550564.060890921',
          to: blockTimestampTo,
        },
      };
      restMock.onGet(`blocks/1`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: '1651550587.060890941',
          },
          transactions: [
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: '1651550587.060890964' }),
          ],
          links: {
            next: `/api/v1/accounts/${CONTRACT_ID_1}?limit=100&timestamp=lt:1651550575.060890941`,
          },
        }),
      );

      // The paginated URL must include gte:blockTimestampTo so MN scopes results to the relevant
      // window only — preventing a full history walk that would hit MIRROR_NODE_ACCOUNT_TXS_PG_MAX.
      restMock
        .onGet(
          `accounts/${CONTRACT_ID_1}?limit=100&timestamp=lt:1651550575.060890941&timestamp=gte:${blockTimestampTo}`,
        )
        .reply(
          200,
          JSON.stringify({
            account: CONTRACT_ID_1,
            balance: { balance: balance3, timestamp: '1651550587.060890941' },
            transactions: [
              buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: '1651550566.060890941' }),
            ],
            links: { next: null },
          }),
        );

      restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(
        200,
        JSON.stringify({
          blocks: [
            {
              ...DEFAULT_BLOCK,
              number: 4,
              timestamp: { from: '1651550595.060890941', to: '1651550597.060890941' },
            },
          ],
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '1', requestDetails);
      const historicalBalance = numberTo0x(BigInt(balance3 - 150) * TINYBAR_TO_WEIBAR_COEF_BIGINT);
      expect(resBalance).to.equal(historicalBalance);
    });

    it('blockNumber is in the latest 15 minutes and an allowance spend debited the account after the block.timestamp.to', async () => {
      const blockTimestamp = '1651560900';
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 2,
        timestamp: {
          from: '1651560899.060890921',
          to: `${blockTimestamp}.060890941`,
        },
      };
      const balanceAtBlock = 1958333334;
      const credit = 500000000;
      // A spender then pulls everything out through an allowance, leaving a current balance of 0
      const allowanceSpend = buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.1001', balanceAtBlock + credit, {
        timestamp: `${blockTimestamp}.060890953`,
      });
      allowanceSpend.transfers.find((transfer) => transfer.account === CONTRACT_ID_1)!.is_approval = true;

      restMock.onGet(`blocks/2`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: 0,
            timestamp: `${blockTimestamp}.060890960`,
          },
          transactions: [
            allowanceSpend,
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, credit, {
              timestamp: `${blockTimestamp}.060890952`,
            }),
          ],
          links: {
            next: null,
          },
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '2', requestDetails);
      expect(resBalance).to.equal(numberTo0x(BigInt(balanceAtBlock) * TINYBAR_TO_WEIBAR_COEF_BIGINT));
    });

    it('blockNumber is in the latest 15 minutes and a transaction landed at exactly the block.timestamp.to', async () => {
      const blockTimestamp = '1651560900';
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 2,
        timestamp: {
          from: '1651560899.060890921',
          to: `${blockTimestamp}.060890941`,
        },
      };

      restMock.onGet(`blocks/2`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: balance3,
            timestamp: `${blockTimestamp}.060890960`,
          },
          transactions: [
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: `${blockTimestamp}.060890952` }),
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${blockTimestamp}.060890941` }),
          ],
          links: {
            next: null,
          },
        }),
      );

      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '2', requestDetails);
      // Only the transaction after the block is rewound; the one at block.timestamp.to is part of the block
      expect(resBalance).to.equal(numberTo0x(BigInt(balance3 - 50) * TINYBAR_TO_WEIBAR_COEF_BIGINT));
    });

    it('returns 0 and logs a warning when the reconstructed balance would be negative', async () => {
      const blockTimestamp = '1651560900';
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 2,
        size: 0,
        timestamp: {
          from: '1651560899.060890921',
          to: `${blockTimestamp}.060890941`,
        },
      };
      // A credit after the block with no matching debit makes the rewind overshoot below zero
      restMock.onGet(`accounts/${CONTRACT_ID_1}?limit=100`).reply(
        200,
        JSON.stringify({
          account: CONTRACT_ID_1,
          balance: {
            balance: 0,
            timestamp: `${blockTimestamp}.060890960`,
          },
          transactions: [
            buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${blockTimestamp}.060890952` }),
          ],
          links: {
            next: null,
          },
        }),
      );
      const warnSpy = sinon.spy(accountService['logger'], 'warn');

      try {
        const { balanceFound, weibars } = await accountService.getBalanceAtBlockNumber(
          CONTRACT_ID_1,
          recentBlockWithinLastfifteen,
          { blockNumber: '4', timeStampTo: latestBlock.timestamp.to },
          requestDetails,
        );

        expect(balanceFound).to.be.true;
        expect(weibars).to.equal(BigInt(0));
        expect(warnSpy.calledOnce).to.be.true;
      } finally {
        warnSpy.restore();
      }
    });

    it('blockNumber is the same as the latest block', async () => {
      const resBalance = await ethImpl.getBalance(CONTRACT_ID_1, '3', requestDetails);
      expect(resBalance).to.equal(hexBalance3);
    });

    it('blockNumber is not in the latest 15 minutes, mirror node balance for address not found 404 status', async () => {
      // random evm address
      const notFoundEvmAddress = '0x1234567890123456789012345678901234567890';
      restMock
        .onGet(balancesByAccountIdByTimestampURL(notFoundEvmAddress, '1651550386.060890949'))
        .reply(404, JSON.stringify(NOT_FOUND_RES));

      const resBalance = await ethImpl.getBalance(notFoundEvmAddress, '1', requestDetails);
      expect(resBalance).to.equal(constants.ZERO_HEX);
    });

    it('blockNumber is in the latest 15 minutes, mirror node balance for address not found 404 status', async () => {
      // random evm address
      const notFoundEvmAddress = '0x1234567890123456789012345678901234567890';
      const blockTimestamp = '1651560900';
      const recentBlockWithinLastfifteen = {
        ...DEFAULT_BLOCK,
        number: 2,
        timestamp: {
          from: '1651560899.060890921',
          to: `${blockTimestamp}.060890941`,
        },
      };
      restMock.onGet(`blocks/2`).reply(200, JSON.stringify(recentBlockWithinLastfifteen));
      restMock.onGet(`accounts/${notFoundEvmAddress}?transactions=false`).reply(404, JSON.stringify(NOT_FOUND_RES));
      restMock.onGet(`accounts/${notFoundEvmAddress}?limit=100`).reply(404, JSON.stringify(NOT_FOUND_RES));

      const resBalance = await ethImpl.getBalance(notFoundEvmAddress, '2', requestDetails);
      expect(resBalance).to.equal(constants.ZERO_HEX);
    });
  });

  describe('extractBlockNumberAndTimestamp', async function () {
    // 0x2710 === 10000, the latest block number in MOCK_BLOCKS_FOR_BALANCE_RES
    const latestBlockHex = '0x2710';
    const latestBlockTimestampTo = '1651560389.060890949';

    const extractBlockNumberAndTimestamp = (
      blockNumberOrTagOrHash: string,
    ): ReturnType<AccountService['extractBlockNumberAndTimestamp']> =>
      accountService.extractBlockNumberAndTimestamp(blockNumberOrTagOrHash, requestDetails);

    beforeEach(() => {
      restMock.onGet(BLOCKS_LIMIT_ORDER_URL).reply(200, JSON.stringify(MOCK_BLOCKS_FOR_BALANCE_RES));
    });

    it('returns isLatest=true when the requested block equals the latest block', async () => {
      const result = await extractBlockNumberAndTimestamp(latestBlockHex);

      expect(result.isLatest).to.equal(true);
      // the chain-tip variant carries no extra fields; the caller already has what it needs
      expect(result).to.not.have.property('latestBlock');
    });

    it('returns isLatest=true when the requested block is within LATEST_BLOCK_TOLERANCE of the latest block', async () => {
      // 0x270f === 9999, one behind the latest block (within the tolerance of 1)
      const result = await extractBlockNumberAndTimestamp('0x270f');

      expect(result.isLatest).to.equal(true);
    });

    it('returns isLatest=false just outside LATEST_BLOCK_TOLERANCE', async () => {
      // 0x270e === 9998, two behind the latest block (10000) - outside the tolerance of 1.
      // Guards the upper edge: if LATEST_BLOCK_TOLERANCE is later bumped to 2 this must be revisited.
      const result = await extractBlockNumberAndTimestamp('0x270e');

      expect(result.isLatest).to.equal(false);
    });

    it('returns isLatest=false with the latest block timestamp populated for an archival block', async () => {
      const result = await extractBlockNumberAndTimestamp('0x2');

      expect(result.isLatest).to.equal(false);
      if (!result.isLatest) {
        expect(result.latestBlock.timeStampTo).to.equal(latestBlockTimestampTo);
      }
    });

    it("treats a non-numeric tag ('earliest') as archival because the block diff is NaN", async () => {
      // Number('earliest') is NaN, so `blockDiff <= LATEST_BLOCK_TOLERANCE` is false and the request
      // falls through to the historical (archival) path rather than being treated as the tip.
      const result = await extractBlockNumberAndTimestamp(constants.BLOCK_EARLIEST);

      expect(result.isLatest).to.equal(false);
    });

    it('resolves a block hash to its block number before comparing against the latest block', async () => {
      const blockHash = '0x43da6a71f66d6d46d2b487c8231c04f01b3ba3bd91d165266d8eb39de3c0152b';
      restMock.onGet(`blocks/${blockHash}`).reply(200, JSON.stringify({ number: 2 }));

      const result = await extractBlockNumberAndTimestamp(blockHash);

      // block 2 is far behind the latest block (10000), so the hash resolves to an archival block
      expect(result.isLatest).to.equal(false);
    });

    it('refetches the latest block to populate the timestamp when only the block number is cached', async () => {
      await cacheService.set(constants.CACHE_KEY.ETH_BLOCK_NUMBER, latestBlockHex, constants.ETH_GET_BALANCE);

      const result = await extractBlockNumberAndTimestamp('0x2');

      expect(result.isLatest).to.equal(false);
      if (!result.isLatest) {
        expect(result.latestBlock.timeStampTo).to.equal(latestBlockTimestampTo);
      }
    });

    it('throws REQUEST_BEYOND_HEAD_BLOCK when the requested block is one beyond the latest block', async () => {
      // 0x2711 === 10001, one beyond the latest block (10000)
      await expect(extractBlockNumberAndTimestamp('0x2711')).to.be.rejectedWith(
        predefined.REQUEST_BEYOND_HEAD_BLOCK(10001, 10000).message,
      );
    });

    it('throws REQUEST_BEYOND_HEAD_BLOCK when the requested block is far beyond the latest block', async () => {
      const farBeyondLatest = 10000 + 100_000_000;

      await expect(extractBlockNumberAndTimestamp(numberTo0x(farBeyondLatest))).to.be.rejectedWith(
        predefined.REQUEST_BEYOND_HEAD_BLOCK(farBeyondLatest, 10000).message,
      );
    });

    it('returns isLatest=true when the requested block is beyond a stale cached latest block but at the fresh one', async () => {
      // the cached latest block (9999) lags the mirror node (10000)
      await cacheService.set(constants.CACHE_KEY.ETH_BLOCK_NUMBER, '0x270f', constants.ETH_GET_BALANCE);

      const result = await extractBlockNumberAndTimestamp(latestBlockHex);

      expect(result.isLatest).to.equal(true);
      expect(restMock.history.get.filter((request) => request.url === BLOCKS_LIMIT_ORDER_URL)).to.have.lengthOf(1);
    });

    it('throws REQUEST_BEYOND_HEAD_BLOCK when the requested block is beyond both the cached and the fresh latest block', async () => {
      await cacheService.set(constants.CACHE_KEY.ETH_BLOCK_NUMBER, latestBlockHex, constants.ETH_GET_BALANCE);

      await expect(extractBlockNumberAndTimestamp('0x2711')).to.be.rejectedWith(
        predefined.REQUEST_BEYOND_HEAD_BLOCK(10001, 10000).message,
      );
      expect(restMock.history.get.filter((request) => request.url === BLOCKS_LIMIT_ORDER_URL)).to.have.lengthOf(1);
    });

    it('throws REQUEST_BEYOND_HEAD_BLOCK without refetching the latest block when the requested block is far beyond the cached one', async () => {
      await cacheService.set(constants.CACHE_KEY.ETH_BLOCK_NUMBER, latestBlockHex, constants.ETH_GET_BALANCE);

      // 0x2712 === 10002, two beyond the cached latest block, which can lag the mirror node by only about one
      await expect(extractBlockNumberAndTimestamp('0x2712')).to.be.rejectedWith(
        predefined.REQUEST_BEYOND_HEAD_BLOCK(10002, 10000).message,
      );
      expect(restMock.history.get.filter((request) => request.url === BLOCKS_LIMIT_ORDER_URL)).to.have.lengthOf(0);
    });

    it('does not refetch the latest block for a requested block at the cached latest block', async () => {
      await cacheService.set(constants.CACHE_KEY.ETH_BLOCK_NUMBER, latestBlockHex, constants.ETH_GET_BALANCE);

      const result = await extractBlockNumberAndTimestamp(latestBlockHex);

      expect(result.isLatest).to.equal(true);
      expect(restMock.history.get.filter((request) => request.url === BLOCKS_LIMIT_ORDER_URL)).to.have.lengthOf(0);
    });
  });

  describe('Calculate balance at block timestamp via getBalanceAtBlockTimestamp', async function () {
    const timestamp1 = 1651550386;

    it('Given a blockNumber, return the account balance at that blocknumber, with transactions that debit the account balance', async () => {
      const transactionsInBlockTimestamp = [
        buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${timestamp1}.060890955` }),
        buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: `${timestamp1}.060890954` }),
      ];

      const resultingUpdate = accountService['getBalanceAtBlockTimestamp'](
        CONTRACT_ID_1,
        transactionsInBlockTimestamp,
        `${timestamp1}.060890950`,
      );
      // Transactions up to the block timestamp.to timestamp will be subsctracted from the current balance to get the block's balance.
      expect(resultingUpdate).to.equal(+150);
    });

    it('Given a blockNumber, return the account balance at that blocknumber, with transactions that credit the account balance', async () => {
      const transactionsInBlockTimestamp = [
        buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 100, { timestamp: `${timestamp1}.060890955` }),
        buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 50, { timestamp: `${timestamp1}.060890954` }),
      ];

      const resultingUpdate = accountService['getBalanceAtBlockTimestamp'](
        CONTRACT_ID_1,
        transactionsInBlockTimestamp,
        `${timestamp1}.060890950`,
      );
      // Transactions up to the block timestamp.to timestamp will be subsctracted from the current balance to get the block's balance.
      expect(resultingUpdate).to.equal(-150);
    });

    it('Given a blockNumber, return the account balance at that blocknumber, with transactions that debit and credit the account balance', async () => {
      const transactionsInBlockTimestamp = [
        buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${timestamp1}.060890955` }),
        buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 50, { timestamp: `${timestamp1}.060890954` }),
      ];

      const resultingUpdate = accountService['getBalanceAtBlockTimestamp'](
        CONTRACT_ID_1,
        transactionsInBlockTimestamp,
        `${timestamp1}.060890950`,
      );
      // Transactions up to the block timestamp.to timestamp will be subsctracted from the current balance to get the block's balance.
      expect(resultingUpdate).to.equal(+50);
    });

    it('Given a blockNumber, return the account balance at that blocknumber, with transactions that debit, credit, and debit the account balance', async () => {
      const transactionsInBlockTimestamp = [
        buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${timestamp1}.060890955` }),
        buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.98', 50, { timestamp: `${timestamp1}.060890954` }),
        buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 20, { timestamp: `${timestamp1}.060890955` }),
      ];

      const resultingUpdate = accountService['getBalanceAtBlockTimestamp'](
        CONTRACT_ID_1,
        transactionsInBlockTimestamp,
        `${timestamp1}.060890950`,
      );
      // Transactions up to the block timestamp.to timestamp will be subsctracted from the current balance to get the block's balance.
      expect(resultingUpdate).to.equal(+70);
    });

    it('Given a blockNumber, includes allowance (is_approval) transfers in the account balance change', async () => {
      const allowanceSpend = buildCryptoTransferTransaction(CONTRACT_ID_1, '0.0.1001', 100, {
        timestamp: `${timestamp1}.060890955`,
      });
      allowanceSpend.transfers.find((transfer) => transfer.account === CONTRACT_ID_1)!.is_approval = true;

      const resultingUpdate = accountService['getBalanceAtBlockTimestamp'](
        CONTRACT_ID_1,
        [allowanceSpend],
        `${timestamp1}.060890950`,
      );
      expect(resultingUpdate).to.equal(-100);
    });

    it('Given a blockNumber, does not rewind a transaction at exactly the block timestamp.to', async () => {
      const transactionsInBlockTimestamp = [
        buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 100, { timestamp: `${timestamp1}.060890950` }),
        buildCryptoTransferTransaction('0.0.98', CONTRACT_ID_1, 50, { timestamp: `${timestamp1}.060890951` }),
      ];

      const resultingUpdate = accountService['getBalanceAtBlockTimestamp'](
        CONTRACT_ID_1,
        transactionsInBlockTimestamp,
        `${timestamp1}.060890950`,
      );
      expect(resultingUpdate).to.equal(+50);
    });
  });
});
