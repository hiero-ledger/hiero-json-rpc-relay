// SPDX-License-Identifier: Apache-2.0

import axios, { type AxiosInstance } from 'axios';
import MockAdapter from 'axios-mock-adapter';
import BigNumber from 'bignumber.js';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { ethers } from 'ethers';
import pino, { type Logger } from 'pino';
import { type Histogram, type MetricValueWithName, Registry } from 'prom-client';
import proxyquire from 'proxyquire';
import sinon from 'sinon';

import { ConfigService } from '../../../src/config-service/services';
import { type JsonRpcError, MirrorNodeClientError, predefined } from '../../../src/relay';
import { isChildContractRecord, isSyntheticContractRecord, MirrorNodeClient } from '../../../src/relay/lib/clients';
import type { ICacheClient } from '../../../src/relay/lib/clients/cache/ICacheClient';
import constants from '../../../src/relay/lib/constants';
import { CacheClientFactory } from '../../../src/relay/lib/factories/cacheClientFactory';
import {
  DisabledTransactionTimestampIndex,
  TransactionTimestampIndexFactory,
} from '../../../src/relay/lib/services/transactionTimestampIndexService/TransactionTimestampIndexFactory';
import {
  type IAccountInfo,
  type IMirrorNodeLinks,
  type MirrorNodeBlock,
  type MirrorNodeContractLog,
  type MirrorNodeContractResultDetails,
  type MirrorNodeTransactionRecord,
  RequestDetails,
} from '../../../src/relay/lib/types';
import { mockData, overrideEnvsInMochaDescribe, random20BytesAddress, withOverriddenEnvsInMochaTest } from '../helpers';
chai.use(chaiAsPromised);

