// SPDX-License-Identifier: Apache-2.0

import MockAdapter from 'axios-mock-adapter';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import pino from 'pino';
import { Registry } from 'prom-client';
import sinon from 'sinon';

chai.use(chaiAsPromised);

import { ConfigService } from '../../../../../../src/config-service/services';
import { numberTo0x, prepend0x } from '../../../../../../src/relay/formatters';
import { MirrorNodeClient } from '../../../../../../src/relay/lib/clients';
import constants from '../../../../../../src/relay/lib/constants';
import { predefined } from '../../../../../../src/relay/lib/errors/JsonRpcError';
import { CacheClientFactory } from '../../../../../../src/relay/lib/factories/cacheClientFactory';
import { CommonService, type PaymasterAccount } from '../../../../../../src/relay/lib/services';
import { getLogs as runGetLogsWorker } from '../../../../../../src/relay/lib/services/ethService/ethCommonService/commonWorker';
import { type IWorkerContext } from '../../../../../../src/relay/lib/services/workersService/workerContext';
import { WorkersPool } from '../../../../../../src/relay/lib/services/workersService/WorkersPool';
import {
  type IMirrorNodeTransactionRecord,
  type INetworkFees,
  type MirrorNodeContractLog,
  type MirrorNodeContractResult,
  RequestDetails,
} from '../../../../../../src/relay/lib/types';
import { ConcurrencyLimiter } from '../../../../../../src/relay/lib/utils/concurrencyLimiter';
import { withOverriddenEnvsInMochaTest } from '../../../../helpers';

interface PaymasterStatics {
  PAYMASTER_WHITELIST: string[];
  PAYMASTER_ACCOUNTS_MAP: Map<string, PaymasterAccount>;
  PAYMASTER_ACCOUNTS_WHITELISTS_MAP: Map<string, string>;
}

const paymasterStatics = CommonService as unknown as PaymasterStatics;

