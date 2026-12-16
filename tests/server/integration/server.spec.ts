// SPDX-License-Identifier: Apache-2.0

import { ConfigService } from '../../../src/config-service/services';
import { ConfigServiceTestHelper } from '../../config-service/configServiceTestHelper';
ConfigServiceTestHelper.appendEnvsFromPath(__dirname + '/test.env');
import { predefined, Relay } from '../../../src/relay';
import { MirrorNodeClient } from '../../../src/relay/lib/clients';
import { TracerType } from '../../../src/relay/lib/constants';
import { DebugImpl } from '../../../src/relay/lib/debug';
import { Constants, TYPES } from '../../../src/relay/lib/validators';
import serverTestConstants from '../helpers/constants';
const { ERROR_CODE } = serverTestConstants;
import Axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import fs from 'fs';
import { type Server } from 'http';
import type Koa from 'koa';
import sinon from 'sinon';
import { GCProfiler } from 'v8';

import { CommonService } from '../../../src/relay/lib/services';
import type {
  IAccountInfo,
  IMirrorNodeContract,
  MirrorNodeBlock,
  MirrorNodeBlocksPage,
} from '../../../src/relay/lib/types';

chai.use(chaiAsPromised);

import { MeasurableCache } from '../../../src/relay/lib/clients/cache/measurableCache';
import { REWARD_PERCENTILES_ERROR } from '../../../src/relay/lib/validators/constants';
import { initializeServer } from '../../../src/server/server';
import {
  asRelayInternals,
  contractAddress1,
  contractAddress2,
  contractHash1,
  contractId1,
  overrideEnvsInMochaDescribe,
  withOverriddenEnvsInMochaTest,
} from '../../relay/helpers';
import Assertions, { requestIdRegex } from '../helpers/assertions';
import RelayCalls from '../helpers/constants';
import { Utils } from '../helpers/utils';

const MISSING_PARAM_ERROR = 'Missing value for required parameter';

interface BatchRequest {
  id?: string;
  jsonrpc: string;
  method: string;
  params: unknown[];
}

