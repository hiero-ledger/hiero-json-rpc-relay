// SPDX-License-Identifier: Apache-2.0

import { FileId } from '@hiero-ledger/sdk';
import { expect } from 'chai';
import pino from 'pino';
import { register, Registry } from 'prom-client';
import sinon from 'sinon';

import { ConfigService } from '../../../src/config-service/services';
import { SDKClient } from '../../../src/relay/lib/clients';
import type { ICacheClient } from '../../../src/relay/lib/clients/cache/ICacheClient';
import constants from '../../../src/relay/lib/constants';
import { EvmAddressHbarSpendingPlanRepository } from '../../../src/relay/lib/db/repositories/hbarLimiter/evmAddressHbarSpendingPlanRepository';
import { HbarSpendingPlanRepository } from '../../../src/relay/lib/db/repositories/hbarLimiter/hbarSpendingPlanRepository';
import { IPAddressHbarSpendingPlanRepository } from '../../../src/relay/lib/db/repositories/hbarLimiter/ipAddressHbarSpendingPlanRepository';
import { CacheClientFactory } from '../../../src/relay/lib/factories/cacheClientFactory';
import HAPIService from '../../../src/relay/lib/services/hapiService/hapiService';
import { HbarLimitService } from '../../../src/relay/lib/services/hbarLimitService';
import { RequestDetails } from '../../../src/relay/lib/types';
import { overrideEnvsInMochaDescribe, withOverriddenEnvsInMochaTest } from '../helpers';

const registry = new Registry();
const logger = pino({ level: 'silent' });

// @ts-expect-error: Interface 'HAPIServiceTest' incorrectly extends interface 'HAPIService'.
interface HAPIServiceTest extends HAPIService {
  getSDKClient(): HAPIService['getSDKClient'];
  transactionCount: HAPIService['transactionCount'];
  resetDuration: HAPIService['resetDuration'];
  errorCodes: HAPIService['errorCodes'];
  isReinitEnabled: HAPIService['isReinitEnabled'];
  scheduleNetworkUpdate: HAPIService['scheduleNetworkUpdate'];
}