describe('CommonService', () => {
  describe('getPaymasterIfTxCanBeSubsidized', async () => {
    let configStub: sinon.SinonStub;

    beforeEach(() => {
      // reset maps before each test
      paymasterStatics.PAYMASTER_ACCOUNTS_WHITELISTS_MAP = new Map();
      paymasterStatics.PAYMASTER_ACCOUNTS_MAP = new Map();

      configStub = sinon.stub(ConfigService, 'get');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return paymaster account when toAddress is whitelisted in PAYMASTER_ACCOUNTS_WHITELISTS_MAP', () => {
      const toAddress = '0x0000000000000000000000000000000000000000';
      const normalized = prepend0x(toAddress.toLowerCase());

      paymasterStatics.PAYMASTER_ACCOUNTS_WHITELISTS_MAP.set(normalized, '0.0.9303');
      paymasterStatics.PAYMASTER_ACCOUNTS_MAP.set('0.0.9303', [
        '0.0.9303',
        null,
        null,
        100,
      ] as unknown as PaymasterAccount);

      const result = CommonService.getPaymasterIfTxCanBeSubsidized(toAddress);

      expect(result).to.deep.equal({
        accountId: '0.0.9303',
        gasAllowance: 100,
      });
    });

    it('should return null when whitelisted accountId exists but PAYMASTER_ACCOUNTS_MAP has no entry', () => {
      const toAddress = '0x0000000000000000000000000000000000000000';
      const normalized = prepend0x(toAddress.toLowerCase());

      paymasterStatics.PAYMASTER_ACCOUNTS_WHITELISTS_MAP.set(normalized, '0.0.9303');

      configStub.withArgs('PAYMASTER_ENABLED').returns(false);

      const result = CommonService.getPaymasterIfTxCanBeSubsidized(toAddress);

      expect(result).to.equal(null);
    });

    it('should return default paymaster when PAYMASTER_ENABLED and whitelist contains *', () => {
      paymasterStatics.PAYMASTER_WHITELIST = ['*'];
      configStub.withArgs('PAYMASTER_ENABLED').returns(true);
      configStub.withArgs('OPERATOR_ID_MAIN').returns('0.0.1000');
      configStub.withArgs('MAX_GAS_ALLOWANCE_HBAR').returns(120);

      const result = CommonService.getPaymasterIfTxCanBeSubsidized('0xdef');

      expect(result).to.deep.equal({
        accountId: '0.0.1000',
        gasAllowance: 120,
      });
    });

    it('should return default paymaster when address is in PAYMASTER_WHITELIST', () => {
      const toAddress = '0x0000000000000000000000000000000000000000';
      const normalized = prepend0x(toAddress.toLowerCase());

      paymasterStatics.PAYMASTER_WHITELIST = [normalized];
      configStub.withArgs('PAYMASTER_ENABLED').returns(true);
      configStub.withArgs('OPERATOR_ID_MAIN').returns('0.0.1000');
      configStub.withArgs('MAX_GAS_ALLOWANCE_HBAR').returns(500);

      const result = CommonService.getPaymasterIfTxCanBeSubsidized(toAddress);

      expect(result).to.deep.equal({
        accountId: '0.0.1000',
        gasAllowance: 500,
      });
    });

    it('should return null when PAYMASTER_ENABLED is false and no whitelist match', () => {
      configStub.withArgs('PAYMASTER_ENABLED').returns(false);

      const result = CommonService.getPaymasterIfTxCanBeSubsidized('0x0000000000000000000000000000000000000000');

      expect(result).to.equal(null);
    });

    it('should return null when toAddress is null and default whitelist does not apply', () => {
      configStub.withArgs('PAYMASTER_ENABLED').returns(true);
      configStub.withArgs('PAYMASTER_WHITELIST').returns([]);
      configStub.withArgs('OPERATOR_ID_MAIN').returns('0.0.1000');
      configStub.withArgs('MAX_GAS_ALLOWANCE_HBAR').returns(500);

      const result = CommonService.getPaymasterIfTxCanBeSubsidized(null);

      expect(result).to.equal(null);
    });
  });

  describe('getHistoricalBlockResponse', () => {
    const requestDetails = new RequestDetails({ requestId: 'test-request-id', ipAddress: '0.0.0.0' });
    const LATEST_BLOCK_QUERY = 'blocks?limit=1&order=desc';

    let commonService: CommonService;
    let restMock: MockAdapter;

    beforeEach(() => {
      const logger = pino({ level: 'silent' });
      const registry = new Registry();
      const cacheService = CacheClientFactory.create(logger, registry);
      const mirrorNodeClient = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: 'mirror-node' }),
        registry,
        cacheService,
      );
      restMock = new MockAdapter(mirrorNodeClient.getMirrorNodeRestInstance(), { onNoMatch: 'throwException' });
      commonService = new CommonService(mirrorNodeClient, logger, cacheService);
    });

    afterEach(() => {
      restMock.restore();
      sinon.restore();
    });

    it('throws COULD_NOT_RETRIEVE_LATEST_BLOCK when range check finds an empty blocks array', async () => {
      restMock.onGet(LATEST_BLOCK_QUERY).reply(200, JSON.stringify({ blocks: [] }));

      await expect(commonService.getHistoricalBlockResponse(requestDetails, '0x9d089', true)).to.be.rejectedWith(
        predefined.COULD_NOT_RETRIEVE_LATEST_BLOCK.message,
      );
    });

    it('throws COULD_NOT_RETRIEVE_LATEST_BLOCK when latest tag is requested and blocks array is empty', async () => {
      restMock.onGet(LATEST_BLOCK_QUERY).reply(200, JSON.stringify({ blocks: [] }));

      await expect(commonService.getHistoricalBlockResponse(requestDetails, 'latest', true)).to.be.rejectedWith(
        predefined.COULD_NOT_RETRIEVE_LATEST_BLOCK.message,
      );
    });
  });

  describe('getLatestBlockNumber', () => {
    const requestDetails = new RequestDetails({ requestId: 'test-request-id', ipAddress: '0.0.0.0' });
    const LATEST_BLOCK_QUERY = 'blocks?limit=1&order=desc';

    let commonService: CommonService;
    let restMock: MockAdapter;

    beforeEach(() => {
      const logger = pino({ level: 'silent' });
      const registry = new Registry();
      const cacheService = CacheClientFactory.create(logger, registry);
      const mirrorNodeClient = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: 'mirror-node' }),
        registry,
        cacheService,
      );
      restMock = new MockAdapter(mirrorNodeClient.getMirrorNodeRestInstance(), { onNoMatch: 'throwException' });
      commonService = new CommonService(mirrorNodeClient, logger, cacheService);
    });

    afterEach(() => {
      restMock.restore();
      sinon.restore();
    });

    it('returns the latest block number in 0x form when the mirror node returns a block', async () => {
      restMock.onGet(LATEST_BLOCK_QUERY).reply(200, JSON.stringify({ blocks: [{ number: 643209 }] }));

      const result = await commonService.getLatestBlockNumber(requestDetails);

      expect(result).to.equal('0x9d089');
    });

    it('throws COULD_NOT_RETRIEVE_LATEST_BLOCK when the blocks array is empty', async () => {
      restMock.onGet(LATEST_BLOCK_QUERY).reply(200, JSON.stringify({ blocks: [] }));

      await expect(commonService.getLatestBlockNumber(requestDetails)).to.be.rejectedWith(
        predefined.COULD_NOT_RETRIEVE_LATEST_BLOCK.message,
      );
    });

    it('throws COULD_NOT_RETRIEVE_LATEST_BLOCK when the mirror node returns 404', async () => {
      restMock.onGet(LATEST_BLOCK_QUERY).reply(404, JSON.stringify({}));

      await expect(commonService.getLatestBlockNumber(requestDetails)).to.be.rejectedWith(
        predefined.COULD_NOT_RETRIEVE_LATEST_BLOCK.message,
      );
    });
  });

  describe('getGasPriceInWeibars', () => {
    const requestDetails = new RequestDetails({ requestId: 'test-request-id', ipAddress: '0.0.0.0' });
    const TIMESTAMP = 'lte:1600000000';
    const HISTORICAL_FEES_QUERY = `network/fees?timestamp=${TIMESTAMP}`;
    const CURRENT_FEES_QUERY = 'network/fees';
    const feesWithEthereumGas = (gas: number): INetworkFees => ({
      fees: [
        { gas: 50, transaction_type: 'ContractCall' },
        { gas, transaction_type: 'EthereumTransaction' },
      ],
      timestamp: '1600000000.000000000',
    });

    let commonService: CommonService;
    let restMock: MockAdapter;

    beforeEach(() => {
      const logger = pino({ level: 'silent' });
      const registry = new Registry();
      const cacheService = CacheClientFactory.create(logger, registry);
      const mirrorNodeClient = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: 'mirror-node' }),
        registry,
        cacheService,
      );
      restMock = new MockAdapter(mirrorNodeClient.getMirrorNodeRestInstance(), { onNoMatch: 'throwException' });
      commonService = new CommonService(mirrorNodeClient, logger, cacheService);
    });

    afterEach(() => {
      restMock.restore();
      sinon.restore();
    });

    withOverriddenEnvsInMochaTest({ CHAIN_ID: '0x127' }, () => {
      it('returns the historical price when the fee schedule at the timestamp has one', async () => {
        restMock.onGet(HISTORICAL_FEES_QUERY).reply(200, JSON.stringify(feesWithEthereumGas(80)));

        const result = await commonService.getGasPriceInWeibars(requestDetails, TIMESTAMP);

        expect(result).to.equal(80 * constants.TINYBAR_TO_WEIBAR_COEF);
      });

      it('returns the mainnet earliest price when the fee schedule at the timestamp is not found', async () => {
        restMock.onGet(HISTORICAL_FEES_QUERY).reply(404, JSON.stringify({}));

        const result = await commonService.getGasPriceInWeibars(requestDetails, TIMESTAMP);

        expect(result).to.equal(110 * constants.TINYBAR_TO_WEIBAR_COEF);
      });

      it('throws when the mirror node fails for the timestamp', async () => {
        restMock.onGet(HISTORICAL_FEES_QUERY).reply(500, JSON.stringify({}));

        await expect(commonService.getGasPriceInWeibars(requestDetails, TIMESTAMP)).to.be.rejected;
      });

      it('throws when the mirror node times out for the timestamp', async () => {
        restMock.onGet(HISTORICAL_FEES_QUERY).timeout();

        await expect(commonService.getGasPriceInWeibars(requestDetails, TIMESTAMP)).to.be.rejected;
      });

      it('throws INTERNAL_ERROR when the current fee schedule has no EthereumTransaction price', async () => {
        restMock.onGet(CURRENT_FEES_QUERY).reply(404, JSON.stringify({}));

        await expect(commonService.getGasPriceInWeibars(requestDetails)).to.be.rejectedWith(
          'Failed to retrieve gas price from network fees',
        );
      });

      it('getCurrentGasPriceForBlock returns the mainnet earliest price when the fee schedule at the block has none', async () => {
        const blockHash = '0x' + 'ab'.repeat(32);
        restMock
          .onGet(`blocks/${blockHash}`)
          .reply(200, JSON.stringify({ timestamp: { from: '1600000000.000000001' } }));
        restMock.onGet('network/fees?timestamp=1600000000').reply(404, JSON.stringify({}));

        const result = await commonService.getCurrentGasPriceForBlock(blockHash, requestDetails);

        expect(result).to.equal(numberTo0x(110 * constants.TINYBAR_TO_WEIBAR_COEF));
      });
    });

    withOverriddenEnvsInMochaTest({ CHAIN_ID: '0x128' }, () => {
      it('returns the testnet earliest price when the fee schedule at the timestamp has no EthereumTransaction price', async () => {
        restMock
          .onGet(HISTORICAL_FEES_QUERY)
          .reply(200, JSON.stringify({ fees: [], timestamp: '1600000000.000000000' }));

        const result = await commonService.getGasPriceInWeibars(requestDetails, TIMESTAMP);

        expect(result).to.equal(71 * constants.TINYBAR_TO_WEIBAR_COEF);
      });
    });

    withOverriddenEnvsInMochaTest({ CHAIN_ID: '0x12a' }, () => {
      it('throws INTERNAL_ERROR when the network has no earliest price', async () => {
        restMock.onGet(HISTORICAL_FEES_QUERY).reply(404, JSON.stringify({}));

        await expect(commonService.getGasPriceInWeibars(requestDetails, TIMESTAMP)).to.be.rejectedWith(
          'Failed to retrieve gas price from network fees',
        );
      });
    });
  });

  describe('isContractDeployment', () => {
    const requestDetails = new RequestDetails({ requestId: 'test-request-id', ipAddress: '0.0.0.0' });
    const CONTRACT_ID = '0.0.1234';
    const TIMESTAMP = '1700000000.000000100';
    const TRANSACTION_ID = '0.0.2-1699999990-000000000';
    const BLOCK_HASH = '0x' + 'cd'.repeat(48);

    let commonService: CommonService;
    let restMock: MockAdapter;

    beforeEach(() => {
      const logger = pino({ level: 'silent' });
      const registry = new Registry();
      const cacheService = CacheClientFactory.create(logger, registry);
      const mirrorNodeClient = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: 'mirror-node' }),
        registry,
        cacheService,
      );
      restMock = new MockAdapter(mirrorNodeClient.getMirrorNodeRestInstance(), { onNoMatch: 'throwException' });
      commonService = new CommonService(mirrorNodeClient, logger, cacheService);
    });

    afterEach(() => {
      restMock.restore();
    });

    const contractResult = (overrides: Partial<MirrorNodeContractResult> = {}): MirrorNodeContractResult =>
      ({
        block_hash: BLOCK_HASH,
        contract_id: CONTRACT_ID,
        created_contract_ids: [],
        status: constants.ONE_HEX,
        timestamp: TIMESTAMP,
        to: '0x00000000000000000000000000000000000004d2',
        ...overrides,
      }) as MirrorNodeContractResult;

    const record = (name: string, nonce: number, entityId: string): Partial<IMirrorNodeTransactionRecord> => ({
      name,
      nonce,
      entity_id: entityId,
      transaction_id: TRANSACTION_ID,
    });

    const mockBlockName = (name: string): void => {
      restMock.onGet(`blocks/${BLOCK_HASH}`).reply(200, JSON.stringify({ hash: BLOCK_HASH, name }));
    };

    // Mocks a block-stream block, so the lookup runs, and leaves child records unmocked so fetching them throws.
    const mockRecordAtTimestamp = (record: Partial<IMirrorNodeTransactionRecord>): void => {
      mockBlockName('0000000000000001234.blk.zstd');
      restMock.onGet(`transactions?timestamp=${TIMESTAMP}`).reply(200, JSON.stringify({ transactions: [record] }));
    };

    const mockRecords = (records: Partial<IMirrorNodeTransactionRecord>[]): void => {
      mockRecordAtTimestamp(records[0]);
      restMock.onGet(`transactions/${TRANSACTION_ID}`).reply(200, JSON.stringify({ transactions: records }));
    };

    it('trusts created_contract_ids when the record stream filled it in', async () => {
      const result = contractResult({ created_contract_ids: [CONTRACT_ID] });

      expect(await commonService.isContractDeployment(result, requestDetails)).to.be.true;
    });

    it('is false when created_contract_ids lists only contracts created through a callee', async () => {
      const result = contractResult({ created_contract_ids: ['0.0.5678'] });

      expect(await commonService.isContractDeployment(result, requestDetails)).to.be.false;
    });

    it('is true for an Ethereum deployment, whose child record creates the contract', async () => {
      mockRecords([record('ETHEREUMTRANSACTION', 0, CONTRACT_ID), record('CONTRACTCREATEINSTANCE', 1, CONTRACT_ID)]);

      expect(await commonService.isContractDeployment(contractResult(), requestDetails)).to.be.true;
    });

    it('is true for a HAPI ContractCreate, whose own record creates the contract', async () => {
      mockRecordAtTimestamp(record('CONTRACTCREATEINSTANCE', 0, CONTRACT_ID));

      expect(await commonService.isContractDeployment(contractResult(), requestDetails)).to.be.true;
    });

    it('is false for a HAPI ContractCall without fetching its child records', async () => {
      mockRecordAtTimestamp(record('CONTRACTCALL', 0, CONTRACT_ID));

      expect(await commonService.isContractDeployment(contractResult(), requestDetails)).to.be.false;
    });

    for (const name of ['2019-09-13T21_53_51.396440Z.rcd', '2022-11-08T03_41_48.147950773Z.rcd.gz']) {
      it(`trusts an empty created_contract_ids on a ${name.slice(name.indexOf('.rcd'))} block without a lookup`, async () => {
        mockBlockName(name);

        expect(await commonService.isContractDeployment(contractResult(), requestDetails)).to.be.false;
      });
    }

    it('is false for a call that only creates other contracts', async () => {
      mockRecords([record('ETHEREUMTRANSACTION', 0, CONTRACT_ID), record('CONTRACTCREATEINSTANCE', 1, '0.0.5678')]);

      expect(await commonService.isContractDeployment(contractResult(), requestDetails)).to.be.false;
    });

    it('is false for a plain call', async () => {
      mockRecords([record('ETHEREUMTRANSACTION', 0, CONTRACT_ID)]);

      expect(await commonService.isContractDeployment(contractResult(), requestDetails)).to.be.false;
    });

    it('is false for a failed transaction without querying the mirror node', async () => {
      const result = contractResult({ status: constants.ZERO_HEX });

      expect(await commonService.isContractDeployment(result, requestDetails)).to.be.false;
    });

    it('is false for a synthetic record without querying the mirror node', async () => {
      const result = contractResult({ gas_limit: 0 });

      expect(await commonService.isContractDeployment(result, requestDetails)).to.be.false;
    });

    it('is false for a call to an EVM address without querying the mirror node', async () => {
      const result = contractResult({ to: '0x' + 'ab'.repeat(20) });

      expect(await commonService.isContractDeployment(result, requestDetails)).to.be.false;
    });

    it('still checks the records when to is null', async () => {
      mockRecords([record('ETHEREUMTRANSACTION', 0, CONTRACT_ID), record('CONTRACTCREATEINSTANCE', 1, CONTRACT_ID)]);

      expect(await commonService.isContractDeployment(contractResult({ to: null }), requestDetails)).to.be.true;
    });
  });

  describe('getLogs address cap', () => {
    const requestDetails = new RequestDetails({ requestId: 'test-request-id', ipAddress: '0.0.0.0' });

    let commonService: CommonService;

    beforeEach(() => {
      const logger = pino({ level: 'silent' });
      const registry = new Registry();
      const cacheService = CacheClientFactory.create(logger, registry);
      const mirrorNodeClient = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: 'mirror-node' }),
        registry,
        cacheService,
      );
      commonService = new CommonService(mirrorNodeClient, logger, cacheService);
    });

    afterEach(() => {
      sinon.restore();
    });

    withOverriddenEnvsInMochaTest({ MAX_ADDRESSES_PER_REQUEST: 2 }, () => {
      it('rejects before any Mirror Node fan-out when the address count exceeds the cap', async () => {
        const workerRun = sinon.stub(WorkersPool, 'run');

        await expect(
          commonService.getLogs(null, '0x0', 'latest', ['0xa', '0xb', '0xc'], null, requestDetails),
        ).to.be.rejected.and.eventually.satisfy(
          (err: { code: number }) => err.code === predefined.INVALID_PARAMETER('address', '').code,
        );
        expect(workerRun.notCalled).to.equal(true, 'worker must not be dispatched once the cap is exceeded');
      });

      it('dispatches to the worker when the address count is at the cap', async () => {
        const workerRun = sinon.stub(WorkersPool, 'run').resolves([]);

        await commonService.getLogs(null, '0x0', 'latest', ['0xa', '0xb'], null, requestDetails);
        expect(workerRun.calledOnce).to.equal(true);
      });

      it('counts distinct addresses against the cap, so duplicates that dedupe within it are accepted', async () => {
        const workerRun = sinon.stub(WorkersPool, 'run').resolves([]);

        // 4 raw addresses but only 2 distinct (case-insensitive) — within the cap of 2.
        await commonService.getLogs(null, '0x0', 'latest', ['0xa', '0xA', '0xb', '0xB'], null, requestDetails);
        expect(workerRun.calledOnce).to.equal(true);
      });

      it('re-checks at the worker entry, before touching the common service', async () => {
        // Defense-in-depth: the worker is a second entry point, so the guard must fire before any commonService call.
        const validateBlockRange = sinon.stub();
        const ctx = {
          commonService: { validateBlockRangeAndAddTimestampToParams: validateBlockRange },
        } as unknown as IWorkerContext;

        await expect(
          runGetLogsWorker(ctx, null, '0x0', 'latest', ['0xa', '0xb', '0xc'], null, requestDetails),
        ).to.be.rejected.and.eventually.satisfy(
          (err: { code: number }) => err.code === predefined.INVALID_PARAMETER('address', '').code,
        );
        expect(validateBlockRange.notCalled).to.equal(
          true,
          'block-range validation must not run once the cap is exceeded',
        );
      });
    });

    describe('getLogsByAddress deduplication', () => {
      it('fetches the Mirror Node once per distinct address and does not duplicate logs', async () => {
        const log = { address: '0xa', timestamp: '1' };
        const fetch = sinon
          .stub(commonService['mirrorNodeClient'], 'getContractResultsLogsByAddress')
          .resolves([log] as unknown as MirrorNodeContractLog[]);

        const logs = await commonService.getLogsByAddress(['0xa', '0xA', '0xb'], {}, requestDetails);

        // 3 addresses supplied, but only 2 distinct → 2 Mirror Node lookups, 2 logs (no duplicate for 0xa/0xA).
        expect(fetch.callCount).to.equal(2);
        expect(fetch.getCall(0).args[0]).to.equal('0xa');
        expect(fetch.getCall(1).args[0]).to.equal('0xb');
        expect(logs).to.have.length(2);
      });

      withOverriddenEnvsInMochaTest({ MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 100 }, () => {
        it('shares one call limiter between all addresses of the call', async () => {
          const fetch = sinon.stub(commonService['mirrorNodeClient'], 'getContractResultsLogsByAddress').resolves([]);

          await commonService.getLogsByAddress(['0xa', '0xb', '0xc'], {}, requestDetails);
          await commonService.getLogsByAddress(['0xd'], {}, requestDetails);

          const limiters = fetch.getCalls().map((call) => call.args[6]);
          expect(limiters[0]).to.be.instanceOf(ConcurrencyLimiter);
          expect(limiters[1]).to.equal(limiters[0]);
          expect(limiters[2]).to.equal(limiters[0]);
          expect(limiters[3]).to.be.instanceOf(ConcurrencyLimiter).and.not.equal(limiters[0]);
        });
      });

      withOverriddenEnvsInMochaTest({ MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 0 }, () => {
        it('leaves every address its own limiter when the log request limit is disabled', async () => {
          const fetch = sinon.stub(commonService['mirrorNodeClient'], 'getContractResultsLogsByAddress').resolves([]);

          await commonService.getLogsByAddress(['0xa', '0xb'], {}, requestDetails);

          expect(fetch.getCalls().map((call) => call.args[6])).to.deep.equal([undefined, undefined]);
        });
      });
    });
  });

  describe('validateBlockRangeAndAddTimestampToParams slice count', () => {
    const requestDetails = new RequestDetails({ requestId: 'test-request-id', ipAddress: '0.0.0.0' });
    const LATEST_BLOCK_QUERY = 'blocks?limit=1&order=desc';
    const LATEST_BLOCK_NUMBER = 2000;
    const CONTRACT_ADDRESS = '0x0000000000000000000000000000000000000001';

    let commonService: CommonService;
    let restMock: MockAdapter;
    let mirrorNodeClient: MirrorNodeClient;
    let cacheService: ReturnType<typeof CacheClientFactory.create>;

    function block(number: number, count: number, secondsFromEpoch: number): Record<string, unknown> {
      return {
        number,
        count,
        timestamp: {
          from: `${1739000000 + secondsFromEpoch}.000000000`,
          to: `${1739000000 + secondsFromEpoch}.999999999`,
        },
      };
    }

    function rangeQuery(from: number, to: number): string {
      return `blocks?block.number=gte:${from}&block.number=lte:${to}&limit=100&order=asc`;
    }

    beforeEach(() => {
      const logger = pino({ level: 'silent' });
      const registry = new Registry();
      cacheService = CacheClientFactory.create(logger, registry);
      mirrorNodeClient = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: 'mirror-node' }),
        registry,
        cacheService,
      );
      restMock = new MockAdapter(mirrorNodeClient.getMirrorNodeRestInstance(), { onNoMatch: 'throwException' });
      commonService = new CommonService(mirrorNodeClient, logger, cacheService);

      restMock.onGet(LATEST_BLOCK_QUERY).reply(200, JSON.stringify({ blocks: [block(LATEST_BLOCK_NUMBER, 1, 5000)] }));
    });

    afterEach(() => {
      restMock.restore();
      sinon.restore();
    });

    function mockEndpointBlocks(from: number, to: number, fromCount = 1, toCount = 1): void {
      restMock.onGet(`blocks/${from}`).reply(200, JSON.stringify(block(from, fromCount, 0)));
      restMock.onGet(`blocks/${to}`).reply(200, JSON.stringify(block(to, toCount, 100)));
    }

    async function resolveSliceCount(
      fromBlock: string,
      toBlock: string,
      address: string | null = null,
    ): Promise<number> {
      const params: Record<string, unknown> = {};
      const sliceCountWrapper = { value: CommonService.SEQUENTIAL_SLICE_COUNT };

      const result = await commonService.validateBlockRangeAndAddTimestampToParams(
        params,
        fromBlock,
        toBlock,
        requestDetails,
        address,
        sliceCountWrapper,
      );

      expect(result, 'the range must resolve for the slice count to be meaningful').to.be.true;
      return sliceCountWrapper.value;
    }

    it('sums the transaction count of every block in the range', async () => {
      mockEndpointBlocks(100, 102);
      restMock.onGet(rangeQuery(100, 102)).reply(
        200,
        JSON.stringify({
          blocks: [block(100, 200, 0), block(101, 150, 2), block(102, 100, 4)],
          links: { next: null },
        }),
      );

      expect(await resolveSliceCount('0x64', '0x66')).to.equal(5);
    });

    it('caps the slice count at MIRROR_NODE_TIMESTAMP_SLICING_MAX_SLICES', async () => {
      mockEndpointBlocks(100, 102);
      restMock
        .onGet(rangeQuery(100, 102))
        .reply(200, JSON.stringify({ blocks: [block(100, 1_000_000, 0)], links: { next: null } }));

      expect(await resolveSliceCount('0x64', '0x66')).to.equal(
        ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_MAX_SLICES'),
      );
    });

    it('leaves the slice count sequential when the range exceeds the enumeration limit', async () => {
      const enumerationMaxBlocks = ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_ENUMERATION_MAX_BLOCKS');
      const from = 1;
      const to = from + enumerationMaxBlocks;
      mockEndpointBlocks(from, to);

      expect(await resolveSliceCount(prepend0x(from.toString(16)), prepend0x(to.toString(16)))).to.equal(
        CommonService.SEQUENTIAL_SLICE_COUNT,
      );
    });

    withOverriddenEnvsInMochaTest({ MIRROR_NODE_TIMESTAMP_SLICING_ENUMERATION_MAX_BLOCKS: 5 }, () => {
      it('follows the configured enumeration limit', async () => {
        mockEndpointBlocks(100, 110);

        expect(await resolveSliceCount('0x64', '0x6e', CONTRACT_ADDRESS)).to.equal(
          CommonService.SEQUENTIAL_SLICE_COUNT,
        );
      });
    });

    it('leaves the slice count sequential when the block range fetch fails', async () => {
      mockEndpointBlocks(100, 102);
      restMock.onGet(rangeQuery(100, 102)).reply(500, JSON.stringify({ _status: { messages: [] } }));

      expect(await resolveSliceCount('0x64', '0x66')).to.equal(CommonService.SEQUENTIAL_SLICE_COUNT);
    });

    it('leaves the slice count sequential when the range holds no transactions', async () => {
      mockEndpointBlocks(100, 102, 0, 0);
      restMock
        .onGet(rangeQuery(100, 102))
        .reply(200, JSON.stringify({ blocks: [block(100, 0, 0), block(101, 0, 2)], links: { next: null } }));

      expect(await resolveSliceCount('0x64', '0x66')).to.equal(CommonService.SEQUENTIAL_SLICE_COUNT);
    });

    withOverriddenEnvsInMochaTest({ MIRROR_NODE_TIMESTAMP_SLICING_MAX_SLICES: 0 }, () => {
      it('leaves the slice count sequential when the slice ceiling is not positive', async () => {
        mockEndpointBlocks(100, 102);

        expect(await resolveSliceCount('0x64', '0x66')).to.equal(CommonService.SEQUENTIAL_SLICE_COUNT);
      });
    });

    withOverriddenEnvsInMochaTest({ MIRROR_NODE_TIMESTAMP_SLICING_ENUMERATION_MAX_BLOCKS: 0 }, () => {
      it('leaves the slice count sequential when the enumeration limit is not positive', async () => {
        mockEndpointBlocks(100, 102);

        expect(await resolveSliceCount('0x64', '0x66')).to.equal(CommonService.SEQUENTIAL_SLICE_COUNT);
      });
    });

    it('still reads the slice count off the block itself for a single-block range', async () => {
      restMock.onGet('blocks/100').reply(200, JSON.stringify(block(100, 250, 0)));

      expect(await resolveSliceCount('0x64', '0x64')).to.equal(3);
    });

    it('does not let the range fetch overwrite the numeric bounds getBlock already cached', async () => {
      mockEndpointBlocks(100, 102);
      restMock.onGet(rangeQuery(100, 102)).reply(
        200,
        JSON.stringify({
          blocks: [block(100, 1, 0), block(101, 1, 2), block(102, 1, 4)],
          links: { next: null },
        }),
      );
      const getBlocksByRange = sinon.spy(mirrorNodeClient, 'getBlocksByRange');

      await resolveSliceCount('0x64', '0x66');

      expect(getBlocksByRange.firstCall.args[4]).to.deep.equal([100, 102]);
      // The bounds keep the entry getBlock wrote; only the interior block is written by the range.
      const cached = (n: number): Promise<unknown> =>
        cacheService.getAsync(`${constants.CACHE_KEY.GET_BLOCK}.${n}`, 'test');
      expect(await cached(100)).to.not.have.property('_src');
      expect(await cached(101)).to.have.property('_src', 'range');
      expect(await cached(102)).to.not.have.property('_src');
    });

    it('does not skip a bound resolved through the latest block, since getBlock never cached it', async () => {
      const from = LATEST_BLOCK_NUMBER - 1;
      restMock.onGet(`blocks/${from}`).reply(200, JSON.stringify(block(from, 1, 0)));
      restMock.onGet(rangeQuery(from, LATEST_BLOCK_NUMBER)).reply(
        200,
        JSON.stringify({
          blocks: [block(from, 1, 0), block(LATEST_BLOCK_NUMBER, 1, 5000)],
          links: { next: null },
        }),
      );
      const getBlocksByRange = sinon.spy(mirrorNodeClient, 'getBlocksByRange');

      await resolveSliceCount(prepend0x(from.toString(16)), 'latest');

      expect(getBlocksByRange.firstCall.args[4]).to.deep.equal([from]);
    });
  });
});