describe('RPC Server', function () {
  let testServer: Server;
  let testClient: AxiosInstance;
  let populatePreconfiguredSpendingPlansSpy: sinon.SinonSpy;
  let getAllMaskedStub: sinon.SinonStub;
  let app: Koa<Koa.DefaultState, Koa.DefaultContext>;

  overrideEnvsInMochaDescribe({
    REDIS_ENABLED: false,
    RATE_LIMIT_DISABLED: true,
    READ_ONLY: true,
  });

  before(async function () {
    // Stub getAllMasked to avoid maskUpEnv errors for unknown envs
    getAllMaskedStub = sinon.stub(ConfigService, 'getAllMasked').returns({
      BATCH_REQUESTS_MAX_SIZE: '100',
      CACHE_MAX: '1000',
      CACHE_TTL: '3600000',
      CALL_DATA_SIZE_LIMIT: '131072',
      CHAIN_ID: '0x12a',
    });

    const relayInternals = asRelayInternals(Relay.prototype);
    sinon.stub(relayInternals, 'waitForMirrorNode').resolves();

    // Set up spy BEFORE requiring the server module to catch the constructor call
    populatePreconfiguredSpendingPlansSpy = sinon.spy(relayInternals, 'populatePreconfiguredSpendingPlans');

    // Clear the module cache to ensure a fresh server instance
    delete require.cache[require.resolve('../../../src/server/server')];
    app = (await initializeServer()).app;
    testServer = app.listen(ConfigService.get('E2E_SERVER_PORT'));
    testClient = BaseTest.createTestClient();

    // leak detection middleware
    if (ConfigService.get('MEMWATCH_ENABLED')) {
      Utils.captureMemoryLeaks(new GCProfiler());
    }
  });

  after(function () {
    getAllMaskedStub.restore();
    populatePreconfiguredSpendingPlansSpy.restore();
    testServer.close((err) => {
      if (err) {
        console.error(err);
      }
    });
  });

  this.timeout(5000);

  describe('HTTP Endpoints', function () {
    it('should execute HTTP OPTIONS cors preflight check', async function () {
      const config = { headers: { 'Access-Control-Request-Method': 'POST' } };
      const response = await testClient.options('/', config);

      BaseTest.validResponseCheck(response, { status: 204, statusText: 'No Content' });

      expect(
        response.headers,
        "Preflight response: headers should have 'access-control-allow-methods' property",
      ).to.have.property('access-control-allow-methods');
      expect(
        response.headers['access-control-allow-methods'],
        "Preflight response: 'headers[access-control-allow-methods]' should equal 'GET,POST'",
      ).to.be.equal('GET,POST');

      BaseTest.validCorsCheck(response);
    });

    describe('CORS_ALLOWED_ORIGINS', function () {
      const ALLOWED_ORIGIN = 'https://app.example.com';
      const ARBITRARY_ORIGIN = 'https://attacker.example';
      const CHAIN_ID_REQUEST = { jsonrpc: '2.0', id: '2', method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID, params: [] };

      it('should keep the wildcard policy for an arbitrary origin when unset', async function () {
        const response = await testClient.post('/', CHAIN_ID_REQUEST, { headers: { Origin: ARBITRARY_ORIGIN } });

        expect(response.status).to.eq(200);
        expect(response.headers['access-control-allow-origin']).to.eq('*');
      });

      it('should keep the wildcard policy for the null origin when unset', async function () {
        const response = await testClient.post('/', CHAIN_ID_REQUEST, { headers: { Origin: 'null' } });

        expect(response.headers['access-control-allow-origin']).to.eq('*');
      });

      withOverriddenEnvsInMochaTest({ CORS_ALLOWED_ORIGINS: [ALLOWED_ORIGIN] }, () => {
        it('should echo back an allowlisted origin on a JSON-RPC response', async function () {
          const response = await testClient.post('/', CHAIN_ID_REQUEST, { headers: { Origin: ALLOWED_ORIGIN } });

          expect(response.status).to.eq(200);
          expect(response.headers['access-control-allow-origin']).to.eq(ALLOWED_ORIGIN);
          expect(response.data.result).to.eq(ConfigService.get('CHAIN_ID'));
        });

        it('should withhold CORS headers from an arbitrary origin', async function () {
          const response = await testClient.post('/', CHAIN_ID_REQUEST, { headers: { Origin: ARBITRARY_ORIGIN } });

          expect(response.status).to.eq(200);
          expect(response.headers).to.not.have.property('access-control-allow-origin');
          expect(response.headers['vary']).to.contain('Origin');
        });

        it('should withhold CORS headers from the null origin', async function () {
          const response = await testClient.post('/', CHAIN_ID_REQUEST, { headers: { Origin: 'null' } });

          expect(response.headers).to.not.have.property('access-control-allow-origin');
        });

        it('should answer a preflight from an allowlisted origin', async function () {
          const response = await testClient.options('/', {
            headers: { Origin: ALLOWED_ORIGIN, 'Access-Control-Request-Method': 'POST' },
          });

          expect(response.status).to.eq(204);
          expect(response.headers['access-control-allow-origin']).to.eq(ALLOWED_ORIGIN);
          expect(response.headers['access-control-allow-methods']).to.eq('GET,POST');
        });

        it('should reject a preflight from an arbitrary origin', async function () {
          const response = await testClient.options('/', {
            headers: { Origin: ARBITRARY_ORIGIN, 'Access-Control-Request-Method': 'POST' },
          });

          expect(response.headers).to.not.have.property('access-control-allow-origin');
          expect(response.headers).to.not.have.property('access-control-allow-methods');
        });

        it('should not advertise credentialed access', async function () {
          const response = await testClient.post('/', CHAIN_ID_REQUEST, { headers: { Origin: ALLOWED_ORIGIN } });

          expect(response.headers).to.not.have.property('access-control-allow-credentials');
        });
      });
    });

    it('should execute metrics collection', async function () {
      const response = await testClient.get('/metrics');

      expect(response.status).to.eq(200);
      expect(response.statusText).to.eq('OK');
    });

    // Unknown method names must not each become their own Prometheus series: distinct unknowns are
    // capped and the rest collapse to the "unknown" label (see createMethodMetricLabeler).
    it('bounds the number of distinct "method" metric labels from invented method names', async function () {
      const cap = ConfigService.get('METRICS_UNKNOWN_METHOD_LABELS_MAX');
      const batchMax = ConfigService.get('BATCH_REQUESTS_MAX_SIZE');
      const prefix = `eth_mlc${Date.now().toString(36)}_`;
      const oversizedMethod = 'eth_' + 'z'.repeat(70); // > 64 chars, must collapse to "unknown"

      // Send more distinct invented names than the cap, plus one oversized name, in batch requests.
      const requests = [
        ...Array.from({ length: cap + 5 }, (_, i) => ({
          jsonrpc: '2.0',
          id: `${i}`,
          method: `${prefix}${i}`,
          params: [],
        })),
        { jsonrpc: '2.0', id: 'oversized', method: oversizedMethod, params: [] },
      ];
      for (let i = 0; i < requests.length; i += batchMax) {
        await testClient.post('/', requests.slice(i, i + batchMax));
      }

      const metrics: string = (await testClient.get('/metrics')).data;
      const resultSeries = metrics.split('\n').filter((line) => line.startsWith('rpc_relay_method_result_count{'));
      const methodLabels = resultSeries.map((line) => /method="([^"]*)"/.exec(line)?.[1]);

      const invented = new Set(methodLabels.filter((m) => m?.startsWith(prefix)));
      expect(invented.size, 'distinct invented labels must not exceed the cap').to.be.at.most(cap);
      expect(methodLabels, 'overflow names collapse to the "unknown" label').to.include('unknown');
      expect(methodLabels, 'oversized names are never retained verbatim').to.not.include(oversizedMethod);
    });

    // The per-request path records its own histogram, so it must bound the "method" label the same way.
    it('bounds the "method" labels on the single-request histogram from invented method names', async function () {
      const cap = ConfigService.get('METRICS_UNKNOWN_METHOD_LABELS_MAX');
      const prefix = `eth_smlc${Date.now().toString(36)}_`;
      const oversizedMethod = 'eth_' + 'z'.repeat(70); // > 64 chars, must collapse to "unknown"

      const requests = [
        ...Array.from({ length: cap + 5 }, (_, i) => ({
          jsonrpc: '2.0',
          id: `${i}`,
          method: `${prefix}${i}`,
          params: [],
        })),
        { jsonrpc: '2.0', id: 'oversized', method: oversizedMethod, params: [] },
      ];
      // Each invented method answers 400 (method not found); only that the request was recorded matters here.
      await Promise.all(requests.map((request) => testClient.post('/', request, { validateStatus: () => true })));

      const metrics: string = (await testClient.get('/metrics')).data;
      const responseSeries = metrics.split('\n').filter((line) => line.startsWith('rpc_relay_method_response_count{'));
      const methodLabels = responseSeries.map((line) => /method="([^"]*)"/.exec(line)?.[1]);

      const invented = new Set(methodLabels.filter((m) => m?.startsWith(prefix)));
      expect(invented.size, 'distinct invented labels must not exceed the cap').to.be.at.most(cap);
      expect(methodLabels, 'overflow names collapse to the "unknown" label').to.include('unknown');
      expect(methodLabels, 'oversized names are never retained verbatim').to.not.include(oversizedMethod);
    });

    it('should execute successful health readiness check', async function () {
      const response = await testClient.get('/health/readiness');

      expect(response.status).to.eq(200);
      expect(response.statusText).to.eq('OK');
      expect(response, "Default response: Should have 'data' property").to.have.property('data');
      expect(response.data, "Default response: 'data' should equal 'OK'").to.be.equal('OK');
    });

    it('should execute successful health liveness check', async function () {
      const response = await testClient.get('/health/liveness');

      expect(response.status).to.eq(200);
      expect(response.statusText).to.eq('OK');
      expect(response, "Default response: Should have 'data' property").to.have.property('data');
      expect(response.data, "Default response: 'data' should equal 'OK'").to.be.equal('OK');
    });

    withOverriddenEnvsInMochaTest({ DISABLE_ADMIN_NAMESPACE: true }, function () {
      it('should return a 404 for the /config endpoint', function () {
        return expect(testClient.get('/config')).to.be.rejected.and.eventually.satisfy((error: unknown) => {
          expect(axiosResponseOf(error).status).to.eq(404);
          expect(axiosResponseOf(error).statusText).to.eq('Not Found');
          return true;
        });
      });
    });

    it('should return the server config via /config endpoint', async function () {
      // Stub the status.hedera.com call to fail, because it can be too slow, and the version falls back to 'local'.
      const statusPageStub = sinon.stub(Axios, 'get').rejects(new Error('status page offline'));
      const response = await testClient.get('/config').finally(() => statusPageStub.restore());

      expect(response.status).to.eq(200);
      expect(response.statusText).to.eq('OK');
      expect(response, "Config endpoint: Should have 'data' property").to.have.property('data');

      expect(response.data).to.have.property('relay');
      expect(response.data.relay).to.have.property('version');
      expect(response.data.relay).to.have.property('config');
      expect(response.data.relay.config).to.have.property('BATCH_REQUESTS_MAX_SIZE');
      expect(response.data.relay.config).to.have.property('CACHE_MAX');
      expect(response.data.relay.config).to.have.property('CACHE_TTL');
      expect(response.data.relay.config).to.have.property('CALL_DATA_SIZE_LIMIT');
      expect(response.data.relay.config).to.have.property('CHAIN_ID');
      expect(response.data).to.have.property('upstreamDependencies');
      expect(response.data.upstreamDependencies).to.be.an('array');
    });

    it('should serve the OpenRPC specification at /openrpc', async function () {
      const response = await testClient.get('/openrpc');

      expect(response.status).to.eq(200);
      expect(response.statusText).to.eq('OK');
      expect(response, "OpenRPC endpoint: Should have 'data' property").to.have.property('data');
      const parsed = response.data;
      expect(parsed).to.have.property('openrpc');
    });

    it('should not read the OpenRPC document from disk on every /openrpc request', async function () {
      const readFileSyncSpy = sinon.spy(fs, 'readFileSync');
      try {
        const first = await testClient.get('/openrpc');
        const second = await testClient.get('/openrpc');

        expect(second.status).to.eq(200);
        expect(second.data).to.deep.equal(first.data);
        const openRpcReads = readFileSyncSpy.getCalls().filter((call) => String(call.args[0]).endsWith('openrpc.json'));
        expect(openRpcReads.length).to.be.at.most(1);
      } finally {
        readFileSyncSpy.restore();
      }
    });
  });

  it('should verify that the server is running with the correct host and port', async function () {
    const CUSTOMIZE_PORT = '7545';
    const CUSTOMIZE_HOST = '127.0.0.1';
    const configuredServer = app.listen({ port: CUSTOMIZE_PORT, host: CUSTOMIZE_HOST });
    return new Promise<void>((resolve, reject) => {
      configuredServer.on('listening', () => {
        const address = configuredServer.address();

        try {
          expect(address).to.not.be.null;
          if (address && typeof address === 'object') {
            expect(address.address).to.equal(CUSTOMIZE_HOST);
            expect(address.port.toString()).to.equal(CUSTOMIZE_PORT);
          } else {
            throw new Error('Server address is not an object');
          }
          configuredServer.close(() => resolve());
        } catch (error) {
          configuredServer.close(() => reject(error));
        }
      });
      configuredServer.on('error', (error) => {
        reject(error);
      });
    });
  });

  it('should try to populate preconfigured spending plans', async function () {
    const calls = populatePreconfiguredSpendingPlansSpy.getCalls();
    expect(calls.length).to.be.equal(1);
    await calls[0].returnValue;
    expect(populatePreconfiguredSpendingPlansSpy.calledOnce).to.be.true;
  });

  it('should execute "eth_chainId"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal(ConfigService.get('CHAIN_ID'));
  });

  it('validates enforcement of request id', async function () {
    try {
      await testClient.post('/', {
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.invalidRequestSpecError(axiosResponseOf(error), -32600, `Invalid Request`);
    }
  });

  [null, 42, true, { a: 1 }, [1, 2, 3]].forEach((method) => {
    it(`should return error when JSON-RPC method is non-string "${method}" in batch request`, async function () {
      try {
        await testClient.post('/', { jsonrpc: '2.0', id: 4, method });
        Assertions.expectedError();
      } catch (error) {
        BaseTest.invalidRequestSpecError(axiosResponseOf(error), -32600, `Invalid Request`);
      }
    });
  });

  describe('JSON-RPC "params" validation', function () {
    [null, 'params', { from: contractAddress1 }].forEach((params) => {
      it(`should return "Invalid Request" when "params" is non-array "${JSON.stringify(params)}"`, async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BALANCE,
            params,
          });
          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidRequestSpecError(axiosResponseOf(error), -32600, `Invalid Request`);
        }
      });
    });

    it('should return "Invalid Request" when "params" is null on a parameterless method', async function () {
      try {
        await testClient.post('/', {
          id: '2',
          jsonrpc: '2.0',
          method: RelayCalls.ETH_ENDPOINTS.NET_VERSION,
          params: null,
        });
        Assertions.expectedError();
      } catch (error) {
        BaseTest.invalidRequestSpecError(axiosResponseOf(error), -32600, `Invalid Request`);
      }
    });

    it('should accept a request with "params" omitted', async function () {
      const res = await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID,
      });

      BaseTest.defaultResponseChecks(res);
      expect(res.data.result).to.be.equal(ConfigService.get('CHAIN_ID'));
    });

    it('should only fail the batch entry carrying null "params"', async function () {
      const response = await testClient.post('/', [
        { id: '2', jsonrpc: '2.0', method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID, params: [] },
        { id: '3', jsonrpc: '2.0', method: RelayCalls.ETH_ENDPOINTS.ETH_CALL, params: null },
        { id: '4', jsonrpc: '2.0', method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID, params: [] },
      ]);

      BaseTest.baseDefaultResponseChecks(response);

      expect(response.data[0].result).to.be.equal(ConfigService.get('CHAIN_ID'));
      expect(response.data[1].id).to.be.equal('3');
      expect(response.data[1].error.code).to.be.equal(-32600);
      expect(response.data[1].error.message).to.match(requestIdRegex('Invalid Request'));
      expect(response.data[2].result).to.be.equal(ConfigService.get('CHAIN_ID'));
    });
  });

  [true, false, [1, 2, 3], { a: 1 }].forEach((id) => {
    it(`should return error when JSON-RPC id is non-primitive "${JSON.stringify(id)}"`, async function () {
      try {
        await testClient.post('/', {
          id,
          jsonrpc: '2.0',
          method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID,
          params: [null],
        });
        Assertions.expectedError();
      } catch (error) {
        const response = axiosResponseOf(error);
        BaseTest.invalidRequestSpecError(response, -32600, `Invalid Request`);
        expect(response.data.id).to.be.equal(null);
      }
    });
  });

  [null, 0, -1, 1.337, 'test'].forEach((id) => {
    it(`should accept JSON-RPC id "${JSON.stringify(id)}"`, async function () {
      const response = await testClient.post('/', {
        id,
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID,
        params: [null],
      });

      BaseTest.baseDefaultResponseChecks(response);
      expect(response.data.id).to.be.equal(id);
      expect(response.data.result).to.be.equal(ConfigService.get('CHAIN_ID'));
    });
  });

  withOverriddenEnvsInMochaTest({ REQUEST_ID_IS_OPTIONAL: true }, async function () {
    xit('supports optionality of request id when configured', async function () {
      const { app: app2 } = await initializeServer();
      const port = `1${ConfigService.get('E2E_SERVER_PORT')}`;
      const testServer2 = app2.listen(port);

      try {
        const testClient2 = BaseTest.createTestClient(Number(port));
        const response = await testClient2.post('/', {
          jsonrpc: '2.0',
          method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID,
          params: [null],
        });

        expect(response.status).to.eq(200);
        expect(response.statusText).to.eq('OK');
        expect(response, "Default response: Should have 'data' property").to.have.property('data');
        expect(response.data, "Default response: 'data' should have 'id' property").to.have.property('id');
        expect(response.data, "Default response: 'data' should have 'jsonrpc' property").to.have.property('jsonrpc');
        expect(response.data, "Default response: 'data' should have 'result' property").to.have.property('result');
        expect(response.data.id, "Default response: 'data.id' should equal '2'").to.be.equal('2');
        expect(response.data.jsonrpc, "Default response: 'data.jsonrpc' should equal '2.0'").to.be.equal('2.0');
        expect(response.data.result).to.be.equal(ConfigService.get('CHAIN_ID'));
      } catch (error) {
        expect(true, `Unexpected error: ${(error as Error).message}`).to.eq(false);
      } finally {
        testServer2.close();
      }
    });
  });

  it('should execute "eth_accounts"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_ACCOUNTS,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.an('Array');
    expect(res.data.result.length).to.be.equal(0);
  });

  it('should execute "web3_clientVersion"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.WEB3_CLIENTVERSION,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal('relay/' + ConfigService.get('npm_package_version'));
  });

  it('should execute "web3_sha3"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.WEB3_SHA3,
      params: ['0x5644'],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal('0xf956fddff3899ff3cf7ac1773fdbf443ffbfb625c1a673abdba8947251f81bae');
  });

  it('should execute "eth_getTransactionByHash with missing transaction"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_HASH,
        params: ['0x4a563af33c4871b51a8b108aa2fe1dd5280a30dfb7237170ae5e5e7957eb6392'],
      });
    } catch (error) {
      expect((error as Error).message).to.equal('Request failed with status code 500');
    }
  });

  it('should execute "eth_getUncleByBlockHashAndIndex"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_GET_UNCLE_BY_BLOCK_HASH_AND_INDEX,
      params: ['0xa291866ddf5dfd7ac83d079614ac60ab412df7c55e4d91408b2f365581405ca8', '0x0'],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal(null);
  });

  it('should execute "eth_getUncleByBlockNumberAndIndex"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_GET_UNCLE_BY_BLOCK_NUMBER_AND_INDEX,
      params: ['latest', '0x0'],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal(null);
  });

  it('should execute "eth_getUncleCountByBlockHash"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_GET_UNCLE_COUNT_BY_BLOCK_HASH,
      params: ['0xa291866ddf5dfd7ac83d079614ac60ab412df7c55e4d91408b2f365581405ca8'],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal('0x0');
  });

  it('should execute "eth_getUncleCountByBlockNumber"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_GET_UNCLE_COUNT_BY_BLOCK_NUMBER,
      params: ['latest'],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal('0x0');
  });

  it('should execute "eth_hashrate"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_HASH_RATE,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal('0x0');
  });

  it('should execute "eth_mining"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_MINING,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal(false);
  });

  it('should execute "eth_submitWork"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_SUBMIT_WORK,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal(false);
  });

  it('should execute "eth_syncing"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_SYNCING,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal(false);
  });

  it('should execute "net_listening"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.NET_LISTENING,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal(true);
  });

  it('should execute "web3_sha"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.WEB3_SHA,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.methodNotFoundCheck(axiosResponseOf(error), RelayCalls.ETH_ENDPOINTS.WEB3_SHA);
    }
  });

  it('should execute "net_peerCount"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.NET_PEER_COUNT,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_submitHashrate"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_SUBMIT_HASH_RATE,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_signTypedData"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_SIGN_TYPED_DATA,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.methodNotFoundCheck(axiosResponseOf(error), RelayCalls.ETH_ENDPOINTS.ETH_SIGN_TYPED_DATA);
    }
  });

  it('should execute "eth_signTransaction"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_SIGN_TRANSACTION,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_sign"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_SIGN,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_sendTransaction"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_SEND_TRANSACTION,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_protocolVersion"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_PROTOCOL_VERSION,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_getProof"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_GET_PROOF,
        params: [],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_createAccessList"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_CREATE_ACCESS_LIST,
        params: [],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_coinbase"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_COINBASE,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_simulateV1"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_SIMULATEV1,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_blobBaseFee"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_BLOB_BASE_FEE,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_getWork"', async function () {
    try {
      await testClient.post('/', {
        id: '2',
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_GET_WORK,
        params: [null],
      });

      Assertions.expectedError();
    } catch (error) {
      BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
    }
  });

  it('should execute "eth_maxPriorityFeePerGas"', async function () {
    const res = await testClient.post('/', {
      id: '2',
      jsonrpc: '2.0',
      method: RelayCalls.ETH_ENDPOINTS.ETH_MAX_PRIORITY_FEE_PER_GAS,
      params: [null],
    });

    BaseTest.defaultResponseChecks(res);
    expect(res.data.result).to.be.equal('0x0');
  });

  // Test all engine methods
  const engineMethods = [...RelayCalls.ETH_ENDPOINTS.ENGINE, 'engine_anyMethod'];

  engineMethods.forEach((method) => {
    const methodName = method === 'engine_anyMethod' ? 'any engine_* method' : `"${method}"`;

    it(`should execute ${methodName} and return UNSUPPORTED_METHOD`, async function () {
      try {
        await testClient.post('/', {
          id: '2',
          jsonrpc: '2.0',
          method: method,
          params: [null],
        });

        Assertions.expectedError();
      } catch (error) {
        BaseTest.unsupportedJsonRpcMethodChecks(axiosResponseOf(error));
      }
    });
  });

  const traceMethods = [...RelayCalls.ETH_ENDPOINTS.TRACE, 'trace_anyMethod'];

  traceMethods.forEach((method) => {
    const methodName = method === 'trace_anyMethod' ? 'any trace_* method' : `"${method}"`;

    it(`should execute ${methodName} and return NOT_YET_IMPLEMENTED`, async function () {
      try {
        await testClient.post('/', {
          id: '2',
          jsonrpc: '2.0',
          method: method,
          params: ['latest'],
        });

        Assertions.expectedError();
      } catch (error) {
        BaseTest.notYetImplementedErrorCheck(axiosResponseOf(error));
      }
    });
  });

  const debugMethods = [...RelayCalls.ETH_ENDPOINTS.DEBUG, 'debug_anyMethod'];

  debugMethods.forEach((method) => {
    const methodName = method === 'debug_anyMethod' ? 'any debug_* method' : `"${method}"`;

    it(`should execute ${methodName} and return UNSUPPORTED_METHOD`, async function () {
      try {
        await testClient.post('/', {
          id: '2',
          jsonrpc: '2.0',
          method: method,
          params: ['latest'],
        });

        Assertions.expectedError();
      } catch (error) {
        BaseTest.notYetImplementedErrorCheck(axiosResponseOf(error));
      }
    });
  });

  describe('batchRequest Test Cases', async function () {
    overrideEnvsInMochaDescribe({ BATCH_REQUESTS_ENABLED: true });

    function getEthChainIdRequest(id: number): BatchRequest {
      return {
        id: `${id}`,
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID,
        params: [null],
      };
    }

    function getEthAccountsRequest(id: number | null): BatchRequest {
      if (id == null) {
        return {
          jsonrpc: '2.0',
          method: RelayCalls.ETH_ENDPOINTS.ETH_ACCOUNTS,
          params: [null],
        };
      } else {
        return {
          id: `${id}`,
          jsonrpc: '2.0',
          method: RelayCalls.ETH_ENDPOINTS.ETH_ACCOUNTS,
          params: [null],
        };
      }
    }

    function getNonExistingMethodRequest(id: number): BatchRequest {
      return {
        id: `${id}`,
        jsonrpc: '2.0',
        method: 'non_existent_method',
        params: [null],
      };
    }

    [null, 1234, 'some string', true].forEach((payload) => {
      it(`should return error when request is primitive "${payload}" in batch request`, async function () {
        const response = await testClient.post('/', [payload, payload]);

        // verify response
        BaseTest.baseDefaultResponseChecks(response);

        expect(response.data.length).to.be.equal(2);
        // verify response for each request
        for (let i = 0; i < response.data.length; i++) {
          expect(response.data[i].id).to.be.equal(null);
          expect(response.data[i].error).to.be.an('object');
          expect(response.data[i].error.code).to.be.equal(-32600);
          expect(response.data[i].error.message).to.match(requestIdRegex('Invalid Request'));
        }
      });
    });

    it('should execute "eth_chainId" in batch request', async function () {
      // 3 request of eth_chainId
      const response = await testClient.post('/', [
        getEthChainIdRequest(2),
        getEthChainIdRequest(3),
        getEthChainIdRequest(4),
      ]);

      // verify response
      BaseTest.baseDefaultResponseChecks(response);

      // verify response for each request
      for (let i = 0; i < response.data.length; i++) {
        expect(response.data[i].id).to.be.equal((i + 2).toString());
        expect(response.data[i].result).to.be.equal(ConfigService.get('CHAIN_ID'));
      }
    });

    it('should execute "eth_chainId" and "eth_accounts" in batch request', async function () {
      // 3 request of eth_chainId
      const response = await testClient.post('/', [
        getEthChainIdRequest(2),
        getEthAccountsRequest(3),
        getEthChainIdRequest(4),
      ]);

      // verify response
      BaseTest.baseDefaultResponseChecks(response);

      // verify response for each result
      expect(response.data[0].id).to.be.equal('2');
      expect(response.data[0].result).to.be.equal(ConfigService.get('CHAIN_ID'));
      // verify eth_accounts result
      expect(response.data[1].id).to.be.equal('3');
      expect(response.data[1].result).to.be.an('Array');
      expect(response.data[1].result.length).to.be.equal(0);
      // verify eth_chainId result
      expect(response.data[2].id).to.be.equal('4');
      expect(response.data[2].result).to.be.equal(ConfigService.get('CHAIN_ID'));
    });

    [true, false, [1, 2, 3], { a: 1 }].forEach((id) => {
      it(`should only reject the entry with non-primitive id "${JSON.stringify(id)}" in batch request`, async function () {
        const response = await testClient.post('/', [
          getEthChainIdRequest(2),
          { id, jsonrpc: '2.0', method: RelayCalls.ETH_ENDPOINTS.ETH_CHAIN_ID, params: [null] },
          getEthChainIdRequest(4),
        ]);

        // verify response
        BaseTest.baseDefaultResponseChecks(response);

        // the valid siblings are unaffected
        expect(response.data[0].id).to.be.equal('2');
        expect(response.data[0].result).to.be.equal(ConfigService.get('CHAIN_ID'));
        expect(response.data[2].id).to.be.equal('4');
        expect(response.data[2].result).to.be.equal(ConfigService.get('CHAIN_ID'));

        // only the offending entry errors
        expect(response.data[1].id).to.be.equal(null);
        expect(response.data[1].error).to.be.an('Object');
        expect(response.data[1].error.code).to.be.equal(-32600);
        expect(response.data[1].error.message).to.match(requestIdRegex('Invalid Request'));
      });
    });

    it('should execute "eth_chainId" and "eth_accounts" in batch request with invalid request id', async function () {
      const response = await testClient.post('/', [getEthChainIdRequest(2), getEthAccountsRequest(null)]);

      // verify response
      BaseTest.baseDefaultResponseChecks(response);

      // verify response for each result
      expect(response.data[0].id).to.be.equal('2');
      expect(response.data[0].result).to.be.equal(ConfigService.get('CHAIN_ID'));
      // verify eth_accounts result
      expect(response.data[1].id).to.be.equal(null);
      expect(response.data[1].error).to.be.an('Object');
      expect(response.data[1].error.code).to.be.equal(-32600);
      expect(response.data[1].error.message).to.match(requestIdRegex('Invalid Request'));
    });

    it('should execute "eth_chainId" and method not found in batch request', async function () {
      const response = await testClient.post('/', [
        getEthChainIdRequest(2),
        getNonExistingMethodRequest(3),
        getEthChainIdRequest(4),
      ]);

      // verify response
      BaseTest.baseDefaultResponseChecks(response);

      // verify eth_chainId result on position 0
      expect(response.data[0].id).to.be.equal('2');
      expect(response.data[0].result).to.be.equal(ConfigService.get('CHAIN_ID'));
      // verify method not found error on position 1
      expect(response.data[1].id).to.be.equal('3');
      expect(response.data[1].error).to.be.an('Object');
      expect(response.data[1].error.code).to.be.equal(-32601);
      expect(response.data[1].error.message).to.match(
        /\[Request ID: [0-9a-fA-F-]{36}\] Method non_existent_method not found/,
      );
      // verify eth_chainId result on position 2
      expect(response.data[2].id).to.be.equal('4');
      expect(response.data[2].result).to.be.equal(ConfigService.get('CHAIN_ID'));
    });

    it('should execute "eth_chainId" and method not found and params error in batch request', async function () {
      const response = await testClient.post('/', [
        getEthChainIdRequest(2),
        getNonExistingMethodRequest(3),
        {
          id: '4',
          jsonrpc: '2.0',
          method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_NUMBER,
          params: [null],
        },
      ]);

      // verify response
      BaseTest.baseDefaultResponseChecks(response);

      // verify eth_chainId result on position 0
      expect(response.data[0].id).to.be.equal('2');
      expect(response.data[0].result).to.be.equal(ConfigService.get('CHAIN_ID'));
      // verify method not found error on position 1
      expect(response.data[1].id).to.be.equal('3');
      expect(response.data[1].error).to.be.an('Object');
      expect(response.data[1].error.code).to.be.equal(-32601);
      expect(response.data[1].error.message).to.match(requestIdRegex('Method non_existent_method not found'));
      // verify
      expect(response.data[2].id).to.be.equal('4');
      expect(response.data[2].error).to.be.an('Object');
      expect(response.data[2].error.code).to.be.equal(-32602);
      expect(
        response.data[2].error.message.endsWith('Invalid parameter 0: The value passed is not valid: null.'),
        'Invalid parameter 0: The value passed is not valid: null.',
      ).to.be.equal(true);
    });

    it('should reject malformed EIP-1898 block objects per entry in batch request, like single requests', async function () {
      const address = '0x0000000000000000000000000000000000000001';
      const blockHash = '0x' + 'a'.repeat(64);
      const malformed = [
        { method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BALANCE, params: [address, {}] },
        { method: RelayCalls.ETH_ENDPOINTS.ETH_GET_CODE, params: [address, { blockHash, blockNumber: '0x1' }] },
        {
          method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_COUNT,
          params: [address, { blockNumber: '0x1', requireCanonical: true }],
        },
        { method: RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT, params: [address, '0x0', { blockNumber: null }] },
        {
          method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
          params: [{ to: address }, { blockHash, requireCanonical: 'yes' }],
        },
      ];

      const response = await testClient.post('/', [
        getEthChainIdRequest(2),
        ...malformed.map((request, i) => ({ id: `${i + 3}`, jsonrpc: '2.0', ...request })),
      ]);

      BaseTest.baseDefaultResponseChecks(response);
      expect(response.data[0].result).to.be.equal(ConfigService.get('CHAIN_ID'));

      for (const [i, request] of malformed.entries()) {
        const batchEntry = response.data[i + 1];
        expect(batchEntry.id).to.be.equal(`${i + 3}`);
        expect(batchEntry.error.code).to.be.equal(-32602);
        expect(batchEntry.error.message).to.contain(
          `Invalid parameter ${request.method === RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT ? 2 : 1}: `,
        );

        const single = await testClient
          .post('/', { id: '2', jsonrpc: '2.0', ...request })
          .catch((error) => axiosResponseOf(error));
        expect(single.data.error.code).to.be.equal(batchEntry.error.code);
        expect(single.data.error.message.split('] ').pop()).to.be.equal(batchEntry.error.message.split('] ').pop());
      }
    });

    it('should hit batch request limit', async function () {
      // prepare 101 requests chain id requests
      const requests: BatchRequest[] = [];
      for (let i = 0; i < 101; i++) {
        requests.push(getEthChainIdRequest(i + 1));
      }
      const response = await testClient.post('/', requests);
      BaseTest.batchRequestLimitError(response, requests.length, 100);
    });

    function getEthGetLogsRequest(id: number, addresses: string[]): BatchRequest {
      return {
        id: `${id}`,
        jsonrpc: '2.0',
        method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
        params: [{ address: addresses, fromBlock: 'latest', toBlock: 'latest' }],
      };
    }

    withOverriddenEnvsInMochaTest({ MAX_ADDRESSES_PER_REQUEST: 2 }, async function () {
      it('should reject the whole batch when the address total across entries exceeds the cap', async function () {
        // 2 + 1 = 3 addresses across two eth_getLogs entries, over the cap of 2
        const requests = [getEthGetLogsRequest(1, ['0xa', '0xb']), getEthGetLogsRequest(2, ['0xc'])];
        const response = await testClient.post('/', requests);

        BaseTest.batchRequestAddressLimitError(response, 3, 2);
        // the whole batch is rejected: every position carries the same error
        expect(response.data.length).to.equal(requests.length);
        response.data.forEach((entry: { error: { code: number } }) => expect(entry.error.code).to.eq(-32204));
      });

      it('should not reject a batch with no address-bearing methods under a low cap', async function () {
        const response = await testClient.post('/', [getEthChainIdRequest(1), getEthChainIdRequest(2)]);

        BaseTest.baseDefaultResponseChecks(response);
        response.data.forEach((entry: { error?: { code: number }; result: string }) => {
          expect(entry.error?.code).to.not.eq(-32204);
          expect(entry.result).to.be.equal(ConfigService.get('CHAIN_ID'));
        });
      });
    });

    withOverriddenEnvsInMochaTest({ BATCH_REQUESTS_ENABLED: false }, async function () {
      it('should not execute batch request when disabled', async function () {
        try {
          await testClient.post('/', [getEthChainIdRequest(2), getEthAccountsRequest(3), getEthChainIdRequest(4)]);
          Assertions.expectedError();
        } catch (error) {
          BaseTest.batchDisabledErrorCheck(axiosResponseOf(error));
        }
      });
    });

    withOverriddenEnvsInMochaTest({ BATCH_REQUESTS_ENABLED: undefined }, async function () {
      it('batch request should be enabled by default', async function () {
        const response = await testClient.post('/', [getEthChainIdRequest(2), getEthAccountsRequest(null)]);

        // verify response
        BaseTest.baseDefaultResponseChecks(response);

        // verify response for each result
        expect(response.data[0].id).to.be.equal('2');
        expect(response.data[0].result).to.be.equal(ConfigService.get('CHAIN_ID'));
        // verify eth_accounts result
        expect(response.data[1].id).to.be.equal(null);
        expect(response.data[1].error).to.be.an('Object');
        expect(response.data[1].error.code).to.be.equal(-32600);
        expect(response.data[1].error.message).to.match(requestIdRegex('Invalid Request'));
      });
    });
  });

  describe('Validator', async function () {
    describe('eth_estimateGas', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is TransactionObject', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: ['0x0'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, 'Expected TransactionObject, value: 0x0');
        }
      });

      it('validates Transaction `to` param is address', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ to: '0x1' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'to' for TransactionObject: ${Constants.ADDRESS_ERROR}, value: 0x1`,
          );
        }
      });

      it('validates Transaction `from` param is address', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ from: '0x1' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'from' for TransactionObject: ${Constants.ADDRESS_ERROR}, value: 0x1`,
          );
        }
      });

      it('validates Transaction `gas` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ gas: 123 }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'gas' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `gasPrice` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ gasPrice: 123 }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'gasPrice' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `maxPriorityFeePerGas` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ maxPriorityFeePerGas: 123 }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'maxPriorityFeePerGas' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `maxFeePerGas` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ maxFeePerGas: '123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'maxFeePerGas' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `value` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ value: '123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'value' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `data` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ data: '123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'data' for TransactionObject: ${Constants.EVEN_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Block param is valid block hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ to: '0x0000000000000000000000000000000000000001' }, '123'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_NUMBER_ERROR}, value: 123`,
          );
        }
      });

      it('validates Block param is valid tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_ESTIMATE_GAS,
            params: [{ to: '0x0000000000000000000000000000000000000001' }, 'newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_NUMBER_ERROR}, value: newest`,
          );
        }
      });
    });

    describe('eth_getBalance', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BALANCE,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is of type Address', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BALANCE,
            params: ['0x0'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, Constants.ADDRESS_ERROR + ', value: 0x0');
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BALANCE,
            params: ['0x0000000000000000000000000000000000000001'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 1 is valid block number', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BALANCE,
            params: ['0x0000000000000000000000000000000000000001', '123'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_PARAMS_ERROR}, value: 123`,
          );
        }
      });

      it('validates parameter 1 is valid block tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BALANCE,
            params: ['0x0000000000000000000000000000000000000001', 'newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_PARAMS_ERROR}, value: newest`,
          );
        }
      });
    });

    describe('eth_getCode', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_CODE,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is address', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_CODE,
            params: ['0xb3b20624f8f0f86eb50dd04688409e5cea4bd02d700bf6e79e9384d47d6a5a35'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.ADDRESS_ERROR}, value: 0xb3b20624f8f0f86eb50dd04688409e5cea4bd02d700bf6e79e9384d47d6a5a35`,
          );
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_CODE,
            params: ['0x0000000000000000000000000000000000000001'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 1 is valid block number', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_CODE,
            params: ['0x0000000000000000000000000000000000000001', '123'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_PARAMS_ERROR}, value: 123`,
          );
        }
      });

      it('validates parameter 1 is valid block tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: 'eth_getCode',
            params: ['0x0000000000000000000000000000000000000001', 'newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_PARAMS_ERROR}, value: newest`,
          );
        }
      });
    });

    describe('eth_getBlockByNumber', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_NUMBER,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is valid block number', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_NUMBER,
            params: [1],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_NUMBER_ERROR}, value: 1`,
          );
        }
      });

      it('validates parameter 0 is valid block tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_NUMBER,
            params: ['newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_NUMBER_ERROR}, value: newest`,
          );
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_NUMBER,
            params: ['0x1'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 1 is boolean', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_NUMBER,
            params: ['0x1', 'true'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: Expected boolean type, value: true`,
          );
        }
      });
    });

    describe('eth_getBlockByHash', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_HASH,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is a block hash', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_HASH,
            params: ['0x1'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_HASH_ERROR}, value: 0x1`,
          );
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_HASH,
            params: ['0x88e96d4537bea4d9c05d12549907b32561d3bf31f45aae734cdc119f13406cb6'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 1 is boolean', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_HASH,
            params: ['0x88e96d4537bea4d9c05d12549907b32561d3bf31f45aae734cdc119f13406cb6', 'true'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: Expected boolean type, value: true`,
          );
        }
      });
    });

    describe('eth_getTransactionCount', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_COUNT,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is an address', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_COUNT,
            params: ['0x0001'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.ADDRESS_ERROR}, value: 0x0001`,
          );
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_COUNT,
            params: ['0x0000000000000000000000000000000000000001'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 1 is a valid block number', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_COUNT,
            params: ['0x0000000000000000000000000000000000000001', 123],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_PARAMS_ERROR}, value: 123`,
          );
        }
      });

      it('validates parameter 1 is a valid block tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_COUNT,
            params: ['0x0000000000000000000000000000000000000001', 'newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_PARAMS_ERROR}, value: newest`,
          );
        }
      });
    });

    describe('eth_call', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is TransactionObject', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: ['0x0'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, 'Expected TransactionObject, value: 0x0');
        }
      });

      it('validates Transaction `to` param is address', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ to: '0x1' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'to' for TransactionObject: ${Constants.ADDRESS_ERROR}, value: 0x1`,
          );
        }
      });

      it('validates Transaction `from` param is address', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ from: '0x1' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'from' for TransactionObject: ${Constants.ADDRESS_ERROR}, value: 0x1`,
          );
        }
      });

      it('validates Transaction `gas` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ gas: 123 }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'gas' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `gasPrice` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ gasPrice: 123 }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'gasPrice' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `maxPriorityFeePerGas` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ maxPriorityFeePerGas: 123 }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'maxPriorityFeePerGas' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `maxFeePerGas` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ maxFeePerGas: '123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'maxFeePerGas' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `value` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ value: '123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'value' for TransactionObject: ${Constants.DEFAULT_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Transaction `data` param is hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ data: '123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'data' for TransactionObject: ${Constants.EVEN_HEX_ERROR}, value: 123`,
          );
        }
      });

      it('validates Block param is non valid block hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ to: '0x0000000000000000000000000000000000000001' }, '123'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_PARAMS_ERROR}, value: 123`,
          );
        }
      });

      it('validates Block param is non valid tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ to: '0x0000000000000000000000000000000000000001' }, 'newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.BLOCK_PARAMS_ERROR}, value: newest`,
          );
        }
      });

      it('validates Block param is non valid block hash', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ to: '0x0000000000000000000000000000000000000001' }, { blockHash: '0x123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: 'blockHash' in EIP-1898 block object: ${Constants.BLOCK_HASH_ERROR}, value: {"blockHash":"0x123"}`,
          );
        }
      });

      it('validates Block param is non valid block number', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_CALL,
            params: [{ to: '0x0000000000000000000000000000000000000001' }, { blockNumber: '123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: 'blockNumber' in EIP-1898 block object: ${Constants.BLOCK_NUMBER_ERROR}, value: {"blockNumber":"123"}`,
          );
        }
      });
    });

    describe('eth_sendRawTransaction', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_SEND_RAW_TRANSACTION,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is valid hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_SEND_RAW_TRANSACTION,
            params: ['f868'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.DEFAULT_HEX_ERROR}, value: f868`,
          );
        }
      });
    });

    describe('eth_getTransactionByHash', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_HASH,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is block hash', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_HASH,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });
    });

    describe('eth_feeHistory', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_FEE_HISTORY,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_FEE_HISTORY,
            params: ['0x5'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 2 is array', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_FEE_HISTORY,
            params: ['0x5', 'latest', {}],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 2: ${REWARD_PERCENTILES_ERROR}, value: {}`,
          );
        }
      });

      it('validates parameter 2 reward percentiles are within 0 and 100', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_FEE_HISTORY,
            params: ['0x5', 'latest', [25, 150]],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 2: ${REWARD_PERCENTILES_ERROR}, value: [25,150]`,
          );
        }
      });
    });

    describe('eth_getBlockTransactionCountByHash', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_TRANSACTION_COUNT_BY_HASH,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is block hash', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_TRANSACTION_COUNT_BY_HASH,
            params: ['0x1234'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_HASH_ERROR}, value: 0x1234`,
          );
        }
      });
    });

    describe('eth_getBlockTransactionCountByNumber', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_TRANSACTION_COUNT_BY_NUMBER,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is block number', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_TRANSACTION_COUNT_BY_NUMBER,
            params: ['1234'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_NUMBER_ERROR}, value: 1234`,
          );
        }
      });

      it('validates parameter 0 is valid block tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_BLOCK_TRANSACTION_COUNT_BY_NUMBER,
            params: ['newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_NUMBER_ERROR}, value: newest`,
          );
        }
      });
    });

    describe('eth_getStorageAt', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is valid address', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT,
            params: ['0000000000000000000000000000000000000001'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.ADDRESS_ERROR}, value: 0000000000000000000000000000000000000001`,
          );
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT,
            params: ['0x0000000000000000000000000000000000000001'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 1 is valid hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT,
            params: ['0x0000000000000000000000000000000000000001', 1234],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.HASH_ERROR}, value: 1234`,
          );
        }
      });

      it('validates parameter 2 is valid block number', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT,
            params: ['0x0000000000000000000000000000000000000001', '0x1', 123],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 2: ${Constants.BLOCK_PARAMS_ERROR}, value: 123`,
          );
        }
      });

      it('validates parameter 2 is valid block tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT,
            params: ['0x0000000000000000000000000000000000000001', '0x1', 'newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 2: ${Constants.BLOCK_PARAMS_ERROR}, value: newest`,
          );
        }
      });

      it('validates parameter 2 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_STORAGE_AT,
            params: ['0x0000000000000000000000000000000000000001', '0x1'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 2');
        }
      });
    });

    describe('eth_getTransactionByBlockHashAndIndex', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_BLOCK_HASH_AND_INDEX,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is valid block hash', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_BLOCK_HASH_AND_INDEX,
            params: ['0x1a2b3c'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_HASH_ERROR}, value: 0x1a2b3c`,
          );
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_BLOCK_HASH_AND_INDEX,
            params: ['0xb3b20624f8f0f86eb50dd04688409e5cea4bd02d700bf6e79e9384d47d6a5a35'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 1 is valid hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: 'eth_getTransactionByBlockHashAndIndex',
            params: ['0xb3b20624f8f0f86eb50dd04688409e5cea4bd02d700bf6e79e9384d47d6a5a35', '08'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.DEFAULT_HEX_ERROR}, value: 08`,
          );
        }
      });
    });

    describe('eth_getTransactionByBlockNumberAndIndex', async function () {
      it('validates parameter 0 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_BLOCK_NUMBER_AND_INDEX,
            params: [],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('validates parameter 0 is valid block number', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_BLOCK_NUMBER_AND_INDEX,
            params: [123],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_NUMBER_ERROR}, value: 123`,
          );
        }
      });

      it('validates parameter 0 is valid block tag', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_BLOCK_NUMBER_AND_INDEX,
            params: ['newest'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.BLOCK_NUMBER_ERROR}, value: newest`,
          );
        }
      });

      it('validates parameter 1 exists', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_BLOCK_NUMBER_AND_INDEX,
            params: ['0x5BAD55'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 1');
        }
      });

      it('validates parameter 1 is valid hex', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_TRANSACTION_BY_BLOCK_NUMBER_AND_INDEX,
            params: ['0x5BAD55', '08'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: ${Constants.DEFAULT_HEX_ERROR}, value: 08`,
          );
        }
      });
    });

    describe('eth_getLogs', async () => {
      it('validates parameter 0 is Filter Object', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: ['0x1'],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${TYPES['filter'].error}, value: 0x1`,
          );
        }
      });

      it('validates parameter Filter Object does not contain both block hash and fromBlock/toBlock', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: [{ blockHash: '0x123', toBlock: 'latest' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: Can't use both blockHash and toBlock/fromBlock`,
          );
        }
      });

      it('validates blockHash filter', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: [{ blockHash: '0x123' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'blockHash' for FilterObject: ${Constants.BLOCK_HASH_ERROR}, value: 0x123`,
          );
        }
      });

      it('validates toBlock filter', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: [{ toBlock: 123 }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'toBlock' for FilterObject: ${Constants.BLOCK_NUMBER_ERROR}, value: 123`,
          );
        }
      });

      it('validates toBlock filter', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: [{ fromBlock: 123 }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'fromBlock' for FilterObject: ${Constants.BLOCK_NUMBER_ERROR}, value: 123`,
          );
        }
      });

      it('validates address filter', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: [{ address: '0x012345' }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'address' for FilterObject: ${TYPES.addressFilter.error}, value: 0x012345`,
          );
        }
      });

      it('validates topics filter is array', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: [{ topics: {} }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'topics' for FilterObject: ${TYPES['topics'].error}, value: {}`,
          );
        }
      });

      it('validates topics filter is array of topic hashes', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: [{ topics: [123] }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'topics' for FilterObject: ${TYPES['topics'].error}, value: [123]`,
          );
        }
      });

      it('validates topics filter is array of array of topic hashes', async function () {
        try {
          await testClient.post('/', {
            id: '2',
            jsonrpc: '2.0',
            method: RelayCalls.ETH_ENDPOINTS.ETH_GET_LOGS,
            params: [{ topics: [[123]] }],
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'topics' for FilterObject: ${TYPES['topics'].error}, value: [[123]]`,
          );
        }
      });
    });

    describe('debug_traceTransaction', async function () {
      const contractResult = {
        address: contractAddress1,
        amount: 0,
        call_result: '0x2',
        error_message: null,
        from: contractAddress2,
        function_parameters: '0x1',
        gas_limit: 300000,
        gas_used: 240000,
        result: 'SUCCESS',
      };

      const contractActions = [
        {
          call_depth: 0,
          call_operation_type: 'CREATE',
          call_type: 'CREATE',
          caller: '0.0.1016',
          caller_type: 'ACCOUNT',
          from: '0x00000000000000000000000000000000000003f8',
          gas: 247000,
          gas_used: 77324,
          index: 0,
          input: '0x',
          recipient: '0.0.1033',
          recipient_type: 'CONTRACT',
          result_data: '0x',
          result_data_type: 'OUTPUT',
          timestamp: '1696438011.462526383',
          to: '0x0000000000000000000000000000000000000409',
          value: 0,
        },
      ];

      const contractOpcodes = {
        address: contractAddress1,
        contract_id: contractId1,
        gas: 247000,
        failed: false,
        return_value: '0x2',
        opcodes: [
          {
            pc: 0,
            op: 'PUSH1',
            gas: 247000,
            gas_cost: 3,
            depth: 0,
            stack: [],
            storage: {},
            memory: [],
          },
        ],
      };

      let getAccount: sinon.SinonStub;
      let getContract: sinon.SinonStub;
      let getContractResults: sinon.SinonStub;
      let getContractActions: sinon.SinonStub;
      let getContractOpcodes: sinon.SinonStub;

      beforeEach(() => {
        getAccount = sinon
          .stub(MirrorNodeClient.prototype, 'getAccount')
          .resolves({ balance: 1000 } as unknown as IAccountInfo);
        getContract = sinon
          .stub(MirrorNodeClient.prototype, 'getContract')
          .resolves({ address: contractAddress1 } as unknown as IMirrorNodeContract);
        getContractResults = sinon
          .stub(MirrorNodeClient.prototype, 'getContractResultWithRetry')
          .resolves(contractResult);
        getContractActions = sinon
          .stub(MirrorNodeClient.prototype, 'getContractsResultsActions')
          .resolves(contractActions);
        getContractOpcodes = sinon
          .stub(MirrorNodeClient.prototype, 'getContractsResultsOpcodes')
          .resolves(contractOpcodes);
      });

      afterEach(() => {
        getAccount.restore();
        getContract.restore();
        getContractResults.restore();
        getContractActions.restore();
        getContractOpcodes.restore();
      });

      it('should execute with CallTracer type and valid CallTracerConfig', async () => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: true } }],
            id: 1,
          }),
        ).to.be.fulfilled.and.eventually.have.property('status', 200);
      });

      it('should execute with OpcodeLogger type and valid OpcodeLoggerConfig', async () => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [
              contractHash1,
              {
                tracer: TracerType.OpcodeLogger,
                tracerConfig: { disableStack: false, disableStorage: false, enableMemory: true },
              },
            ],
            id: 1,
          }),
        ).to.be.fulfilled.and.eventually.have.property('status', 200);
      });

      it('should execute with PrestateTracer type and valid PrestateTracerConfig', async () => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: TracerType.PrestateTracer }],
            id: 1,
          }),
        ).to.be.fulfilled.and.eventually.have.property('status', 200);
      });

      it('should execute with PrestateTracer type and onlyTopCall option', async () => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: TracerType.PrestateTracer, tracerConfig: { onlyTopCall: true } }],
            id: 1,
          }),
        ).to.be.fulfilled.and.eventually.have.property('status', 200);
      });

      it('should execute with valid hash', async () => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1],
            id: '2',
          }),
        ).to.be.fulfilled.and.eventually.have.property('status', 200);
      });

      it('should execute with valid hash and valid TracerType string', async () => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: TracerType.CallTracer }],
            id: '2',
          }),
        ).to.be.fulfilled.and.eventually.have.property('status', 200);
      });

      it('should execute with valid hash, valid TracerType and empty TracerConfig', async () => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: TracerType.CallTracer, tracerConfig: {} }],
            id: '2',
          }),
        ).to.be.fulfilled.and.eventually.have.property('status', 200);
      });

      it('should execute with valid hash, no TracerType and no TracerConfig', async () => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1],
            id: '2',
          }),
        ).to.be.fulfilled.and.eventually.have.property('status', 200);
      });

      it('should fail with missing transaction hash', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), ERROR_CODE, MISSING_PARAM_ERROR + ' 0');
        }
      });

      it('should fail with invalid hash', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: ['invalidHash', { tracer: TracerType.OpcodeLogger }],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 0: ${Constants.TRANSACTION_HASH_ERROR}, value: invalidHash`,
          );
        }
      });

      it('should fail with valid hash and invalid TracerType string', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, 'invalidTracerType'],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 1: Expected TracerConfigWrapper which contains a valid TracerType and/or TracerConfig, value: invalidTracerType`,
          );
        }
      });

      it('should fail with valid hash, valid tracer type and invalid tracer configuration', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: TracerType.CallTracer, tracerConfig: { invalidConfig: true } }],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'tracerConfig' for TracerConfigWrapper: Expected TracerConfig, value: ${JSON.stringify({
              invalidConfig: true,
            })}`,
          );
        }
      });

      it('should fail with valid hash and invalid type for TracerConfig.enableMemory', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [
              contractHash1,
              { tracer: TracerType.OpcodeLogger, tracerConfig: { enableMemory: 'must be a boolean' } },
            ],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'tracerConfig' for TracerConfigWrapper: Expected TracerConfig, value: ${JSON.stringify({
              enableMemory: 'must be a boolean',
            })}`,
          );
        }
      });

      it('should fail with valid hash and invalid type for TracerConfig.disableStack', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [
              contractHash1,
              { tracer: TracerType.OpcodeLogger, tracerConfig: { disableStack: 'must be a boolean' } },
            ],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'tracerConfig' for TracerConfigWrapper: Expected TracerConfig, value: ${JSON.stringify({
              disableStack: 'must be a boolean',
            })}`,
          );
        }
      });

      it('should fail with valid hash and invalid type for TracerConfig.disableStorage', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [
              contractHash1,
              { tracer: TracerType.OpcodeLogger, tracerConfig: { disableStorage: 'must be a boolean' } },
            ],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'tracerConfig' for TracerConfigWrapper: Expected TracerConfig, value: ${JSON.stringify({
              disableStorage: 'must be a boolean',
            })}`,
          );
        }
      });

      it('should fail with valid hash and invalid type for TracerConfigWrapper.tracer', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: 'invalidTracerType' }],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'tracer' for TracerConfigWrapper: ${TYPES.tracerType.error}, value: invalidTracerType`,
          );
        }
      });

      it('should fail with valid hash and invalid type for TracerConfigWrapper.tracerConfig', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: TracerType.OpcodeLogger, tracerConfig: 'invalidTracerConfig' }],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'tracerConfig' for TracerConfigWrapper: ${TYPES.tracerConfig.error}, value: invalidTracerConfig`,
          );
        }
      });

      it('should fail with empty TracerConfig containing invalid properties', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, { tracer: TracerType.CallTracer, tracerConfig: { invalidProperty: true } }],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            ERROR_CODE,
            `Invalid parameter 'tracerConfig' for TracerConfigWrapper: ${
              TYPES.tracerConfig.error
            }, value: ${JSON.stringify({
              invalidProperty: true,
            })}`,
          );
        }
      });

      it('should fail with invalid JSON-RPC method name', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'invalid_method',
            params: [contractHash1, TracerType.CallTracer, { onlyTopCall: true }],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(
            axiosResponseOf(error),
            predefined.UNSUPPORTED_METHOD.code,
            `Method invalid_method not found`,
          );
        }
      });

      it('should execute with synthetic transaction', async () => {
        const syntheticTxHash = '0xb9a433b014684558d4154c73de3ed360bd5867725239938c2143acb7a76bca82';
        const syntheticLog = {
          address: contractAddress1,
          bloom: '0x1111',
          contract_id: '0.0.1033',
          block_hash:
            '0xa4c97b684587a2f1fc42e14ae743c336b97c58f752790482d12e44919f2ccb062807df5c9c0fa9a373b4d9726707f8b5',
          block_number: 668,
          data: '0x0000000000000000000000000000000000000000000000000000000000000064',
          index: 0,
          timestamp: '1696438011.462526383',
          topics: [
            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
            `0x000000000000000000000000${contractAddress2.slice(2)}`,
            `0x000000000000000000000000${contractAddress1.slice(2)}`,
          ],
          transaction_hash: syntheticTxHash,
          transaction_index: 1,
        };

        // Mock getContractResultWithRetry to return null (no EVM transaction)
        getContractResults.withArgs(sinon.match.any, [syntheticTxHash, sinon.match.any]).resolves(null);
        getContractActions.withArgs(syntheticTxHash, sinon.match.any).resolves([]);
        getContractOpcodes.withArgs(syntheticTxHash, sinon.match.any, sinon.match.any).resolves(null);

        // Mock getContractResultsLogsWithRetry to return synthetic log
        const getLogsStub = sinon
          .stub(MirrorNodeClient.prototype, 'getContractResultsLogsWithRetry')
          .resolves([syntheticLog]);

        try {
          const response = await testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceTransaction',
            params: [syntheticTxHash, { tracer: TracerType.CallTracer }],
            id: 1,
          });

          expect(response.status).to.equal(200);
          expect(response.data.result).to.exist;
          expect(response.data.result.type).to.equal('CALL');
          expect(response.data.result.from).to.equal(contractAddress2);
          expect(response.data.result.to).to.equal(contractAddress1);
        } finally {
          getLogsStub.restore();
        }
      });

      it('should fail with invalid JSON-RPC version', async () => {
        try {
          await testClient.post('/', {
            jsonrpc: '1.0',
            method: 'debug_traceTransaction',
            params: [contractHash1, TracerType.CallTracer, { onlyTopCall: true }],
            id: '2',
          });

          Assertions.expectedError();
        } catch (error) {
          BaseTest.invalidParamError(axiosResponseOf(error), predefined.INVALID_REQUEST.code, `Invalid Request`);
        }
      });
    });

    describe('debug_traceBlockByNumber', async function () {
      const blockNumberHex = '0x1';
      const blockResponse = {
        number: 1,
        timestamp: {
          from: '1696438000.000000000',
          to: '1696438020.000000000',
        },
      };

      const contractResults = [
        {
          hash: '0xabcd1234',
          result: 'SUCCESS',
        },
        {
          hash: '0xefgh5678',
          result: 'SUCCESS',
        },
        {
          hash: '0xijkl9012',
          result: 'WRONG_NONCE',
        },
      ];

      const callTracerResult = {
        type: 'CALL',
        from: '0x00000000000000000000000000000000000003f8',
        to: '0x0000000000000000000000000000000000000409',
        value: '0x0',
        gas: '0x3c588',
        gasUsed: '0x12dc0',
        input: '0x1',
        output: '0x2',
      };

      const prestateTracerResult = {
        '0x00000000000000000000000000000000000003f8': {
          balance: '0x3e8',
          nonce: 1,
          code: '0x',
          storage: {},
        },
        '0x0000000000000000000000000000000000000409': {
          balance: '0x0',
          nonce: 0,
          code: '0x60806040...',
          storage: {
            '0x0000000000000000000000000000000000000000000000000000000000000000':
              '0x0000000000000000000000000000000000000000000000000000000000000001',
          },
        },
      };

      const sharedFailureChecks = async (
        params: unknown[],
        statusCode: number,
        baseTestChecker: (response: AxiosResponse, code: number, message: string) => void,
        checkerCode: number,
        checkerMessage: string,
      ): Promise<void> => {
        await expect(
          testClient.post('/', {
            jsonrpc: '2.0',
            method: 'debug_traceBlockByNumber',
            params,
            id: '2',
          }),
        ).to.be.rejected.then((error: unknown) => {
          expect(axiosResponseOf(error).status).to.equal(statusCode);
          baseTestChecker(axiosResponseOf(error), checkerCode, checkerMessage);
        });
      };

      let getHistoricalBlockResponse: sinon.SinonStub;
      let getContractResultWithRetry: sinon.SinonStub;
      let getContractResultsLogsWithRetry: sinon.SinonStub;
      let getBlocks: sinon.SinonStub;
      let getBlock: sinon.SinonStub;
      let callTracer: sinon.SinonStub;
      let prestateTracer: sinon.SinonStub;
      let cacheGetAsync: sinon.SinonStub;
      let cacheSet: sinon.SinonStub;
      let requireDebugAPIEnabled: sinon.SinonStub;

      beforeEach(() => {
        getHistoricalBlockResponse = sinon
          .stub(CommonService.prototype, 'getHistoricalBlockResponse')
          .resolves(blockResponse as unknown as MirrorNodeBlock);
        getContractResultWithRetry = sinon
          .stub(MirrorNodeClient.prototype, 'getContractResultWithRetry')
          .resolves(contractResults);
        getContractResultsLogsWithRetry = sinon
          .stub(MirrorNodeClient.prototype, 'getContractResultsLogsWithRetry')
          .resolves([]);
        getBlocks = sinon.stub(MirrorNodeClient.prototype, 'getBlocks').resolves({
          blocks: [
            {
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
            },
          ],
        } as unknown as MirrorNodeBlocksPage);
        getBlock = sinon.stub(MirrorNodeClient.prototype, 'getBlock').resolves({
          count: 1,
          hapi_version: '0.44.0',
          hash: '0xf5e3d29fc3ffd39ce50eb879e76257c2ba6e2414d5379a19d7c4fd23543e8f20573904e25caacedc7b40f9abbfe196c6',
          name: '2024-02-01T18_35_40.404621003Z.rcd.gz',
          number: 1,
          previous_hash:
            '0x5699954170cc8177692691d15368cad54f1e7a90c9e16b782f989de1b8d193583ed6ea19eb3290f59b85891eb23e8883',
          size: 489,
          timestamp: {
            from: '1706812540.404621003',
            to: '1706812540.404621003',
          },
          gas_used: 0,
          logs_bloom: '0x',
        });
        callTracer = sinon.stub(DebugImpl.prototype, 'callTracer').resolves(callTracerResult);
        prestateTracer = sinon.stub(DebugImpl.prototype, 'prestateFromContractState').resolves(prestateTracerResult);
        cacheGetAsync = sinon.stub(MeasurableCache.prototype, 'getAsync').resolves(null);
        cacheSet = sinon.stub(MeasurableCache.prototype, 'set').resolves();
        requireDebugAPIEnabled = sinon.stub(DebugImpl, 'requireDebugAPIEnabled').returns();
      });

      afterEach(() => {
        getContractResultsLogsWithRetry.restore();
        getHistoricalBlockResponse.restore();
        getContractResultWithRetry.restore();
        getBlocks.restore();
        getBlock.restore();
        callTracer.restore();
        prestateTracer.restore();
        cacheGetAsync.restore();
        cacheSet.restore();
        requireDebugAPIEnabled.restore();
      });

      it('should execute with valid block number and default tracer', async () => {
        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.have.lengthOf(3);

        // Check structure of the result items
        const [firstTrace] = response.data.result;
        expect(firstTrace).to.have.property('txHash', '0xabcd1234');
        expect(firstTrace).to.have.property('result');
        expect(firstTrace.result).to.deep.equal(callTracerResult);
      });

      it('should execute with valid block number and CallTracer', async () => {
        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex, { tracer: TracerType.CallTracer }],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.have.lengthOf(3);

        // Verify CallTracer specific fields
        const [firstTrace] = response.data.result;
        expect(firstTrace.result).to.have.property('type');
        expect(firstTrace.result).to.have.property('from');
        expect(firstTrace.result).to.have.property('to');
        expect(firstTrace.result).to.have.property('gas');
        expect(firstTrace.result).to.have.property('gasUsed');
        expect(firstTrace.result).to.have.property('input');
        expect(firstTrace.result).to.have.property('output');
      });

      it('should execute with valid block number, CallTracer and onlyTopCall option', async () => {
        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex, { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: true } }],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.have.lengthOf(3);

        // We can't directly test if onlyTopCall worked since it's an internal implementation detail,
        // but we can verify the basic structure is correct
        const [firstTrace] = response.data.result;
        expect(firstTrace.result).to.have.property('type');
        expect(firstTrace.result).to.have.property('from');
        expect(firstTrace.result).to.have.property('to');
      });

      it('should execute with valid block number and PrestateTracer', async () => {
        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex, { tracer: TracerType.PrestateTracer }],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.have.lengthOf(3);

        // Verify PrestateTracer specific response structure
        const [firstTrace] = response.data.result;
        expect(firstTrace.result).to.be.an('object');
        const firstAddress = Object.keys(firstTrace.result)[0];
        expect(firstTrace.result[firstAddress]).to.have.property('balance');
        expect(firstTrace.result[firstAddress]).to.have.property('nonce');
        expect(firstTrace.result[firstAddress]).to.have.property('code');
        expect(firstTrace.result[firstAddress]).to.have.property('storage');
      });

      it('should execute with valid block number, PrestateTracer and onlyTopCall option', async () => {
        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex, { tracer: TracerType.PrestateTracer, tracerConfig: { onlyTopCall: true } }],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.have.lengthOf(3);

        // We're testing the basic structure of the prestate tracer result
        const [firstTrace] = response.data.result;
        expect(firstTrace.txHash).to.equal('0xabcd1234');
        expect(firstTrace.result).to.deep.equal(prestateTracerResult);
      });

      it('should execute with block tag instead of number', async () => {
        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: ['latest'],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.have.lengthOf(3);
      });

      it('should return cached result if available', async () => {
        const cachedResult = [{ txHash: '0xabcd1234', result: callTracerResult }];
        cacheGetAsync.resolves(cachedResult);

        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.deep.equal(cachedResult);
      });

      it('should return empty array when no contract results found', async () => {
        getContractResultWithRetry.resolves(null);

        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.be.empty;
      });

      it('should return empty array when contract results is an empty array', async () => {
        getContractResultWithRetry.resolves([]);

        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.be.empty;
      });

      it('should execute with synthetic transactions in block', async () => {
        const syntheticTxHash = '0xb9a433b014684558d4154c73de3ed360bd5867725239938c2143acb7a76bca82';
        const syntheticContractResult = {
          address: contractAddress1,
          amount: null,
          bloom: '0x',
          call_result: '0x',
          contract_id: '0.0.1033',
          created_contract_ids: [],
          error_message: null,
          from: contractAddress2,
          function_parameters: '0x',
          gas_consumed: null,
          gas_limit: 0,
          gas_used: null,
          timestamp: '1696438011.462526383',
          to: contractAddress1,
          hash: syntheticTxHash,
          block_hash:
            '0xa4c97b684587a2f1fc42e14ae743c336b97c58f752790482d12e44919f2ccb062807df5c9c0fa9a373b4d9726707f8b5',
          block_number: 1,
          result: 'SUCCESS',
          transaction_index: 1,
          status: '0x1',
          failed_initcode: null,
          access_list: null,
          block_gas_used: 0,
          chain_id: '0x12a',
          gas_price: '0x56',
          max_fee_per_gas: null,
          max_priority_fee_per_gas: null,
          r: null,
          s: null,
          type: 0,
          v: null,
          nonce: null,
        };

        const syntheticCallTracerResult = {
          type: 'CALL',
          from: contractAddress2,
          to: contractAddress1,
          value: '0x0',
          gas: '0x0',
          gasUsed: '0x0',
          input: '0x',
          output: '0x',
        };

        getContractResultWithRetry.resolves([syntheticContractResult]);

        // Mock callTracer to return result for synthetic hash
        callTracer.withArgs(syntheticTxHash, sinon.match.any, sinon.match.any).resolves(syntheticCallTracerResult);

        const response = await testClient.post('/', {
          jsonrpc: '2.0',
          method: 'debug_traceBlockByNumber',
          params: [blockNumberHex, { tracer: TracerType.CallTracer }],
          id: '2',
        });

        BaseTest.defaultResponseChecks(response);
        expect(response.data.result).to.be.an('array');
        expect(response.data.result).to.have.lengthOf(1);
        expect(response.data.result[0]).to.deep.equal({
          txHash: syntheticTxHash,
          result: syntheticCallTracerResult,
        });
      });

      it('should fail when block not found', async () => {
        getHistoricalBlockResponse.resolves(null);
        await sharedFailureChecks(
          ['0x999999999999'],
          400,
          BaseTest.errorResponseChecks.bind(BaseTest),
          predefined.RESOURCE_NOT_FOUND().code,
          predefined.RESOURCE_NOT_FOUND().message,
        );
      });

      it('should fail with missing block number parameter', async () => {
        await sharedFailureChecks(
          [],
          400,
          BaseTest.invalidParamError.bind(BaseTest),
          ERROR_CODE,
          MISSING_PARAM_ERROR + ' 0',
        );
      });

      it('should fail with invalid block number parameter', async () => {
        await sharedFailureChecks(
          ['not-a-block-number'],
          400,
          BaseTest.invalidParamError.bind(BaseTest),
          ERROR_CODE,
          `Invalid parameter 0: ${Constants.BLOCK_NUMBER_ERROR}, value: not-a-block-number`,
        );
      });

      it('should fail with invalid tracer type', async () => {
        await sharedFailureChecks(
          [blockNumberHex, { tracer: 'invalidTracerType' }],
          400,
          BaseTest.invalidParamError.bind(BaseTest),
          ERROR_CODE,
          `Invalid parameter 'tracer' for TracerConfigWrapper: ${TYPES.tracerType.error}, value: invalidTracerType`,
        );
      });

      it('should fail with invalid tracer config', async () => {
        await sharedFailureChecks(
          [blockNumberHex, { tracer: TracerType.CallTracer, tracerConfig: 'not-an-object' }],
          400,
          BaseTest.invalidParamError.bind(BaseTest),
          ERROR_CODE,
          `Invalid parameter 'tracerConfig' for TracerConfigWrapper: ${TYPES.tracerConfig.error}, value: not-an-object`,
        );
      });

      it('should fail when debug API is not enabled', async () => {
        requireDebugAPIEnabled.throws(predefined.UNSUPPORTED_METHOD);

        await sharedFailureChecks(
          [blockNumberHex],
          400,
          BaseTest.errorResponseChecks.bind(BaseTest),
          predefined.UNSUPPORTED_METHOD.code,
          predefined.UNSUPPORTED_METHOD.message,
        );
      });

      withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: false }, async function () {
        it('should fail when DEBUG_API_ENABLED is false', async () => {
          requireDebugAPIEnabled.restore(); // Restore the original method so real config is checked

          await sharedFailureChecks(
            [blockNumberHex],
            400,
            BaseTest.errorResponseChecks.bind(BaseTest),
            predefined.UNSUPPORTED_METHOD.code,
            predefined.UNSUPPORTED_METHOD.message,
          );
        });
      });
    });
  });
});

/** Axios attaches the HTTP response to its rejection; these tests assert against that response. */
function axiosResponseOf(error: unknown): AxiosResponse {
  return (error as { response: AxiosResponse }).response;
}

class BaseTest {
  static createTestClient(port = ConfigService.get('E2E_SERVER_PORT')): AxiosInstance {
    return Axios.create({
      baseURL: 'http://localhost:' + port,
      responseType: 'json' as const,
      headers: {
        'Content-Type': 'application/json',
      },
      method: 'POST',
      timeout: 5 * 1000,
    });
  }

  static validRequestIdCheck(response: AxiosResponse): void {
    const requestIdHeaderName = 'X-Request-Id'.toLowerCase();
    expect(
      response.headers,
      `Default response: headers should have '${requestIdHeaderName}' property`,
    ).to.have.property(requestIdHeaderName);
    expect(
      response.headers[requestIdHeaderName],
      `Default response: 'headers[${requestIdHeaderName}]' should not be null`,
    ).not.to.be.null;
    expect(
      response.headers[requestIdHeaderName],
      `Default response: 'headers[${requestIdHeaderName}]' should not be undefined`,
    ).not.to.be.undefined;
  }

  static validResponseCheck(
    response: AxiosResponse,
    options: { status: number; statusText: string } = { status: 200, statusText: 'OK' },
  ): void {
    expect(response.status).to.eq(options.status);
    expect(response.statusText).to.eq(options.statusText);
  }

  static validCorsCheck(response: AxiosResponse): void {
    // ensure cors headers are set
    expect(
      response.headers,
      "Default response: headers should have 'access-control-allow-origin' property",
    ).to.have.property('access-control-allow-origin');
    expect(
      response.headers['access-control-allow-origin'],
      "Default response: 'headers[access-control-allow-origin]' should equal '*'",
    ).to.be.equal('*');
  }

  static defaultResponseChecks(response: AxiosResponse): void {
    BaseTest.baseDefaultResponseChecks(response);

    expect(response.data, "Default response: 'data' should have 'id' property").to.have.property('id');
    expect(response.data, "Default response: 'data' should have 'jsonrpc' property").to.have.property('jsonrpc');
    expect(response.data, "Default response: 'data' should have 'result' property").to.have.property('result');
    expect(response.data.id, "Default response: 'data.id' should equal '2'").to.be.equal('2');
    expect(response.data.jsonrpc, "Default response: 'data.jsonrpc' should equal '2.0'").to.be.equal('2.0');
    expect(response, "Default response should have 'headers' property").to.have.property('headers');
  }

  static baseDefaultResponseChecks(response: AxiosResponse): void {
    BaseTest.validResponseCheck(response);
    BaseTest.validCorsCheck(response);
    BaseTest.validRequestIdCheck(response);
    expect(response, "Default response: Should have 'data' property").to.have.property('data');
  }

  static errorResponseChecks(response: AxiosResponse, code: number, message: string): void {
    BaseTest.validRequestIdCheck(response);
    expect(response, "Error response: should have 'data' property").to.have.property('data');
    expect(response.data, "Error response: 'data' should have 'id' property").to.have.property('id');
    expect(response.data, "Error response: 'data' should have 'jsonrpc' property").to.have.property('jsonrpc');
    expect(response.data.id, "Error response: 'data.id' should equal '2'").to.be.equal('2');
    expect(response.data.jsonrpc, "Error response: 'data.jsonrpc' should equal '2.0'").to.be.equal('2.0');
    expect(response.data, "Error response: 'data' should have 'error' property").to.have.property('error');
    expect(response.data.error, "Error response: 'data.error' should have 'code' property").to.have.property('code');
    expect(response.data.error.code, "Error response: 'data.error.code' should equal passed 'code' value").to.be.equal(
      code,
    );
    expect(response.data.error, "Error response: 'error' should have 'message' property").to.have.property('message');
    expect(response.data.error.message).to.contain(message);
  }

  static unsupportedJsonRpcMethodChecks(response: AxiosResponse): void {
    expect(response.status).to.eq(400);
    expect(response.statusText).to.eq('Bad Request');
    this.errorResponseChecks(response, -32601, 'Unsupported JSON-RPC method');
  }

  static notYetImplementedErrorCheck(response: AxiosResponse): void {
    expect(response.status).to.eq(400);
    expect(response.statusText).to.eq('Bad Request');
    this.errorResponseChecks(response, -32601, 'Not yet implemented');
  }

  static batchDisabledErrorCheck(response: AxiosResponse): void {
    expect(response.status).to.eq(400);
    expect(response.statusText).to.be.equal('Bad Request');

    expect(response.data.error.message).to.match(requestIdRegex('Batch requests are disabled'));
    expect(response.data.error.code).to.eq(-32202);
  }

  static methodNotFoundCheck(response: AxiosResponse, methodName: string): void {
    expect(response.status).to.eq(400);
    expect(response.statusText).to.eq('Bad Request');
    this.errorResponseChecks(response, -32601, `Method ${methodName} not found`);
  }

  static batchRequestLimitError(response: AxiosResponse, amount: number, max: number): void {
    expect(response.status).to.eq(200);
    expect(response.statusText).to.be.equal('OK');
    expect(response.data[0].error.message).to.match(
      requestIdRegex(`Batch request amount ${amount} exceeds max ${max}`),
    );
    expect(response.data[0].error.code).to.eq(-32203);
  }

  static batchRequestAddressLimitError(response: AxiosResponse, total: number, max: number): void {
    expect(response.status).to.eq(200);
    expect(response.statusText).to.be.equal('OK');
    expect(response.data[0].error.message).to.match(
      requestIdRegex(`Batch request address total ${total} exceeds max ${max}`),
    );
    expect(response.data[0].error.code).to.eq(-32204);
  }

  static invalidParamError(response: AxiosResponse, code: number, message: string): void {
    expect(response.status).to.eq(400);
    expect(response.statusText).to.eq('Bad Request');
    this.errorResponseChecks(response, code, message);
  }

  static invalidRequestSpecError(response: AxiosResponse, code: number, message: string): void {
    BaseTest.validRequestIdCheck(response);
    expect(response.status).to.eq(400);
    expect(response.statusText).to.eq('Bad Request');
    expect(response, "Default response: Should have 'data' property").to.have.property('data');
    expect(response.data, "Default response: 'data' should have 'id' property").to.have.property('id');
    expect(response.data, "Default response: 'data' should have 'jsonrpc' property").to.have.property('jsonrpc');
    expect(response.data.jsonrpc, "Default response: 'data.jsonrpc' should equal '2.0'").to.be.equal('2.0');
    expect(response.data.error, "Error response: 'data.error' should have 'code' property").to.have.property('code');
    expect(response.data.error.code, "Error response: 'data.error.code' should equal passed 'code' value").to.be.equal(
      code,
    );
    expect(response.data.error, "Error response: 'error' should have 'message' property").to.have.property('message');
    expect(
      response.data.error.message.endsWith(message),
      "Error response: 'data.error.message' should end with passed 'message' value",
    ).to.be.true;
  }
}