describe('MirrorNodeClient', async function () {
  this.timeout(20000);

  const registry = new Registry();
  const logger = pino({ level: 'silent' });
  const noTransactions = '?transactions=false';
  const requestDetails = new RequestDetails({ requestId: 'mirrorNodeClientTest', ipAddress: '0.0.0.0' });

  let instance: AxiosInstance, mock: MockAdapter, mirrorNodeInstance: MirrorNodeClient, cacheService: ICacheClient;

  before(() => {
    // mock axios
    instance = axios.create({
      baseURL: 'https://localhost:5551/api/v1',
      responseType: 'json' as const,
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 20 * 1000,
    });
    cacheService = CacheClientFactory.create(logger, registry);
    mirrorNodeInstance = new MirrorNodeClient(
      ConfigService.get('MIRROR_NODE_URL'),
      logger.child({ module: `mirror-node` }),
      registry,
      cacheService,
      instance,
    );
  });

  beforeEach(async () => {
    mock = new MockAdapter(instance);
    await cacheService.clear();
  });

  describe('constructor', () => {
    overrideEnvsInMochaDescribe({ TX_TIMESTAMP_INDEX_ENABLED: true });

    function mirrorNodeClientClassForMainThread(isMainThread: boolean): typeof MirrorNodeClient {
      return proxyquire.noCallThru()('../../../src/relay/lib/clients/mirrorNodeClient', {
        worker_threads: { isMainThread },
      }).MirrorNodeClient;
    }

    const buildLocalClientDeps = (): {
      localRegistry: Registry;
      localLogger: Logger;
      localInstance: AxiosInstance;
      localCache: ICacheClient;
    } => {
      const localRegistry = new Registry();
      const localLogger = pino({ level: 'silent' });
      const localInstance = axios.create({
        baseURL: 'https://localhost:5551/api/v1',
        responseType: 'json' as const,
        headers: {
          'Content-Type': 'application/json',
        },
        timeout: 20 * 1000,
      });
      const localCache = CacheClientFactory.create(localLogger, localRegistry);
      return { localRegistry, localLogger, localInstance, localCache };
    };

    it('should not log mirror node URLs when not on the main thread', () => {
      const MirrorNodeClientUnderTest = mirrorNodeClientClassForMainThread(false);
      const { localRegistry, localLogger, localInstance, localCache } = buildLocalClientDeps();
      const infoSpy = sinon.spy(localLogger, 'info');
      new MirrorNodeClientUnderTest(
        ConfigService.get('MIRROR_NODE_URL'),
        localLogger,
        localRegistry,
        localCache,
        localInstance,
      );
      expect(infoSpy.called).to.be.false;
    });

    it('should log mirror node URLs when on the main thread', () => {
      const MirrorNodeClientUnderTest = mirrorNodeClientClassForMainThread(true);
      const { localRegistry, localLogger, localInstance, localCache } = buildLocalClientDeps();
      const infoSpy = sinon.spy(localLogger, 'info');
      new MirrorNodeClientUnderTest(
        ConfigService.get('MIRROR_NODE_URL'),
        localLogger,
        localRegistry,
        localCache,
        localInstance,
      );
      expect(infoSpy.calledOnce).to.be.true;
      expect(infoSpy.firstCall.args[0]).to.include('Mirror Node client successfully configured');
    });

    it('defaults to the disabled timestamp index so the feature is off unless one is supplied', async () => {
      const { localRegistry, localLogger, localInstance, localCache } = buildLocalClientDeps();
      const client = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        localLogger,
        localRegistry,
        localCache,
        localInstance,
      );

      expect(client.transactionTimestampIndex).to.be.instanceOf(DisabledTransactionTimestampIndex);
      await client.transactionTimestampIndex.setMany([['0xaaa', '1.000000001']]);
      expect(await client.transactionTimestampIndex.get('0xaaa')).to.be.null;
    });

    it('exposes the timestamp index it was given, so writers and readers holding this client share it', async () => {
      const { localRegistry, localLogger, localInstance, localCache } = buildLocalClientDeps();
      const index = TransactionTimestampIndexFactory.create(localLogger);
      const client = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        localLogger,
        localRegistry,
        localCache,
        localInstance,
        undefined,
        undefined,
        index,
      );

      expect(client.transactionTimestampIndex).to.equal(index);
      await client.transactionTimestampIndex.setMany([['0xaaa', '1786958468.715212954']]);
      expect(await index.get('0xaaa')).to.equal('1786958468.715212954');
    });

    describe('MIRROR_NODE_HTTP_MAX_FREE_SOCKETS', () => {
      /** The `maxFreeSockets` of the http and https agents behind the rest and web3 clients. */
      const agentMaxFreeSockets = (): number[] => {
        const { localRegistry, localLogger, localCache } = buildLocalClientDeps();
        // no axios instance passed in, so the client builds its own agents from the config
        const client = new MirrorNodeClient(
          ConfigService.get('MIRROR_NODE_URL'),
          localLogger,
          localRegistry,
          localCache,
        );
        return [client['restClient'], client['web3Client']].flatMap((axiosClient) => [
          axiosClient.defaults.httpAgent.maxFreeSockets,
          axiosClient.defaults.httpsAgent.maxFreeSockets,
        ]);
      };

      it("defaults to Node's own 256 on both agents, so leaving it unset changes nothing", () => {
        expect(agentMaxFreeSockets()).to.deep.equal([256, 256, 256, 256]);
      });

      withOverriddenEnvsInMochaTest({ MIRROR_NODE_HTTP_MAX_FREE_SOCKETS: 1000 }, () => {
        it('passes the configured value to both the http and the https agent', () => {
          expect(agentMaxFreeSockets()).to.deep.equal([1000, 1000, 1000, 1000]);
        });
      });
    });
  });

  describe('isChildContractRecord', () => {
    it('accepts a record the mirror node flags as a child', () => {
      expect(isChildContractRecord({ child: true })).to.be.true;
    });

    it('rejects a record the mirror node flags as top-level', () => {
      expect(isChildContractRecord({ child: false })).to.be.false;
    });

    // Mirror nodes before v0.166 omit the flag; the record shape alone cannot tell a child from a HAPI contract call.
    it('rejects a record without the flag', () => {
      expect(isChildContractRecord({})).to.be.false;
    });

    it('rejects null and undefined', () => {
      expect(isChildContractRecord(null)).to.be.false;
      expect(isChildContractRecord(undefined)).to.be.false;
    });
  });

  describe('isSyntheticContractRecord', () => {
    // Shapes captured from testnet block 39363179 and from a mainnet contract-result page.
    const synthetic = { gas_limit: 0, nonce: null, v: null, r: null, s: null };
    const real = { gas_limit: 622500, nonce: 563318, v: 628, r: '0xeb7cdd87', s: '0x3dc6b242' };
    // A HAPI-submitted CONTRACTCALL: no ethereum signature, but it executed and resolves by hash.
    const hapiContractCall = { gas_limit: 150000, nonce: null, v: null, r: null, s: null };

    it('accepts a synthetic record', () => {
      expect(isSyntheticContractRecord(synthetic)).to.be.true;
    });

    it('rejects a real transaction', () => {
      expect(isSyntheticContractRecord(real)).to.be.false;
    });

    // A receipt built from their logs would have the wrong shape.
    it('rejects a HAPI-submitted contract call', () => {
      expect(isSyntheticContractRecord(hapiContractCall)).to.be.false;
    });

    it('rejects a record whose gas limit is unpopulated', () => {
      expect(isSyntheticContractRecord({ ...synthetic, gas_limit: null })).to.be.false;
    });

    it('rejects a record carrying only part of a signature', () => {
      expect(isSyntheticContractRecord({ ...synthetic, r: '0xeb7cdd87' })).to.be.false;
      expect(isSyntheticContractRecord({ ...synthetic, v: 628 })).to.be.false;
    });

    it('rejects null and undefined', () => {
      expect(isSyntheticContractRecord(null)).to.be.false;
      expect(isSyntheticContractRecord(undefined)).to.be.false;
    });
  });

  describe('Forwarded Header', () => {
    const testAccount = '0.0.123';
    const mockAccountResponse = { account: testAccount };

    it('should add Forwarded header with IPv4 address', async () => {
      const ipv4Address = '192.168.1.1';
      const requestDetailsWithIPv4 = new RequestDetails({
        requestId: 'testRequest',
        ipAddress: ipv4Address,
      });

      mock.onGet(`accounts/${testAccount}${noTransactions}`).reply(function (config) {
        expect(config.headers!['Forwarded']).to.equal(`for="${ipv4Address}"`);
        return [200, JSON.stringify(mockAccountResponse)];
      });

      const result = await mirrorNodeInstance.getAccount(testAccount, requestDetailsWithIPv4);
      expect(result).to.exist;
      expect(result!.account).to.equal(testAccount);
    });

    it('should add Forwarded header with IPv6 address wrapped in brackets', async () => {
      const ipv6Address = '2001:db8::1';
      const expectedForwardedValue = `for="[${ipv6Address}]"`;
      const requestDetailsWithIPv6 = new RequestDetails({
        requestId: 'testRequest',
        ipAddress: ipv6Address,
      });

      mock.onGet(`accounts/${testAccount}${noTransactions}`).reply(function (config) {
        expect(config.headers!['Forwarded']).to.equal(expectedForwardedValue);
        return [200, JSON.stringify(mockAccountResponse)];
      });

      const result = await mirrorNodeInstance.getAccount(testAccount, requestDetailsWithIPv6);
      expect(result).to.exist;
      expect(result!.account).to.equal(testAccount);
    });

    it('should not add Forwarded header when IP address is empty', async () => {
      const requestDetailsWithoutIP = new RequestDetails({
        requestId: 'testRequest',
        ipAddress: '',
      });

      mock.onGet(`accounts/${testAccount}${noTransactions}`).reply(function (config) {
        expect(config.headers).to.not.have.property('Forwarded');
        return [200, JSON.stringify(mockAccountResponse)];
      });

      const result = await mirrorNodeInstance.getAccount(testAccount, requestDetailsWithoutIP);
      expect(result).to.exist;
      expect(result!.account).to.equal(testAccount);
    });

    it('should not add Forwarded header when IP address is null', async () => {
      const requestDetailsWithoutIP = new RequestDetails({
        requestId: 'testRequest',
        ipAddress: '',
      });

      mock.onGet(`accounts/${testAccount}${noTransactions}`).reply(function (config) {
        expect(config.headers).to.not.have.property('Forwarded');
        return [200, JSON.stringify(mockAccountResponse)];
      });

      const result = await mirrorNodeInstance.getAccount(testAccount, requestDetailsWithoutIP);
      expect(result).to.exist;
      expect(result!.account).to.equal(testAccount);
    });

    it('should add Forwarded header for POST requests', async () => {
      const ipv4Address = '10.0.0.1';
      const requestDetailsWithIP = new RequestDetails({
        requestId: 'testRequest',
        ipAddress: ipv4Address,
      });
      const mockCallData = { data: 'test' };
      const mockResponse = { result: '0x123' };

      mock.onPost('contracts/call', mockCallData).reply(function (config) {
        expect(config.headers!['Forwarded']).to.equal(`for="${ipv4Address}"`);
        return [200, JSON.stringify(mockResponse)];
      });

      const result = await mirrorNodeInstance.postContractCall(mockCallData, requestDetailsWithIP);
      expect(result).to.exist;
      expect(result!.result).to.equal(mockResponse.result);
    });

    it('should not modify IPv6 address that already has brackets', async () => {
      const ipv6AddressWithBrackets = '[2001:db8::1]';
      const expectedForwardedValue = `for="${ipv6AddressWithBrackets}"`;
      const requestDetailsWithIPv6 = new RequestDetails({
        requestId: 'testRequest',
        ipAddress: ipv6AddressWithBrackets,
      });

      mock.onGet(`accounts/${testAccount}${noTransactions}`).reply(function (config) {
        expect(config.headers!['Forwarded']).to.equal(expectedForwardedValue);
        return [200, JSON.stringify(mockAccountResponse)];
      });

      const result = await mirrorNodeInstance.getAccount(testAccount, requestDetailsWithIPv6);
      expect(result).to.exist;
      expect(result!.account).to.equal(testAccount);
    });
  });

  describe('handleError', async () => {
    const CONTRACT_CALL_ENDPOINT = 'contracts/call';
    const nullResponseCodes = [404];
    const errorRepsonseCodes = [501, 503, 400, 429, 415, 500];

    for (const code of nullResponseCodes) {
      it(`returns null when ${code} is returned`, async () => {
        const error = new Error('test error') as Error & { response: string };
        error['response'] = 'test error';

        const result = mirrorNodeInstance.handleError(
          error,
          CONTRACT_CALL_ENDPOINT,
          CONTRACT_CALL_ENDPOINT,
          code,
          'POST',
        );
        expect(result).to.equal(null);
      });
    }

    for (const code of errorRepsonseCodes) {
      it(`throws an error when ${code} is returned`, async () => {
        try {
          const error = new Error('test error') as Error & { response: string };
          error['response'] = 'test error';
          mirrorNodeInstance.handleError(error, CONTRACT_CALL_ENDPOINT, CONTRACT_CALL_ENDPOINT, code, 'POST');
          expect.fail('should have thrown an error');
        } catch (e) {
          const thrown = e as Error;
          expect(thrown.message).to.equal('test error');
        }
      });
    }

    it('should gracefully handle HTML error responses', async () => {
      // Simulate Mirror Node returning HTML error page
      mock
        .onGet('accounts')
        .reply(
          502,
          `<!DOCTYPE html><html><head><title>502 Server Error</title></head><body>Error: Server Error</body></html>`,
        );
      await expect(mirrorNodeInstance.get('accounts', 'accounts', requestDetails))
        .to.eventually.be.rejectedWith('Request failed with status code 502')
        .and.have.property('statusCode', 502);
    });

    it('should gracefully handle empty error responses', async () => {
      // Simulate Mirror Node returning HTML error page
      mock.onGet('accounts').reply(503, ``);
      await expect(mirrorNodeInstance.get('accounts', 'accounts', requestDetails))
        .to.eventually.be.rejectedWith('Request failed with status code 503')
        .and.have.property('statusCode', 503);
    });
  });

  describe('request, retry and timeout counters', () => {
    // The client reads the retry delay at construction, so zero keeps the retry tests fast.
    overrideEnvsInMochaDescribe({ MIRROR_NODE_RETRY_DELAY: 0 });

    // A dedicated registry, since every client built on the shared one replaces its metrics.
    let counterRegistry: Registry;
    let client: MirrorNodeClient;
    let clientMock: MockAdapter;

    beforeEach(() => {
      counterRegistry = new Registry();
      // No injected axios instance, so requests go through the client's own axios-retry setup.
      client = new MirrorNodeClient(ConfigService.get('MIRROR_NODE_URL'), logger, counterRegistry, cacheService);
      clientMock = new MockAdapter(client.getMirrorNodeRestInstance());
    });

    const count = async (metricName: string): Promise<number> => {
      const metric = await counterRegistry.getSingleMetric(metricName)!.get();
      return metric.values.find((v) => v.labels.method === 'accounts')?.value ?? 0;
    };

    const counts = async (): Promise<Record<string, number>> => ({
      requests: await count('rpc_relay_mirror_node_request_count'),
      retries: await count('rpc_relay_mirror_node_retry_count'),
      timeouts: await count('rpc_relay_mirror_node_timeout_count'),
      timeoutRetries: await count('rpc_relay_mirror_node_timeout_retry_count'),
    });

    it('counts a successful request', async () => {
      clientMock.onGet('accounts').reply(200, JSON.stringify({ accounts: [] }));
      await expect(client.get('accounts', 'accounts', requestDetails)).to.eventually.deep.equal({ accounts: [] });
      expect(await counts()).to.deep.equal({ requests: 1, retries: 0, timeouts: 0, timeoutRetries: 0 });
    });

    it('counts a client-side timeout', async () => {
      clientMock.onGet('accounts').timeout();
      await expect(client.get('accounts', 'accounts', requestDetails, 0))
        .to.eventually.be.rejectedWith(
          /Relay timed out waiting for mirror node response after \d+ms \(MIRROR_NODE_TIMEOUT\)/,
        )
        .and.have.property('statusCode', 504);
      expect(await counts()).to.deep.equal({ requests: 1, retries: 0, timeouts: 1, timeoutRetries: 0 });
    });

    it('counts a client-side timeout reported as ETIMEDOUT when clarifyTimeoutError is on', async () => {
      const restInstance = client.getMirrorNodeRestInstance();
      restInstance.defaults.transitional = { ...restInstance.defaults.transitional, clarifyTimeoutError: true };
      clientMock.onGet('accounts').timeout();
      await expect(client.get('accounts', 'accounts', requestDetails, 0)).to.eventually.be.rejectedWith(
        /Relay timed out waiting for mirror node response after \d+ms \(MIRROR_NODE_TIMEOUT\)/,
      );
      expect(await counts()).to.deep.equal({ requests: 1, retries: 0, timeouts: 1, timeoutRetries: 0 });
    });

    it('does not count an upstream 504 as a timeout', async () => {
      clientMock.onGet('accounts').reply(504, ``);
      await expect(client.get('accounts', 'accounts', requestDetails))
        .to.eventually.be.rejectedWith('Mirror node returned HTTP 504')
        .and.have.property('statusCode', 504);
      expect(await counts()).to.deep.equal({ requests: 1, retries: 0, timeouts: 0, timeoutRetries: 0 });
    });

    it('keeps the mirror node message on an upstream 504 that carries one', async () => {
      clientMock
        .onGet('accounts')
        .reply(504, JSON.stringify({ _status: { messages: [{ message: 'Upstream query timed out' }] } }));
      await expect(client.get('accounts', 'accounts', requestDetails))
        .to.eventually.be.rejectedWith('Upstream query timed out')
        .and.have.property('statusCode', 504);
    });

    it('counts timed-out attempts that are retried before a success as timeout retries', async () => {
      clientMock
        .onGet('accounts')
        .timeoutOnce()
        .onGet('accounts')
        .timeoutOnce()
        .onGet('accounts')
        .reply(200, JSON.stringify({ accounts: [] }));
      await expect(client.get('accounts', 'accounts', requestDetails, 2)).to.eventually.deep.equal({ accounts: [] });
      expect(await counts()).to.deep.equal({ requests: 1, retries: 2, timeouts: 0, timeoutRetries: 2 });
    });

    it('counts timeout retries and the final timeout when every attempt times out', async () => {
      clientMock.onGet('accounts').timeout();
      await expect(client.get('accounts', 'accounts', requestDetails, 2)).to.eventually.be.rejectedWith(
        /Relay timed out waiting for mirror node response after \d+ms \(MIRROR_NODE_TIMEOUT\)/,
      );
      expect(await counts()).to.deep.equal({ requests: 1, retries: 2, timeouts: 1, timeoutRetries: 2 });
    });

    it('counts a retry after a network error, but not as a timeout retry', async () => {
      clientMock
        .onGet('accounts')
        .networkErrorOnce()
        .onGet('accounts')
        .reply(200, JSON.stringify({ accounts: [] }));
      await expect(client.get('accounts', 'accounts', requestDetails, 1)).to.eventually.deep.equal({ accounts: [] });
      expect(await counts()).to.deep.equal({ requests: 1, retries: 1, timeouts: 0, timeoutRetries: 0 });
    });
  });

  it('Can extract the account number out of an account pagination next link url', async () => {
    const accountId = '0.0.123';
    const url = `/api/v1/accounts/${accountId}?limit=100&timestamp=lt:1682455406.562695326`;
    const extractedAccountId = mirrorNodeInstance.extractAccountIdFromUrl(url);
    expect(extractedAccountId).to.eq(accountId);
  });

  it('Can extract the evm address out of an account pagination next link url', async () => {
    const evmAddress = '0x583031d1113ad414f02576bd6afa5bbdf935b7d9';
    const url = `/api/v1/accounts/${evmAddress}?limit=100&timestamp=lt:1682455406.562695326`;
    const extractedEvmAddress = mirrorNodeInstance.extractAccountIdFromUrl(url);
    expect(extractedEvmAddress).to.eq(evmAddress);
  });

  it('it should have a `request` method ', async () => {
    expect(mirrorNodeInstance).to.exist;
    expect(mirrorNodeInstance['request']).to.exist;
  });

  it('`restUrl` is exposed and correct', async () => {
    const domain = ConfigService.get('MIRROR_NODE_URL').replace(/^https?:\/\//, '');
    const prodMirrorNodeInstance = new MirrorNodeClient(
      domain,
      logger.child({ module: `mirror-node` }),
      registry,
      cacheService,
    );
    expect(prodMirrorNodeInstance.restUrl).to.eq(`https://${domain}/api/v1/`);
  });

  it('Can extract the account number out of an account pagination next link url', async () => {
    const accountId = '0.0.123';
    const url = `/api/v1/accounts/${accountId}?limit=100&timestamp=lt:1682455406.562695326`;
    const extractedAccountId = mirrorNodeInstance.extractAccountIdFromUrl(url);
    expect(extractedAccountId).to.eq(accountId);
  });

  it('Can extract the evm address out of an account pagination next link url', async () => {
    const evmAddress = '0x583031d1113ad414f02576bd6afa5bbdf935b7d9';
    const url = `/api/v1/accounts/${evmAddress}?limit=100&timestamp=lt:1682455406.562695326`;
    const extractedEvmAddress = mirrorNodeInstance.extractAccountIdFromUrl(url);
    expect(extractedEvmAddress).to.eq(evmAddress);
  });

  withOverriddenEnvsInMochaTest({ MIRROR_NODE_URL_HEADER_X_API_KEY: 'abc123iAManAPIkey' }, () => {
    it('Can provide custom x-api-key header', async () => {
      const mirrorNodeInstanceOverridden = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: `mirror-node` }),
        registry,
        cacheService,
      );
      const axiosHeaders = mirrorNodeInstanceOverridden.getMirrorNodeRestInstance().defaults.headers.common;
      expect(axiosHeaders).has.property('x-api-key');
      expect(axiosHeaders['x-api-key']).to.eq(ConfigService.get('MIRROR_NODE_URL_HEADER_X_API_KEY'));
    });
  });

  withOverriddenEnvsInMochaTest({ MIRROR_NODE_AUTH_HEADER: 'Basic YWRtaW46cGFzc3dvcmQxMjM=' }, () => {
    it('Can provide Authorization header', async () => {
      const mirrorNodeInstanceOverridden = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: `mirror-node` }),
        registry,
        cacheService,
      );

      const axiosHeaders = mirrorNodeInstanceOverridden.getMirrorNodeRestInstance().defaults.headers.common;
      expect(axiosHeaders).has.property('Authorization');
      expect(axiosHeaders['Authorization']).to.eq(ConfigService.get('MIRROR_NODE_AUTH_HEADER'));
    });
  });

  describe('Is-Modularized', () => {
    it('should NOT include Is-Modularized header when not set', async () => {
      const mirrorNodeInstanceOverridden = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: `mirror-node` }),
        registry,
        cacheService,
      );
      const axiosHeaders = mirrorNodeInstanceOverridden.getMirrorNodeRestInstance().defaults.headers.common;

      expect(axiosHeaders).not.has.property('Is-Modularized');
    });

    withOverriddenEnvsInMochaTest({ USE_MIRROR_NODE_MODULARIZED_SERVICES: false }, () => {
      it('should set the Is-Modularized header to false when the routing preference is explicitly set to false', async () => {
        const mirrorNodeInstanceOverridden = new MirrorNodeClient(
          ConfigService.get('MIRROR_NODE_URL'),
          logger.child({ module: `mirror-node` }),
          registry,
          cacheService,
        );
        const axiosHeaders = mirrorNodeInstanceOverridden.getMirrorNodeRestInstance().defaults.headers.common;

        expect(axiosHeaders).has.property('Is-Modularized');
        expect(axiosHeaders['Is-Modularized']).to.equal('false');
      });
    });

    withOverriddenEnvsInMochaTest({ USE_MIRROR_NODE_MODULARIZED_SERVICES: true }, () => {
      it('should set the Is-Modularized header to true when the routing preference is explicitly set to true', async () => {
        const mirrorNodeInstanceOverridden = new MirrorNodeClient(
          ConfigService.get('MIRROR_NODE_URL'),
          logger.child({ module: `mirror-node` }),
          registry,
          cacheService,
        );
        const axiosHeaders = mirrorNodeInstanceOverridden.getMirrorNodeRestInstance().defaults.headers.common;

        expect(axiosHeaders).has.property('Is-Modularized');
        expect(axiosHeaders['Is-Modularized']).to.equal('true');
      });
    });
  });

  it('`getQueryParams` general', async () => {
    const queryParams = {
      limit: 5,
      order: 'desc',
      timestamp: '1586567700.453054000',
    };

    const queryParamsString = mirrorNodeInstance.getQueryParams(queryParams);
    expect(queryParamsString).equal('?limit=5&order=desc&timestamp=1586567700.453054000');
  });

  it('`getQueryParams` contract result related', async () => {
    const queryParams = {
      'block.hash':
        '0x1eaf1abbd64bbcac7f473f0272671c66d3d1d64f584112b11cd4d2063e736305312fcb305804a48baa41571e71c39c61',
      'block.number': 5,
      from: '0x0000000000000000000000000000000000000065',
      internal: 'true',
      'transaction.index': '1586567700.453054000',
    };

    const queryParamsString = mirrorNodeInstance.getQueryParams(queryParams);
    expect(queryParamsString).equal(
      '?block.hash=0x1eaf1abbd64bbcac7f473f0272671c66d3d1d64f584112b11cd4d2063e736305312fcb305804a48baa41571e71c39c61' +
        '&block.number=5&from=0x0000000000000000000000000000000000000065&internal=true&transaction.index=1586567700.453054000',
    );
  });

  it('`getQueryParams` logs related', async () => {
    const queryParams = {
      topic0: ['0x0a', '0x0b'],
      topic1: '0x0c',
      topic2: ['0x0d', '0x0e'],
      topic3: '0x0f',
    };

    const queryParamsString = mirrorNodeInstance.getQueryParams(queryParams);
    expect(queryParamsString).equal('?topic0=0x0a&topic0=0x0b&topic1=0x0c&topic2=0x0d&topic2=0x0e&topic3=0x0f');
  });

  it('`get` works', async () => {
    mock.onGet('accounts').reply(
      200,
      JSON.stringify({
        accounts: [
          {
            account: '0.0.1',
            balance: {
              balance: '536516344215',
              timestamp: '1652985000.085209000',
            },
            timestamp: '1652985000.085209000',
          },
          {
            account: '0.0.2',
            balance: {
              balance: '4045894480417537000',
              timestamp: '1652985000.085209000',
            },
            timestamp: '1652985000.085209000',
          },
        ],
        links: {
          next: '/api/v1/accounts?limit=1&account.id=gt:0.0.1',
        },
      }),
    );

    const result = await mirrorNodeInstance.get<{ accounts: IAccountInfo[]; links: IMirrorNodeLinks }>(
      'accounts',
      'accounts',
      requestDetails,
    );
    expect(result).to.exist;
    expect(result!.links).to.exist;
    expect(result!.links.next).to.exist;
    expect(result!.accounts).to.exist;
    expect(result!.accounts.length).to.gt(0);
    result!.accounts.forEach((acc) => {
      expect(acc.account).to.exist;
      expect(acc.balance).to.exist;
      expect(acc.balance!.balance).to.exist;
      expect(acc.balance!.timestamp).to.exist;
    });
  });

  it('`post` works', async () => {
    const mockResult = {
      result: '0x3234333230',
    };
    mock.onPost('contracts/call', { foo: 'bar' }).reply(200, JSON.stringify(mockResult));

    const result = await mirrorNodeInstance.post<typeof mockResult>(
      'contracts/call',
      { foo: 'bar' },
      'contracts/call',
      requestDetails,
    );
    expect(result).to.exist;
    expect(result!.result).to.exist;
    expect(result!.result).to.eq(mockResult.result);
  });

  it('`post` writes a bigint in the body as an exact JSON number', async () => {
    mock.onPost('contracts/call').reply(200, JSON.stringify({ result: '0x' }));
    mock.resetHistory();

    await mirrorNodeInstance.post(
      'contracts/call',
      { balance: constants.INT64_MAX, nested: [{ nonce: BigInt(1) }], to: '0x1' },
      'contracts/call',
      requestDetails,
    );

    expect(mock.history.post[0].data).to.equal('{"balance":9223372036854775807,"nested":[{"nonce":1}],"to":"0x1"}');
  });

  it('call to non-existing REST route returns 404', async () => {
    try {
      expect(await mirrorNodeInstance.get('non-existing-route', 'non-existing-route', requestDetails)).to.throw;
    } catch (err) {
      const thrown = err as MirrorNodeClientError;
      expect(thrown.statusCode).to.eq(404);
    }
  });

  it('`getAccount` works', async () => {
    const alias = 'HIQQEXWKW53RKN4W6XXC4Q232SYNZ3SZANVZZSUME5B5PRGXL663UAQA';
    mock.onGet(`accounts/${alias}${noTransactions}`).reply(
      200,
      JSON.stringify({
        transactions: [
          {
            nonce: 3,
          },
        ],
        links: {
          next: null,
        },
      }),
    );

    const result = await mirrorNodeInstance.getAccount(alias, requestDetails);
    expect(result).to.exist;
    expect(result!.links).to.exist;
    expect(result!.links!.next).to.equal(null);
    expect(result!.transactions!.length).to.gt(0);
    expect(result!.transactions![0].nonce).to.equal(3);
  });

  it('`getBlock by hash` works', async () => {
    const hash = '0x3c08bbbee74d287b1dcd3f0ca6d1d2cb92c90883c4acf9747de9f3f3162ad25b999fc7e86699f60f2a3fb3ed9a646c6b';
    mock.onGet(`blocks/${hash}`).reply(
      200,
      JSON.stringify({
        count: 3,
        hapi_version: '0.27.0',
        hash: '0x3c08bbbee74d287b1dcd3f0ca6d1d2cb92c90883c4acf9747de9f3f3162ad25b999fc7e86699f60f2a3fb3ed9a646c6b',
        name: '2022-05-03T06_46_26.060890949Z.rcd',
        number: 77,
        previous_hash:
          '0xf7d6481f659c866c35391ee230c374f163642ebf13a5e604e04a95a9ca48a298dc2dfa10f51bcbaab8ae23bc6d662a0b',
        size: null,
        timestamp: {
          from: '1651560386.060890949',
          to: '1651560389.060890949',
        },
      }),
    );

    const result = await mirrorNodeInstance.getBlock(hash, requestDetails);
    expect(result).to.exist;
    expect(result.count).equal(3);
    expect(result.number).equal(77);
  });

  it('`getBlock by number` works', async () => {
    const number = 3;
    mock.onGet(`blocks/${number}`).reply(
      200,
      JSON.stringify({
        count: 3,
        hapi_version: '0.27.0',
        hash: '0x3c08bbbee74d287b1dcd3f0ca6d1d2cb92c90883c4acf9747de9f3f3162ad25b999fc7e86699f60f2a3fb3ed9a646c6b',
        name: '2022-05-03T06_46_26.060890949Z.rcd',
        number: 77,
        previous_hash:
          '0xf7d6481f659c866c35391ee230c374f163642ebf13a5e604e04a95a9ca48a298dc2dfa10f51bcbaab8ae23bc6d662a0b',
        size: null,
        timestamp: {
          from: '1651560386.060890949',
          to: '1651560389.060890949',
        },
      }),
    );

    const result = await mirrorNodeInstance.getBlock(number, requestDetails);
    expect(result).to.exist;
    expect(result.count).equal(3);
    expect(result.number).equal(77);
  });

  const block = {
    count: 3,
    hapi_version: '0.27.0',
    hash: '0x3c08bbbee74d287b1dcd3f0ca6d1d2cb92c90883c4acf9747de9f3f3162ad25b999fc7e86699f60f2a3fb3ed9a646c6b',
    name: '2022-05-03T06_46_26.060890949Z.rcd',
    number: 77,
    previous_hash: '0xf7d6481f659c866c35391ee230c374f163642ebf13a5e604e04a95a9ca48a298dc2dfa10f51bcbaab8ae23bc6d662a0b',
    size: null,
    timestamp: {
      from: '1651560386.060890949',
      to: '1651560389.060890949',
    },
  };
  it('`getBlocks` by number', async () => {
    const number = 3;
    mock
      .onGet(`blocks?block.number=${number}&limit=100&order=asc`)
      .reply(200, JSON.stringify({ blocks: [block], links: { next: null } }));

    const result = await mirrorNodeInstance.getBlocks(requestDetails, number);
    expect(result).to.exist;
    expect(result!.links).to.exist;
    expect(result!.links!.next).to.equal(null);
    expect(result!.blocks.length).to.gt(0);
    const firstBlock = result!.blocks[0];
    expect(firstBlock.count).equal(block.count);
    expect(firstBlock.number).equal(block.number);
  });

  it('`getBlocks` by timestamp', async () => {
    const timestamp = '1651560786.960890949';
    mock
      .onGet(`blocks?timestamp=${timestamp}&limit=100&order=asc`)
      .reply(200, JSON.stringify({ blocks: [block], links: { next: null } }));

    const result = await mirrorNodeInstance.getBlocks(requestDetails, undefined, timestamp);
    expect(result).to.exist;
    expect(result!.links).to.exist;
    expect(result!.links!.next).to.equal(null);
    expect(result!.blocks.length).to.gt(0);
    const firstBlock = result!.blocks[0];
    expect(firstBlock.count).equal(block.count);
    expect(firstBlock.number).equal(block.number);
  });

  const DEFAULT_PAGE_MAX = 20; // Page ceiling supplied by getBlocksByRange callers

  it('`getBlocksByRange` returns a flat, oldest-to-newest list for a single-page range', async () => {
    const fromBlock = 5;
    const toBlock = 7;
    const rangeBlocks = [
      { ...block, number: 5 },
      { ...block, number: 6 },
      { ...block, number: 7 },
    ];
    mock
      .onGet(`blocks?block.number=gte:${fromBlock}&block.number=lte:${toBlock}&limit=100&order=asc`)
      .reply(200, JSON.stringify({ blocks: rangeBlocks, links: { next: null } }));

    const result = await mirrorNodeInstance.getBlocksByRange(requestDetails, fromBlock, toBlock, DEFAULT_PAGE_MAX);

    expect(result).to.be.an('array').with.lengthOf(3);
    expect(result.map((b) => b.number)).to.deep.equal([5, 6, 7]);
  });

  it('`getBlocksByRange` follows links.next and concatenates every page', async () => {
    const fromBlock = 1;
    const toBlock = 4;
    const firstPageUrl = `blocks?block.number=gte:${fromBlock}&block.number=lte:${toBlock}&limit=100&order=asc`;
    const nextPageUrl = `blocks?block.number=gte:3&block.number=lte:${toBlock}&limit=100&order=asc`;
    mock.onGet(firstPageUrl).reply(
      200,
      JSON.stringify({
        blocks: [
          { ...block, number: 1 },
          { ...block, number: 2 },
        ],
        links: { next: `/api/v1/${nextPageUrl}` },
      }),
    );
    mock.onGet(nextPageUrl).reply(
      200,
      JSON.stringify({
        blocks: [
          { ...block, number: 3 },
          { ...block, number: 4 },
        ],
        links: { next: null },
      }),
    );

    const result = await mirrorNodeInstance.getBlocksByRange(requestDetails, fromBlock, toBlock, DEFAULT_PAGE_MAX);

    expect(result.map((b) => b.number)).to.deep.equal([1, 2, 3, 4]);
  });

  it('`getBlocksByRange` warms the per-block cache so subsequent getBlock calls resolve without a network request', async () => {
    const fromBlock = 10;
    const toBlock = 11;
    const rangeBlocks = [
      { ...block, number: 10 },
      { ...block, number: 11 },
    ];
    // replyOnce: the range endpoint is available exactly once; any repeat fetch would throw
    mock
      .onGet(`blocks?block.number=gte:${fromBlock}&block.number=lte:${toBlock}&limit=100&order=asc`)
      .replyOnce(200, JSON.stringify({ blocks: rangeBlocks, links: { next: null } }));
    // no mock registered for blocks/10 or blocks/11 — MockAdapter throws on unmatched requests

    await mirrorNodeInstance.getBlocksByRange(requestDetails, fromBlock, toBlock, DEFAULT_PAGE_MAX);

    // Both blocks must now be served from cache; if either hits the network, MockAdapter throws
    const b10 = await mirrorNodeInstance.getBlock(10, requestDetails);
    const b11 = await mirrorNodeInstance.getBlock(11, requestDetails);
    expect(b10.number).to.equal(10);
    expect(b11.number).to.equal(11);
  });

  withOverriddenEnvsInMochaTest({ MIRROR_NODE_BLOCK_RANGE_CACHE_ENABLED: false }, () => {
    it('`getBlocksByRange` does not write the fetched blocks to the per-block cache', async () => {
      const fromBlock = 10;
      const toBlock = 11;
      const rangeBlocks = [
        { ...block, number: 10 },
        { ...block, number: 11 },
      ];
      mock
        .onGet(`blocks?block.number=gte:${fromBlock}&block.number=lte:${toBlock}&limit=100&order=asc`)
        .replyOnce(200, JSON.stringify({ blocks: rangeBlocks, links: { next: null } }));

      const blocks = await mirrorNodeInstance.getBlocksByRange(requestDetails, fromBlock, toBlock, DEFAULT_PAGE_MAX);

      const cachedBlock10 = await cacheService.getAsync(`${constants.CACHE_KEY.GET_BLOCK}.10`, 'test');
      const cachedBlock11 = await cacheService.getAsync(`${constants.CACHE_KEY.GET_BLOCK}.11`, 'test');

      expect(blocks.map((b) => b.number)).to.deep.equal([10, 11]);
      expect(cachedBlock10).to.be.null;
      expect(cachedBlock11).to.be.null;
    });
  });

  describe('block cache reuse metrics', () => {
    // A dedicated registry, since every client built on the shared one replaces its metrics.
    let metricsRegistry: Registry;
    let client: MirrorNodeClient;

    const rangeUrl = (fromBlock: number, toBlock: number): string =>
      `blocks?block.number=gte:${fromBlock}&block.number=lte:${toBlock}&limit=100&order=asc`;
    const rangeBlocks = [
      { ...block, number: 10 },
      { ...block, number: 11 },
    ];

    const metricValue = async (name: string, label: string, value: string): Promise<number> => {
      const metric = await metricsRegistry.getSingleMetric(name)!.get();
      return metric.values.find((v) => v.labels[label] === value)?.value ?? 0;
    };
    const rangeWrites = (): Promise<number> =>
      metricValue('rpc_relay_block_range_cache_writes_total', 'method', 'blocks');
    const hits = async (): Promise<{ range: number; getBlock: number }> => ({
      range: await metricValue('rpc_relay_block_cache_hits_total', 'source', 'range'),
      getBlock: await metricValue('rpc_relay_block_cache_hits_total', 'source', 'getBlock'),
    });

    beforeEach(() => {
      metricsRegistry = new Registry();
      client = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger,
        metricsRegistry,
        cacheService,
        instance,
      );
    });

    it('counts every block the range fetch writes and tags each cached entry with the range source', async () => {
      mock.onGet(rangeUrl(10, 11)).replyOnce(200, JSON.stringify({ blocks: rangeBlocks, links: { next: null } }));

      const blocks = await client.getBlocksByRange(requestDetails, 10, 11, DEFAULT_PAGE_MAX);

      expect(await rangeWrites()).to.equal(2);
      expect(await cacheService.getAsync(`${constants.CACHE_KEY.GET_BLOCK}.10`, 'test')).to.have.property(
        '_src',
        'range',
      );
      expect(await cacheService.getAsync(`${constants.CACHE_KEY.GET_BLOCK}.11`, 'test')).to.have.property(
        '_src',
        'range',
      );
      // The blocks returned to the caller are not tagged.
      blocks.forEach((b) => expect(b).to.not.have.property('_src'));
    });

    it('counts a hit on a range-written entry as source=range and returns the block without the marker', async () => {
      mock.onGet(rangeUrl(10, 11)).replyOnce(200, JSON.stringify({ blocks: rangeBlocks, links: { next: null } }));
      await client.getBlocksByRange(requestDetails, 10, 11, DEFAULT_PAGE_MAX);

      const first = await client.getBlock(10, requestDetails);
      const second = await client.getBlock(10, requestDetails);

      expect(first).to.deep.equal({ ...block, number: 10 });
      expect(second).to.deep.equal({ ...block, number: 10 });
      expect(await hits()).to.deep.equal({ range: 2, getBlock: 0 });
      // Stripping the marker from the returned block must not strip it from the cache entry.
      expect(await cacheService.getAsync(`${constants.CACHE_KEY.GET_BLOCK}.10`, 'test')).to.have.property(
        '_src',
        'range',
      );
    });

    it('counts a hit on an entry getBlock cached itself as source=getBlock', async () => {
      mock.onGet('blocks/12').replyOnce(200, JSON.stringify({ ...block, number: 12 }));

      await client.getBlock(12, requestDetails); // miss: fetched and cached without a marker
      const cached = await client.getBlock(12, requestDetails);

      expect(cached).to.deep.equal({ ...block, number: 12 });
      expect(await hits()).to.deep.equal({ range: 0, getBlock: 1 });
      expect(await rangeWrites()).to.equal(0);
    });

    it('does not overwrite or count blocks the caller reports as already cached', async () => {
      mock.onGet('blocks/10').replyOnce(200, JSON.stringify({ ...block, number: 10 }));
      mock.onGet(rangeUrl(10, 11)).replyOnce(200, JSON.stringify({ blocks: rangeBlocks, links: { next: null } }));

      await client.getBlock(10, requestDetails); // miss: cached by getBlock, as eth_getLogs does for its bounds
      const blocks = await client.getBlocksByRange(requestDetails, 10, 11, DEFAULT_PAGE_MAX, [10]);
      await client.getBlock(10, requestDetails);
      await client.getBlock(11, requestDetails);

      expect(blocks.map((b) => b.number)).to.deep.equal([10, 11]);
      expect(await rangeWrites()).to.equal(1);
      expect(await hits()).to.deep.equal({ range: 1, getBlock: 1 });
    });

    withOverriddenEnvsInMochaTest({ MIRROR_NODE_BLOCK_RANGE_CACHE_ENABLED: false }, () => {
      it('counts no range writes and no range hits when the range cache is disabled', async () => {
        mock.onGet(rangeUrl(10, 11)).replyOnce(200, JSON.stringify({ blocks: rangeBlocks, links: { next: null } }));
        mock.onGet('blocks/10').replyOnce(200, JSON.stringify({ ...block, number: 10 }));

        await client.getBlocksByRange(requestDetails, 10, 11, DEFAULT_PAGE_MAX);
        const fetched = await client.getBlock(10, requestDetails); // not cached by the range, so a network fetch

        expect(fetched).to.deep.equal({ ...block, number: 10 });
        expect(await rangeWrites()).to.equal(0);
        expect(await hits()).to.deep.equal({ range: 0, getBlock: 0 });
      });
    });
  });

  it('`getBlocksByRange` honours a caller-supplied page cap', async () => {
    const fromBlock = 1;
    const toBlock = 400;
    const firstPageUrl = `blocks?block.number=gte:${fromBlock}&block.number=lte:${toBlock}&limit=100&order=asc`;
    const secondPageUrl = `blocks?block.number=gte:101&block.number=lte:${toBlock}&limit=100&order=asc`;
    const thirdPageUrl = `blocks?block.number=gte:201&block.number=lte:${toBlock}&limit=100&order=asc`;
    mock
      .onGet(firstPageUrl)
      .reply(200, JSON.stringify({ blocks: [{ ...block, number: 1 }], links: { next: `/api/v1/${secondPageUrl}` } }));
    mock
      .onGet(secondPageUrl)
      .reply(200, JSON.stringify({ blocks: [{ ...block, number: 101 }], links: { next: `/api/v1/${thirdPageUrl}` } }));
    // no mock for the third page — traversal must stop before requesting it

    try {
      await mirrorNodeInstance.getBlocksByRange(requestDetails, fromBlock, toBlock, 2);
      expect.fail('should have thrown an error');
    } catch (e) {
      const thrown = e as JsonRpcError;
      expect(thrown.message).to.equal('Exceeded maximum mirror node pagination count: 2');
      expect(thrown.code).to.equal(predefined.PAGINATION_MAX(0).code);
    }
  });

  it('`getContract`', async () => {
    mock.onGet(`contracts/${mockData.contractEvmAddress}`).reply(200, JSON.stringify(mockData.contract));
    const result = await mirrorNodeInstance.getContract(mockData.contractEvmAddress, requestDetails);
    expect(result).to.exist;
    expect(result!.contract_id).equal('0.0.2000');
  });

  it('`getContract` not found', async () => {
    mock.onGet(`contracts/${mockData.contractEvmAddress}`).reply(404, JSON.stringify(mockData.notFound));
    const result = await mirrorNodeInstance.getContract(mockData.contractEvmAddress, requestDetails);
    expect(result).to.be.null;
  });

  it('`getAccount`', async () => {
    mock.onGet(`accounts/${mockData.accountEvmAddress}${noTransactions}`).reply(200, JSON.stringify(mockData.account));

    const result = await mirrorNodeInstance.getAccount(mockData.accountEvmAddress, requestDetails);
    expect(result).to.exist;
    expect(result!.account).equal('0.0.1014');
  });

  it('`getAccount` not found', async () => {
    const evmAddress = '0x00000000000000000000000000000000000003f6';
    mock.onGet(`accounts/${evmAddress}${noTransactions}`).reply(404, JSON.stringify(mockData.notFound));

    const result = await mirrorNodeInstance.getAccount(evmAddress, requestDetails);
    expect(result).to.be.null;
  });

  it('getAccount (500) Unexpected error', async () => {
    const evmAddress = '0x00000000000000000000000000000000000004f7';
    mock.onGet(`accounts/${evmAddress}${noTransactions}`).reply(500, JSON.stringify({ error: 'unexpected error' }));
    let errorRaised = false;
    try {
      await mirrorNodeInstance.getAccount(evmAddress, requestDetails);
    } catch (error) {
      const thrown = error as Error;
      errorRaised = true;
      expect(thrown.message).to.equal(`Request failed with status code 500`);
    }
    expect(errorRaised).to.be.true;
  });

  it(`getAccount (400) validation error`, async () => {
    const invalidAddress = '0x123';
    mock.onGet(`accounts/${invalidAddress}${noTransactions}`).reply(400);
    let errorRaised = false;
    try {
      await mirrorNodeInstance.getAccount(invalidAddress, requestDetails);
    } catch (error) {
      const thrown = error as Error;
      errorRaised = true;
      expect(thrown.message).to.equal(`Request failed with status code 400`);
    }
    expect(errorRaised).to.be.true;
  });

  it('`getTokenById`', async () => {
    mock.onGet(`tokens/${mockData.tokenId}`).reply(200, JSON.stringify(mockData.token));

    const result = (await mirrorNodeInstance.getTokenById(mockData.tokenId, requestDetails)) as typeof mockData.token;
    expect(result).to.exist;
    expect(result.token_id).equal('0.0.13312');
  });

  it('`getTokenById` not found', async () => {
    const tokenId = '0.0.132';
    mock.onGet(`accounts/${tokenId}${noTransactions}`).reply(404, JSON.stringify(mockData.notFound));

    const result = await mirrorNodeInstance.getTokenById(tokenId, requestDetails);
    expect(result).to.be.null;
  });

  const detailedContractResult = {
    access_list: [],
    amount: 2000000000,
    block_gas_used: 50000000,
    block_hash: '0x6ceecd8bb224da491',
    block_number: 17,
    bloom: '0x0505',
    call_result: '0x0606',
    chain_id: '0x',
    contract_id: '0.0.5001',
    created_contract_ids: ['0.0.7001'],
    error_message: null,
    from: '0x0000000000000000000000000000000000001f41',
    function_parameters: '0x0707',
    gas_limit: 1000000,
    gas_price: '0x4a817c80',
    gas_used: 123,
    hash: '0x4a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6392',
    logs: [
      {
        address: '0x0000000000000000000000000000000000001389',
        bloom: '0x0123',
        contract_id: '0.0.5001',
        data: '0x0123',
        index: 0,
        topics: [
          '0x97c1fc0a6ed5551bc831571325e9bdb365d06803100dc20648640ba24ce69750',
          '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
          '0xe8d47b56e8cdfa95f871b19d4f50a857217c44a95502b0811a350fec1500dd67',
        ],
      },
    ],
    max_fee_per_gas: '0x',
    max_priority_fee_per_gas: '0x',
    nonce: 1,
    r: '0xd693b532a80fed6392b428604171fb32fdbf953728a3a7ecc7d4062b1652c042',
    result: 'SUCCESS',
    s: '0x24e9c602ac800b983b035700a14b23f78a253ab762deab5dc27e3555a750b354',
    state_changes: [
      {
        address: '0x0000000000000000000000000000000000001389',
        contract_id: '0.0.5001',
        slot: '0x0000000000000000000000000000000000000000000000000000000000000101',
        value_read: '0x97c1fc0a6ed5551bc831571325e9bdb365d06803100dc20648640ba24ce69750',
        value_written: '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
      },
    ],
    status: '0x1',
    timestamp: '167654.000123456',
    to: '0x0000000000000000000000000000000000001389',
    transaction_index: 1,
    type: 2,
    v: 1,
  };

  const contractAddress = '0x000000000000000000000000000000000000055f';
  const contractId = '0.0.5001';

  const defaultCurrentContractState = {
    state: [
      {
        address: contractAddress,
        contract_id: contractId,
        timestamp: '1653077541.983983199',
        slot: '0x0000000000000000000000000000000000000000000000000000000000000101',
        value: '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
      },
    ],
  };

  it('`getContractResults` by transactionId', async () => {
    const transactionId = '0.0.10-167654-000123456';
    mock.onGet(`contracts/results/${transactionId}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResult(transactionId, requestDetails);
    expect(result).to.exist;
    expect(result!.contract_id).equal(detailedContractResult.contract_id);
    expect(result!.to).equal(detailedContractResult.to);
    expect(result!.v).equal(detailedContractResult.v);
  });

  it('`getContractResults` by hash', async () => {
    const hash = '0x4a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6391';
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResult(hash, requestDetails);
    expect(result).to.exist;
    expect(result!.contract_id).equal(detailedContractResult.contract_id);
    expect(result!.to).equal(detailedContractResult.to);
    expect(result!.v).equal(detailedContractResult.v);
  });

  it('`getContractResults` by hash using cache', async () => {
    const hash = '0x07cad7b827375d10d73af57b6a3e84353645fdb1305ea58ff52dda53ec640533';
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));
    const resultBeforeCached = await mirrorNodeInstance.getContractResult(hash, requestDetails);

    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(400, JSON.stringify(null));
    const resultAfterCached = await mirrorNodeInstance.getContractResult(hash, requestDetails);

    expect(resultBeforeCached).to.eq(resultAfterCached);
  });

  it('`getContractResultsWithRetry` by hash', async () => {
    const hash = '0x4a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6399';
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );
    expect(result).to.exist;
    expect(result.contract_id).equal(detailedContractResult.contract_id);
    expect(result.to).equal(detailedContractResult.to);
    expect(result.v).equal(detailedContractResult.v);
    expect(result.transaction_index).equal(detailedContractResult.transaction_index);
    expect(result.block_gas_used).equal(detailedContractResult.block_gas_used);
    expect(result.block_number).equal(detailedContractResult.block_number);
    expect(result.block_hash).equal(detailedContractResult.block_hash);
    expect(mock.history.get.length).to.eq(1); // is called once
  });

  it('`getContractResultsWithRetry` by hash retries once because of missing transaction_index', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6397';
    mock
      .onGet(`contracts/results/${hash}?hbar=false`)
      .replyOnce(200, JSON.stringify({ ...detailedContractResult, transaction_index: undefined }));
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );
    expect(result).to.exist;
    expect(result.contract_id).equal(detailedContractResult.contract_id);
    expect(result.to).equal(detailedContractResult.to);
    expect(result.v).equal(detailedContractResult.v);
    expect(result.transaction_index).equal(detailedContractResult.transaction_index);
    expect(mock.history.get.length).to.eq(2); // is called twice
  });

  it('`getContractResultsWithRetry` by hash retries once because of missing transaction_index and block_number', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6393';
    mock
      .onGet(`contracts/results/${hash}?hbar=false`)
      .replyOnce(
        200,
        JSON.stringify({ ...detailedContractResult, transaction_index: undefined, block_number: undefined }),
      );
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );
    expect(result).to.exist;
    expect(result.contract_id).equal(detailedContractResult.contract_id);
    expect(result.to).equal(detailedContractResult.to);
    expect(result.v).equal(detailedContractResult.v);
    expect(result.transaction_index).equal(detailedContractResult.transaction_index);
    expect(result.block_number).equal(detailedContractResult.block_number);
    expect(mock.history.get.length).to.eq(2); // is called twice
  });

  it('`getContractResultsWithRetry` by hash retries once because of missing block_number', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb3391';
    mock
      .onGet(`contracts/results/${hash}?hbar=false`)
      .replyOnce(200, JSON.stringify({ ...detailedContractResult, block_number: undefined }));
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );
    expect(result).to.exist;
    expect(result.contract_id).equal(detailedContractResult.contract_id);
    expect(result.to).equal(detailedContractResult.to);
    expect(result.v).equal(detailedContractResult.v);
    expect(result.block_number).equal(detailedContractResult.block_number);
    expect(mock.history.get.length).to.eq(2); // is called twice
  });

  it('`getContractResultsWithRetry` by hash retries once because of block_hash equals 0x', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb3391';
    mock
      .onGet(`contracts/results/${hash}?hbar=false`)
      .replyOnce(200, JSON.stringify({ ...detailedContractResult, block_hash: '0x' }));
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );
    expect(result).to.exist;
    expect(result.block_hash).equal(detailedContractResult.block_hash);
    expect(mock.history.get.length).to.eq(2);
  });

  it('`getContractResultsWithRetry` should retry multiple times when records are immature and eventually return mature records', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6393';
    // Mock 3 sequential calls that return immature records - less than default polling counts (10)
    [...Array(3)].reduce((mockChain) => {
      return mockChain.onGet(`contracts/results/${hash}?hbar=false`).replyOnce(
        200,
        JSON.stringify({
          ...detailedContractResult,
          transaction_index: null,
          block_number: null,
          block_hash: '0x',
        }),
      );
    }, mock);

    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );
    expect(result).to.exist;
    expect(result.transaction_index).equal(detailedContractResult.transaction_index);
    expect(result.block_number).equal(detailedContractResult.block_number);
    expect(result.block_hash).equal(detailedContractResult.block_hash);
    expect(mock.history.get.length).to.eq(4);
  });

  it('`getContractResultsWithRetry` should return immature records after exhausting maximum retry attempts', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6393';
    // Mock 10 sequential calls that return immature records - equals to the default polling counts (10) - should throw an error at the last polling attempt
    [...Array(10)].reduce((mockChain) => {
      return mockChain.onGet(`contracts/results/${hash}?hbar=false`).replyOnce(
        200,
        JSON.stringify({
          ...detailedContractResult,
          transaction_index: null,
          block_number: null,
          block_hash: '0x',
        }),
      );
    }, mock);

    try {
      await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
        mirrorNodeInstance.getContractResult.name,
        [hash, requestDetails],
      );
      expect.fail('should have thrown an error');
    } catch (error) {
      expect(error).to.exist;
      expect(error).to.eq(predefined.DEPENDENT_SERVICE_IMMATURE_RECORDS);
    }

    expect(mock.history.get.length).to.eq(10);
  });

  it('`getContractResultsWithRetry` should not poll a record rejected by a Hedera-specific validation', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6394';
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(
      200,
      JSON.stringify({
        ...detailedContractResult,
        transaction_index: null,
        block_number: null,
        block_hash: '0x',
        result: 'WRONG_NONCE',
      }),
    );

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );

    expect(result.result).to.eq('WRONG_NONCE');
    expect(result.block_number).to.be.null;
    expect(mock.history.get.length).to.eq(1);
  });

  it('`getContractResultsWithRetry` should not poll a child tx record', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6396';
    mock.onGet(`contracts/results/${hash}?hbar=false`).reply(
      200,
      JSON.stringify({
        ...detailedContractResult,
        transaction_index: null,
        result: 'SUCCESS',
        nonce: null,
        v: null,
        r: null,
        s: null,
        child: true,
      }),
    );

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );

    expect(result.result).to.eq('SUCCESS');
    expect(result.transaction_index).to.be.null;
    expect(mock.history.get.length).to.eq(1);
  });

  it('`getContractResultsWithRetry` should still poll a top-level record with no block linkage yet', async () => {
    const hash = '0x2a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6397';
    mock
      .onGet(`contracts/results/${hash}?hbar=false`)
      .replyOnce(
        200,
        JSON.stringify({ ...detailedContractResult, transaction_index: null, block_number: null, block_hash: '0x' }),
      )
      .onGet(`contracts/results/${hash}?hbar=false`)
      .replyOnce(200, JSON.stringify(detailedContractResult));

    const result = await mirrorNodeInstance.getContractResultWithRetry<MirrorNodeContractResultDetails>(
      mirrorNodeInstance.getContractResult.name,
      [hash, requestDetails],
    );

    expect(result.transaction_index).to.eq(detailedContractResult.transaction_index);
    expect(result.block_number).to.eq(detailedContractResult.block_number);
    expect(mock.history.get.length).to.eq(2);
  });

  it('`getContractResults` detailed', async () => {
    // a HAPI (non-ethereum) call leaves the ethereum transaction fields null
    const hapiContractResult = {
      ...detailedContractResult,
      chain_id: null,
      gas_price: null,
      r: null,
      s: null,
      type: null,
      v: null,
      nonce: null,
      access_list: null,
    };
    mock
      .onGet(`contracts/results?limit=100&order=asc&hbar=false`)
      .reply(200, JSON.stringify({ results: [detailedContractResult, hapiContractResult], links: { next: null } }));

    const result = await mirrorNodeInstance.getContractResults(requestDetails);
    expect(result).to.exist;
    expect(result.length).to.equal(2);
    const firstResult = result[0];
    expect(firstResult.contract_id).equal(detailedContractResult.contract_id);
    expect(firstResult.to).equal(detailedContractResult.to);
    expect(firstResult.v).equal(detailedContractResult.v);
    // nullable ethereum transaction fields are preserved as null for HAPI results
    const secondResult = result[1];
    expect(secondResult.chain_id).to.equal(null);
    expect(secondResult.r).to.equal(null);
    expect(secondResult.type).to.equal(null);
    expect(secondResult.access_list).to.equal(null);
  });

  it('`getContractResults` passes the pagination options on', async () => {
    const secondResult = { ...detailedContractResult, transaction_index: 2 };
    mock.onGet(`contracts/results?block.number=17&limit=100&order=asc&hbar=false`).reply(
      200,
      JSON.stringify({
        results: [detailedContractResult],
        links: { next: '/api/v1/contracts/results?block.number=17&limit=100&order=asc&timestamp=gt:1.1&hbar=false' },
      }),
    );
    mock
      .onGet(`contracts/results?block.number=17&limit=100&order=asc&timestamp=gt:1.1&hbar=false`)
      .reply(200, JSON.stringify({ results: [secondResult], links: { next: null } }));
    const seenIndexes: (number | null)[] = [];

    const result = await mirrorNodeInstance.getContractResults(requestDetails, { blockNumber: 17 }, undefined, {
      discardPages: true,
      onPage: (results) => seenIndexes.push(...results.map((contractResult) => contractResult.transaction_index)),
    });

    expect(result).to.deep.equal([]);
    expect(seenIndexes).to.deep.equal([detailedContractResult.transaction_index, 2]);
  });

  it('`getLatestContractResultForBlock` returns the most recent contract result for a block', async () => {
    const block = {
      timestamp: { from: '1651560386.060890949', to: '1651560389.060890949' },
    } as unknown as MirrorNodeBlock;
    mock
      .onGet(
        `contracts/results?timestamp=gte:1651560386.060890949&timestamp=lte:1651560389.060890949&limit=1&order=desc&hbar=false`,
      )
      .reply(200, JSON.stringify({ results: [detailedContractResult] }));

    const result = await mirrorNodeInstance.getLatestContractResultForBlock(block, requestDetails);
    expect(result).to.exist;
    expect(result!.contract_id).to.equal(detailedContractResult.contract_id);
    expect(result!.gas_price).to.equal(detailedContractResult.gas_price);
    expect(result!.gas_used).to.equal(detailedContractResult.gas_used);
  });

  it('`getLatestContractResultForBlock` returns null when the block has no contract results', async () => {
    const block = {
      timestamp: { from: '1651560386.060890949', to: '1651560389.060890949' },
    } as unknown as MirrorNodeBlock;
    mock
      .onGet(
        `contracts/results?timestamp=gte:1651560386.060890949&timestamp=lte:1651560389.060890949&limit=1&order=desc&hbar=false`,
      )
      .reply(200, JSON.stringify({ results: [] }));

    const result = await mirrorNodeInstance.getLatestContractResultForBlock(block, requestDetails);
    expect(result).to.be.null;
  });

  const contractResult = {
    amount: 30,
    bloom: '0x0505',
    call_result: '0x0606',
    contract_id: '0.0.5001',
    created_contract_ids: ['0.0.7001'],
    error_message: null,
    from: '0x0000000000000000000000000000000000001f41',
    function_parameters: '0x0707',
    gas_limit: '9223372036854775807',
    gas_used: '9223372036854775806',
    timestamp: '987654.000123456',
    to: '0x0000000000000000000000000000000000001389',
  };
  it('`getContractResults` by id', async () => {
    const contractId = '0.0.5001';
    mock
      .onGet(`contracts/${contractId}/results?limit=100&order=asc&hbar=false`)
      .reply(200, JSON.stringify({ results: [contractResult], links: { next: null } }));

    const result = await mirrorNodeInstance.getContractResultsByAddress(contractId, requestDetails);
    expect(result).to.exist;
    expect(result!.links).to.exist;
    expect(result!.links!.next).to.equal(null);
    expect(result!.results.length).to.gt(0);
    const firstResult = result!.results[0];
    expect(firstResult.contract_id).equal(detailedContractResult.contract_id);
    expect(firstResult.function_parameters).equal(contractResult.function_parameters);
    expect(firstResult.to).equal(contractResult.to);
  });

  it('`getContractResults` by address', async () => {
    const address = '0x0000000000000000000000000000000000001f41';
    mock
      .onGet(`contracts/${address}/results?limit=100&order=asc&hbar=false`)
      .reply(200, JSON.stringify({ results: [contractResult], links: { next: null } }));

    const result = await mirrorNodeInstance.getContractResultsByAddress(address, requestDetails);
    expect(result).to.exist;
    expect(result!.links).to.exist;
    expect(result!.links!.next).to.equal(null);
    expect(result!.results.length).to.gt(0);
    const firstResult = result!.results[0];
    expect(firstResult.contract_id).equal(detailedContractResult.contract_id);
    expect(firstResult.function_parameters).equal(contractResult.function_parameters);
    expect(firstResult.to).equal(contractResult.to);
  });

  it('`getLatestContractResultsByAddress` by address no timestamp', async () => {
    const address = '0x0000000000000000000000000000000000001f41';
    mock
      .onGet(`contracts/${address}/results?limit=1&order=desc&hbar=false`)
      .reply(200, JSON.stringify({ results: [contractResult], links: { next: null } }));

    const result = await mirrorNodeInstance.getLatestContractResultsByAddress(address, undefined, 1, requestDetails);
    expect(result).to.exist;
    expect(result!.links).to.exist;
    expect(result!.links!.next).to.equal(null);
    expect(result!.results.length).to.gt(0);
    const firstResult = result!.results[0];
    expect(firstResult.contract_id).equal(detailedContractResult.contract_id);
    expect(firstResult.function_parameters).equal(contractResult.function_parameters);
    expect(firstResult.to).equal(contractResult.to);
  });

  it('`getLatestContractResultsByAddress` by address with timestamp, limit 2', async () => {
    const address = '0x0000000000000000000000000000000000001f41';
    mock
      .onGet(`contracts/${address}/results?timestamp=lte:987654.000123456&limit=2&order=desc&hbar=false`)
      .reply(200, JSON.stringify({ results: [contractResult], links: { next: null } }));

    const result = await mirrorNodeInstance.getLatestContractResultsByAddress(
      address,
      '987654.000123456',
      2,
      requestDetails,
    );
    expect(result).to.exist;
    expect(result!.links).to.exist;
    expect(result!.links!.next).to.equal(null);
    expect(result!.results.length).to.gt(0);
    const firstResult = result!.results[0];
    expect(firstResult.contract_id).equal(detailedContractResult.contract_id);
    expect(firstResult.function_parameters).equal(contractResult.function_parameters);
    expect(firstResult.to).equal(contractResult.to);
  });

  const log = {
    address: '0x0000000000000000000000000000000000163b59',
    bloom:
      '0x00000000000000100001000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000100001000000000000000000000000020000000000000000000800000000000000000000000040000000000000000000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000020000000000000000000000000000000000000000000000000100000000000000000',
    contract_id: '0.0.1456985',
    data: '0x0000000000000000000000000000000000000000000000000000000ba43b7400',
    index: 0,
    topics: [
      '0x831ac82b07fb396dafef0077cea6e002235d88e63f35cbd5df2c065107f1e74a',
      '0x0000000000000000000000000000000000000000000000000000000000000000',
      '0x00000000000000000000000000000000000000000000000000000000007ada90',
    ],
    block_hash: '0xd773ec74b26ace67ee3924879a6bd35f3c4653baaa19f6c9baec7fac1269c55e103287a2d07084778957d21704a92fd3',
    block_number: 73884554,
    timestamp: '1736446204.610059000',
    transaction_hash: '0x0494665a6d3aa32f51f79ad2c75053c9a51ae84927e4924e77773d834b85ec86',
    transaction_index: 3,
  };

  it('`getContractResultsLogs` ', async () => {
    mock.onGet(`contracts/results/logs?limit=100&order=asc`).replyOnce(200, JSON.stringify({ logs: [log] }));

    const results = await mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails);
    expect(results).to.exist;
    expect(results.length).to.gt(0);
    const logObject = results[0];
    expect(logObject).to.deep.eq(log);
  });

  it('`getContractResultsLogsWithRetry` should retry multiple times when records are immature and eventually return mature records', async () => {
    // Mock 3 sequential calls that return immature records - less than default polling counts (10)
    [...Array(3)].reduce((mockChain) => {
      return mockChain.onGet(`contracts/results/logs?limit=100&order=asc`).replyOnce(
        200,
        JSON.stringify({
          logs: [{ ...log, transaction_index: null, block_number: null, index: null, block_hash: '0x' }],
        }),
      );
    }, mock);

    mock.onGet(`contracts/results/logs?limit=100&order=asc`).reply(200, JSON.stringify({ logs: [log] }));

    const results = await mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails);

    expect(results).to.exist;
    expect(results.length).to.gt(0);
    const logObject = results[0];
    expect(logObject).to.deep.eq(log);
    expect(mock.history.get.length).to.eq(4);
  });

  it('`getContractResultsLogsWithRetry` should return immature records after exhausting maximum retry attempts', async () => {
    // Mock 10 sequential calls that return immature records - equals to the default polling counts (10) - should throw an error at the last polling attempt
    [...Array(10)].reduce((mockChain) => {
      return mockChain.onGet(`contracts/results/logs?limit=100&order=asc`).replyOnce(
        200,
        JSON.stringify({
          logs: [{ ...log, transaction_index: null, block_number: null, index: null, block_hash: '0x' }],
        }),
      );
    }, mock);

    try {
      await mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails);
    } catch (error) {
      expect(error).to.exist;
      expect(error).to.eq(predefined.DEPENDENT_SERVICE_IMMATURE_RECORDS);
    }
    expect(mock.history.get.length).to.eq(10);
  });

  it('`getContractResultsLogsByAddress` ', async () => {
    mock.onGet(`contracts/${log.address}/results/logs?limit=100&order=asc`).reply(200, JSON.stringify({ logs: [log] }));

    const results = await mirrorNodeInstance.getContractResultsLogsByAddress(log.address, requestDetails);
    expect(results).to.exist;
    expect(results.length).to.gt(0);
    const firstResult = results[0];
    expect(firstResult.address).equal(log.address);
    expect(firstResult.contract_id).equal(log.contract_id);
    expect(firstResult.index).equal(log.index);
  });
  it('`getContractResultsLogsByAddress` with ZeroAddress ', async () => {
    const results = await mirrorNodeInstance.getContractResultsLogsByAddress(ethers.ZeroAddress, requestDetails);
    expect(results).to.exist;
    expect(results.length).to.eq(0);
    expect(results).to.deep.equal([]);
  });

  describe('`getContractResultsLogsByAddress` with timestamp slicing', () => {
    const testAddress = '0x0000000000000000000000000000000000001389';
    const validTimestampRange = ['gte:1707944548.000000000', 'lte:1707944550.000000000'];

    const createMockLog = (timestamp: string, index: number, txHash: string): MirrorNodeContractLog => ({
      address: testAddress,
      bloom: '0x0123',
      contract_id: '0.0.5001',
      data: '0x0123',
      index,
      topics: ['0x97c1fc0a6ed5551bc831571325e9bdb365d06803100dc20648640ba24ce69750'],
      block_hash: '0xd773ec74b26ace67ee3924879a6bd35f3c4653baaa19f6c9baec7fac1269c55e',
      block_number: 73884554,
      timestamp,
      transaction_hash: txHash,
      transaction_index: 3,
    });

    const NEXT_LINK = `/api/v1/contracts/${testAddress}/results/logs?limit=100&timestamp=gt:1707944548.000000001`;

    // only the first page requests the original range; every slice has its own bounds
    const isWholeRange = (url: string): boolean =>
      url.includes(validTimestampRange[0]) && url.includes(validTimestampRange[1]);

    const requestUrls = (): string[] => mock.history.get.map((req) => decodeURIComponent(req.url || ''));

    const sliceUrls = (): string[] => requestUrls().filter((url) => !isWholeRange(url));

    // answers the first page with a next link, so that the address is sliced, and every slice with the given logs
    const replyToSlices = (logsOfSlice: () => MirrorNodeContractLog[]): void => {
      mock.onGet(/contracts\/.*\/results\/logs.*/).reply((config) => {
        if (isWholeRange(decodeURIComponent(config.url || ''))) {
          return [200, JSON.stringify({ logs: [], links: { next: NEXT_LINK } })];
        }

        return [200, JSON.stringify({ logs: logsOfSlice() })];
      });
    };

    it('should use sequential pagination when sliceCount=1', async () => {
      mock.onGet(/contracts\/.*\/results\/logs.*/).reply(
        200,
        JSON.stringify({
          logs: [createMockLog('1707944548.500000000', 0, '0xabc123')],
        }),
      );

      await mirrorNodeInstance.getContractResultsLogsByAddress(
        testAddress,
        requestDetails,
        1,
        { timestamp: validTimestampRange },
        undefined,
      );

      // Sequential pagination uses the original gte/lte range without splitting
      const requestUrl = decodeURIComponent(mock.history.get[0].url || '');
      expect(requestUrl).to.include(testAddress);
      expect(requestUrl).to.include(validTimestampRange[0]);
      expect(requestUrl).to.include(validTimestampRange[1]);
    });

    it('should use parallel slicing when sliceCount > 1', async () => {
      let callCount = 0;
      replyToSlices(() => [createMockLog(`1707944548.${callCount}00000000`, callCount, `0xabc${callCount++}`)]);

      await mirrorNodeInstance.getContractResultsLogsByAddress(
        testAddress,
        requestDetails,
        2,
        { timestamp: validTimestampRange },
        undefined,
      );

      // All requests should be for the correct address
      requestUrls().forEach((url) => expect(url).to.include(testAddress));

      // Parallel slicing splits the range - each slice should have different timestamp boundaries
      const slices = sliceUrls();
      expect(slices).to.have.length(2);

      // First slice should start at original gte and use lt: (not lte:) for upper bound
      expect(slices[0]).to.include(validTimestampRange[0]);
      expect(slices[0]).to.match(/lt:1707944549\.\d+/);

      // Second slice should start where first ended and use lte: for final upper bound
      expect(slices[1]).to.match(/gte:1707944549\.\d+/);
      expect(slices[1]).to.include(validTimestampRange[1]);

      // Verify slices are contiguous (end of first equals start of second)
      const firstSliceEnd = slices[0].match(/lt:(\d+\.\d+)/)?.[1];
      const secondSliceStart = slices[1].match(/gte:(\d+\.\d+)/)?.[1];
      expect(firstSliceEnd).to.equal(secondSliceStart);
    });

    it('should deduplicate logs using transaction_hash:index composite key', async () => {
      const duplicateLog1 = createMockLog('1707944548.500000000', 0, '0xdup123');
      const duplicateLog2 = createMockLog('1707944548.600000000', 0, '0xdup123'); // same hash+index
      const uniqueLog = createMockLog('1707944549.000000000', 0, '0xunique456');

      let callCount = 0;
      replyToSlices(() => {
        callCount++;
        if (callCount === 1) return [duplicateLog1, uniqueLog];
        return [duplicateLog2]; // Should be deduplicated
      });

      const result = await mirrorNodeInstance.getContractResultsLogsByAddress(
        testAddress,
        requestDetails,
        2,
        { timestamp: validTimestampRange },
        undefined,
      );

      // Should have 2 logs: one for 0xdup123 (deduplicated) and one for 0xunique456
      expect(result).to.have.length(2);
      expect(result.map((l) => l.transaction_hash)).to.include.members(['0xdup123', '0xunique456']);

      // Verify first occurrence wins
      const keptDupLog = result.find((l) => l.transaction_hash === '0xdup123');
      expect(keptDupLog?.timestamp).to.equal('1707944548.500000000');
    });

    it('should sort results by timestamp ascending', async () => {
      let callCount = 0;
      replyToSlices(() => {
        // Return later timestamp first, earlier second
        const ts = callCount === 0 ? '1707944549.000000000' : '1707944548.000000000';
        const hash = callCount === 0 ? '0xlater' : '0xearlier';
        callCount++;
        return [createMockLog(ts, 0, hash)];
      });

      const result = await mirrorNodeInstance.getContractResultsLogsByAddress(
        testAddress,
        requestDetails,
        2,
        { timestamp: validTimestampRange },
        undefined,
      );

      expect(result[0].transaction_hash).to.equal('0xearlier');
      expect(result[1].transaction_hash).to.equal('0xlater');
    });

    it('should fall back to sequential pagination when timestamp format is invalid', async () => {
      const sequentialLog = createMockLog('1707944548.500000000', 0, '0xabc123');
      let callCount = 0;
      mock.onGet(/contracts\/.*\/results\/logs.*/).reply(() => {
        // the first page has a next link, so the address goes on to slicing, which cannot split this range
        const isFirstPage = callCount++ === 0;
        const body = isFirstPage ? { logs: [], links: { next: NEXT_LINK } } : { logs: [sequentialLog] };

        return [200, JSON.stringify(body)];
      });

      const result = await mirrorNodeInstance.getContractResultsLogsByAddress(
        testAddress,
        requestDetails,
        2,
        { timestamp: ['gte:invalid', 'lte:also-invalid'] },
        undefined,
      );

      // Should still return results via sequential fallback
      expect(result).to.deep.equal([sequentialLog]);

      // The first page and the sequential fetch, and no slices (parallel slicing failed)
      expect(mock.history.get.length).to.equal(2);

      // Verify both requests used the original invalid timestamps (fallback behavior)
      requestUrls().forEach((url) => {
        expect(url).to.include('gte:invalid');
        expect(url).to.include('lte:also-invalid');
      });
    });

    it('should return empty array when all slices return no logs', async () => {
      replyToSlices(() => []);

      const result = await mirrorNodeInstance.getContractResultsLogsByAddress(
        testAddress,
        requestDetails,
        2,
        { timestamp: validTimestampRange },
        undefined,
      );

      expect(result).to.be.an('array').that.is.empty;
      // Both slices should have been queried
      expect(sliceUrls()).to.have.length(2);
    });

    describe('first page before slicing', () => {
      const SLICE_COUNT = 2;

      const wholeRangeRequests = (): number => requestUrls().filter(isWholeRange).length;

      const sliceRequests = (): number => sliceUrls().length;

      // answers the first page with the given logs and next link, and every slice with one log of its own
      const replyToAddressLogs = (firstPageLogs: MirrorNodeContractLog[], next: string | null = null): void => {
        let sliceLogIndex = 100;

        mock.onGet(/contracts\/.*\/results\/logs.*/).reply((config) => {
          if (isWholeRange(decodeURIComponent(config.url || ''))) {
            return [200, JSON.stringify({ logs: firstPageLogs, links: { next } })];
          }

          const sliceLog = createMockLog(`1707944549.${sliceLogIndex}000000`, sliceLogIndex, `0xslice${sliceLogIndex}`);
          sliceLogIndex++;

          return [200, JSON.stringify({ logs: [sliceLog], links: { next: null } })];
        });
      };

      const fetchAddressLogs = (sliceCount: number = SLICE_COUNT): Promise<MirrorNodeContractLog[]> =>
        mirrorNodeInstance.getContractResultsLogsByAddress(
          testAddress,
          requestDetails,
          sliceCount,
          { timestamp: validTimestampRange },
          undefined,
        );

      it('should return the first page and send no slices when the page has no next link', async () => {
        replyToAddressLogs([
          createMockLog('1707944548.100000000', 0, '0xfirst0'),
          createMockLog('1707944548.200000000', 1, '0xfirst1'),
        ]);

        const result = await fetchAddressLogs();

        expect(result.map((l) => l.transaction_hash)).to.deep.equal(['0xfirst0', '0xfirst1']);
        expect(wholeRangeRequests()).to.equal(1);
        expect(sliceRequests()).to.equal(0);
      });

      it('should return no logs and send no slices when the first page is empty', async () => {
        replyToAddressLogs([]);

        const result = await fetchAddressLogs();

        expect(result).to.deep.equal([]);
        expect(wholeRangeRequests()).to.equal(1);
        expect(sliceRequests()).to.equal(0);
      });

      it('should slice the address and drop the first page when the page has a next link', async () => {
        replyToAddressLogs([createMockLog('1707944548.100000000', 0, '0xfirst0')], NEXT_LINK);

        const result = await fetchAddressLogs();

        // one log from each slice, and not the log of the first page
        expect(result.map((l) => l.transaction_hash)).to.deep.equal(['0xslice100', '0xslice101']);
        expect(wholeRangeRequests()).to.equal(1);
        expect(sliceRequests()).to.equal(SLICE_COUNT);
      });

      it('should send a single request when sliceCount=1', async () => {
        replyToAddressLogs([createMockLog('1707944548.100000000', 0, '0xfirst0')]);

        const result = await fetchAddressLogs(1);

        expect(result.map((l) => l.transaction_hash)).to.deep.equal(['0xfirst0']);
        expect(mock.history.get.length).to.equal(1);
      });

      describe('immature records', () => {
        const matureLog = createMockLog('1707944548.100000000', 0, '0xfirst0');
        const immatureLog = { ...matureLog, transaction_index: null, block_number: null, block_hash: '0x' };

        let retryDelay: sinon.SinonStub;

        beforeEach(() => {
          retryDelay = sinon.stub(mirrorNodeInstance, 'getMirrorNodeRetryDelay').returns(1);
        });

        afterEach(() => {
          retryDelay.restore();
        });

        it('should fetch the first page again until its records are mature', async () => {
          let firstPages = 0;
          mock.onGet(/contracts\/.*\/results\/logs.*/).reply(() => {
            const logs = firstPages++ === 0 ? [immatureLog] : [matureLog];

            return [200, JSON.stringify({ logs, links: { next: null } })];
          });

          const result = await fetchAddressLogs();

          expect(result).to.deep.equal([matureLog]);
          expect(wholeRangeRequests()).to.equal(2);
          expect(sliceRequests()).to.equal(0);
        });

        it('should not wait for a first page that is dropped, since the slices fetch its records again', async () => {
          replyToAddressLogs([immatureLog as unknown as MirrorNodeContractLog], NEXT_LINK);

          const result = await fetchAddressLogs();

          expect(result.map((l) => l.transaction_hash)).to.deep.equal(['0xslice100', '0xslice101']);
          expect(wholeRangeRequests()).to.equal(1);
          expect(sliceRequests()).to.equal(SLICE_COUNT);
        });
      });

      describe('address fetch counter', () => {
        // A dedicated registry, since every client built on the shared one replaces its metrics.
        let counterRegistry: Registry;
        let client: MirrorNodeClient;
        let clientMock: MockAdapter;

        beforeEach(() => {
          counterRegistry = new Registry();
          client = new MirrorNodeClient(ConfigService.get('MIRROR_NODE_URL'), logger, counterRegistry, cacheService);
          clientMock = new MockAdapter(client.getMirrorNodeRestInstance());
        });

        afterEach(() => {
          clientMock.restore();
        });

        // how many address fetches ended with each outcome
        const addressFetches = async (): Promise<{ first_page: number; sliced: number }> => {
          const metric = await counterRegistry.getSingleMetric('rpc_relay_mirror_node_log_address_fetch_count')!.get();
          const valueOf = (outcome: string): number =>
            metric.values.find((value) => value.labels.outcome === outcome)?.value ?? 0;

          return { first_page: valueOf('first_page'), sliced: valueOf('sliced') };
        };

        // answers the first page with the given next link, and every slice with no logs
        const replyToFirstPage = (next: string | null): void => {
          clientMock.onGet(/contracts\/.*\/results\/logs.*/).reply((config) => {
            const links = { next: isWholeRange(decodeURIComponent(config.url || '')) ? next : null };

            return [200, JSON.stringify({ logs: [], links })];
          });
        };

        const fetchAddress = (sliceCount: number = SLICE_COUNT): Promise<MirrorNodeContractLog[]> =>
          client.getContractResultsLogsByAddress(testAddress, requestDetails, sliceCount, {
            timestamp: validTimestampRange,
          });

        it('should count a fetch that ended with its first page', async () => {
          replyToFirstPage(null);

          await fetchAddress();

          expect(await addressFetches()).to.deep.equal({ first_page: 1, sliced: 0 });
        });

        it('should count a fetch that went on to its slices', async () => {
          replyToFirstPage(NEXT_LINK);

          await fetchAddress();

          expect(await addressFetches()).to.deep.equal({ first_page: 0, sliced: 1 });
        });

        it('should not count a fetch with sliceCount=1', async () => {
          replyToFirstPage(null);

          await fetchAddress(1);

          expect(await addressFetches()).to.deep.equal({ first_page: 0, sliced: 0 });
        });

        it('should not count a fetch without an address', async () => {
          clientMock.onGet(/contracts\/results\/logs.*/).reply(200, JSON.stringify({ logs: [] }));

          await client.getContractResultsLogsWithRetry(requestDetails, SLICE_COUNT, {
            timestamp: validTimestampRange,
          });

          expect(await addressFetches()).to.deep.equal({ first_page: 0, sliced: 0 });
        });

        it('should not count a fetch whose first page failed', async () => {
          clientMock.onGet(/contracts\/.*\/results\/logs.*/).reply(500, JSON.stringify({ _status: { messages: [] } }));

          await expect(fetchAddress()).to.be.rejected;

          expect(await addressFetches()).to.deep.equal({ first_page: 0, sliced: 0 });
        });
      });

      it('should send no slices when the request is aborted while the first page is fetched', async () => {
        const controller = new AbortController();
        const abortable = new RequestDetails({
          requestId: 'aborted',
          ipAddress: '0.0.0.0',
          abortSignal: controller.signal,
        });
        mock.onGet(/contracts\/.*\/results\/logs.*/).reply(() => {
          controller.abort();

          return [200, JSON.stringify({ logs: [], links: { next: NEXT_LINK } })];
        });

        const fetch = mirrorNodeInstance.getContractResultsLogsByAddress(testAddress, abortable, SLICE_COUNT, {
          timestamp: validTimestampRange,
        });

        await expect(fetch).to.be.rejectedWith(/aborted/i);
        expect(wholeRangeRequests()).to.equal(1);
        expect(sliceRequests()).to.equal(0);
      });
    });
  });

  it('`getContractCurrentStateByAddressAndSlot`', async () => {
    mock
      .onGet(
        `contracts/${contractAddress}/state?slot=${defaultCurrentContractState.state[0].slot}&limit=100&order=desc`,
      )
      .reply(200, JSON.stringify(defaultCurrentContractState));
    const result = await mirrorNodeInstance.getContractStateByAddressAndSlot(
      contractAddress,
      defaultCurrentContractState.state[0].slot,
      requestDetails,
    );

    expect(result).to.exist;
    expect(result!.state).to.exist;
    expect(result!.state[0].value).to.eq(defaultCurrentContractState.state[0].value);
  });

  it('`getContractCurrentStateByAddressAndSlot` - incorrect address', async () => {
    mock
      .onGet(
        `contracts/${contractAddress}/state?slot=${defaultCurrentContractState.state[0].slot}&limit=100&order=desc`,
      )
      .reply(200, JSON.stringify(defaultCurrentContractState));
    try {
      expect(
        await mirrorNodeInstance.getContractStateByAddressAndSlot(
          contractAddress + '1',
          defaultCurrentContractState.state[0].slot,
          requestDetails,
        ),
      ).to.throw();
    } catch (error) {
      expect(error).to.exist;
    }
  });

  it('`getContractCurrentStateByAddressAndSlot` - incorrect slot', async () => {
    mock
      .onGet(
        `contracts/${contractAddress}/state?slot=${defaultCurrentContractState.state[0].slot}&limit=100&order=desc`,
      )
      .reply(200, JSON.stringify(defaultCurrentContractState));
    try {
      expect(
        await mirrorNodeInstance.getContractStateByAddressAndSlot(
          contractAddress,
          defaultCurrentContractState.state[0].slot + '1',
          requestDetails,
        ),
      ).to.throw();
    } catch (error) {
      expect(error).to.exist;
    }
  });

  it('`getContractResultsLogsByAddress` - incorrect address', async () => {
    mock.onGet(`contracts/${log.address}/results/logs?limit=100&order=asc`).reply(200, JSON.stringify({ logs: [log] }));

    const incorrectAddress = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ed';
    try {
      expect(await mirrorNodeInstance.getContractResultsLogsByAddress(incorrectAddress, requestDetails)).to.throw;
    } catch (err) {
      expect(err).to.exist;
    }
  });

  it('`getBlocks` by number', async () => {
    mock.onGet(`blocks?limit=1&order=desc`).reply(200, JSON.stringify(block));

    // the adapter replies with a single block rather than the `{ blocks, links }` page the endpoint returns
    const result = (await mirrorNodeInstance.getLatestBlock(requestDetails)) as unknown as typeof block;
    expect(result).to.exist;
    expect(result.count).equal(block.count);
    expect(result.number).equal(block.number);
  });

  it('`getBlocks` should hit the cache', async () => {
    const hash = '0x3c08bbbee74d287b1dcd3f0ca6d1d2cb92c90883c4acf9747de9f3f3162ad25b999fc7e86699f60f2a3fb3ed9a646c6b';
    mock.onGet(`blocks/${hash}`).replyOnce(
      200,
      JSON.stringify({
        hash: '0x3c08bbbee74d287b1dcd3f0ca6d1d2cb92c90883c4acf9747de9f3f3162ad25b999fc7e86699f60f2a3fb3ed9a646c6b',
        number: 77,
      }),
    );

    for (let i = 0; i < 3; i++) {
      const result = await mirrorNodeInstance.getBlock(hash, requestDetails);
      expect(result).to.exist;
      expect(result.hash).equal(hash);
      expect(result.number).equal(77);
    }
  });

  it('`getNetworkExchangeRate`', async () => {
    const exchangerate = {
      current_rate: {
        cent_equivalent: 596987,
        expiration_time: 1649689200,
        hbar_equivalent: 30000,
      },
      next_rate: {
        cent_equivalent: 596987,
        expiration_time: 1649689200,
        hbar_equivalent: 30000,
      },
      timestamp: '1586567700.453054000',
    };

    mock.onGet(`network/exchangerate`).reply(200, JSON.stringify(exchangerate));

    const result = await mirrorNodeInstance.getNetworkExchangeRate(requestDetails);
    expect(result).to.exist;
    expect(result!.current_rate).to.exist;
    expect(result!.next_rate).to.exist;
    expect(result).to.exist;
    expect(result!.current_rate.cent_equivalent).equal(exchangerate.current_rate.cent_equivalent);
    expect(result!.next_rate.hbar_equivalent).equal(exchangerate.next_rate.hbar_equivalent);
    expect(result!.timestamp).equal(exchangerate.timestamp);
  });

  // `IMirrorNodeEntity` models only the fields the relay reads; these assertions inspect raw payload keys.
  type ResolvedEntityPayload = { account?: string; token_id?: string; schedule_id?: string };

  describe('resolveEntityType', async () => {
    const notFoundAddress = random20BytesAddress();
    it('returns `CONTRACT` when CONTRACTS endpoint returns a result', async () => {
      mock.onGet(`contracts/${mockData.contractEvmAddress}`).reply(200, JSON.stringify(mockData.contract));
      mock
        .onGet(`accounts/${mockData.contractEvmAddress}${noTransactions}`)
        .reply(200, JSON.stringify(mockData.account));
      mock.onGet(`tokens/${mockData.contractEvmAddress}`).reply(404, JSON.stringify(mockData.notFound));

      const entityType = await mirrorNodeInstance.resolveEntityType(
        mockData.contractEvmAddress,
        'mirrorNodeClientTest',
        requestDetails,
      );
      expect(entityType).to.exist;
      expect(entityType).to.have.property('type');
      expect(entityType).to.have.property('entity');
      expect(entityType!.type).to.eq('CONTRACT');
      expect(entityType!.entity).to.have.property('contract_id');
      expect(entityType!.entity.contract_id).to.eq(mockData.contract.contract_id);
    });

    it('returns `ACCOUNT` when CONTRACTS and TOKENS endpoint returns 404 and ACCOUNTS endpoint returns a result', async () => {
      mock.onGet(`contracts/${mockData.accountEvmAddress}`).reply(404, JSON.stringify(mockData.notFound));
      mock
        .onGet(`accounts/${mockData.accountEvmAddress}${noTransactions}`)
        .reply(200, JSON.stringify(mockData.account));
      mock.onGet(`tokens/${mockData.tokenId}`).reply(404, JSON.stringify(mockData.notFound));

      const entityType = await mirrorNodeInstance.resolveEntityType(
        mockData.accountEvmAddress,
        'mirrorNodeClientTest',
        requestDetails,
      );
      expect(entityType).to.exist;
      expect(entityType).to.have.property('type');
      expect(entityType).to.have.property('entity');
      expect(entityType!.type).to.eq('ACCOUNT');
      expect(entityType!.entity).to.have.property('account');
      expect((entityType!.entity as ResolvedEntityPayload).account).to.eq(mockData.account.account);
    });

    it('returns `TOKEN` when CONTRACTS and ACCOUNTS endpoints returns 404 and TOKEN endpoint returns a result', async () => {
      mock.onGet(`contracts/${notFoundAddress}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`accounts/${notFoundAddress}${noTransactions}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`tokens/${mockData.tokenId}`).reply(200, JSON.stringify(mockData.token));

      const entityType = await mirrorNodeInstance.resolveEntityType(
        mockData.tokenLongZero,
        'mirrorNodeClientTest',
        requestDetails,
      );
      expect(entityType).to.exist;
      expect(entityType).to.have.property('type');
      expect(entityType).to.have.property('entity');
      expect(entityType!.type).to.eq('TOKEN');
      expect((entityType!.entity as ResolvedEntityPayload).token_id).to.eq(mockData.tokenId);
    });

    it('returns null when CONTRACTS and ACCOUNTS endpoints return 404', async () => {
      mock.onGet(`contracts/${notFoundAddress}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`accounts/${notFoundAddress}${noTransactions}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`tokens/${notFoundAddress}`).reply(404, JSON.stringify(mockData.notFound));

      const entityType = await mirrorNodeInstance.resolveEntityType(
        notFoundAddress,
        'mirrorNodeClientTest',
        requestDetails,
      );
      expect(entityType).to.be.null;
    });

    describe('failed lookups', () => {
      let warnSpy: sinon.SinonSpy;

      beforeEach(() => {
        warnSpy = sinon.spy((mirrorNodeInstance as unknown as { logger: Logger }).logger, 'warn');
      });

      afterEach(() => {
        warnSpy.restore();
      });

      const invalidParameter = (name: string): string =>
        JSON.stringify({ _status: { messages: [{ message: `Invalid parameter: ${name}` }] } });

      it('logs one WARN per call when lookups fail upstream (5xx, 429)', async () => {
        mock.onGet(`contracts/${notFoundAddress}`).reply(503, JSON.stringify({}));
        mock.onGet(`accounts/${notFoundAddress}${noTransactions}`).reply(500, JSON.stringify({}));
        mock.onGet(new RegExp(`^tokens/`)).reply(429, JSON.stringify({}));

        const entityType = await mirrorNodeInstance.resolveEntityType(
          notFoundAddress,
          'mirrorNodeClientTest',
          requestDetails,
          undefined,
          0,
        );

        expect(entityType).to.be.null;
        expect(warnSpy.calledOnce).to.be.true;
        const [, , entity, caller, failed] = warnSpy.firstCall.args;
        expect(entity).to.eq(notFoundAddress);
        expect(caller).to.eq('mirrorNodeClientTest');
        expect(failed).to.include(`${constants.TYPE_CONTRACT}(503)`);
        expect(failed).to.include(`${constants.TYPE_ACCOUNT}(500)`);
        expect(failed).to.include(`${constants.TYPE_TOKEN}(429)`);
      });

      it('does not log a WARN when the token and schedule lookups reject a non long-zero address with 400', async () => {
        // the Mirror Node answers `tokens/<id>` and `schedules/<id>` with 400 when the address does not map to an entity id
        mock.onGet(`contracts/${notFoundAddress}`).reply(404, JSON.stringify(mockData.notFound));
        mock.onGet(`accounts/${notFoundAddress}${noTransactions}`).reply(404, JSON.stringify(mockData.notFound));
        mock.onGet(new RegExp(`^tokens/`)).reply(400, invalidParameter('tokenid'));
        mock.onGet(new RegExp(`^schedules/`)).reply(400, invalidParameter('scheduleid'));

        const entityType = await mirrorNodeInstance.resolveEntityType(
          notFoundAddress,
          'mirrorNodeClientTest',
          requestDetails,
          [constants.TYPE_CONTRACT, constants.TYPE_ACCOUNT, constants.TYPE_TOKEN, constants.TYPE_SCHEDULE],
          0,
        );

        expect(entityType).to.be.null;
        expect(warnSpy.called).to.be.false;
      });

      it('does not log a WARN when an account is found while the token lookup is rejected with 400', async () => {
        mock.onGet(`contracts/${mockData.accountEvmAddress}`).reply(404, JSON.stringify(mockData.notFound));
        mock
          .onGet(`accounts/${mockData.accountEvmAddress}${noTransactions}`)
          .reply(200, JSON.stringify(mockData.account));
        mock.onGet(new RegExp(`^tokens/`)).reply(400, invalidParameter('tokenid'));

        const entityType = await mirrorNodeInstance.resolveEntityType(
          mockData.accountEvmAddress,
          'mirrorNodeClientTest',
          requestDetails,
          undefined,
          0,
        );

        expect(entityType!.type).to.eq(constants.TYPE_ACCOUNT);
        expect(warnSpy.called).to.be.false;
      });

      it('does not log a WARN when every lookup returns 404', async () => {
        mock.onGet(`contracts/${notFoundAddress}`).reply(404, JSON.stringify(mockData.notFound));
        mock.onGet(`accounts/${notFoundAddress}${noTransactions}`).reply(404, JSON.stringify(mockData.notFound));
        mock.onGet(new RegExp(`^tokens/`)).reply(404, JSON.stringify(mockData.notFound));

        const entityType = await mirrorNodeInstance.resolveEntityType(
          notFoundAddress,
          'mirrorNodeClientTest',
          requestDetails,
        );

        expect(entityType).to.be.null;
        expect(warnSpy.called).to.be.false;
      });
    });

    it('calls mirror node tokens API when token is long zero type', async () => {
      mock.onGet(`contracts/${mockData.tokenId}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`tokens/${mockData.tokenId}`).reply(200, JSON.stringify(mockData.token));

      const entityType = await mirrorNodeInstance.resolveEntityType(
        mockData.tokenLongZero,
        'mirrorNodeClientTest',
        requestDetails,
        [constants.TYPE_CONTRACT, constants.TYPE_TOKEN],
      );
      expect(entityType).to.exist;
      expect(entityType).to.have.property('type');
      expect(entityType).to.have.property('entity');
      expect(entityType!.type).to.eq('TOKEN');
      expect((entityType!.entity as ResolvedEntityPayload).token_id).to.eq(mockData.tokenId);
    });

    it('does not call mirror node tokens API when token is not long zero type', async () => {
      mock.onGet(`contracts/${mockData.contractEvmAddress}`).reply(200, JSON.stringify(mockData.contract));
      mock.onGet(`tokens/${mockData.tokenId}`).reply(404, JSON.stringify(mockData.notFound));

      const entityType = await mirrorNodeInstance.resolveEntityType(
        mockData.contractEvmAddress,
        'mirrorNodeClientTest',
        requestDetails,
        [constants.TYPE_CONTRACT, constants.TYPE_TOKEN],
      );
      expect(entityType).to.exist;
      expect(entityType).to.have.property('type');
      expect(entityType).to.have.property('entity');
      expect(entityType!.type).to.eq('CONTRACT');
      expect(entityType!.entity).to.have.property('contract_id');
      expect(entityType!.entity.contract_id).to.eq(mockData.contract.contract_id);
    });

    it('returns `SCHEDULE` when only the SCHEDULES endpoint returns a result', async () => {
      const scheduleId = '0.0.13312';
      const scheduleLongZero = '0x0000000000000000000000000000000000003400';
      const scheduleResponse = { schedule_id: scheduleId, consensus_timestamp: '1234567890.000000001' };

      mock.onGet(`contracts/${scheduleLongZero}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`accounts/${scheduleLongZero}${noTransactions}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`tokens/${scheduleId}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`schedules/${scheduleId}`).reply(200, JSON.stringify(scheduleResponse));

      const entityType = await mirrorNodeInstance.resolveEntityType(
        scheduleLongZero,
        'mirrorNodeClientTest',
        requestDetails,
        [constants.TYPE_CONTRACT, constants.TYPE_ACCOUNT, constants.TYPE_TOKEN, constants.TYPE_SCHEDULE],
      );
      expect(entityType).to.exist;
      expect(entityType!.type).to.eq('SCHEDULE');
      expect((entityType!.entity as ResolvedEntityPayload).schedule_id).to.eq(scheduleId);
    });

    it('does not cache latest `ACCOUNT` results so EIP-7702 delegation changes are not hidden', async () => {
      const accountEntityId = '0.0.1014';
      const delegationAddress = '0xf25f35d571f4d032fcf24f9090d5af67c0ae4512';
      const accountWithoutDelegation = { ...mockData.account, delegation_address: '0x' };
      const accountWithDelegation = { ...mockData.account, delegation_address: delegationAddress };

      mock.onGet(`contracts/${mockData.accountEvmAddress}`).reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`tokens/${accountEntityId}`).reply(404, JSON.stringify(mockData.notFound));
      mock
        .onGet(`accounts/${mockData.accountEvmAddress}${noTransactions}`)
        .replyOnce(200, JSON.stringify(accountWithoutDelegation));
      mock
        .onGet(`accounts/${mockData.accountEvmAddress}${noTransactions}`)
        .replyOnce(200, JSON.stringify(accountWithDelegation));

      const first = await mirrorNodeInstance.resolveEntityType(
        mockData.accountEvmAddress,
        constants.ETH_GET_CODE,
        requestDetails,
      );
      expect(first!.type).to.eq('ACCOUNT');
      expect(first!.entity.delegation_address).to.eq('0x');

      // The second lookup must re-fetch from the mirror node (not the cache) and reflect the new delegation.
      const second = await mirrorNodeInstance.resolveEntityType(
        mockData.accountEvmAddress,
        constants.ETH_GET_CODE,
        requestDetails,
      );
      expect(second!.type).to.eq('ACCOUNT');
      expect(second!.entity.delegation_address).to.eq(delegationAddress);
    });

    it('caches historical (timestamped) `ACCOUNT` results since past state is immutable', async () => {
      const accountEntityId = '0.0.1014';
      const timestamp = '1780495075.931109906';
      const accountWithDelegation = {
        ...mockData.account,
        delegation_address: '0xf25f35d571f4d032fcf24f9090d5af67c0ae4512',
      };

      mock
        .onGet(`contracts/${mockData.accountEvmAddress}?timestamp=${timestamp}`)
        .reply(404, JSON.stringify(mockData.notFound));
      mock.onGet(`tokens/${accountEntityId}`).reply(404, JSON.stringify(mockData.notFound));
      mock
        .onGet(`accounts/${mockData.accountEvmAddress}?timestamp=${timestamp}&transactions=false`)
        .replyOnce(200, JSON.stringify(accountWithDelegation));

      const first = await mirrorNodeInstance.resolveEntityType(
        mockData.accountEvmAddress,
        constants.ETH_GET_CODE,
        requestDetails,
        [constants.TYPE_CONTRACT, constants.TYPE_ACCOUNT, constants.TYPE_TOKEN],
        undefined,
        timestamp,
      );
      expect(first!.type).to.eq('ACCOUNT');

      // Second lookup is served from cache (the `accounts` endpoint only had a single `replyOnce` handler).
      const second = await mirrorNodeInstance.resolveEntityType(
        mockData.accountEvmAddress,
        constants.ETH_GET_CODE,
        requestDetails,
        [constants.TYPE_CONTRACT, constants.TYPE_ACCOUNT, constants.TYPE_TOKEN],
        undefined,
        timestamp,
      );
      expect(second!.type).to.eq('ACCOUNT');
      expect(second!.entity.delegation_address).to.eq(accountWithDelegation.delegation_address);
    });
  });

  describe('getTransactionById', async () => {
    const defaultTransactionId = '0.0.2@1681130064.409933500';
    const defaultTransactionIdFormatted = '0.0.2-1681130064-409933500';
    const invalidTransactionId = '0.0.2@168113222220.409933500';
    const defaultTransaction = {
      transactions: [
        {
          bytes: null,
          charged_tx_fee: 56800000,
          consensus_timestamp: '1681130077.127938923',
          entity_id: null,
          max_fee: '1080000000',
          memo_base64: '',
          name: 'ETHEREUMTRANSACTION',
          node: '0.0.3',
          nonce: 0,
          parent_consensus_timestamp: null,
          result: 'CONTRACT_REVERT_EXECUTED',
          scheduled: false,
          staking_reward_transfers: [],
          transaction_hash: 'uUHtwzFBlpHzp20OCJtjk4m6yFi93TZem7pKYrjgaF0v383um84g/Jo+uP2IrRd7',
          transaction_id: '0.0.2-1681130064-409933500',
          transfers: [],
          valid_duration_seconds: '120',
          valid_start_timestamp: '1681130064.409933500',
        },
        {
          bytes: null,
          charged_tx_fee: 0,
          consensus_timestamp: '1681130077.127938924',
          entity_id: null,
          max_fee: '0',
          memo_base64: '',
          name: 'TOKENCREATION',
          node: null,
          nonce: 1,
          parent_consensus_timestamp: '1681130077.127938923',
          result: 'INVALID_FULL_PREFIX_SIGNATURE_FOR_PRECOMPILE',
          scheduled: false,
          staking_reward_transfers: [],
          transaction_hash: 'EkQUvik9b4QUvymTNX90ybTz1SNobpQ5huQmMCKkP3fjOxirLT0nRel+w4bweXyX',
          transaction_id: '0.0.2-1681130064-409933500',
          transfers: [],
          valid_duration_seconds: null,
          valid_start_timestamp: '1681130064.409933500',
        },
      ],
    };

    it('should be able to fetch transaction by transaction id', async () => {
      mock.onGet(`transactions/${defaultTransactionIdFormatted}`).reply(200, JSON.stringify(defaultTransaction));
      const transaction = await mirrorNodeInstance.getTransactionById(defaultTransactionId, requestDetails);
      expect(transaction).to.exist;
      expect(transaction!.transactions.length).to.equal(defaultTransaction.transactions.length);
    });

    it('should be able to fetch transaction by transaction id and nonce', async () => {
      mock
        .onGet(`transactions/${defaultTransactionIdFormatted}?nonce=1`)
        .reply(200, JSON.stringify(defaultTransaction.transactions[1]));
      // with a nonce the endpoint returns one transaction, not the `ITransactionsPage` the signature declares
      const transaction = (await mirrorNodeInstance.getTransactionById(
        defaultTransactionId,
        requestDetails,
        1,
      )) as unknown as MirrorNodeTransactionRecord;
      expect(transaction).to.exist;
      expect(transaction.transaction_id).to.equal(defaultTransaction.transactions[1].transaction_id);
      expect(transaction.result).to.equal(defaultTransaction.transactions[1].result);
    });

    it('should fail to fetch transaction by wrong transaction id', async () => {
      mock.onGet(`transactions/${invalidTransactionId}`).reply(404, JSON.stringify(mockData.notFound));
      const transaction = await mirrorNodeInstance.getTransactionById(invalidTransactionId, requestDetails);
      expect(transaction).to.be.null;
    });
  });

  describe('getTransactionRecordsByTimestamp', async () => {
    const timestamp = '1681130077.127938923';
    const transactionId = '0.0.2-1681130064-409933500';
    const parent = {
      consensus_timestamp: timestamp,
      name: 'ETHEREUMTRANSACTION',
      nonce: 0,
      transaction_id: transactionId,
    };
    const child = { ...parent, consensus_timestamp: '1681130077.127938924', name: 'CONTRACTCREATEINSTANCE', nonce: 1 };

    it('should fetch the child records of an Ethereum transaction at the timestamp', async () => {
      mock.onGet(`transactions?timestamp=${timestamp}`).reply(200, JSON.stringify({ transactions: [parent] }));
      mock.onGet(`transactions/${transactionId}`).reply(200, JSON.stringify({ transactions: [parent, child] }));

      const records = await mirrorNodeInstance.getTransactionRecordsByTimestamp(timestamp, requestDetails);

      expect(records).to.deep.equal([parent, child]);
    });

    it('should return only the record at the timestamp for any other transaction', async () => {
      const contractCall = { ...parent, name: 'CONTRACTCALL' };
      mock.onGet(`transactions?timestamp=${timestamp}`).reply(200, JSON.stringify({ transactions: [contractCall] }));

      const records = await mirrorNodeInstance.getTransactionRecordsByTimestamp(timestamp, requestDetails);

      expect(records).to.deep.equal([contractCall]);
      expect(mock.history.get.length).to.eq(1);
    });

    it('should return an empty array when no transaction is recorded at the timestamp', async () => {
      mock.onGet(`transactions?timestamp=${timestamp}`).reply(200, JSON.stringify({ transactions: [] }));

      expect(await mirrorNodeInstance.getTransactionRecordsByTimestamp(timestamp, requestDetails)).to.deep.equal([]);
    });
  });

  describe('getPaginatedResults', async () => {
    const mockPages = (pages: number): { foo: string }[] => {
      let mockedResults: { foo: string }[] = [];
      for (let i = 0; i < pages; i++) {
        const results = [{ foo: `bar${i}` }];
        mockedResults = mockedResults.concat(results);
        const nextPage = i !== pages - 1 ? `results?page=${i + 1}&hbar=false` : null;
        mock.onGet(`results?page=${i}&hbar=false`).reply(
          200,
          JSON.stringify({
            genericResults: results,
            links: {
              next: nextPage,
            },
          }),
        );
      }

      return mockedResults;
    };

    it('works when there is only 1 page', async () => {
      const mockedResults = [
        {
          foo: `bar11`,
        },
      ];

      mock.onGet(`results`).reply(
        200,
        JSON.stringify({
          genericResults: mockedResults,
          links: {
            next: null,
          },
        }),
      );

      const results = await mirrorNodeInstance.getPaginatedResults(
        'results',
        'results',
        'genericResults',
        requestDetails,
      );

      expect(results).to.exist;
      expect(results).to.deep.equal(mockedResults);
    });

    it('works when there are several pages', async () => {
      const pages = 5;
      const mockedResults = mockPages(pages);

      const results = await mirrorNodeInstance.getPaginatedResults(
        'results?page=0&hbar=false',
        'results',
        'genericResults',
        requestDetails,
      );

      expect(results).to.exist;
      expect(results.length).to.eq(pages);
      expect(results).to.deep.equal(mockedResults);
    });

    it('stops paginating when it reaches MIRROR_NODE_PAGINATION_MAX', async () => {
      const pages = ConfigService.get('MIRROR_NODE_PAGINATION_MAX') * 2;
      mockPages(pages);

      try {
        await mirrorNodeInstance.getPaginatedResults(
          'results?page=0&hbar=false',
          'results',
          'genericResults',
          requestDetails,
        );
        expect.fail('should have thrown an error');
      } catch (e) {
        const thrown = e as JsonRpcError;
        const errorRef = predefined.PAGINATION_MAX(0); // reference error for all properties except message
        expect(thrown.message).to.equal(
          `Exceeded maximum mirror node pagination count: ${ConfigService.get('MIRROR_NODE_PAGINATION_MAX')}`,
        );
        expect(thrown.code).to.equal(errorRef.code);
      }
    });
  });

  describe('repeatedRequest', async () => {
    const uri = `accounts/${mockData.accountEvmAddress}${noTransactions}`;

    it('if the method returns an immediate result it is called only once', async () => {
      mock.onGet(uri).reply(200, JSON.stringify(mockData.account));

      const result = await mirrorNodeInstance.repeatedRequest<IAccountInfo>(
        'getAccount',
        [mockData.accountEvmAddress, requestDetails],
        3,
      );
      expect(result).to.exist;
      expect(result.account).equal('0.0.1014');

      expect(mock.history.get.length).to.eq(1); // is called once
    });

    it('method is repeated until a result is found', async () => {
      // Return data on the second call
      mock
        .onGet(uri)
        .replyOnce(404, JSON.stringify(mockData.notFound))
        .onGet(uri)
        .reply(200, JSON.stringify(mockData.account));

      const result = await mirrorNodeInstance.repeatedRequest<IAccountInfo>(
        'getAccount',
        [mockData.accountEvmAddress, requestDetails],
        3,
      );
      expect(result).to.exist;
      expect(result.account).equal('0.0.1014');

      expect(mock.history.get.length).to.eq(2); // is called twice
    });

    it('method is repeated the specified number of times if no result is found', async () => {
      const result = await mirrorNodeInstance.repeatedRequest<IAccountInfo>(
        'getAccount',
        [mockData.accountEvmAddress, requestDetails],
        3,
      );
      expect(result).to.be.null;
      expect(mock.history.get.length).to.eq(3); // is called three times
    });

    it('method is not repeated more times than the limit', async () => {
      // Return data on the fourth call
      mock
        .onGet(uri)
        .replyOnce(404, JSON.stringify(mockData.notFound))
        .onGet(uri)
        .replyOnce(404, JSON.stringify(mockData.notFound))
        .onGet(uri)
        .replyOnce(404, JSON.stringify(mockData.notFound))
        .onGet(uri)
        .reply(200, JSON.stringify(mockData.account));

      const result = await mirrorNodeInstance.repeatedRequest<IAccountInfo>(
        'getAccount',
        [mockData.accountEvmAddress, requestDetails],
        3,
      );
      expect(result).to.be.null;
      expect(mock.history.get.length).to.eq(3); // is called three times
    });
  });

  describe('getTransactionRecordMetrics', () => {
    const mockedTxFee = 36900000;
    const operatorAcocuntId = `0.0.1022`;
    const mockedConstructorName = 'constructor_name';
    const mockedTransactionId = '0.0.1022@1681130064.409933500';
    const mockedTransactionIdFormatted = '0.0.1022-1681130064-409933500';
    const mockedUrl = `transactions/${mockedTransactionIdFormatted}?nonce=0`;

    const mockedMirrorNodeTransactionRecord = {
      transactions: [
        {
          charged_tx_fee: mockedTxFee,
          result: 'SUCCESS',
          transaction_id: '0.0.1022-1681130064-409933500',
          transfers: [
            {
              account: operatorAcocuntId,
              amount: -1 * mockedTxFee,
              is_approval: false,
            },
          ],
        },
      ],
    };

    it('should execute getTransactionRecordMetrics to get transaction record metrics', async () => {
      // Return data on the second call
      mock.onGet(mockedUrl).reply(200, JSON.stringify(mockedMirrorNodeTransactionRecord));

      const transactionRecordMetrics = await mirrorNodeInstance.getTransactionRecordMetrics(
        mockedTransactionId,
        mockedConstructorName,
        operatorAcocuntId,
        requestDetails,
      );

      expect(transactionRecordMetrics.transactionFee).to.eq(mockedTxFee);
    });

    it('should throw a MirrorNodeClientError if transaction record is not found when execute getTransactionRecordMetrics', async () => {
      mock.onGet(mockedUrl).reply(404, null);

      try {
        await mirrorNodeInstance.getTransactionRecordMetrics(
          mockedTransactionId,
          mockedConstructorName,
          operatorAcocuntId,
          requestDetails,
        );

        expect.fail('should have thrown an error');
      } catch (error) {
        const notFoundMessage = `No transaction record retrieved: transactionId=${mockedTransactionId}, txConstructorName=${mockedConstructorName}.`;
        const expectedError = new MirrorNodeClientError(
          { message: notFoundMessage },
          MirrorNodeClientError.statusCodes.NOT_FOUND,
        );

        expect(error).to.deep.eq(expectedError);
      }
    });
  });

  describe('getTransactionRecordMetrics', () => {
    it('Should execute getTransferAmountSumForAccount() to calculate transactionFee by only transfers that are paid by the specify accountId', () => {
      const accountIdA = `0.0.1022`;
      const accountIdB = `0.0.1023`;
      const mockedTxFeeA = 300;
      const mockedTxFeeB = 600;
      const mockedTxFeeC = 900;

      const expectedTxFeeForAccountIdA = mockedTxFeeA + mockedTxFeeB;

      const mockedMirrorNodeTransactionRecord = {
        transactions: [
          {
            charged_tx_fee: 3000,
            result: 'SUCCESS',
            transaction_id: '0.0.1022-1681130064-409933500',
            transfers: [
              {
                account: accountIdA,
                amount: -1 * mockedTxFeeA,
                is_approval: false,
              },
              {
                account: accountIdB,
                amount: -1 * mockedTxFeeB,
                is_approval: false,
              },
              {
                account: accountIdA,
                amount: -1 * mockedTxFeeB,
                is_approval: false,
              },
              {
                account: accountIdA,
                amount: mockedTxFeeC,
                is_approval: false,
              },
              {
                account: accountIdA,
                amount: mockedTxFeeB,
                is_approval: false,
              },
            ],
          },
        ],
      };

      const transactionFee = mirrorNodeInstance.getTransferAmountSumForAccount(
        mockedMirrorNodeTransactionRecord.transactions[0] as MirrorNodeTransactionRecord,
        accountIdA,
      );
      expect(transactionFee).to.eq(expectedTxFeeForAccountIdA);
    });
  });

  describe('getAccountLatestEthereumTransactionsByTimestamp', async () => {
    const evmAddress = '0x305a8e76ac38fc088132fb780b2171950ff023f7';
    const timestamp = '1686019921.957394003';
    const transactionPath = (addresss: string, num: number): string =>
      `accounts/${addresss}?transactiontype=ETHEREUMTRANSACTION&timestamp=lte:${timestamp}&limit=${num}&order=desc`;
    const defaultTransaction = {
      transactions: [
        {
          bytes: null,
          charged_tx_fee: 56800000,
          consensus_timestamp: '1681130077.127938923',
          entity_id: null,
          max_fee: '1080000000',
          memo_base64: '',
          name: 'ETHEREUMTRANSACTION',
          node: '0.0.3',
          nonce: 0,
          parent_consensus_timestamp: null,
          result: 'CONTRACT_REVERT_EXECUTED',
          scheduled: false,
          staking_reward_transfers: [],
          transaction_hash: 'uUHtwzFBlpHzp20OCJtjk4m6yFi93TZem7pKYrjgaF0v383um84g/Jo+uP2IrRd7',
          transaction_id: '0.0.2-1681130064-409933500',
          transfers: [],
          valid_duration_seconds: '120',
          valid_start_timestamp: '1681130064.409933500',
        },
        {
          bytes: null,
          charged_tx_fee: 0,
          consensus_timestamp: '1681130077.127938924',
          entity_id: null,
          max_fee: '0',
          memo_base64: '',
          name: 'TOKENCREATION',
          node: null,
          nonce: 1,
          parent_consensus_timestamp: '1681130077.127938923',
          result: 'INVALID_FULL_PREFIX_SIGNATURE_FOR_PRECOMPILE',
          scheduled: false,
          staking_reward_transfers: [],
          transaction_hash: 'EkQUvik9b4QUvymTNX90ybTz1SNobpQ5huQmMCKkP3fjOxirLT0nRel+w4bweXyX',
          transaction_id: '0.0.2-1681130064-409933500',
          transfers: [],
          valid_duration_seconds: null,
          valid_start_timestamp: '1681130064.409933500',
        },
      ],
    };

    it('should fail to fetch transaction by non existing account', async () => {
      mock.onGet(transactionPath(evmAddress, 1)).reply(404, JSON.stringify(mockData.notFound));
      const transactions = await mirrorNodeInstance.getAccountLatestEthereumTransactionsByTimestamp(
        evmAddress,
        timestamp,
        requestDetails,
      );
      expect(transactions).to.be.null;
    });

    it('should be able to fetch empty ethereum transactions for an account', async () => {
      mock.onGet(transactionPath(evmAddress, 1)).reply(200, JSON.stringify({ transactions: [] }));
      const transactions = await mirrorNodeInstance.getAccountLatestEthereumTransactionsByTimestamp(
        evmAddress,
        timestamp,
        requestDetails,
      );
      expect(transactions).to.exist;
      expect(transactions!.transactions!.length).to.equal(0);
    });

    it('should be able to fetch single ethereum transactions for an account', async () => {
      mock
        .onGet(transactionPath(evmAddress, 1))
        .reply(200, JSON.stringify({ transactions: [defaultTransaction.transactions[0]] }));
      const transactions = await mirrorNodeInstance.getAccountLatestEthereumTransactionsByTimestamp(
        evmAddress,
        timestamp,
        requestDetails,
      );
      expect(transactions).to.exist;
      expect(transactions!.transactions!.length).to.equal(1);
    });

    it('should be able to fetch ethereum transactions for an account', async () => {
      mock.onGet(transactionPath(evmAddress, 2)).reply(200, JSON.stringify(defaultTransaction));
      const transactions = await mirrorNodeInstance.getAccountLatestEthereumTransactionsByTimestamp(
        evmAddress,
        timestamp,
        requestDetails,
        2,
      );
      expect(transactions).to.exist;
      expect(transactions!.transactions!.length).to.equal(2);
    });

    it('should throw Error with unexpected exception if mirror node returns unexpected error', async () => {
      const address = '0x00000000000000000000000000000000000007b8';
      mock.onGet(transactionPath(address, 1)).reply(500, JSON.stringify({ error: 'unexpected error' }));
      let errorRaised = false;
      try {
        await mirrorNodeInstance.getAccountLatestEthereumTransactionsByTimestamp(address, timestamp, requestDetails);
      } catch (error) {
        const thrown = error as Error;
        errorRaised = true;
        expect(thrown.message).to.equal(`Request failed with status code 500`);
      }
      expect(errorRaised).to.be.true;
    });

    it('should throw invalid address error if mirror node returns 400 error status', async () => {
      const invalidAddress = '0x123';
      mock.onGet(transactionPath(invalidAddress, 1)).reply(400, JSON.stringify(null));
      let errorRaised = false;
      try {
        await mirrorNodeInstance.getAccountLatestEthereumTransactionsByTimestamp(
          invalidAddress,
          timestamp,
          requestDetails,
        );
      } catch (error) {
        const thrown = error as Error;
        errorRaised = true;
        expect(thrown.message).to.equal(`Request failed with status code 400`);
      }
      expect(errorRaised).to.be.true;
    });
  });

  describe('isValidContract', async () => {
    const evmAddress = '0x305a8e76ac38fc088132fb780b2171950ff023f7';
    const contractPath = `contracts/${evmAddress}`;

    it('should return false for contract for non existing contract', async () => {
      mock.onGet(contractPath).reply(404, JSON.stringify(mockData.notFound));
      const isValid = await mirrorNodeInstance.isValidContract(evmAddress, requestDetails);
      expect(isValid).to.be.false;
    });

    it('should return valid for contract for existing contract', async () => {
      mock.onGet(contractPath).reply(200, JSON.stringify(mockData.contract));
      const isValid = await mirrorNodeInstance.isValidContract(evmAddress, requestDetails);
      expect(isValid).to.be.true;
    });

    it('should return valid for contract from cache on additional calls', async () => {
      mock.onGet(contractPath).reply(200, JSON.stringify(mockData.contract));
      let isValid = await mirrorNodeInstance.isValidContract(evmAddress, requestDetails);
      expect(isValid).to.be.true;

      // verify that the cache is used
      mock.onGet(contractPath).reply(404, JSON.stringify(mockData.notFound));
      isValid = await mirrorNodeInstance.isValidContract(evmAddress, requestDetails);
      expect(isValid).to.be.true;
    });
  });

  describe('getContractId', async () => {
    const evmAddress = '0x305a8e76ac38fc088132fb780b2171950ff023f7';
    const contractPath = `contracts/${evmAddress}`;

    it('should fail to fetch contract for non existing contract', async () => {
      mock.onGet(contractPath).reply(404, JSON.stringify(mockData.notFound));
      const id = await mirrorNodeInstance.getContractId(evmAddress, requestDetails);
      expect(id).to.not.exist;
    });

    it('should fetch id for existing contract', async () => {
      mock.onGet(contractPath).reply(200, JSON.stringify(mockData.contract));
      const id = await mirrorNodeInstance.getContractId(evmAddress, requestDetails);
      expect(id).to.exist;
      expect(id).to.be.equal(mockData.contract.contract_id);
    });

    it('should fetch contract for existing contract from cache on additional calls', async () => {
      mock.onGet(contractPath).reply(200, JSON.stringify(mockData.contract));
      const id = await mirrorNodeInstance.getContractId(evmAddress, requestDetails);
      expect(id).to.exist;
      expect(id).to.be.equal(mockData.contract.contract_id);

      // verify that the cache is used
      mock.onGet(contractPath).reply(404, JSON.stringify(mockData.notFound));
      expect(id).to.exist;
      expect(id).to.be.equal(mockData.contract.contract_id);
    });
  });

  describe('getEarliestBlock', async () => {
    const blockPath = `blocks?limit=1&order=asc`;

    it('should fail to fetch blocks for empty network', async () => {
      mock.onGet(blockPath).reply(404, JSON.stringify(mockData.notFound));
      const earlierBlock = await mirrorNodeInstance.getEarliestBlock(requestDetails);
      expect(earlierBlock).to.not.exist;
    });

    it('should fetch block for existing valid network', async () => {
      mock.onGet(blockPath).reply(200, JSON.stringify({ blocks: [mockData.blocks.blocks[0]] }));
      const earlierBlock = await mirrorNodeInstance.getEarliestBlock(requestDetails);
      expect(earlierBlock).to.exist;
      expect(earlierBlock!.name).to.be.equal(mockData.blocks.blocks[0].name);
    });

    it('should fetch block for valid network from cache on additional calls', async () => {
      mock.onGet(blockPath).reply(200, JSON.stringify({ blocks: [mockData.blocks.blocks[0]] }));
      let earlierBlock = await mirrorNodeInstance.getEarliestBlock(requestDetails);
      expect(earlierBlock).to.exist;
      expect(earlierBlock!.name).to.be.equal(mockData.blocks.blocks[0].name);

      // verify that the cache is used
      mock.onGet(blockPath).reply(404, JSON.stringify(mockData.notFound));
      earlierBlock = await mirrorNodeInstance.getEarliestBlock(requestDetails);
      expect(earlierBlock).to.exist;
      expect(earlierBlock!.name).to.be.equal(mockData.blocks.blocks[0].name);
    });
  });

  describe('getContractResultPrestate', async () => {
    const transactionHash = '0x4a563af33c4871b51a8b108aa2fe1dd5280a30dfb7236170ae5e5e7957eb6392';
    const prestatePath = `contracts/results/${transactionHash}/prestate?code=true&storage=true&diff=false`;

    const mockPrestate = {
      pre: [
        {
          address: '0x305a8e76ac38fc088132fb780b2171950ff023f7',
          balance: 1000,
          code: '0x6080604052',
          nonce: 1,
          storage: {
            '0x0000000000000000000000000000000000000000000000000000000000000000':
              '0x0000000000000000000000000000000000000000000000000000000000000001',
          },
        },
        {
          address: '0x00000000000000000000000000000000000003f6',
          balance: 100,
          code: '0x',
          nonce: 7,
          storage: {},
        },
      ],
    };

    it('should fetch the prestate of a transaction', async () => {
      mock.onGet(prestatePath).reply(200, JSON.stringify(mockPrestate));

      const result = await mirrorNodeInstance.getContractResultPrestate(transactionHash, requestDetails);

      expect(result).to.exist;
      expect(result!.pre.length).to.equal(2);
      expect(result!.pre[0].address).to.equal(mockPrestate.pre[0].address);
      expect(result!.pre[0].storage).to.deep.equal(mockPrestate.pre[0].storage);
      expect(result!.pre[1].storage).to.deep.equal({});
    });

    [
      { code: true, storage: true, diff: false },
      { code: false, storage: true, diff: false },
      { code: true, storage: false, diff: false },
      { code: false, storage: false, diff: false },
    ].forEach((params) => {
      it(`should send code=${params.code} and storage=${params.storage}`, async () => {
        const path = `contracts/results/${transactionHash}/prestate?code=${params.code}&storage=${params.storage}&diff=false`;
        mock.onGet(path).reply(200, JSON.stringify(mockPrestate));

        const result = await mirrorNodeInstance.getContractResultPrestate(transactionHash, requestDetails, params);

        expect(result!.pre.length).to.equal(2);
      });
    });

    it('should keep a balance above 2^53 exact', async () => {
      const body = `{"pre":[{"address":"0x00000000000000000000000000000000000003f6","balance":4999999999999999999,"code":null,"nonce":0,"storage":{}}]}`;
      mock.onGet(prestatePath).reply(200, body);

      const result = await mirrorNodeInstance.getContractResultPrestate(transactionHash, requestDetails);

      expect(result!.pre[0].balance.toString()).to.equal('4999999999999999999');
    });

    it('should request the diff with diff=true', async () => {
      const path = `contracts/results/${transactionHash}/prestate?code=true&storage=true&diff=true`;
      const post = [{ address: mockPrestate.pre[0].address, balance: 1, code: null, nonce: null, storage: null }];
      mock.onGet(path).reply(200, JSON.stringify({ ...mockPrestate, post }));

      const result = await mirrorNodeInstance.getContractResultPrestate(transactionHash, requestDetails, {
        code: true,
        storage: true,
        diff: true,
      });

      expect(result!.post).to.deep.equal(post);
    });

    it('should send diff=false when diff is false', async () => {
      mock.onGet(prestatePath).reply(200, JSON.stringify(mockPrestate));

      const result = await mirrorNodeInstance.getContractResultPrestate(transactionHash, requestDetails, {
        code: true,
        storage: true,
        diff: false,
      });

      expect(result!.pre.length).to.equal(2);
    });

    it('should return null when the transaction has no prestate', async () => {
      mock.onGet(prestatePath).reply(404, JSON.stringify(mockData.notFound));

      const result = await mirrorNodeInstance.getContractResultPrestate(transactionHash, requestDetails);

      expect(result).to.be.null;
    });

    // Only 404 is swallowed into null. Every other status must reach the caller with its code intact,
    // so the prestate fallback can tell 501 (endpoint disabled, remember it) from anything transient.
    [501, 503].forEach((statusCode) => {
      it(`should throw with the status code on ${statusCode}`, async () => {
        mock.onGet(prestatePath).reply(statusCode, JSON.stringify({ _status: { messages: [{ message: 'nope' }] } }));

        await expect(
          mirrorNodeInstance.getContractResultPrestate(transactionHash, requestDetails),
        ).to.eventually.be.rejected.and.have.property('statusCode', statusCode);
      });
    });

    it('should be served by the web3 client, not the rest one', async () => {
      const restInstance = axios.create({ baseURL: 'https://localhost:5551/api/v1' });
      const web3Instance = axios.create({ baseURL: 'https://localhost:8545/api/v1' });
      const restMock = new MockAdapter(restInstance);
      const web3Mock = new MockAdapter(web3Instance);

      const client = new MirrorNodeClient(
        ConfigService.get('MIRROR_NODE_URL'),
        logger.child({ module: `mirror-node` }),
        registry,
        cacheService,
        restInstance,
        'https://localhost:8545/api/v1',
        web3Instance,
      );

      restMock.onGet(prestatePath).reply(200, JSON.stringify({ pre: [] }));
      web3Mock.onGet(prestatePath).reply(200, JSON.stringify(mockPrestate));

      const result = await client.getContractResultPrestate(transactionHash, requestDetails);

      expect(result!.pre.length).to.equal(2);
      expect(web3Mock.history.get.length).to.equal(1);
      expect(restMock.history.get.length).to.equal(0);
    });
  });

  describe('getContractState', async () => {
    const contractAddress = '0x305a8e76ac38fc088132fb780b2171950ff023f7';
    const contractStatePath = `contracts/${contractAddress}/state?limit=100&order=desc`;
    const blockEndTimestamp = '1653077541.983983199';
    const contractStatePathWithTimestamp = `contracts/${contractAddress}/state?timestamp=${blockEndTimestamp}&limit=100&order=desc`;

    const mockContractState = {
      state: [
        {
          address: contractAddress,
          contract_id: '0.0.5001',
          timestamp: '1653077541.983983199',
          slot: '0x0000000000000000000000000000000000000000000000000000000000000101',
          value: '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
        },
        {
          address: contractAddress,
          contract_id: '0.0.5001',
          timestamp: '1653077541.983983199',
          slot: '0x0000000000000000000000000000000000000000000000000000000000000102',
          value: '0x9c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b926',
        },
      ],
    };

    it('should fetch contract state for existing contract', async () => {
      mock.onGet(contractStatePath).reply(200, JSON.stringify(mockContractState));
      const result = await mirrorNodeInstance.getContractState(contractAddress, requestDetails);
      expect(result).to.exist;
      expect(result.length).to.equal(2);
      expect(result[0].address).to.equal(contractAddress);
      expect(result[0].slot).to.equal(mockContractState.state[0].slot);
      expect(result[0].value).to.equal(mockContractState.state[0].value);
    });

    it('should fetch contract state with blockEndTimestamp', async () => {
      mock.onGet(contractStatePathWithTimestamp).reply(200, JSON.stringify(mockContractState));
      const result = await mirrorNodeInstance.getContractState(contractAddress, requestDetails, blockEndTimestamp);
      expect(result).to.exist;
      expect(result.length).to.equal(2);
      expect(result[0].address).to.equal(contractAddress);
      expect(result[0].timestamp).to.equal(blockEndTimestamp);
    });

    it('should return empty array when contract state is not found', async () => {
      mock.onGet(contractStatePath).reply(404, JSON.stringify(mockData.notFound));
      const result = await mirrorNodeInstance.getContractState(contractAddress, requestDetails);
      expect(result).to.be.empty;
    });

    it('should throw error for invalid contract address', async () => {
      const invalidAddress = '0x123';
      mock.onGet(`contracts/${invalidAddress}/state?limit=100&order=desc`).reply(400, JSON.stringify(null));
      await expect(mirrorNodeInstance.getContractState(invalidAddress, requestDetails)).to.be.rejectedWith(
        'Request failed with status code 400',
      );
    });

    it('should throw error for server error', async () => {
      mock.onGet(contractStatePath).reply(500, JSON.stringify({ error: 'Server error' }));
      await expect(mirrorNodeInstance.getContractState(contractAddress, requestDetails)).to.be.rejectedWith(
        'Request failed with status code 500',
      );
    });

    it('should handle pagination and consolidate results from multiple pages', async () => {
      // Mock first page with a next link
      const firstPageResponse = {
        state: [
          {
            address: contractAddress,
            contract_id: '0.0.5001',
            timestamp: '1653077541.983983199',
            slot: '0x0000000000000000000000000000000000000000000000000000000000000101',
            value: '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
          },
          {
            address: contractAddress,
            contract_id: '0.0.5001',
            timestamp: '1653077541.983983199',
            slot: '0x0000000000000000000000000000000000000000000000000000000000000102',
            value: '0x9c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b926',
          },
        ],
        links: {
          next: '/api/v1/contracts/results/0x7e08d3df45823dc56298a9a097f8cb9bde2f99c4e114b569a9aff3eb227e4d23/actions?limit=2&order=desc&index=lt:8',
        },
      };

      // Mock second page with no next link (final page)
      const secondPageResponse = {
        state: [
          {
            address: contractAddress,
            contract_id: '0.0.5001',
            timestamp: '1653077541.983983199',
            slot: '0x0000000000000000000000000000000000000000000000000000000000000103',
            value: '0xac5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b927',
          },
        ],
        links: {
          next: null,
        },
      };

      // Setup mocks for both pages
      mock.onGet(contractStatePath).reply(200, JSON.stringify(firstPageResponse));
      mock
        .onGet(
          'contracts/results/0x7e08d3df45823dc56298a9a097f8cb9bde2f99c4e114b569a9aff3eb227e4d23/actions?limit=2&order=desc&index=lt:8',
        )
        .reply(200, JSON.stringify(secondPageResponse));

      // Call the method
      const result = await mirrorNodeInstance.getContractState(contractAddress, requestDetails);

      // Verify the results are merged correctly
      expect(result).to.exist;
      expect(result.length).to.equal(3);
      expect(result[0].address).to.equal(contractAddress);
      expect(result[0].slot).to.equal(firstPageResponse.state[0].slot);
      expect(result[0].value).to.equal(firstPageResponse.state[0].value);
      expect(result[2].slot).to.equal(secondPageResponse.state[0].slot);
      expect(result[2].value).to.equal(secondPageResponse.state[0].value);
    });
  });

  // ============================================================================
  // Timestamp Slicing Tests for Parallel Block Retrieval
  // ============================================================================

  describe('Timestamp Slicing Methods', () => {
    const createMockLog = (timestamp: string, index: number, txHash: string): MirrorNodeContractLog => ({
      address: '0x0000000000000000000000000000000000001389',
      bloom: '0x0123',
      contract_id: '0.0.5001',
      data: '0x0123',
      index,
      topics: ['0x97c1fc0a6ed5551bc831571325e9bdb365d06803100dc20648640ba24ce69750'],
      block_hash: '0xd773ec74b26ace67ee3924879a6bd35f3c4653baaa19f6c9baec7fac1269c55e',
      block_number: 73884554,
      timestamp,
      transaction_hash: txHash,
      transaction_index: 3,
    });

    // ========================================================================
    // Unit Tests for Private Methods
    // ========================================================================

    describe('parseTimestampRange', () => {
      const invalidInputCases = [
        { input: 'not-an-array', error: 'expected an array', desc: 'non-array input' },
        { input: ['gte:1707944548.000000000'], error: 'expected exactly 2 elements', desc: 'single element array' },
        {
          input: ['gte:1707944548.000000000', 'lte:1707944550.000000000', 'extra'],
          error: 'expected exactly 2 elements',
          desc: 'three element array',
        },
        { input: [123, 456], error: 'expected both elements to be strings', desc: 'non-string elements' },
        {
          input: ['1707944548.000000000', 'lte:1707944550.000000000'],
          error: 'missing gte: or lte: prefix',
          desc: 'missing gte: prefix',
        },
        {
          input: ['gte:1707944548.000000000', '1707944550.000000000'],
          error: 'missing gte: or lte: prefix',
          desc: 'missing lte: prefix',
        },
        {
          input: ['gte:invalid', 'lte:1707944550.000000000'],
          error: 'expected seconds.nanoseconds format',
          desc: 'invalid timestamp format',
        },
        {
          input: ['gte:1707944548', 'lte:1707944550.000000000'],
          error: 'expected seconds.nanoseconds format',
          desc: 'timestamp without nanoseconds',
        },
      ];

      invalidInputCases.forEach(({ input, error, desc }) => {
        it(`should throw for ${desc}`, () => {
          expect(() => mirrorNodeInstance['parseTimestampRange'](input)).to.throw(error);
        });
      });

      it('should parse valid timestamp range correctly', () => {
        const result = mirrorNodeInstance['parseTimestampRange']([
          'gte:1707944548.000000000',
          'lte:1707944550.000000000',
        ]);

        expect(result.fromNanos).to.be.a('bigint');
        expect(result.toNanos).to.be.a('bigint');
        expect(result.toNanos > result.fromNanos).to.be.true;
      });

      it('should handle varying nanosecond precision', () => {
        const result = mirrorNodeInstance['parseTimestampRange'](['gte:1707944548.1', 'lte:1707944550.123456789']);

        expect(result.fromNanos).to.equal(BigInt('1707944548100000000'));
        expect(result.toNanos).to.equal(BigInt('1707944550123456789'));
      });
    });

    describe('timestampToNanos / nanosToTimestamp', () => {
      const conversionCases = [
        { timestamp: '1707944548.123456789', nanos: '1707944548123456789', desc: 'full precision' },
        { timestamp: '1707944548.1', nanos: '1707944548100000000', desc: 'partial nanoseconds' },
        { timestamp: '1707944548.000000000', nanos: '1707944548000000000', desc: 'zero nanoseconds' },
        { timestamp: '9999999999.999999999', nanos: '9999999999999999999', desc: 'large values' },
        { timestamp: '1000.5', nanos: '1000500000000', desc: 'single digit nanoseconds' },
      ];

      conversionCases.forEach(({ timestamp, nanos, desc }) => {
        it(`timestampToNanos: ${desc}`, () => {
          expect(mirrorNodeInstance['timestampToNanos'](timestamp)).to.equal(BigInt(nanos));
        });
      });

      const inverseConversionCases = [
        { nanos: '1707944548123456789', timestamp: '1707944548.123456789', desc: 'full precision' },
        { nanos: '1707944548000000001', timestamp: '1707944548.000000001', desc: 'leading zeros in nanos' },
        { nanos: '1707944548000000000', timestamp: '1707944548.000000000', desc: 'zero nanoseconds' },
      ];

      inverseConversionCases.forEach(({ nanos, timestamp, desc }) => {
        it(`nanosToTimestamp: ${desc}`, () => {
          expect(mirrorNodeInstance['nanosToTimestamp'](BigInt(nanos))).to.equal(timestamp);
        });
      });

      it('should be bidirectionally invertible', () => {
        const original = '1707944548.123456789';
        const nanos = mirrorNodeInstance['timestampToNanos'](original);
        expect(mirrorNodeInstance['nanosToTimestamp'](nanos)).to.equal(original);
      });
    });

    describe('splitTimestampRange', () => {
      const fromNanos = BigInt('1000000000000000000');
      const toNanos = BigInt('1000000004000000000');

      it('should create the correct number of slices', () => {
        [1, 2, 4, 10].forEach((sliceCount) => {
          const slices = mirrorNodeInstance['splitTimestampRange'](fromNanos, toNanos, sliceCount);
          expect(slices).to.have.length(sliceCount);
        });
      });

      it('should use lt: for non-final slices and lte: for final slice', () => {
        const slices = mirrorNodeInstance['splitTimestampRange'](fromNanos, toNanos, 3);

        slices.slice(0, -1).forEach((slice) => {
          expect(slice.to).to.include('lt:');
          expect(slice.to).to.not.include('lte:');
        });
        expect(slices[slices.length - 1].to).to.include('lte:');
      });

      it('should use gte: for all lower bounds', () => {
        const slices = mirrorNodeInstance['splitTimestampRange'](fromNanos, toNanos, 4);
        slices.forEach((slice) => expect(slice.from).to.include('gte:'));
      });

      it('should create contiguous non-overlapping slices', () => {
        const slices = mirrorNodeInstance['splitTimestampRange'](fromNanos, toNanos, 4);

        for (let i = 0; i < slices.length - 1; i++) {
          const currentTo = slices[i].to.replace(/l?te?:/, '');
          const nextFrom = slices[i + 1].from.replace('gte:', '');
          expect(currentTo).to.equal(nextFrom);
        }
      });

      it('should cover the entire timestamp range', () => {
        const slices = mirrorNodeInstance['splitTimestampRange'](
          BigInt('1707944548000000000'),
          BigInt('1707944550000000000'),
          2,
        );

        expect(slices[0].from).to.include('1707944548.000000000');
        expect(slices[slices.length - 1].to).to.include('1707944550.000000000');
      });
    });

    describe('getContractResultsLogsWithRetry with slicing', () => {
      const validTimestampRange = ['gte:1707944548.000000000', 'lte:1707944550.000000000'];

      it('should use sequential pagination when sliceCount=1 (original timestamp range preserved)', async () => {
        mock.onGet(/contracts\/results\/logs.*/).reply(
          200,
          JSON.stringify({
            logs: [createMockLog('1707944548.500000000', 0, '0xabc123')],
          }),
        );

        await mirrorNodeInstance.getContractResultsLogsWithRetry(
          requestDetails,
          1,
          { timestamp: validTimestampRange },
          undefined,
        );

        // Sequential pagination uses the original gte/lte range without splitting
        const requestUrl = decodeURIComponent(mock.history.get[0].url || '');
        expect(requestUrl).to.include(validTimestampRange[0]);
        expect(requestUrl).to.include(validTimestampRange[1]);
      });

      it('should use parallel slicing when sliceCount > 1 (timestamp range split into non-overlapping slices)', async () => {
        let callCount = 0;
        mock.onGet(/contracts\/results\/logs.*/).reply(() => {
          const log = createMockLog(`1707944548.${callCount}00000000`, callCount, `0xabc${callCount++}`);
          return [200, JSON.stringify({ logs: [log] })];
        });

        await mirrorNodeInstance.getContractResultsLogsWithRetry(
          requestDetails,
          2,
          { timestamp: validTimestampRange },
          undefined,
        );

        // Parallel slicing splits the range - each request should have different timestamp boundaries
        const requestUrls = mock.history.get.map((req) => decodeURIComponent(req.url || ''));

        // First slice should start at original gte and use lt: (not lte:) for upper bound
        expect(requestUrls[0]).to.include(validTimestampRange[0]);
        expect(requestUrls[0]).to.match(/lt:1707944549\.\d+/);

        // Second slice should start where first ended and use lte: for final upper bound
        expect(requestUrls[1]).to.match(/gte:1707944549\.\d+/);
        expect(requestUrls[1]).to.include(validTimestampRange[1]);

        // Verify slices are contiguous (end of first equals start of second)
        const firstSliceEnd = requestUrls[0].match(/lt:(\d+\.\d+)/)?.[1];
        const secondSliceStart = requestUrls[1].match(/gte:(\d+\.\d+)/)?.[1];
        expect(firstSliceEnd).to.equal(secondSliceStart);
      });

      it('should deduplicate logs using transaction_hash:index composite key', async () => {
        // Same tx_hash + index = should deduplicate to 1 log
        const duplicateLog1 = createMockLog('1707944548.500000000', 0, '0xdup123');
        const duplicateLog2 = createMockLog('1707944548.600000000', 0, '0xdup123'); // same hash+index, different timestamp

        // Different tx_hash but same index = should NOT deduplicate (2 logs)
        const uniqueLog = createMockLog('1707944549.000000000', 0, '0xunique456');

        let callCount = 0;
        mock.onGet(/contracts\/results\/logs.*/).reply(() => {
          callCount++;
          if (callCount === 1) return [200, JSON.stringify({ logs: [duplicateLog1, uniqueLog] })];
          return [200, JSON.stringify({ logs: [duplicateLog2] })]; // This should be deduplicated
        });

        const result = await mirrorNodeInstance.getContractResultsLogsWithRetry(
          requestDetails,
          2,
          { timestamp: validTimestampRange },
          undefined,
        );

        // Should have 2 logs: one for 0xdup123 (deduplicated) and one for 0xunique456
        expect(result).to.have.length(2);
        expect(result.map((l) => l.transaction_hash)).to.include.members(['0xdup123', '0xunique456']);

        // Verify first occurrence wins (duplicateLog1 with earlier timestamp should be kept)
        const keptDupLog = result.find((l) => l.transaction_hash === '0xdup123');
        expect(keptDupLog?.timestamp).to.equal('1707944548.500000000');
      });

      it('should sort results by timestamp ascending', async () => {
        let callCount = 0;
        mock.onGet(/contracts\/results\/logs.*/).reply(() => {
          // Return later timestamp first, earlier second
          const ts = callCount === 0 ? '1707944549.000000000' : '1707944548.000000000';
          const hash = callCount === 0 ? '0xlater' : '0xearlier';
          callCount++;
          return [200, JSON.stringify({ logs: [createMockLog(ts, 0, hash)] })];
        });

        const result = await mirrorNodeInstance.getContractResultsLogsWithRetry(
          requestDetails,
          2,
          { timestamp: validTimestampRange },
          undefined,
        );

        expect(result[0].transaction_hash).to.equal('0xearlier');
        expect(result[1].transaction_hash).to.equal('0xlater');
      });

      it('should fall back to sequential pagination when timestamp format is invalid', async () => {
        mock.onGet(/contracts\/results\/logs.*/).reply(
          200,
          JSON.stringify({
            logs: [createMockLog('1707944548.500000000', 0, '0xabc123')],
          }),
        );

        const result = await mirrorNodeInstance.getContractResultsLogsWithRetry(
          requestDetails,
          2,
          { timestamp: ['gte:invalid', 'lte:also-invalid'] },
          undefined,
        );

        // Should still return results via sequential fallback
        expect(result).to.have.length(1);

        // Only 1 request made (sequential), not 2 (parallel slicing failed)
        expect(mock.history.get.length).to.equal(1);

        // Verify the request used the original invalid timestamps (fallback behavior)
        const requestUrl = decodeURIComponent(mock.history.get[0].url || '');
        expect(requestUrl).to.include('gte:invalid');
        expect(requestUrl).to.include('lte:also-invalid');
      });

      it('should return empty array when all slices return no logs', async () => {
        mock.onGet(/contracts\/results\/logs.*/).reply(200, JSON.stringify({ logs: [] }));

        const result = await mirrorNodeInstance.getContractResultsLogsWithRetry(
          requestDetails,
          2,
          { timestamp: validTimestampRange },
          undefined,
        );

        expect(result).to.be.an('array').that.is.empty;
        // Both slices should have been queried
        expect(mock.history.get.length).to.equal(2);
      });
    });

    describe('Immature record handling with slicing', () => {
      it('should retry slices until mature records are returned', async () => {
        // Immature records lack block_number, transaction_index, or have '0x' block_hash
        const immatureLog = {
          ...createMockLog('1707944548.500000000', 0, '0xabc'),
          transaction_index: null,
          block_number: null,
          block_hash: '0x',
        };
        const matureLog = createMockLog('1707944548.500000000', 0, '0xabc');

        let callCount = 0;
        mock.onGet(/contracts\/results\/logs.*/).reply(() => {
          callCount++;
          // First 2 calls return immature, subsequent calls return mature
          return callCount <= 2
            ? [200, JSON.stringify({ logs: [immatureLog] })]
            : [200, JSON.stringify({ logs: [matureLog] })];
        });

        const result = await mirrorNodeInstance.getContractResultsLogsWithRetry(
          requestDetails,
          2,
          { timestamp: ['gte:1707944548.000000000', 'lte:1707944550.000000000'] },
          undefined,
        );

        // Verify mature records were eventually returned
        const matureLogs = result.filter((log) => log.transaction_index !== null && log.block_number !== null);
        expect(matureLogs.length).to.be.greaterThan(0);

        // Verify retry occurred (more requests than slice count)
        expect(mock.history.get.length).to.be.greaterThan(2);
      });
    });

    describe('Concurrency control', () => {
      withOverriddenEnvsInMochaTest({ MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY: 2 }, () => {
        it('should complete all slices despite limited concurrency', async () => {
          let callCount = 0;
          mock.onGet(/contracts\/results\/logs.*/).reply(() => {
            const log = createMockLog(`1707944548.${callCount}00000000`, callCount, `0xabc${callCount++}`);
            return [200, JSON.stringify({ logs: [log] })];
          });

          const result = await mirrorNodeInstance.getContractResultsLogsWithRetry(
            requestDetails,
            4,
            { timestamp: ['gte:1707944548.000000000', 'lte:1707944552.000000000'] },
            undefined,
          );

          // All 4 slices should complete and return unique logs
          expect(result).to.have.length(4);
          expect(mock.history.get.length).to.equal(4);

          // Verify each slice returned a unique log
          const uniqueHashes = new Set(result.map((l) => l.transaction_hash));
          expect(uniqueHashes.size).to.equal(4);
        });
      });
    });

    describe('MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS', () => {
      const range = { timestamp: ['gte:1707944548.000000000', 'lte:1707944552.000000000'] };
      const logsLimiter = (): { activeCount: number; queuedCount: number } => MirrorNodeClient['logsRequestLimiter'];
      let openHeldRequests: (() => void) | undefined;

      afterEach(async () => {
        // a failed test must not leave permits held for the next ones, since the limiter is shared
        openHeldRequests?.();
        openHeldRequests = undefined;
        await waitUntil(() => logsLimiter().activeCount === 0 && logsLimiter().queuedCount === 0);
      });

      // the first page of an address requests the whole range; a next link on it makes the address go on to its slices
      const isFirstPageOfAddress = (url: string): boolean =>
        /contracts\/0x/.test(url) && url.includes(range.timestamp[0]) && url.includes(range.timestamp[1]);
      const NEXT_LINK = '/api/v1/contracts/results/logs?limit=100&timestamp=gt:1707944548.000000001';

      /**
       * Answers every log request only once `open` resolves, counting how many were in flight at once.
       * With `sliceAddresses`, the first page of an address has a next link, so the address is fetched in slices.
       */
      const holdLogRequests = (
        sliceAddresses: boolean = false,
      ): { open: () => void; inFlight: () => number; peak: () => number } => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let inFlight = 0;
        let peak = 0;
        let count = 0;
        mock.onGet(/results\/logs.*/).reply(async (config) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await gate;
          inFlight--;

          if (sliceAddresses && isFirstPageOfAddress(decodeURIComponent(config.url || ''))) {
            return [200, JSON.stringify({ logs: [], links: { next: NEXT_LINK } })];
          }

          const i = count++;
          return [200, JSON.stringify({ logs: [createMockLog(`1707944548.${i}00000000`, i, `0xabc${i}`)] })];
        });
        openHeldRequests = release;
        return { open: release, inFlight: () => inFlight, peak: () => peak };
      };

      /**
       * Totals of the limiter wait histogram for one scope: observations, their sum in ms, and those of at most 10 ms.
       */
      const limiterWaits = async (scope: 'global' | 'call'): Promise<{ count: number; sum: number; fast: number }> => {
        // read from the client itself, since another client built on the same registry replaces it there
        const metric = await (mirrorNodeInstance['mirrorLogsLimiterWaitHistogram'] as Histogram).get();
        const total = (suffix: string, le?: string): number =>
          metric.values
            .filter(
              (value) =>
                (value as MetricValueWithName<string>).metricName ===
                  `rpc_relay_mirror_node_logs_limiter_wait_${suffix}` &&
                value.labels.scope === scope &&
                (le === undefined || String(value.labels.le) === le),
            )
            .reduce((sum, value) => sum + value.value, 0);
        return { count: total('count'), sum: total('sum'), fast: total('bucket', '10') };
      };

      const waitUntil = async (condition: () => boolean): Promise<void> => {
        for (let i = 0; i < 100 && !condition(); i++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(condition()).to.be.true;
      };

      withOverriddenEnvsInMochaTest(
        {
          MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 2,
          MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY: 30,
          // pinned, since a worker pool would split the limit and other suites may leave it enabled
          WORKERS_POOL_ENABLED: false,
        },
        () => {
          it('should cap log requests in flight across calls, addresses and slices', async () => {
            const held = holdLogRequests(true);

            const calls = Promise.all([
              mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails, 4, range),
              mirrorNodeInstance.getContractResultsLogsByAddress(random20BytesAddress(), requestDetails, 4, range),
              mirrorNodeInstance.getContractResultsLogsByAddress(random20BytesAddress(), requestDetails, 4, range),
            ]);

            // 4 slices of the first call and the first page of each address: 2 in flight, 4 waiting
            await waitUntil(() => held.inFlight() === 2 && logsLimiter().queuedCount === 4);
            expect(logsLimiter().activeCount).to.equal(2);

            held.open();
            const results = await calls;

            expect(results.map((logs) => logs.length)).to.deep.equal([4, 4, 4]);
            // 4 slices, and a first page plus 4 slices for each address
            expect(mock.history.get.length).to.equal(14);
            expect(held.peak()).to.equal(2);
            expect(logsLimiter().activeCount).to.equal(0);
            expect(logsLimiter().queuedCount).to.equal(0);
          });

          it('should report active, queued and the limit in the limiter gauge', async () => {
            const held = holdLogRequests();
            const logs = mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails, 4, range);
            await waitUntil(() => held.inFlight() === 2 && logsLimiter().queuedCount === 2);

            const metric = await registry.getSingleMetric('rpc_relay_mirror_node_logs_limiter_requests')!.get();
            const byState = Object.fromEntries(metric.values.map((value) => [value.labels.state, value.value]));
            expect(byState).to.deep.equal({ active: 2, queued: 2, limit: 2 });

            held.open();
            await logs;
          });

          it('should not hold back requests to other endpoints', async () => {
            const held = holdLogRequests();
            mock.onGet('network/fees').reply(200, JSON.stringify({ fees: [] }));

            const logs = mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails, 4, range);
            await waitUntil(() => held.inFlight() === 2 && logsLimiter().queuedCount === 2);

            const fees = await mirrorNodeInstance.get('network/fees', 'network/fees', requestDetails);
            expect(fees).to.deep.equal({ fees: [] });

            held.open();
            expect(await logs).to.have.length(4);
          });

          it('should take an abandoned request out of the queue without sending it', async () => {
            const held = holdLogRequests();
            const controller = new AbortController();
            const abandonable = new RequestDetails({
              requestId: 'abandoned',
              ipAddress: '0.0.0.0',
              abortSignal: controller.signal,
            });

            const first = mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails, 2, range);
            await waitUntil(() => held.inFlight() === 2);
            const abandoned = mirrorNodeInstance.getContractResultsLogsByAddress(
              random20BytesAddress(),
              abandonable,
              2,
              range,
            );
            // the abandoned fetch waits with the first page of its address
            await waitUntil(() => logsLimiter().queuedCount === 1);

            controller.abort();
            await expect(abandoned).to.be.rejectedWith(/aborted/i);
            expect(logsLimiter().queuedCount).to.equal(0);

            held.open();
            expect(await first).to.have.length(2);
            expect(mock.history.get.length).to.equal(2);
            expect(logsLimiter().activeCount).to.equal(0);
          });

          it('should release the permit when a log request fails', async () => {
            mock.onGet(/results\/logs.*/).reply(400, JSON.stringify({ _status: { messages: [{ message: 'boom' }] } }));

            await expect(
              mirrorNodeInstance.getContractResultsLogsByAddress(random20BytesAddress(), requestDetails, 1, range),
            ).to.be.rejected;
            expect(logsLimiter().activeCount).to.equal(0);
            expect(logsLimiter().queuedCount).to.equal(0);
          });
        },
      );

      describe('per-call cap (MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY)', () => {
        withOverriddenEnvsInMochaTest(
          {
            MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 4,
            MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY: 2,
            WORKERS_POOL_ENABLED: false,
          },
          () => {
            it('should cap the slices of one call across all of its addresses', async () => {
              const held = holdLogRequests(true);
              const callLimiter = MirrorNodeClient.createLogsCallLimiter();
              const fetchAddress = (): Promise<MirrorNodeContractLog[]> =>
                mirrorNodeInstance.getContractResultsLogsByAddress(
                  random20BytesAddress(),
                  requestDetails,
                  4,
                  range,
                  undefined,
                  undefined,
                  callLimiter,
                );

              const call = Promise.all([fetchAddress(), fetchAddress(), fetchAddress()]);
              // the first pages of two addresses are in flight, and the third address waits with its own
              await waitUntil(() => held.inFlight() === 2 && callLimiter.queuedCount === 1);
              // the call stays within its own cap, so it leaves the rest of the shared limit unused
              expect(logsLimiter().activeCount).to.equal(2);
              expect(logsLimiter().queuedCount).to.equal(0);

              held.open();
              expect((await call).map((logs) => logs.length)).to.deep.equal([4, 4, 4]);
              expect(held.peak()).to.equal(2);
            });

            it('should cap the sequential fetches of one call across all of its addresses', async () => {
              const held = holdLogRequests();
              const callLimiter = MirrorNodeClient.createLogsCallLimiter();
              const addresses = Array.from({ length: 5 }, () => random20BytesAddress());

              const call = Promise.all(
                addresses.map((address) =>
                  mirrorNodeInstance.getContractResultsLogsByAddress(
                    address,
                    requestDetails,
                    1,
                    range,
                    undefined,
                    undefined,
                    callLimiter,
                  ),
                ),
              );
              await waitUntil(() => held.inFlight() === 2 && callLimiter.queuedCount === 3);

              held.open();
              expect(await call).to.have.length(5);
              expect(held.peak()).to.equal(2);
              expect(mock.history.get.length).to.equal(5);
            });

            it('should let another call start while a large call is still running', async () => {
              const held = holdLogRequests(true);
              const largeCallLimiter = MirrorNodeClient.createLogsCallLimiter();
              const largeCall = Promise.all(
                Array.from({ length: 3 }, () =>
                  mirrorNodeInstance.getContractResultsLogsByAddress(
                    random20BytesAddress(),
                    requestDetails,
                    4,
                    range,
                    undefined,
                    undefined,
                    largeCallLimiter,
                  ),
                ),
              );
              await waitUntil(() => held.inFlight() === 2);

              const otherCall = mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails, 4, range);
              // without a per-call cap, the large call's requests would hold all 4 permits and queue ahead of these
              await waitUntil(() => held.inFlight() === 4);
              expect(logsLimiter().queuedCount).to.equal(0);

              held.open();
              expect(await otherCall).to.have.length(4);
              expect((await largeCall).map((logs) => logs.length)).to.deep.equal([4, 4, 4]);
            });

            it('should stop the other slices and release their permits when a slice fails', async () => {
              const callLimiter = MirrorNodeClient.createLogsCallLimiter();
              let count = 0;
              mock.onGet(/results\/logs.*/).reply(() => {
                const i = count++;
                // request 0 is the first page, whose next link sends the address on to its slices
                if (i === 0) {
                  return [200, JSON.stringify({ logs: [], links: { next: NEXT_LINK } })];
                }

                return i === 1
                  ? [400, JSON.stringify({ _status: { messages: [{ message: 'boom' }] } })]
                  : [200, JSON.stringify({ logs: [createMockLog(`1707944548.${i}00000000`, i, `0xabc${i}`)] })];
              });

              // a 400 is not retried and does not fall back to sequential fetching, so the call fails
              await expect(
                mirrorNodeInstance.getContractResultsLogsByAddress(
                  random20BytesAddress(),
                  requestDetails,
                  4,
                  range,
                  undefined,
                  undefined,
                  callLimiter,
                ),
              ).to.be.rejectedWith(/boom/);

              // the slices after the failed one are never started: the first page and fewer than all 4 slices
              expect(mock.history.get.length).to.be.lessThan(5);
              expect(callLimiter.activeCount).to.equal(0);
              expect(callLimiter.queuedCount).to.equal(0);
            });

            it('should record the wait for the per-call cap, counted from when the slices were ready', async () => {
              const callBefore = await limiterWaits('call');
              const globalBefore = await limiterWaits('global');
              let openSlices!: () => void;
              const gate = new Promise<void>((resolve) => (openSlices = resolve));
              let slicesInFlight = 0;
              let count = 0;

              // the first page is answered at once with a next link, and only the slices are held
              mock.onGet(/results\/logs.*/).reply(async (config) => {
                if (isFirstPageOfAddress(decodeURIComponent(config.url || ''))) {
                  return [200, JSON.stringify({ logs: [], links: { next: NEXT_LINK } })];
                }

                slicesInFlight++;
                await gate;
                slicesInFlight--;

                const i = count++;
                return [200, JSON.stringify({ logs: [createMockLog(`1707944548.${i}00000000`, i, `0xabc${i}`)] })];
              });
              openHeldRequests = openSlices;

              const logs = mirrorNodeInstance.getContractResultsLogsByAddress(
                random20BytesAddress(),
                requestDetails,
                4,
                range,
              );
              await waitUntil(() => slicesInFlight === 2);
              await new Promise((resolve) => setTimeout(resolve, 25));
              openSlices();
              expect(await logs).to.have.length(4);

              const call = await limiterWaits('call');
              const global = await limiterWaits('global');

              // the first page and the 4 slices
              expect(call.count - callBefore.count).to.equal(5);
              // the first page and the first 2 slices get a permit at once, the other 2 wait for the held ones
              expect(call.fast - callBefore.fast).to.equal(3);
              expect(call.sum - callBefore.sum).to.be.at.least(2 * 20);
              expect(global.count - globalBefore.count).to.equal(5);
            });
          },
        );

        withOverriddenEnvsInMochaTest(
          {
            MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 0,
            MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY: 2,
            WORKERS_POOL_ENABLED: false,
          },
          () => {
            it('should record the wait for the per-address cap while the limit is disabled', async () => {
              const callBefore = await limiterWaits('call');
              const globalBefore = await limiterWaits('global');
              mock.onGet(/results\/logs.*/).reply((config) => {
                // the next link on the first page sends the address on to its slices
                if (isFirstPageOfAddress(decodeURIComponent(config.url || ''))) {
                  return [200, JSON.stringify({ logs: [], links: { next: NEXT_LINK } })];
                }

                return [200, JSON.stringify({ logs: [createMockLog('1707944548.000000000', 0, '0xabc0')] })];
              });

              await mirrorNodeInstance.getContractResultsLogsByAddress(
                random20BytesAddress(),
                requestDetails,
                4,
                range,
              );

              // the first page and the 4 slices
              expect((await limiterWaits('call')).count - callBefore.count).to.equal(5);
              expect((await limiterWaits('global')).count - globalBefore.count).to.equal(0);
            });
          },
        );
      });

      withOverriddenEnvsInMochaTest(
        {
          MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 0,
          MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY: 30,
          WORKERS_POOL_ENABLED: false,
        },
        () => {
          it('should not hold back any log request when the limit is disabled', async () => {
            const held = holdLogRequests(true);

            const calls = Promise.all([
              mirrorNodeInstance.getContractResultsLogsWithRetry(requestDetails, 4, range),
              mirrorNodeInstance.getContractResultsLogsByAddress(random20BytesAddress(), requestDetails, 4, range),
              mirrorNodeInstance.getContractResultsLogsByAddress(random20BytesAddress(), requestDetails, 4, range),
            ]);

            // 4 slices of the first call and the first page of each address
            await waitUntil(() => held.inFlight() === 6);
            expect(logsLimiter().activeCount).to.equal(0);
            expect(logsLimiter().queuedCount).to.equal(0);

            held.open();
            expect((await calls).map((logs) => logs.length)).to.deep.equal([4, 4, 4]);
          });
        },
      );

      describe('logsRequestLimit', () => {
        withOverriddenEnvsInMochaTest(
          { MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 100, WORKERS_POOL_ENABLED: false },
          () => {
            it('should give the whole limit to the only thread when workers are disabled', () => {
              expect(MirrorNodeClient.logsRequestLimit()).to.equal(100);
            });
          },
        );

        withOverriddenEnvsInMochaTest(
          { MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 100, WORKERS_POOL_ENABLED: true, WORKERS_POOL_MAX_THREADS: 4 },
          () => {
            it('should split the limit between the main thread and the worker threads', () => {
              expect(MirrorNodeClient.logsRequestLimit()).to.equal(20);
            });
          },
        );

        withOverriddenEnvsInMochaTest(
          { MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 3, WORKERS_POOL_ENABLED: true, WORKERS_POOL_MAX_THREADS: 4 },
          () => {
            it('should leave every thread at least one permit', () => {
              expect(MirrorNodeClient.logsRequestLimit()).to.equal(1);
            });
          },
        );

        withOverriddenEnvsInMochaTest(
          { MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS: 0, WORKERS_POOL_ENABLED: true, WORKERS_POOL_MAX_THREADS: 4 },
          () => {
            it('should report the limit as disabled on every thread when it is 0', () => {
              expect(MirrorNodeClient.logsRequestLimit()).to.equal(0);
              expect(MirrorNodeClient.isLogsRequestLimitEnabled()).to.be.false;
            });
          },
        );
      });
    });
  });

  describe('response body parsing', () => {
    // `getNetworkFees` is only the vehicle for exercising the response-body parser, so the
    // bodies below are arbitrary JSON rather than real `INetworkFees` payloads.
    const getNetworkFeesWithBody = async <T>(body: string): Promise<T> => {
      mock.onGet('network/fees').reply(200, body);
      return (await mirrorNodeInstance.getNetworkFees(requestDetails)) as unknown as T;
    };

    it('should preserve an integer beyond the safe range as a BigNumber', async () => {
      const response = await getNetworkFeesWithBody<{ amount: BigNumber }>('{"amount":1000000000000000000000}');

      expect(BigNumber.isBigNumber(response.amount)).to.be.true;
      expect(response.amount.toString()).to.equal('1000000000000000000000');
    });

    it('should preserve a negative integer beyond the safe range as a BigNumber', async () => {
      const response = await getNetworkFeesWithBody<{ amount: BigNumber }>('{"amount":-1000000000000000000000}');

      expect(BigNumber.isBigNumber(response.amount)).to.be.true;
      expect(response.amount.toString()).to.equal('-1000000000000000000000');
    });

    it('should widen at the same literal-length boundary as json-bigint', async () => {
      const response = await getNetworkFeesWithBody<{ small: number; big: BigNumber }>(
        '{"small":999999999999999,"big":1000000000000000}',
      );

      expect(response.small).to.be.a('number');
      expect(response.small).to.equal(999999999999999);
      expect(BigNumber.isBigNumber(response.big)).to.be.true;
      expect(response.big.toString()).to.equal('1000000000000000');
    });

    it('should leave long digit runs inside strings untouched', async () => {
      const paddedTopic = `0x${'0'.repeat(64)}`;
      const response = await getNetworkFeesWithBody<{ data: string; timestamp: string; gas: number }>(
        JSON.stringify({ data: paddedTopic, timestamp: '1700000000.123456789', gas: 57 }),
      );

      expect(response.data).to.equal(paddedTopic);
      expect(response.timestamp).to.equal('1700000000.123456789');
      expect(response.gas).to.equal(57);
    });

    it('should not treat a timestamp filter inside links.next as a widened literal', async () => {
      const next = '/api/v1/contracts/results/logs?limit=100&order=desc&timestamp=lt:1788415891.548547568';
      const response = await getNetworkFeesWithBody<{ links: { next: string }; logs: { index: number }[] }>(
        JSON.stringify({ logs: [{ index: 3 }], links: { next } }),
      );

      expect(response.links.next).to.equal(next);
      expect(response.logs[0].index).to.be.a('number').that.equals(3);
    });

    it('should return the raw body when it cannot be parsed', async () => {
      const response = await getNetworkFeesWithBody<string>('not a json body');

      expect(response).to.equal('not a json body');
    });
  });
});
