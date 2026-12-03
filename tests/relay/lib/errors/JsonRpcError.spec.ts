// SPDX-License-Identifier: Apache-2.0

import { expect } from 'chai';
import { AbiCoder, keccak256 } from 'ethers';

import { JsonRpcError, predefined } from '../../../../src/relay';

describe('Errors', () => {
  describe('JsonRpcError', () => {
    it('Constructs correctly without request ID', () => {
      const err = new JsonRpcError({
        code: -32999,
        message: 'test error: foo',
        data: 'some data',
      });
      expect(err.code).to.eq(-32999);
      expect(err.data).to.eq('some data');

      // Check that request ID is *not* prefixed
      expect(err.message).to.eq('test error: foo');
    });

    describe('predefined.CONTRACT_REVERT', () => {
      const defaultErrorSignature = keccak256(Buffer.from('Error(string)')).slice(0, 10); // 0x08c379a0
      const customErrorSignature = keccak256(Buffer.from('CustomError(string)')).slice(0, 10); // 0x8d6ea8be
      const decodedMessage = 'Some error message';
      const encodedMessage = new AbiCoder().encode(['string'], [decodedMessage]).replace('0x', '');
      const encodedCustomError = customErrorSignature + encodedMessage;
      const encodedDefaultError = defaultErrorSignature + encodedMessage;

      it('Returns decoded message when decoded message is provided as errorMessage and encoded default error is provided as data', () => {
        const error = predefined.CONTRACT_REVERT(decodedMessage, encodedDefaultError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when decoded message is provided as errorMessage and encoded custom error is provided as data', () => {
        const error = predefined.CONTRACT_REVERT(decodedMessage, encodedCustomError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when encoded default error is provided as errorMessage and data', () => {
        const error = predefined.CONTRACT_REVERT(encodedDefaultError, encodedDefaultError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when encoded custom error is provided as errorMessage and data', () => {
        const error = predefined.CONTRACT_REVERT(encodedCustomError, encodedCustomError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when decoded errorMessage is provided', () => {
        const error = predefined.CONTRACT_REVERT(decodedMessage);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when encoded default error is provided as errorMessage', () => {
        const error = predefined.CONTRACT_REVERT(encodedDefaultError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when encoded custom error is provided as errorMessage', () => {
        const error = predefined.CONTRACT_REVERT(encodedCustomError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when encoded default error is provided as data', () => {
        const error = predefined.CONTRACT_REVERT(undefined, encodedDefaultError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when encoded custom error is provided as data', () => {
        const error = predefined.CONTRACT_REVERT(undefined, encodedCustomError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when message is empty and encoded default error is provided as data', () => {
        const error = predefined.CONTRACT_REVERT('', encodedDefaultError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns decoded message when message is empty and encoded custom error is provided as data', () => {
        const error = predefined.CONTRACT_REVERT('', encodedCustomError);
        expect(error.message).to.eq(`execution reverted: ${decodedMessage}`);
      });

      it('Returns default message when errorMessage is empty', () => {
        const error = predefined.CONTRACT_REVERT('');
        expect(error.message).to.eq('execution reverted');
      });

      it('Returns default message when data is empty', () => {
        const error = predefined.CONTRACT_REVERT(undefined, '');
        expect(error.message).to.eq('execution reverted');
      });

      it('Returns default message when neither errorMessage nor data is provided', () => {
        const error = predefined.CONTRACT_REVERT();
        expect(error.message).to.eq('execution reverted');
      });
    });

    describe('predefined.MIRROR_NODE_UPSTREAM_FAIL', () => {
      const testCases = [
        { errCode: 500, errMessage: 'Internal Server Error' },
        { errCode: 404, errMessage: 'Not Found' },
      ];

      testCases.forEach(({ errCode, errMessage }) => {
        it(`Constructs correctly with error code ${errCode} and message "${errMessage}"`, () => {
          const error = predefined.MIRROR_NODE_UPSTREAM_FAIL(errCode, errMessage);
          expect(error.code).to.eq(-32020);
          expect(error.message).to.eq(`Mirror node upstream failure: statusCode=${errCode}, message=${errMessage}`);
          expect(error.data).to.eq(errCode);
        });
      });
    });

    describe('predefined.IP_RATE_LIMIT_EXCEEDED', () => {
      const testCases = ['eth_getBalance', 'eth_call'];

      testCases.forEach((methodName) => {
        it(`Constructs correctly with method name: ${methodName}`, () => {
          const error = predefined.IP_RATE_LIMIT_EXCEEDED(methodName);
          expect(error.code).to.eq(-32605);
          expect(error.message).to.eq(`IP Rate limit exceeded on ${methodName}`);
        });
      });
    });

    describe('predefined.REQUEST_BEYOND_HEAD_BLOCK', () => {
      const testCases = [
        { requested: 1000, latest: 500 },
        { requested: 2500, latest: 2000 },
      ];

      testCases.forEach(({ requested, latest }) => {
        it(`Constructs correctly with requested ${requested} and latest ${latest}`, () => {
          const error = predefined.REQUEST_BEYOND_HEAD_BLOCK(requested, latest);
          expect(error.code).to.eq(-32000);
          expect(error.message).to.eq(`Request beyond head block: requested ${requested}, head ${latest}`);
        });
      });
    });

    describe('predefined.NON_EXISTING_CONTRACT', () => {
      it('Constructs correctly with valid address', () => {
        const address = '0x1234567890abcdef1234567890abcdef12345678';
        const error = predefined.NON_EXISTING_CONTRACT(address);
        expect(error.code).to.eq(-32013);
        expect(error.message).to.eq(`Non Existing Contract Address: ${address}. Expected a Contract or Token Address.`);
      });

      const invalidAddresses: Array<{ address: string | null | undefined; description: string }> = [
        { address: '', description: 'empty string' },
        { address: null, description: 'null' },
        { address: undefined, description: 'undefined' },
      ];

      invalidAddresses.forEach(({ address, description }) => {
        it(`Constructs correctly with ${description} address`, () => {
          const error = predefined.NON_EXISTING_CONTRACT(address);
          expect(error.code).to.eq(-32013);
          expect(error.message).to.eq(`Non Existing Contract Address: ${address}.`);
        });
      });
    });

    describe('predefined.UNSUPPORTED_HISTORICAL_EXECUTION', () => {
      const testCases = ['earliest', '0x123abc'];

      testCases.forEach((blockId) => {
        it(`Constructs correctly with block identifier: ${blockId}`, () => {
          const error = predefined.UNSUPPORTED_HISTORICAL_EXECUTION(blockId);
          expect(error.code).to.eq(-32609);
          expect(error.message).to.eq(`Unsupported historical block identifier encountered: ${blockId}`);
        });
      });
    });

    describe('predefined.UNSUPPORTED_OPERATION', () => {
      const testCases = [
        'This operation is not supported in this version',
        'Feature disabled in current configuration',
      ];

      testCases.forEach((message) => {
        it(`Constructs correctly with operation message: "${message}"`, () => {
          const error = predefined.UNSUPPORTED_OPERATION(message);
          expect(error.code).to.eq(-32610);
          expect(error.message).to.eq(`Unsupported operation. ${message}`);
        });
      });
    });

    describe('predefined.BATCH_REQUESTS_AMOUNT_MAX_EXCEEDED', () => {
      const testCases = [
        { amount: 150, max: 100 },
        { amount: 250, max: 200 },
      ];

      testCases.forEach(({ amount, max }) => {
        it(`Constructs correctly with amount ${amount} and max ${max}`, () => {
          const error = predefined.BATCH_REQUESTS_AMOUNT_MAX_EXCEEDED(amount, max);
          expect(error.code).to.eq(-32203);
          expect(error.message).to.eq(`Batch request amount ${amount} exceeds max ${max}`);
        });
      });
    });

    describe('predefined.WS_BATCH_REQUESTS_AMOUNT_MAX_EXCEEDED', () => {
      const testCases = [
        { amount: 25, max: 20 },
        { amount: 50, max: 30 },
      ];

      testCases.forEach(({ amount, max }) => {
        it(`Constructs correctly with amount ${amount} and max ${max}`, () => {
          const error = predefined.WS_BATCH_REQUESTS_AMOUNT_MAX_EXCEEDED(amount, max);
          expect(error.code).to.eq(-32206);
          expect(error.message).to.eq(`Batch request amount ${amount} exceeds max ${max}`);
        });
      });
    });

    describe('client error flag and cause', () => {
      it('is not a client error and has no cause by default', () => {
        const err = new JsonRpcError({ code: -32000, message: 'x' });
        expect(err.isClientError).to.be.false;
        expect(err.cause).to.be.undefined;
        expect(err.toJSON()).to.not.have.property('clientError');
      });

      it('keeps the cause out of the serialized error', () => {
        const cause = new Error('original');
        const err = predefined.INTERNAL_ERROR('wrapped', cause);
        expect(err.cause).to.equal(cause);
        expect(err.message).to.equal('Error invoking RPC: wrapped');
        expect(JSON.stringify(err)).to.not.include('original');
      });

      it('passes the cause to COULD_NOT_SIMULATE_TRANSACTION', () => {
        const cause = new Error('original');
        expect(predefined.COULD_NOT_SIMULATE_TRANSACTION('x', cause).cause).to.equal(cause);
      });

      it('flags errors that are always caused by the client', () => {
        expect(predefined.INVALID_PARAMETERS.isClientError).to.be.true;
        expect(predefined.METHOD_NOT_FOUND('foo_bar').isClientError).to.be.true;
        expect(predefined.CONTRACT_REVERT('boom').isClientError).to.be.true;
        expect(predefined.RANGE_TOO_LARGE(1000).isClientError).to.be.true;
        expect(predefined.NONCE_TOO_LOW(1, 2).isClientError).to.be.true;
      });

      it('leaves errors that can have either cause unflagged', () => {
        expect(predefined.INTERNAL_ERROR().isClientError).to.be.false;
        expect(predefined.REQUEST_TIMEOUT.isClientError).to.be.false;
        expect(predefined.RESOURCE_NOT_FOUND('x').isClientError).to.be.false;
        expect(predefined.FILTER_NOT_FOUND.isClientError).to.be.false;
        expect(predefined.COULD_NOT_SIMULATE_TRANSACTION('x').isClientError).to.be.false;
        expect(predefined.HBAR_RATE_LIMIT_EXCEEDED.isClientError).to.be.false;
      });

      it('asClientError returns a flagged copy and leaves the shared predefined error unchanged', () => {
        const flagged = predefined.FILTER_NOT_FOUND.asClientError();
        expect(flagged).to.not.equal(predefined.FILTER_NOT_FOUND);
        expect(flagged.isClientError).to.be.true;
        expect(flagged).to.include({ code: predefined.FILTER_NOT_FOUND.code, message: 'Filter not found' });
        expect(predefined.FILTER_NOT_FOUND.isClientError).to.be.false;
        expect(flagged.toJSON()).to.include({ clientError: true });
      });

      it('asClientError keeps the cause and returns a client error as is', () => {
        const cause = new Error('original');
        expect(predefined.COULD_NOT_SIMULATE_TRANSACTION('x', cause).asClientError().cause).to.equal(cause);
        expect(predefined.INVALID_PARAMETERS.asClientError()).to.equal(predefined.INVALID_PARAMETERS);
      });

      [
        { status: 400, client: true },
        { status: 404, client: true },
        { status: 429, client: false },
        { status: 500, client: false },
        { status: 503, client: false },
        { status: 504, client: false },
        { status: 567, client: false },
      ].forEach(({ status, client }) => {
        it(`classifies MIRROR_NODE_UPSTREAM_FAIL with status ${status} as ${client ? 'client' : 'server'}`, () => {
          expect(predefined.MIRROR_NODE_UPSTREAM_FAIL(status, 'x').isClientError).to.equal(client);
        });
      });

      [
        { status: 'INVALID_SIGNATURE', client: true, receiptClient: true },
        { status: 'INSUFFICIENT_PAYER_BALANCE', client: false, receiptClient: false },
        { status: 'INSUFFICIENT_TX_FEE', client: false, receiptClient: true },
        { status: 'WRONG_NONCE', client: true, receiptClient: true },
        { status: 'BUSY', client: false, receiptClient: false },
        { status: 'PLATFORM_NOT_ACTIVE', client: false, receiptClient: false },
      ].forEach(({ status, client, receiptClient }) => {
        it(`classifies Hedera status ${status} as ${client ? 'client' : 'server'}`, () => {
          expect(predefined.CONSENSUS_NODE_ERROR(status, 1, 'x').isClientError).to.equal(client);
          expect(predefined.TRANSACTION_REJECTED(status).isClientError).to.equal(client);
        });

        it(`classifies Hedera status ${status} from a receipt as ${receiptClient ? 'client' : 'server'}`, () => {
          expect(
            predefined.TRANSACTION_REJECTED_DETAILED({ txHash: '0x1', hederaStatus: status }).isClientError,
          ).to.equal(receiptClient);
        });
      });

      it('classifies a rejected transaction without a Hedera status as server', () => {
        expect(predefined.TRANSACTION_REJECTED_DETAILED({ txHash: '0x1', detail: 'timed out' }).isClientError).to.be
          .false;
      });
    });

    it('every predefined error uses a negative code', () => {
      const positiveCodeExceptions = ['CONTRACT_REVERT'];
      const dummyArgs: unknown[] = ['1', 1, '1', 1];

      const positiveCodes = Object.entries(predefined)
        .filter(([name]) => !positiveCodeExceptions.includes(name))
        .map(([name, entry]) => {
          const error =
            typeof entry === 'function' ? (entry as (...args: unknown[]) => JsonRpcError)(...dummyArgs) : entry;
          return { name, code: error.code };
        })
        .filter(({ code }) => code >= 0);

      expect(positiveCodes).to.deep.eq([], `these predefined errors must use negative JSON-RPC codes`);
    });
  });
});
