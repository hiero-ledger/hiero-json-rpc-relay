// SPDX-License-Identifier: Apache-2.0

import chai, { expect } from 'chai';
import pino from 'pino';
import sinon from 'sinon';

import type { Relay } from '../../../src/relay';
import { MirrorNodeClient } from '../../../src/relay/lib/clients';
import constants from '../../../src/relay/lib/constants';
import { RequestDetails } from '../../../src/relay/lib/types';
import { type IJsonRpcRequest } from '../../../src/server/koaJsonRpc/lib/IJsonRpcRequest';
import { WS_CONSTANTS } from '../../../src/ws-server/utils/constants';
import { validateJsonRpcRequest, verifySupportedMethod } from '../../../src/ws-server/utils/utils';
import { validateSubscribeEthLogsParams } from '../../../src/ws-server/utils/validators';
import { contractAddress1, contractAddress2 } from '../../relay/helpers';
import { RPC_METHODS, WsTestHelper } from '../helper';

const logger = pino({ level: 'silent' });

import chaiAsPromised from 'chai-as-promised';
chai.use(chaiAsPromised);

describe('validations unit test', async function () {
  const FAKE_REQUEST_ID = '3';
  const FAKE_CONNECTION_ID = '9';
  const requestDetails = new RequestDetails({
    requestId: FAKE_REQUEST_ID,
    ipAddress: '0.0.0.0',
    connectionId: FAKE_CONNECTION_ID,
  });

  it('Should execute validateJsonRpcRequest() to validate valid JSON RPC request and return true', () => {
    const VALID_REQEST: IJsonRpcRequest = {
      id: 1,
      jsonrpc: '2.0',
      method: 'eth_chainId',
      params: [],
    };

    expect(validateJsonRpcRequest(VALID_REQEST, logger)).to.be.true;
  });

  it('Should execute validateJsonRpcRequest() to validate invalid JSON RPC requests and return false', () => {
    const INVALID_REQUESTS = [
      {
        jsonrpc: '2.0',
        method: 'eth_chainId',
        params: [],
      },
      {
        id: 1,
        method: 'eth_chainId',
        params: [],
      },
      {
        id: 1,
        jsonrpc: '2.0',
        params: [],
      },
    ];

    INVALID_REQUESTS.forEach((request) => {
      // @ts-ignore
      expect(validateJsonRpcRequest(request, logger, requestDetails)).to.be.false;
    });
  });

  it('Should execute validateJsonRpcRequest() to reject a request id that is not a string, number or null', () => {
    [true, false, [1, 2, 3], { a: 1 }].forEach((id) => {
      const request = { id, jsonrpc: '2.0', method: 'eth_chainId', params: [] };

      expect(validateJsonRpcRequest(request as unknown as IJsonRpcRequest, logger), JSON.stringify(id)).to.be.false;
    });
  });

  it('Should execute validateJsonRpcRequest() to accept a request id that is a string, number or null', () => {
    [null, 0, -1, 'test'].forEach((id) => {
      const request = { id, jsonrpc: '2.0', method: 'eth_chainId', params: [] };

      expect(validateJsonRpcRequest(request as unknown as IJsonRpcRequest, logger), JSON.stringify(id)).to.be.true;
    });
  });

  WsTestHelper.withOverriddenEnvsInMochaTest({ REQUEST_ID_IS_OPTIONAL: 'true' }, () => {
    it('Should execute validateJsonRpcRequest() to validate JSON RPC request that has no id field but return true because REQUEST_ID_IS_OPTIONAL=true', () => {
      const REQUEST = {
        jsonrpc: '2.0',
        method: 'eth_chainId',
        params: [],
      };
      // @ts-ignore
      expect(validateJsonRpcRequest(REQUEST, logger, requestDetails)).to.be.true;
    });

    it('Should execute validateJsonRpcRequest() to still reject a non-primitive id when REQUEST_ID_IS_OPTIONAL=true', () => {
      const request = { id: { a: 1 }, jsonrpc: '2.0', method: 'eth_chainId', params: [] };

      expect(validateJsonRpcRequest(request as unknown as IJsonRpcRequest, logger)).to.be.false;
    });
  });

  describe('verifySupportedMethod()', () => {
    it('should return true for methods present in the relay registry', () => {
      const mockRelay = {
        rpcMethodRegistry: new Map(RPC_METHODS.REGISTRY_METHODS.map((m) => [m, sinon.stub()])),
      } as unknown as Relay;

      RPC_METHODS.REGISTRY_METHODS.forEach((method) => {
        expect(verifySupportedMethod(mockRelay, method), method).to.be.true;
      });
    });

    it('should return true for WS-only methods eth_subscribe and eth_unsubscribe even when not in registry', () => {
      const mockRelay = { rpcMethodRegistry: new Map() } as unknown as Relay;

      expect(verifySupportedMethod(mockRelay, WS_CONSTANTS.METHODS.ETH_SUBSCRIBE)).to.be.true;
      expect(verifySupportedMethod(mockRelay, WS_CONSTANTS.METHODS.ETH_UNSUBSCRIBE)).to.be.true;
    });

    it('should return false for unknown method names', () => {
      const mockRelay = { rpcMethodRegistry: new Map() } as unknown as Relay;
      const GARBAGE_METHODS = [
        ...RPC_METHODS.UNSUPPORTED_METHODS,
        'eth_contractIdd',
        'eth_getCall',
        'getLogs',
        'blockNum',
        'eth_feehistory',
        'debug_unknownOp',
        'net_unknownMethod',
        'web3_unknownMethod',
      ];

      GARBAGE_METHODS.forEach((method) => {
        expect(verifySupportedMethod(mockRelay, method), method).to.be.false;
      });
    });
  });

  describe('validateSubscribeEthLogsParams', async function () {
    let stubMirrorNodeClient: sinon.SinonStubbedInstance<MirrorNodeClient>;
    const requestDetails = new RequestDetails({
      requestId: '3',
      ipAddress: '0.0.0.0',
      connectionId: '9',
    });

    beforeEach(() => {
      stubMirrorNodeClient = sinon.createStubInstance(MirrorNodeClient);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if passed address as string is non-existing', async function () {
      stubMirrorNodeClient.resolveEntityType.resolves(null);

      await expect(
        validateSubscribeEthLogsParams(
          {
            address: contractAddress1,
          },
          stubMirrorNodeClient,
          requestDetails,
        ),
      ).to.be.eventually.rejected.and.have.property('code', -32602);
    });

    it('should throw error if passed address as array is non-existing', async function () {
      stubMirrorNodeClient.resolveEntityType.resolves(null);

      await expect(
        validateSubscribeEthLogsParams(
          {
            address: [contractAddress1, contractAddress2],
          },
          stubMirrorNodeClient,
          requestDetails,
        ),
      ).to.be.eventually.rejected.and.have.property('code', -32602);
    });

    it('should reject topics nested deeper than a list of topics before any Mirror Node lookup', async function () {
      const topic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

      await expect(
        validateSubscribeEthLogsParams({ topics: [[[topic]]] }, stubMirrorNodeClient, requestDetails),
      ).to.be.eventually.rejected.and.have.property('code', -32602);

      expect(stubMirrorNodeClient.resolveEntityType.called).to.be.false;
    });

    it('should be able to pass address as a string', async function () {
      stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

      await validateSubscribeEthLogsParams(
        {
          address: contractAddress1,
        },
        stubMirrorNodeClient,
        requestDetails,
      );
    });

    it('should be able to pass address as an array', async function () {
      stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

      await validateSubscribeEthLogsParams(
        {
          address: [contractAddress1],
        },
        stubMirrorNodeClient,
        requestDetails,
      );
    });

    // Builds `count` distinct, schema-valid (0x + 40 hex) addresses.
    const buildAddresses = (count: number): string[] =>
      Array.from({ length: count }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`);

    it('should reject an oversized address array before any Mirror Node lookup fires', async function () {
      stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

      await expect(
        validateSubscribeEthLogsParams({ address: buildAddresses(5) }, stubMirrorNodeClient, requestDetails),
      ).to.be.eventually.rejected.and.have.property('code', -32602);

      expect(stubMirrorNodeClient.resolveEntityType.called).to.be.false;
    });

    it('should deduplicate repeated addresses so upstream lookups are not multiplied', async function () {
      stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

      await validateSubscribeEthLogsParams(
        { address: [contractAddress1, contractAddress1, contractAddress1] },
        stubMirrorNodeClient,
        requestDetails,
      );

      expect(stubMirrorNodeClient.resolveEntityType.callCount).to.equal(1);
    });

    it('should validate a single-address subscription with exactly one upstream lookup', async function () {
      stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

      await validateSubscribeEthLogsParams({ address: contractAddress1 }, stubMirrorNodeClient, requestDetails);

      expect(stubMirrorNodeClient.resolveEntityType.callCount).to.equal(1);
    });

    WsTestHelper.withOverriddenEnvsInMochaTest({ WS_MULTIPLE_ADDRESSES_ENABLED: true }, () => {
      it('should allow a within-limit address array when multiple addresses are enabled', async function () {
        stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

        await validateSubscribeEthLogsParams(
          { address: [contractAddress1, contractAddress2] },
          stubMirrorNodeClient,
          requestDetails,
        );

        expect(stubMirrorNodeClient.resolveEntityType.callCount).to.equal(2);
      });

      WsTestHelper.withOverriddenEnvsInMochaTest({ MAX_ADDRESSES_PER_REQUEST: 60 }, () => {
        it('should validate every address when the array spans multiple lookup batches', async function () {
          stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

          // 30 addresses exceeds SUBSCRIBE_LOGS_ADDRESS_BATCH_SIZE (25), forcing more than one batch.
          await validateSubscribeEthLogsParams({ address: buildAddresses(30) }, stubMirrorNodeClient, requestDetails);

          expect(stubMirrorNodeClient.resolveEntityType.callCount).to.equal(30);
        });
      });

      WsTestHelper.withOverriddenEnvsInMochaTest({ MAX_ADDRESSES_PER_REQUEST: 3 }, () => {
        it('should validate an address array exactly at MAX_ADDRESSES_PER_REQUEST', async function () {
          stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

          await validateSubscribeEthLogsParams({ address: buildAddresses(3) }, stubMirrorNodeClient, requestDetails);

          expect(stubMirrorNodeClient.resolveEntityType.callCount).to.equal(3);
        });

        it('should reject an array exceeding MAX_ADDRESSES_PER_REQUEST before any Mirror Node lookup fires', async function () {
          stubMirrorNodeClient.resolveEntityType.resolves({ type: constants.TYPE_CONTRACT, entity: {} });

          await expect(
            validateSubscribeEthLogsParams({ address: buildAddresses(4) }, stubMirrorNodeClient, requestDetails),
          ).to.be.eventually.rejected.and.have.property('code', -32602);

          expect(stubMirrorNodeClient.resolveEntityType.called).to.be.false;
        });
      });
    });
  });
});
