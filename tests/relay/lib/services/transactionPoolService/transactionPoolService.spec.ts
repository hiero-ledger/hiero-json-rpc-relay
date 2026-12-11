// SPDX-License-Identifier: Apache-2.0

import { expect } from 'chai';
import { type Transaction } from 'ethers';
import { type Logger, pino } from 'pino';
import { Registry } from 'prom-client';
import * as sinon from 'sinon';

import { TransactionPoolService } from '../../../../../src/relay/lib/services/transactionPoolService/transactionPoolService';
import { type PendingTransactionStorage } from '../../../../../src/relay/lib/types/transactionPool';
import { overrideEnvsInMochaDescribe, withOverriddenEnvsInMochaTest } from '../../../helpers';

describe('TransactionPoolService Test Suite', function () {
  overrideEnvsInMochaDescribe({
    ENABLE_TX_POOL: true,
  });

  this.timeout(10000);

  let logger: Logger;
  let register: Registry;
  let mockStorage: sinon.SinonStubbedInstance<PendingTransactionStorage>;
  let transactionPoolService: TransactionPoolService;

  const testAddress = '0x742d35cc6629c0532c262d2d73f4c8e1a1b7b7b7';
  const testTxHash = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
  const testRlpHex = '0xf86c018502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0';
  const testTransaction: Transaction = {
    hash: testTxHash,
    serialized: testRlpHex,
    data: '0x',
    to: testAddress,
    from: testAddress,
    value: BigInt(0),
    gasLimit: BigInt(21000),
    gasPrice: BigInt(1000000000),
    nonce: 1,
  } as Transaction;

  beforeEach(() => {
    logger = pino({ level: 'silent' });
    register = new Registry();

    // Create a mock storage with all required methods
    mockStorage = {
      getList: sinon.stub(),
      addToListAndSetConfirmedCount: sinon.stub(),
      removeFromList: sinon.stub(),
      removeFromListAndIncrementConfirmedCount: sinon.stub(),
      removeAll: sinon.stub(),
      getTransactionPayloads: sinon.stub(),
      getAllTransactionPayloads: sinon.stub(),
      getAllTransactionCount: sinon.stub(),
      getUniqueAddressCount: sinon.stub(),
      getConfirmedCount: sinon.stub(),
    };

    transactionPoolService = new TransactionPoolService(mockStorage, logger, register);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('Constructor', () => {
    it('should create instance with provided storage and logger', () => {
      expect(transactionPoolService).to.be.instanceOf(TransactionPoolService);
      expect(transactionPoolService['storage']).to.equal(mockStorage);
      expect(transactionPoolService['logger']).to.exist;
    });
  });

  describe('saveTransaction', () => {
    withOverriddenEnvsInMochaTest({ ENABLE_TX_POOL: false }, () => {
      it(`should not execute .addToList if ENABLE_TX_POOL is set to false`, async function () {
        mockStorage.addToListAndSetConfirmedCount.resolves();
        await transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce);
        expect(mockStorage.addToListAndSetConfirmedCount.notCalled).to.be.true;
      });
    });

    it('should successfully save transaction to pool', async () => {
      mockStorage.addToListAndSetConfirmedCount.resolves();

      await transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce);

      expect(mockStorage.addToListAndSetConfirmedCount.calledOnce).to.be.true;
      expect(mockStorage.addToListAndSetConfirmedCount.calledWith(testAddress.toLowerCase(), testRlpHex)).to.be.true;
    });

    it('should save transaction to pool and update counter', async () => {
      mockStorage.addToListAndSetConfirmedCount.resolves();

      await transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce);

      const metric = await register.getSingleMetric('rpc_relay_txpool_operations_total');
      if (!metric) throw new Error('Expected metric to be registered');
      const metricValues = await metric.get();
      const addOperation = metricValues.values.find((v) => v.labels.operation === 'add');
      expect(addOperation).to.not.be.undefined;
      expect(addOperation?.value).to.equal(1);
    });

    it('should increment error count on save reject', async () => {
      mockStorage.addToListAndSetConfirmedCount.rejects(new Error('Storage error'));
      await expect(transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce)).to.be
        .rejected;

      const metric = await register.getSingleMetric('rpc_relay_txpool_storage_errors_total');
      if (!metric) throw new Error('Expected metric to be registered');
      const metricValues = await metric.get();
      const addOperation = metricValues.values.find((v) => v.labels.operation === 'add');

      expect(addOperation).to.not.be.undefined;
      expect(addOperation?.value).to.equal(1);
    });

    it('should log error and rethrow when storage fails', async () => {
      const storageError = new Error('Storage connection failed');
      mockStorage.addToListAndSetConfirmedCount.rejects(storageError);

      const loggerSpy = sinon.spy(transactionPoolService['logger'], 'error');

      try {
        await transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce);
        expect.fail('Expected error to be thrown');
      } catch (error) {
        expect((error as Error).message).to.equal('Storage connection failed');
      }

      expect(mockStorage.addToListAndSetConfirmedCount.calledOnce).to.be.true;
      expect(mockStorage.addToListAndSetConfirmedCount.calledWith(testAddress.toLowerCase(), testRlpHex)).to.be.true;
      expect(loggerSpy.calledOnce).to.be.true;
      expect(loggerSpy.firstCall.args[0]).to.have.property('error', 'Storage connection failed');
    });
  });

  describe('removeTransaction', () => {
    withOverriddenEnvsInMochaTest({ ENABLE_TX_POOL: false }, () => {
      it(`should not execute .removeFromList if ENABLE_TX_POOL is set to false`, async function () {
        mockStorage.removeFromList.resolves(true);
        await transactionPoolService.removeTransaction(testAddress, testTxHash);
        expect(mockStorage.removeFromList.notCalled).to.be.true;
      });
    });

    it('should successfully remove transaction from pool', async () => {
      mockStorage.removeFromList.resolves(true);

      await transactionPoolService.removeTransaction(testAddress, testRlpHex);

      expect(mockStorage.removeFromList.calledOnceWith(testAddress.toLowerCase(), testRlpHex)).to.be.true;
    });

    const getRemoveOperationsCount = async (): Promise<number> => {
      const metric = await register.getSingleMetric('rpc_relay_txpool_operations_total');
      if (!metric) throw new Error('Expected metric to be registered');
      const metricValues = await metric.get();
      return metricValues.values.find((v) => v.labels.operation === 'remove')?.value ?? 0;
    };

    it('should count the removal when the storage actually removed the transaction', async () => {
      mockStorage.removeFromListAndIncrementConfirmedCount.resolves(true);
      const gaugeDecSpy = sinon.spy(transactionPoolService['pendingCountGauge'], 'dec');

      await transactionPoolService.removeTransaction(testAddress, testRlpHex, 'confirmed');

      expect(mockStorage.removeFromListAndIncrementConfirmedCount.calledOnceWith(testAddress.toLowerCase(), testRlpHex))
        .to.be.true;
      expect(mockStorage.removeFromList.notCalled).to.be.true;
      expect(gaugeDecSpy.calledOnce).to.be.true;
      expect(await getRemoveOperationsCount()).to.equal(1);
    });

    for (const status of ['confirmed', 'rejected', undefined] as const) {
      it(`should not count the removal when the transaction was already removed (status: ${status})`, async () => {
        mockStorage.removeFromList.resolves(false);
        mockStorage.removeFromListAndIncrementConfirmedCount.resolves(false);
        const gaugeDecSpy = sinon.spy(transactionPoolService['pendingCountGauge'], 'dec');

        await transactionPoolService.removeTransaction(testAddress, testRlpHex, status);

        expect(gaugeDecSpy.notCalled).to.be.true;
        expect(await getRemoveOperationsCount()).to.equal(0);
      });
    }

    it('should log error and rethrow when storage fails', async () => {
      const storageError = new Error('Storage removal failed');
      mockStorage.removeFromList.rejects(storageError);

      const loggerSpy = sinon.spy(transactionPoolService['logger'], 'error');

      try {
        await transactionPoolService.removeTransaction(testAddress, testRlpHex);
        expect.fail('Expected error to be thrown');
      } catch (error) {
        expect(error).to.equal(storageError);
      }

      expect(mockStorage.removeFromList.calledOnceWith(testAddress.toLowerCase(), testRlpHex)).to.be.true;
      expect(loggerSpy.calledOnce).to.be.true;
      expect(loggerSpy.firstCall.args[0]).to.have.property('error', 'Storage removal failed');
    });
  });

  describe('getPendingCount', () => {
    withOverriddenEnvsInMochaTest({ ENABLE_TX_POOL: false }, () => {
      it('should return 0 if ENABLE_TX_POOL is set to false', async function () {
        mockStorage.getList.resolves(5);
        const result = await transactionPoolService.getPendingCount(testAddress);
        expect(result).to.equal(0);
        expect(mockStorage.getList.notCalled).to.be.true;
      });
      [0, 1, 2].forEach((fallbackValue) => {
        it(`should return fallback value  (${fallbackValue}) when present and if ENABLE_TX_POOL is set to false`, async function () {
          await expect(transactionPoolService.getPendingCount(testAddress, fallbackValue)).to.eventually.equal(
            fallbackValue,
          );
        });
      });
    });

    it('should successfully retrieve pending transaction count', async () => {
      const pendingCount = 5;
      mockStorage.getList.resolves(pendingCount);

      const result = await transactionPoolService.getPendingCount(testAddress);

      expect(result).to.equal(pendingCount);
      expect(mockStorage.getList.calledOnceWith(testAddress.toLowerCase())).to.be.true;
    });

    it('should return zero for address with no pending transactions', async () => {
      mockStorage.getList.resolves(0);

      const result = await transactionPoolService.getPendingCount(testAddress);

      expect(result).to.equal(0);
      expect(mockStorage.getList.calledOnceWith(testAddress.toLowerCase())).to.be.true;
    });

    it('should rethrow storage errors', async () => {
      const storageError = new Error('Storage lookup failed');
      mockStorage.getList.rejects(storageError);

      try {
        await transactionPoolService.getPendingCount(testAddress);
        expect.fail('Expected error to be thrown');
      } catch (error) {
        expect(error).to.equal(storageError);
      }

      expect(mockStorage.getList.calledOnceWith(testAddress.toLowerCase())).to.be.true;
    });

    it('should return fallback value on storage error when fallbackValue is provided', async () => {
      const storageError = new Error('Redis connection refused');
      mockStorage.getList.rejects(storageError);

      const result = await transactionPoolService.getPendingCount(testAddress, 1);

      expect(result).to.equal(1);
      expect(mockStorage.getList.calledOnceWith(testAddress.toLowerCase())).to.be.true;
    });

    it('should return 0 as fallback when fallbackValue is 0', async () => {
      const storageError = new Error('Redis connection refused');
      mockStorage.getList.rejects(storageError);

      const result = await transactionPoolService.getPendingCount(testAddress, 0);

      expect(result).to.equal(0);
      expect(mockStorage.getList.calledOnceWith(testAddress.toLowerCase())).to.be.true;
    });

    it('should return normal count when fallbackValue is provided and storage succeeds', async () => {
      const pendingCount = 3;
      mockStorage.getList.resolves(pendingCount);

      const result = await transactionPoolService.getPendingCount(testAddress, 1);

      expect(result).to.equal(pendingCount);
      expect(mockStorage.getList.calledOnceWith(testAddress.toLowerCase())).to.be.true;
    });
  });

  describe('Integration scenarios', () => {
    it('should handle complete transaction lifecycle', async () => {
      // Setup initial state
      mockStorage.getList.resolves(0);
      mockStorage.addToListAndSetConfirmedCount.resolves();
      mockStorage.removeFromList.resolves(true);

      // Save transaction
      await transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce);

      // Verify pending count increased
      mockStorage.getList.resolves(1);
      const pendingCount = await transactionPoolService.getPendingCount(testAddress);
      expect(pendingCount).to.equal(1);

      // Remove transaction (simulating consensus result)
      await transactionPoolService.removeTransaction(testAddress, testRlpHex);

      // Verify all storage methods were called correctly
      expect(mockStorage.getList.called).to.be.true;
      expect(mockStorage.addToListAndSetConfirmedCount.calledOnce).to.be.true;
      expect(mockStorage.removeFromList.calledOnce).to.be.true;
    });

    it('should handle multiple transactions for same address', async () => {
      const secondTxHash = '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
      const secondRlpHex = '0xf86c028502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0';
      const secondTx = {
        ...testTransaction,
        hash: secondTxHash,
        serialized: secondRlpHex,
      } as Transaction;

      // First transaction
      mockStorage.getList.resolves(0);
      mockStorage.addToListAndSetConfirmedCount.resolves();
      await transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce);

      // Second transaction
      mockStorage.getList.resolves(1);
      mockStorage.addToListAndSetConfirmedCount.resolves();
      await transactionPoolService.saveTransaction(testAddress, secondTx, secondTx.nonce);

      expect(mockStorage.addToListAndSetConfirmedCount.calledTwice).to.be.true;
      expect(mockStorage.addToListAndSetConfirmedCount.firstCall.calledWith(testAddress.toLowerCase(), testRlpHex)).to
        .be.true;
      expect(mockStorage.addToListAndSetConfirmedCount.secondCall.calledWith(testAddress.toLowerCase(), secondRlpHex))
        .to.be.true;
    });
  });

  describe('getTransactions', () => {
    withOverriddenEnvsInMochaTest({ ENABLE_TX_POOL: false }, () => {
      it('should return empty Set if ENABLE_TX_POOL is set to false', async function () {
        const payloads = new Set([testRlpHex, '0xabcd']);
        mockStorage.getTransactionPayloads.resolves(payloads);
        const result = await transactionPoolService.getTransactions(testAddress);
        expect(result).to.be.instanceOf(Set);
        expect(result.size).to.equal(0);
        expect(mockStorage.getTransactionPayloads.notCalled).to.be.true;
      });
    });

    it('should successfully retrieve transactions for address', async () => {
      const payloads = new Set([testRlpHex, '0xabcd']);
      mockStorage.getTransactionPayloads.resolves(payloads);

      const result = await transactionPoolService.getTransactions(testAddress);

      expect(result).to.deep.equal(payloads);
      expect(mockStorage.getTransactionPayloads.calledOnceWith(testAddress.toLowerCase())).to.be.true;
    });

    it('should rethrow storage errors', async () => {
      const storageError = new Error('Storage retrieval failed');
      mockStorage.getTransactionPayloads.rejects(storageError);

      try {
        await transactionPoolService.getTransactions(testAddress);
        expect.fail('Expected error to be thrown');
      } catch (error) {
        expect(error).to.equal(storageError);
      }

      expect(mockStorage.getTransactionPayloads.calledOnceWith(testAddress.toLowerCase())).to.be.true;
    });
  });

  describe('getAllTransactions', () => {
    withOverriddenEnvsInMochaTest({ ENABLE_TX_POOL: false }, () => {
      it('should return empty Set if ENABLE_TX_POOL is set to false', async function () {
        const payloads = new Set([testRlpHex, '0xabcd', '0x1234']);
        mockStorage.getAllTransactionPayloads.resolves(payloads);
        const result = await transactionPoolService.getAllTransactions();
        expect(result).to.be.instanceOf(Set);
        expect(result.size).to.equal(0);
        expect(mockStorage.getAllTransactionPayloads.notCalled).to.be.true;
      });
    });

    it('should successfully retrieve all transactions', async () => {
      const payloads = new Set([testRlpHex, '0xabcd', '0x1234']);
      mockStorage.getAllTransactionPayloads.resolves(payloads);

      const result = await transactionPoolService.getAllTransactions();

      expect(result).to.deep.equal(payloads);
      expect(mockStorage.getAllTransactionPayloads.calledOnce).to.be.true;
    });

    it('should rethrow storage errors', async () => {
      const storageError = new Error('Storage retrieval failed');
      mockStorage.getAllTransactionPayloads.rejects(storageError);

      try {
        await transactionPoolService.getAllTransactions();
        expect.fail('Expected error to be thrown');
      } catch (error) {
        expect(error).to.equal(storageError);
      }

      expect(mockStorage.getAllTransactionPayloads.calledOnce).to.be.true;
    });
  });

  describe('getAllTransactionsCount', () => {
    withOverriddenEnvsInMochaTest({ ENABLE_TX_POOL: false }, () => {
      it('should return 0 if ENABLE_TX_POOL is set to false', async function () {
        mockStorage.getAllTransactionCount.resolves(3);
        const result = await transactionPoolService.getAllTransactionsCount();
        expect(result).to.equal(0);
        expect(mockStorage.getAllTransactionCount.notCalled).to.be.true;
      });
    });

    it('should return the count from storage', async () => {
      mockStorage.getAllTransactionCount.resolves(3);

      const result = await transactionPoolService.getAllTransactionsCount();

      expect(result).to.equal(3);
      expect(mockStorage.getAllTransactionCount.calledOnce).to.be.true;
    });

    it('should rethrow storage errors and increment the error counter', async () => {
      const storageError = new Error('Storage retrieval failed');
      mockStorage.getAllTransactionCount.rejects(storageError);

      await expect(transactionPoolService.getAllTransactionsCount()).to.be.rejectedWith(storageError);

      const metric = await register.getSingleMetric('rpc_relay_txpool_storage_errors_total');
      if (!metric) throw new Error('Expected metric to be registered');
      const getOperation = (await metric.get()).values.find((v) => v.labels.operation === 'get');
      expect(getOperation?.value).to.equal(1);
    });
  });

  describe('Gauges', () => {
    it('should collect the pending count without loading the transaction payloads', async () => {
      mockStorage.getAllTransactionCount.resolves(3);

      const metric = await register.getSingleMetric('rpc_relay_txpool_pending_count');
      if (!metric) throw new Error('Expected metric to be registered');

      expect((await metric.get()).values[0].value).to.equal(3);
      expect(mockStorage.getAllTransactionPayloads.notCalled).to.be.true;
    });

    it('should collect the active addresses count from storage', async () => {
      mockStorage.getUniqueAddressCount.resolves(2);

      const metric = await register.getSingleMetric('rpc_relay_txpool_active_addresses');
      if (!metric) throw new Error('Expected metric to be registered');

      expect((await metric.get()).values[0].value).to.equal(2);
    });

    it('should keep the last values and not count a storage error when the storage rejects during a scrape', async () => {
      mockStorage.getAllTransactionCount.resolves(3);
      mockStorage.getUniqueAddressCount.resolves(2);
      await register.metrics();

      mockStorage.getAllTransactionCount.rejects(new Error('Storage retrieval failed'));
      mockStorage.getUniqueAddressCount.rejects(new Error('Storage retrieval failed'));
      const metrics = await register.metrics();

      expect(metrics).to.include('rpc_relay_txpool_pending_count 3');
      expect(metrics).to.include('rpc_relay_txpool_active_addresses 2');
      expect(metrics).to.not.match(/^rpc_relay_txpool_storage_errors_total\{/m);
    });
  });

  describe('Payload handling', () => {
    it('should pass RLP payload to addToListAndSetConfirmedCount when saving transaction', async () => {
      mockStorage.addToListAndSetConfirmedCount.resolves();

      await transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce);

      expect(mockStorage.addToListAndSetConfirmedCount.calledOnce).to.be.true;
      const callArgs = mockStorage.addToListAndSetConfirmedCount.firstCall.args;
      expect(callArgs[0]).to.equal(testAddress.toLowerCase());
      expect(callArgs[1]).to.equal(testRlpHex);
    });

    it('should atomically save address index and payload in single storage call', async () => {
      mockStorage.addToListAndSetConfirmedCount.resolves();

      await transactionPoolService.saveTransaction(testAddress, testTransaction, testTransaction.nonce);

      // Verify only one storage call was made
      expect(mockStorage.addToListAndSetConfirmedCount.callCount).to.equal(1);
    });

    it('should atomically remove address index and payload in single storage call', async () => {
      mockStorage.removeFromList.resolves(true);

      await transactionPoolService.removeTransaction(testAddress, testRlpHex);

      // Verify only one storage call was made
      expect(mockStorage.removeFromList.callCount).to.equal(1);
    });
  });

  withOverriddenEnvsInMochaTest({ ENABLE_NONCE_ORDERING: true }, () => {
    it('getConfirmedCount should delegate to storage with lowercased address and return the value', async () => {
      const mixedCase = '0x742D35cC6629c0532C262d2d73F4c8E1A1B7B7B7';
      mockStorage.getConfirmedCount.resolves(12);

      const result = await transactionPoolService.getConfirmedCount(mixedCase);

      expect(result).to.equal(12);
      expect(mockStorage.getConfirmedCount.calledOnceWithExactly(mixedCase.toLowerCase())).to.be.true;
    });
  });

  withOverriddenEnvsInMochaTest({ ENABLE_NONCE_ORDERING: false }, () => {
    it('getConfirmedCount should return null when nonce ordering is disabled', async () => {
      const mixedCase = '0x742D35cC6629c0532C262d2d73F4c8E1A1B7B7B7';
      mockStorage.getConfirmedCount.resolves(12);

      const result = await transactionPoolService.getConfirmedCount(mixedCase);

      expect(result).to.equal(null);
    });
  });
});