describe('HAPI Service', async function () {
  this.timeout(20000);
  let cacheService: ICacheClient;
  let hbarLimitService: HbarLimitService;

  const errorStatus = 50;
  const requestDetails = new RequestDetails({ requestId: 'hapiService.spec.ts', ipAddress: '0.0.0.0' });

  this.beforeAll(() => {
    const duration = constants.HBAR_RATE_LIMIT_DURATION;
    cacheService = CacheClientFactory.create(logger, registry);

    const hbarSpendingPlanRepository = new HbarSpendingPlanRepository(cacheService, logger);
    const evmAddressHbarSpendingPlanRepository = new EvmAddressHbarSpendingPlanRepository(cacheService, logger);
    const ipAddressHbarSpendingPlanRepository = new IPAddressHbarSpendingPlanRepository(cacheService, logger);
    hbarLimitService = new HbarLimitService(
      hbarSpendingPlanRepository,
      evmAddressHbarSpendingPlanRepository,
      ipAddressHbarSpendingPlanRepository,
      logger,
      register,
      duration,
    );
  });

  overrideEnvsInMochaDescribe({
    HAPI_CLIENT_TRANSACTION_RESET: 0,
    HAPI_CLIENT_DURATION_RESET: 0,
    HAPI_CLIENT_ERROR_RESET: [50],
  });

  it('should be able to initialize SDK instance', async function () {
    const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
    const sdkClient = hapiService.getSDKClient();

    expect(sdkClient).to.be.instanceof(SDKClient);
  });

  withOverriddenEnvsInMochaTest({ HAPI_CLIENT_TRANSACTION_RESET: 2 }, () => {
    it('should be able to reinitialise SDK instance upon reaching transaction limit', async function () {
      const hapiClientTransactionReset = Number(ConfigService.get('HAPI_CLIENT_TRANSACTION_RESET'));

      const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
      expect(hapiService.transactionCount).to.eq(hapiClientTransactionReset);

      hapiService.getSDKClient(); // decrease transaction limit by taking the instance
      const oldSDKInstance = hapiService.getSDKClient(); // decrease transaction limit by taking the instance
      expect(hapiService.transactionCount).to.eq(0);
      const newSDKInstance = hapiService.getSDKClient();

      expect(oldSDKInstance).to.not.be.equal(newSDKInstance);
      expect(hapiService.transactionCount).to.eq(hapiClientTransactionReset - 1); // one less because we took the instance once and decreased the counter
    });
  });

  withOverriddenEnvsInMochaTest({ HAPI_CLIENT_DURATION_RESET: 100 }, () => {
    it('should be able to reinitialise SDK instance upon reaching time limit', async function () {
      const hapiClientDurationReset = Number(ConfigService.get('HAPI_CLIENT_DURATION_RESET'));

      const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
      expect(hapiService.resetDuration - Date.now()).to.be.approximately(hapiClientDurationReset, 10); // 10 ms tolerance

      await new Promise((r) => setTimeout(r, 200)); // await to reach time limit
      const oldSDKInstance = hapiService.getSDKClient();
      const newSDKInstance = hapiService.getSDKClient();

      expect(hapiService.resetDuration - Date.now()).to.be.approximately(hapiClientDurationReset, 10); // 10 ms tolerance
      expect(oldSDKInstance).to.not.be.equal(newSDKInstance);
    });
  });

  withOverriddenEnvsInMochaTest({ HAPI_CLIENT_ERROR_RESET: [50] }, () => {
    it('should be able to reinitialise SDK instance upon error status code encounter', async function () {
      const hapiClientErrorReset = ConfigService.get('HAPI_CLIENT_ERROR_RESET');

      const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
      expect(hapiService.errorCodes[0]).to.eq(hapiClientErrorReset[0]);

      const oldSDKInstance = hapiService.getSDKClient();
      hapiService.decrementErrorCounter(errorStatus);
      const newSDKInstance = hapiService.getSDKClient();

      expect(oldSDKInstance).to.not.be.equal(newSDKInstance);
      expect(hapiService.errorCodes[0]).to.eq(hapiClientErrorReset[0]);
    });
  });

  withOverriddenEnvsInMochaTest(
    {
      HAPI_CLIENT_ERROR_RESET: [50],
      HAPI_CLIENT_TRANSACTION_RESET: 50,
      HAPI_CLIENT_DURATION_RESET: 36000,
    },
    () => {
      it('should be able to reset all counter upon reinitialization of the SDK Client', async function () {
        const hapiClientTransactionReset = Number(ConfigService.get('HAPI_CLIENT_TRANSACTION_RESET'));
        const hapiClientDurationReset = Number(ConfigService.get('HAPI_CLIENT_DURATION_RESET'));

        const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;

        const oldSDKInstance = hapiService.getSDKClient();
        hapiService.decrementErrorCounter(errorStatus);
        const newSDKInstance = hapiService.getSDKClient();

        expect(hapiService.resetDuration - Date.now()).to.be.approximately(hapiClientDurationReset, 10); // 10 ms tolerance
        expect(hapiService.transactionCount).to.eq(hapiClientTransactionReset - 1); // one less because we took the instance once and decreased the counter
        expect(oldSDKInstance).to.not.be.equal(newSDKInstance);
      });
    },
  );

  withOverriddenEnvsInMochaTest(
    {
      HAPI_CLIENT_ERROR_RESET: [50],
      HAPI_CLIENT_TRANSACTION_RESET: 50,
      HAPI_CLIENT_DURATION_RESET: 36000,
    },
    () => {
      it('should keep the same instance of hbar limiter and not reset the budget', async function () {
        const costAmount = 10000;
        const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;

        const hbarLimiterBudgetBefore = await hbarLimitService['getRemainingBudget'](requestDetails);
        const oldSDKInstance = hapiService.getSDKClient();

        await hbarLimitService.addExpense(costAmount, '', requestDetails);
        hapiService.decrementErrorCounter(errorStatus);

        const newSDKInstance = hapiService.getSDKClient();
        const hbarLimiterBudgetAfter = await hbarLimitService['getRemainingBudget'](requestDetails);

        expect(hbarLimiterBudgetBefore.toTinybars().toNumber()).to.be.greaterThan(
          hbarLimiterBudgetAfter.toTinybars().toNumber(),
        );
        expect(oldSDKInstance).to.not.be.equal(newSDKInstance);
      });
    },
  );

  withOverriddenEnvsInMochaTest(
    {
      HAPI_CLIENT_TRANSACTION_RESET: 0,
      HAPI_CLIENT_DURATION_RESET: 0,
      HAPI_CLIENT_ERROR_RESET: [],
    },
    () => {
      it('should not be able to reinitialise and decrement counters, if it is disabled', async function () {
        const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
        expect(hapiService.transactionCount).to.eq(Number(ConfigService.get('HAPI_CLIENT_TRANSACTION_RESET')));

        const oldSDKInstance = hapiService.getSDKClient();
        const newSDKInstance = hapiService.getSDKClient();

        expect(oldSDKInstance).to.be.equal(newSDKInstance);
        expect(hapiService.isReinitEnabled).to.be.equal(false);
      });
    },
  );
  describe('closing replaced SDK clients', () => {
    let closeSpy: sinon.SinonSpy;

    beforeEach(() => {
      closeSpy = sinon.spy(SDKClient.prototype, 'close');
    });

    afterEach(() => {
      sinon.restore();
    });

    const closedClients = (): SDKClient[] => closeSpy.getCalls().map((call) => call.thisValue as SDKClient);

    it('should close the replaced client right away when no request is running on it', async function () {
      const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;

      const oldSDKInstance = hapiService.getSDKClient();
      hapiService.decrementErrorCounter(errorStatus);
      const newSDKInstance = hapiService.getSDKClient();

      expect(oldSDKInstance).to.not.be.equal(newSDKInstance);
      expect(closedClients()).to.deep.equal([oldSDKInstance]);
    });

    for (const outcome of ['resolves', 'rejects'] as const) {
      it(`should close the replaced client only after its running request ${outcome}`, async function () {
        let settle!: () => void;
        const pending = new Promise<void>((resolve, reject) => {
          settle = outcome === 'resolves' ? resolve : (): void => reject(new Error('request failed'));
        });
        sinon.stub(SDKClient.prototype, 'deleteFile').returns(pending);

        const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
        const request = hapiService.deleteFile(FileId.fromString('0.0.1001'), requestDetails, 'test', '0x');
        const oldSDKInstance = hapiService['client'];

        hapiService.decrementErrorCounter(errorStatus);
        const newSDKInstance = hapiService.getSDKClient();

        expect(newSDKInstance).to.not.be.equal(oldSDKInstance);
        expect(closeSpy.called).to.be.false;

        settle();
        await request.catch(() => undefined);

        expect(closedClients()).to.deep.equal([oldSDKInstance]);
      });
    }

    it('should not close the current client when a request on it finishes', async function () {
      sinon.stub(SDKClient.prototype, 'deleteFile').resolves();
      const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;

      await hapiService.deleteFile(FileId.fromString('0.0.1001'), requestDetails, 'test', '0x');

      expect(closeSpy.called).to.be.false;
      expect(hapiService['inFlightRequests'].size).to.eq(0);
    });

    it('should close the replaced client only after the last of several running requests settles', async function () {
      const settlers: (() => void)[] = [];
      sinon
        .stub(SDKClient.prototype, 'deleteFile')
        .callsFake(() => new Promise<void>((resolve) => settlers.push(resolve)));

      const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
      const oldSDKInstance = hapiService['client'];
      const first = hapiService.deleteFile(FileId.fromString('0.0.1001'), requestDetails, 'test', '0x');
      const second = hapiService.deleteFile(FileId.fromString('0.0.1002'), requestDetails, 'test', '0x');

      hapiService.decrementErrorCounter(errorStatus);
      hapiService.getSDKClient();

      settlers[0]();
      await first;
      expect(closeSpy.called).to.be.false;

      settlers[1]();
      await second;
      expect(closedClients()).to.deep.equal([oldSDKInstance]);
    });
  });

  describe('SDK network update timer', () => {
    withOverriddenEnvsInMochaTest({ HAPI_CLIENT_DURATION_RESET: 3600000 }, () => {
      it('should not schedule network updates when the client is replaced before the SDK update period', () => {
        const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
        expect(hapiService.scheduleNetworkUpdate).to.be.false;
      });
    });

    withOverriddenEnvsInMochaTest({ HAPI_CLIENT_DURATION_RESET: 2 * 24 * 60 * 60 * 1000 }, () => {
      it('should schedule network updates when the time reset is longer than the SDK update period', () => {
        const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
        expect(hapiService.scheduleNetworkUpdate).to.be.true;
      });
    });

    it('should schedule network updates when the time reset is disabled', () => {
      const hapiService = new HAPIService(logger, registry, hbarLimitService) as unknown as HAPIServiceTest;
      expect(hapiService.scheduleNetworkUpdate).to.be.true;
    });
  });
});
