// SPDX-License-Identifier: Apache-2.0

import MockAdapter from 'axios-mock-adapter';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import pino from 'pino';
import { Registry } from 'prom-client';
import sinon from 'sinon';

import { ConfigService } from '../../../src/config-service/services';
import { MirrorNodeClient } from '../../../src/relay/lib/clients';
import { predefined } from '../../../src/relay/lib/errors/JsonRpcError';
import { MirrorNodeClientError } from '../../../src/relay/lib/errors/MirrorNodeClientError';
import { CacheClientFactory } from '../../../src/relay/lib/factories/cacheClientFactory';
import { createLogsCallLimits } from '../../../src/relay/lib/services/ethService/ethCommonService/commonWorker';
import { type MirrorNodeContractLog, RequestDetails } from '../../../src/relay/lib/types';
import { isRequestAbortedError, requestAbortReason } from '../../../src/relay/lib/utils/requestAbort';
import { estimateLogsResponseSize } from '../../../src/relay/lib/utils/responseSizeBudget';
import { overrideEnvsInMochaDescribe, withOverriddenEnvsInMochaTest } from '../helpers';

chai.use(chaiAsPromised);

describe('eth_getLogs retry of a failed timestamp slice', function () {
  this.timeout(10000);

  overrideEnvsInMochaDescribe({ MIRROR_NODE_RETRIES: 0 });

  const logger = pino({ level: 'silent' });
  const LOGS_REGEX = /contracts\/results\/logs/;

  // four slices of one second each, starting at these seconds
  const TIMESTAMP_RANGE = ['gte:1707944548.000000000', 'lte:1707944552.000000000'];
  const SLICE_COUNT = 4;
  const FIRST_SLICE = 1707944548;
  const FAILING_SLICE = 1707944549;
  const THIRD_SLICE = 1707944550;
  const LAST_SLICE = 1707944551;
  const FAILING_SLICE_REGEX = new RegExp(`gte(:|%3A)${FAILING_SLICE}`);

  const log = (index: number, overrides: Partial<MirrorNodeContractLog> = {}): MirrorNodeContractLog =>
    ({
      address: '0x0000000000000000000000000000000000001389',
      bloom: '0x0123',
      contract_id: '0.0.5001',
      data: '0x0123',
      index,
      topics: ['0x97c1fc0a6ed5551bc831571325e9bdb365d06803100dc20648640ba24ce69750'],
      block_hash: '0xd773ec74b26ace67ee3924879a6bd35f3c4653baaa19f6c9baec7fac1269c55e',
      block_number: 73884554,
      timestamp: `1707944548.${String(index).padStart(9, '0')}`,
      transaction_hash: `0x${index.toString(16).padStart(64, '0')}`,
      transaction_index: 3,
      ...overrides,
    }) as MirrorNodeContractLog;

  const LOG_SIZE = estimateLogsResponseSize([log(0)]);

  const urlOf = (config: { url?: string }): string => decodeURIComponent(config.url ?? '');

  // the sequential fetch requests the original range, which no slice does
  const isWholeRange = (url: string): boolean => url.includes(TIMESTAMP_RANGE[0]) && url.includes(TIMESTAMP_RANGE[1]);

  const sliceOf = (url: string): number => Number(url.match(/gte:(\d+)\./)?.[1]);

  const serverError = (): [number, string] => [
    500,
    JSON.stringify({ _status: { messages: [{ message: 'Internal error' }] } }),
  ];

  const errorOf = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => null,
      (err: unknown) => err,
    );

  let registry: Registry;
  let mirrorNodeClient: MirrorNodeClient;
  let restMock: MockAdapter;
  let requestDetails: RequestDetails;
  let nextLogIndex: number;

  const oneNewLog = (): [number, string] => [200, JSON.stringify({ logs: [log(nextLogIndex++)] })];

  const sliceRequests = (slice: number): number =>
    restMock.history.get.map(urlOf).filter((url) => !isWholeRange(url) && sliceOf(url) === slice).length;

  const wholeRangeRequests = (): number => restMock.history.get.map(urlOf).filter(isWholeRange).length;

  // how many failed slices ended with the given outcome
  const sliceFailures = async (outcome: string): Promise<number> => {
    const metric = await registry.getSingleMetric('rpc_relay_mirror_node_log_slice_failure_count')!.get();
    const sample = metric.values.find((value) => value.labels.outcome === outcome);

    return sample?.value ?? 0;
  };

  // how many times the whole range was fetched sequentially after slicing, for the given reason
  const sequentialFallbacks = async (reason: string): Promise<number> => {
    const metric = await registry.getSingleMetric('rpc_relay_mirror_node_log_sequential_fallback_count')!.get();
    const sample = metric.values.find((value) => value.labels.reason === reason);

    return sample?.value ?? 0;
  };

  const fetchLogs = (details: RequestDetails = requestDetails): Promise<MirrorNodeContractLog[]> =>
    mirrorNodeClient.getContractResultsLogsWithRetry(details, SLICE_COUNT, { timestamp: TIMESTAMP_RANGE }, undefined);

  beforeEach(() => {
    registry = new Registry();
    mirrorNodeClient = new MirrorNodeClient(
      ConfigService.get('MIRROR_NODE_URL'),
      logger.child({ module: 'mirror-node' }),
      registry,
      CacheClientFactory.create(logger, registry),
    );
    restMock = new MockAdapter(mirrorNodeClient.getMirrorNodeRestInstance(), { onNoMatch: 'throwException' });
    requestDetails = new RequestDetails({ requestId: 'ethGetLogsSliceRetryTest', ipAddress: '0.0.0.0' });
    nextLogIndex = 0;

    sinon.stub(mirrorNodeClient, 'getMirrorNodeRetryDelay').returns(1);
  });

  afterEach(() => {
    restMock.restore();
    sinon.restore();
  });

  describe('errors that are retried', () => {
    const failures: { name: string; failOnce: () => void }[] = [
      { name: 'a 500 response', failOnce: () => restMock.onGet(FAILING_SLICE_REGEX).replyOnce(...serverError()) },
      { name: 'a 502 response', failOnce: () => restMock.onGet(FAILING_SLICE_REGEX).replyOnce(502) },
      { name: 'a 503 response', failOnce: () => restMock.onGet(FAILING_SLICE_REGEX).replyOnce(503) },
      { name: 'a 429 response', failOnce: () => restMock.onGet(FAILING_SLICE_REGEX).replyOnce(429) },
      { name: 'a timeout', failOnce: () => restMock.onGet(FAILING_SLICE_REGEX).timeoutOnce() },
      { name: 'a network error', failOnce: () => restMock.onGet(FAILING_SLICE_REGEX).networkErrorOnce() },
    ];

    for (const { name, failOnce } of failures) {
      it(`fetches only the failed slice again after ${name}`, async () => {
        failOnce();
        restMock.onGet(LOGS_REGEX).reply(oneNewLog);

        const logs = await fetchLogs();

        expect(logs).to.have.length(SLICE_COUNT);
        expect(sliceRequests(FAILING_SLICE)).to.equal(2);
        expect(sliceRequests(FIRST_SLICE)).to.equal(1);
        expect(sliceRequests(THIRD_SLICE)).to.equal(1);
        expect(sliceRequests(LAST_SLICE)).to.equal(1);
        expect(wholeRangeRequests()).to.equal(0);
      });
    }

    it('waits for the retry delay before fetching the slice again', async () => {
      const retryDelayMs = 80;
      (mirrorNodeClient.getMirrorNodeRetryDelay as sinon.SinonStub).returns(retryDelayMs);

      const failingSliceRequestTimes: number[] = [];
      restMock.onGet(LOGS_REGEX).reply((config) => {
        if (sliceOf(urlOf(config)) !== FAILING_SLICE) {
          return oneNewLog();
        }

        failingSliceRequestTimes.push(Date.now());
        const isFirstAttempt = failingSliceRequestTimes.length === 1;

        return isFirstAttempt ? serverError() : oneNewLog();
      });

      await fetchLogs();

      expect(failingSliceRequestTimes).to.have.length(2);
      // timers may fire a few milliseconds early
      expect(failingSliceRequestTimes[1] - failingSliceRequestTimes[0]).to.be.at.least(retryDelayMs - 10);
    });

    it('retries a slice only once, then returns its error without fetching the whole range', async () => {
      restMock.onGet(LOGS_REGEX).reply((config) => {
        return sliceOf(urlOf(config)) === FAILING_SLICE ? serverError() : oneNewLog();
      });

      const error = await errorOf(fetchLogs());

      expect(error).to.be.instanceOf(MirrorNodeClientError);
      expect((error as MirrorNodeClientError).statusCode).to.equal(500);
      expect((error as MirrorNodeClientError).message).to.equal('Internal error');
      expect(sliceRequests(FAILING_SLICE)).to.equal(2);
      expect(wholeRangeRequests()).to.equal(0);
    });
  });

  describe('retry limit of one sliced fetch', () => {
    // one slice at a time, so the order of the failures is fixed
    withOverriddenEnvsInMochaTest(
      { MIRROR_NODE_TIMESTAMP_SLICING_MAX_RETRIES: 2, MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY: 1 },
      () => {
        it('stops retrying once the limit is used up', async () => {
          const attemptsBySlice = new Map<number, number>();
          restMock.onGet(LOGS_REGEX).reply((config) => {
            const slice = sliceOf(urlOf(config));

            // every slice fails on its first attempt
            const attempts = (attemptsBySlice.get(slice) ?? 0) + 1;
            attemptsBySlice.set(slice, attempts);

            return attempts === 1 ? serverError() : oneNewLog();
          });

          const error = await errorOf(fetchLogs());

          expect(error).to.be.instanceOf(MirrorNodeClientError);
          expect(sliceRequests(FIRST_SLICE)).to.equal(2);
          expect(sliceRequests(FAILING_SLICE)).to.equal(2);
          // the third failure has no retry left, and it ends the sliced fetch before the last slice starts
          expect(sliceRequests(THIRD_SLICE)).to.equal(1);
          expect(sliceRequests(LAST_SLICE)).to.equal(0);
          expect(wholeRangeRequests()).to.equal(0);
        });
      },
    );

    withOverriddenEnvsInMochaTest({ MIRROR_NODE_TIMESTAMP_SLICING_MAX_RETRIES: 0 }, () => {
      it('returns the error of the first failure when the limit is 0', async () => {
        restMock.onGet(FAILING_SLICE_REGEX).replyOnce(...serverError());
        restMock.onGet(LOGS_REGEX).reply(oneNewLog);

        const error = await errorOf(fetchLogs());

        expect(error).to.be.instanceOf(MirrorNodeClientError);
        expect(sliceRequests(FAILING_SLICE)).to.equal(1);
        expect(wholeRangeRequests()).to.equal(0);
      });
    });
  });

  describe('errors that are not retried', () => {
    for (const status of [400, 501]) {
      it(`returns the error of a ${status} response without fetching the slice again`, async () => {
        restMock.onGet(FAILING_SLICE_REGEX).replyOnce(status);
        restMock.onGet(LOGS_REGEX).reply(oneNewLog);

        const error = await errorOf(fetchLogs());

        expect(error).to.be.instanceOf(MirrorNodeClientError);
        expect((error as MirrorNodeClientError).statusCode).to.equal(status);
        expect(sliceRequests(FAILING_SLICE)).to.equal(1);
        expect(wholeRangeRequests()).to.equal(0);
      });
    }

    it('does not fetch the slice again after its immature records ran out of attempts', async () => {
      const immatureAttempts = 2;
      sinon.stub(mirrorNodeClient, 'getMirrorNodeRequestRetryCount').returns(immatureAttempts);

      restMock.onGet(LOGS_REGEX).reply((config) => {
        if (sliceOf(urlOf(config)) !== FAILING_SLICE) {
          return oneNewLog();
        }

        const immatureLog = log(nextLogIndex++, { block_hash: '0x' });

        return [200, JSON.stringify({ logs: [immatureLog] })];
      });

      const error = await errorOf(fetchLogs());

      expect(error).to.equal(predefined.DEPENDENT_SERVICE_IMMATURE_RECORDS);
      expect(sliceRequests(FAILING_SLICE)).to.equal(immatureAttempts);
      expect(wholeRangeRequests()).to.equal(0);
    });

    it('does not fetch the slice again once the caller has abandoned the request', async () => {
      const retryDelayMs = 5000;
      (mirrorNodeClient.getMirrorNodeRetryDelay as sinon.SinonStub).returns(retryDelayMs);

      const caller = new AbortController();
      const abandonedRequestDetails = new RequestDetails({
        requestId: 'ethGetLogsSliceRetryTest',
        ipAddress: '0.0.0.0',
        abortSignal: caller.signal,
      });
      restMock.onGet(LOGS_REGEX).reply((config) => {
        return sliceOf(urlOf(config)) === FAILING_SLICE ? serverError() : oneNewLog();
      });

      const startedAt = Date.now();
      const pending = errorOf(fetchLogs(abandonedRequestDetails));
      // the failed slice is waiting for its retry by now
      setTimeout(() => caller.abort(requestAbortReason('client gone')), 50);
      const error = await pending;
      const elapsedMs = Date.now() - startedAt;

      expect(isRequestAbortedError(error)).to.equal(true);
      expect(sliceRequests(FAILING_SLICE)).to.equal(1);
      expect(wholeRangeRequests()).to.equal(0);
      // the wait for the retry ends with the request instead of running to its end
      expect(elapsedMs).to.be.lessThan(retryDelayMs / 2);
    });
  });

  describe('sequential fetch of the whole range', () => {
    withOverriddenEnvsInMochaTest({ MIRROR_NODE_PAGINATION_MAX: 2 }, () => {
      it('is used after a slice reached its page cap, without fetching that slice again', async () => {
        const wholeRangeLog = log(500);
        restMock.onGet(LOGS_REGEX).reply((config) => {
          const url = urlOf(config);
          if (isWholeRange(url)) {
            return [200, JSON.stringify({ logs: [wholeRangeLog] })];
          }

          if (sliceOf(url) !== FAILING_SLICE) {
            return oneNewLog();
          }

          // the slice always has one more page
          const nextPage = `/api/v1/contracts/results/logs?timestamp=gte:${FAILING_SLICE}.000000000&page=${nextLogIndex}`;

          return [200, JSON.stringify({ logs: [log(nextLogIndex++)], links: { next: nextPage } })];
        });

        const logs = await fetchLogs();

        expect(logs).to.deep.equal([wholeRangeLog]);
        // two pages of the one attempt
        expect(sliceRequests(FAILING_SLICE)).to.equal(2);
        expect(wholeRangeRequests()).to.equal(1);
        expect(await sequentialFallbacks('slice_page_cap')).to.equal(1);
        expect(await sequentialFallbacks('invalid_range')).to.equal(0);
      });
    });

    it('is used when the timestamp range cannot be split, before any slice is requested', async () => {
      const wholeRangeLog = log(500);
      restMock.onGet(LOGS_REGEX).reply(200, JSON.stringify({ logs: [wholeRangeLog] }));

      const logs = await mirrorNodeClient.getContractResultsLogsWithRetry(
        requestDetails,
        SLICE_COUNT,
        { timestamp: ['gte:invalid', 'lte:also-invalid'] },
        undefined,
      );

      expect(logs).to.deep.equal([wholeRangeLog]);
      expect(restMock.history.get).to.have.length(1);
      expect(await sequentialFallbacks('invalid_range')).to.equal(1);
      expect(await sequentialFallbacks('slice_page_cap')).to.equal(0);
    });

    it('is not counted when the slices return the logs', async () => {
      restMock.onGet(LOGS_REGEX).reply(oneNewLog);

      await fetchLogs();

      expect(await sequentialFallbacks('slice_page_cap')).to.equal(0);
      expect(await sequentialFallbacks('invalid_range')).to.equal(0);
    });

    it('is not counted when a slice error is returned to the caller', async () => {
      restMock.onGet(LOGS_REGEX).reply((config) => {
        return sliceOf(urlOf(config)) === FAILING_SLICE ? serverError() : oneNewLog();
      });

      await errorOf(fetchLogs());

      expect(await sequentialFallbacks('slice_page_cap')).to.equal(0);
      expect(await sequentialFallbacks('invalid_range')).to.equal(0);
    });

    it('is not counted for a fetch that was never sliced', async () => {
      restMock.onGet(LOGS_REGEX).reply(oneNewLog);

      await mirrorNodeClient.getContractResultsLogsWithRetry(
        requestDetails,
        1,
        { timestamp: TIMESTAMP_RANGE },
        undefined,
      );

      expect(await sequentialFallbacks('slice_page_cap')).to.equal(0);
      expect(await sequentialFallbacks('invalid_range')).to.equal(0);
    });
  });

  describe('metrics', () => {
    it('counts a retry that succeeded', async () => {
      restMock.onGet(FAILING_SLICE_REGEX).replyOnce(...serverError());
      restMock.onGet(LOGS_REGEX).reply(oneNewLog);

      await fetchLogs();

      expect(await sliceFailures('retry_succeeded')).to.equal(1);
      expect(await sliceFailures('retry_failed')).to.equal(0);
      expect(await sliceFailures('not_retried_limit_reached')).to.equal(0);
    });

    it('counts a retry that failed', async () => {
      restMock.onGet(LOGS_REGEX).reply((config) => {
        return sliceOf(urlOf(config)) === FAILING_SLICE ? serverError() : oneNewLog();
      });

      await errorOf(fetchLogs());

      expect(await sliceFailures('retry_succeeded')).to.equal(0);
      expect(await sliceFailures('retry_failed')).to.equal(1);
      expect(await sliceFailures('not_retried_limit_reached')).to.equal(0);
    });

    // one slice at a time, so the order of the failures is fixed
    withOverriddenEnvsInMochaTest(
      { MIRROR_NODE_TIMESTAMP_SLICING_MAX_RETRIES: 2, MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY: 1 },
      () => {
        it('counts a failed slice that was not retried because the limit was used up', async () => {
          const attemptsBySlice = new Map<number, number>();
          restMock.onGet(LOGS_REGEX).reply((config) => {
            const slice = sliceOf(urlOf(config));

            // every slice fails on its first attempt
            const attempts = (attemptsBySlice.get(slice) ?? 0) + 1;
            attemptsBySlice.set(slice, attempts);

            return attempts === 1 ? serverError() : oneNewLog();
          });

          await errorOf(fetchLogs());

          expect(await sliceFailures('retry_succeeded')).to.equal(2);
          expect(await sliceFailures('retry_failed')).to.equal(0);
          expect(await sliceFailures('not_retried_limit_reached')).to.equal(1);
        });
      },
    );

    it('does not count a failure that is never retried', async () => {
      restMock.onGet(FAILING_SLICE_REGEX).replyOnce(400);
      restMock.onGet(LOGS_REGEX).reply(oneNewLog);

      await errorOf(fetchLogs());

      expect(await sliceFailures('retry_succeeded')).to.equal(0);
      expect(await sliceFailures('retry_failed')).to.equal(0);
      expect(await sliceFailures('not_retried_limit_reached')).to.equal(0);
    });

    it('does not count a retry that was stopped before it was sent', async () => {
      (mirrorNodeClient.getMirrorNodeRetryDelay as sinon.SinonStub).returns(5000);

      const caller = new AbortController();
      const abandonedRequestDetails = new RequestDetails({
        requestId: 'ethGetLogsSliceRetryTest',
        ipAddress: '0.0.0.0',
        abortSignal: caller.signal,
      });
      restMock.onGet(LOGS_REGEX).reply((config) => {
        return sliceOf(urlOf(config)) === FAILING_SLICE ? serverError() : oneNewLog();
      });

      const pending = errorOf(fetchLogs(abandonedRequestDetails));
      // the failed slice is waiting for its retry by now
      setTimeout(() => caller.abort(requestAbortReason('client gone')), 50);
      await pending;

      expect(await sliceFailures('retry_succeeded')).to.equal(0);
      expect(await sliceFailures('retry_failed')).to.equal(0);
      expect(await sliceFailures('not_retried_limit_reached')).to.equal(0);
    });

    it('does not count a retry that was stopped while it was in flight', async () => {
      const caller = new AbortController();
      const abandonedRequestDetails = new RequestDetails({
        requestId: 'ethGetLogsSliceRetryTest',
        ipAddress: '0.0.0.0',
        abortSignal: caller.signal,
      });

      let failingSliceAttempts = 0;
      restMock.onGet(LOGS_REGEX).reply((config) => {
        if (sliceOf(urlOf(config)) !== FAILING_SLICE) {
          return oneNewLog();
        }

        failingSliceAttempts++;
        if (failingSliceAttempts === 1) {
          return serverError();
        }

        // the retry is still waiting for its response when the caller leaves
        setTimeout(() => caller.abort(requestAbortReason('client gone')), 20);

        return new Promise((resolve) => setTimeout(() => resolve(oneNewLog()), 500));
      });

      const error = await errorOf(fetchLogs(abandonedRequestDetails));

      expect(isRequestAbortedError(error)).to.equal(true);
      expect(failingSliceAttempts).to.equal(2);
      expect(await sliceFailures('retry_succeeded')).to.equal(0);
      expect(await sliceFailures('retry_failed')).to.equal(0);
      expect(await sliceFailures('not_retried_limit_reached')).to.equal(0);
    });
  });

  describe('size limits', () => {
    it('counts the logs of a retried slice once', async () => {
      const isSecondPage = (url: string): boolean => url.includes('page=2');
      const secondPage = `/api/v1/contracts/results/logs?timestamp=gte:${FAILING_SLICE}.000000000&page=2`;
      let secondPageRequests = 0;

      restMock.onGet(LOGS_REGEX).reply((config) => {
        const url = urlOf(config);
        if (sliceOf(url) !== FAILING_SLICE) {
          return oneNewLog();
        }

        if (!isSecondPage(url)) {
          return [200, JSON.stringify({ logs: [log(100)], links: { next: secondPage } })];
        }

        // the first attempt fails after its first page has been counted
        secondPageRequests++;

        return secondPageRequests === 1 ? serverError() : [200, JSON.stringify({ logs: [log(101)] })];
      });

      const call = createLogsCallLimits(requestDetails);
      const logs = await mirrorNodeClient.getContractResultsLogsWithRetry(
        call.requestDetails,
        SLICE_COUNT,
        { timestamp: TIMESTAMP_RANGE },
        undefined,
        call.limits,
      );
      call.dispose();

      // one log from each of the other three slices and two from the retried one
      expect(logs).to.have.length(5);
      expect(call.limits.budget.usedBytes).to.equal(LOG_SIZE * 5);
    });
  });
});
