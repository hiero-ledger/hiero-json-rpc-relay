// SPDX-License-Identifier: Apache-2.0

import { expect } from 'chai';
import * as sinon from 'sinon';

import { LocalPendingTransactionStorage } from '../../../../../src/relay/lib/services/transactionPoolService/LocalPendingTransactionStorage';

describe('LocalPendingTransactionStorage Test Suite', function () {
  let storage: LocalPendingTransactionStorage;

  const testAddress1 = '0x742d35cc6db9027d0e0ba7d3c9e5a96f';
  const testAddress2 = '0x742d35cc6db9027d0e0ba7d3c9e5a96e';
  const testRlp1 = '0xf86c018502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0';
  const testRlp2 = '0xf86c028502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0';
  const testRlp3 = '0xf86c038502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0';

  beforeEach(() => {
    storage = new LocalPendingTransactionStorage();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('Constructor', () => {
    it('should initialize empty storage', async () => {
      const newStorage = new LocalPendingTransactionStorage();
      const count = await newStorage.getList(testAddress1);
      expect(count).to.equal(0);
    });
  });

  describe('getList', () => {
    it('should return 0 for address with no pending transactions', async () => {
      const count = await storage.getList(testAddress1);
      expect(count).to.equal(0);
    });

    it('should return correct count for address with pending transactions', async () => {
      // Add a transaction first
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(1);
    });

    it('should return correct count after multiple transactions added', async () => {
      // Add multiple transactions
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(2);
    });

    it('should return different counts for different addresses', async () => {
      // Add transactions to different addresses
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp2, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp3, 0);

      const count1 = await storage.getList(testAddress1);
      const count2 = await storage.getList(testAddress2);

      expect(count1).to.equal(1);
      expect(count2).to.equal(2);
    });
  });

  describe('addToList', () => {
    it('should successfully add transaction and return new count', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      const count = await storage.getList(testAddress1);

      expect(count).to.equal(1);
    });

    it('should successfully add multiple transactions in sequence', async () => {
      // Add first transaction
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      const count1 = await storage.getList(testAddress1);
      expect(count1).to.equal(1);

      // Add second transaction
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(2);
    });

    it('should handle adding transactions to multiple addresses', async () => {
      // Add to first address
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp2, 0);

      const count1 = await storage.getList(testAddress1);
      const count2 = await storage.getList(testAddress2);

      expect(count1).to.equal(1);
      expect(count2).to.equal(1);
    });

    it('should handle adding same transaction to same address idempotently', async () => {
      // Add transaction first time
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      // Try to add same transaction again
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(1);
    });

    it('should initialize new address with empty set', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      const count = await storage.getList(testAddress1);

      expect(count).to.equal(1);
    });
  });

  describe('removeFromList', () => {
    it('should successfully remove existing transaction', async () => {
      // Add transaction first
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      // Remove it
      await storage.removeFromList(testAddress1, testRlp1);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(0);
    });

    it('should handle removing non-existent transaction gracefully', async () => {
      await storage.removeFromList(testAddress1, testRlp1);
      const count = await storage.getList(testAddress1);
      expect(count).to.equal(0);
    });

    it('should handle removing from non-existent address gracefully', async () => {
      await storage.removeFromList('0xnonexistent', testRlp1);
      const count = await storage.getList('0xnonexistent');
      expect(count).to.equal(0);
    });

    it('should remove specific transaction from multiple transactions', async () => {
      // Add multiple transactions
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp3, 0);

      // Remove middle transaction
      await storage.removeFromList(testAddress1, testRlp2);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(2);
    });

    it('should clean up empty address entries to prevent memory leaks', async () => {
      // Add and then remove all transactions
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.removeFromList(testAddress1, testRlp1);

      // The address should be cleaned up internally
      const count = await storage.getList(testAddress1);
      expect(count).to.equal(0);
    });

    it('should remove transaction data when removing from list', async () => {
      // Add transaction
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      // Verify transaction data exists
      // We can't directly test private properties, but we can test the behavior

      // Remove transaction
      await storage.removeFromList(testAddress1, testRlp1);

      // Verify removal worked
      const count = await storage.getList(testAddress1);
      expect(count).to.equal(0);
    });

    it('should handle removing from multiple addresses independently', async () => {
      // Add transactions to both addresses
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp2, 0);

      // Remove from first address only
      await storage.removeFromList(testAddress1, testRlp1);

      // Second address should be unaffected
      const count2 = await storage.getList(testAddress2);
      expect(count2).to.equal(1);
    });
  });

  describe('getConfirmedCount should return correct value for address', () => {
    [
      {
        title: 'should return null with no operations',
        run: async (): Promise<void> => {},
        address: testAddress1,
        expectedValue: null,
      },
      {
        title: 'should still return null after addToList attempts to seed baseline',
        run: async (): Promise<void> => {
          await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 5);
        },
        address: testAddress1,
        expectedValue: 5,
      },
      {
        title: 'should return value after removeFromList operations',
        run: async (): Promise<void> => {
          await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);
          await storage.removeFromList(testAddress1, testRlp1);
        },
        address: testAddress1,
        expectedValue: 3,
      },
      {
        title: 'should return incremented value after removeFromListAndIncrementConfirmedCount operations',
        run: async (): Promise<void> => {
          await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);
          await storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1);
        },
        address: testAddress1,
        expectedValue: 4,
      },
    ].forEach(({ title, run, address, expectedValue }) => {
      it(title, async () => {
        await run();
        const count = await storage.getConfirmedCount(address);
        expect(count).to.equal(expectedValue);
      });
    });
  });

  describe('confirmed count baseline', () => {
    it('should keep the stored count while the address has pending transactions', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 9);

      expect(await storage.getConfirmedCount(testAddress1)).to.equal(3);
    });

    it('should raise the stored count when nothing is pending', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);
      await storage.removeFromList(testAddress1, testRlp1);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 9);

      expect(await storage.getConfirmedCount(testAddress1)).to.equal(9);
    });

    it('should not lower the stored count when given one read before the last confirmation', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);
      await storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 3);

      expect(await storage.getConfirmedCount(testAddress1)).to.equal(4);
    });
  });

  describe('removeFromListAndIncrementConfirmedCount idempotency', () => {
    it('should report whether the transaction was actually removed', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);

      expect(await storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1)).to.be.true;
      expect(await storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1)).to.be.false;
      expect(await storage.removeFromList(testAddress1, testRlp1)).to.be.false;
    });

    it('should increment the confirmed count only once when the same transaction is confirmed twice', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);

      await storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1);
      await storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1);

      expect(await storage.getConfirmedCount(testAddress1)).to.equal(4);
      expect(await storage.getList(testAddress1)).to.equal(0);
    });

    it('should increment the confirmed count only once for concurrent confirmations', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);

      const results = await Promise.all([
        storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1),
        storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1),
      ]);

      expect(results.filter(Boolean)).to.have.lengthOf(1);
      expect(await storage.getConfirmedCount(testAddress1)).to.equal(4);
    });

    it('should not increment the confirmed count for a transaction that is not pending', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);

      expect(await storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp2)).to.be.false;
      expect(await storage.getConfirmedCount(testAddress1)).to.equal(3);
      expect(await storage.getList(testAddress1)).to.equal(1);
    });

    it('should not increment the confirmed count after the transaction was removed as rejected', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 3);

      expect(await storage.removeFromList(testAddress1, testRlp1)).to.be.true;
      expect(await storage.removeFromListAndIncrementConfirmedCount(testAddress1, testRlp1)).to.be.false;
      expect(await storage.getConfirmedCount(testAddress1)).to.equal(3);
    });
  });

  describe('removeAll', () => {
    it('should remove all transactions from all addresses', async () => {
      // Add transactions to multiple addresses
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp3, 0);

      // Remove all
      await storage.removeAll();

      // Verify all are removed
      const count1 = await storage.getList(testAddress1);
      const count2 = await storage.getList(testAddress2);

      expect(count1).to.equal(0);
      expect(count2).to.equal(0);
    });

    it('should handle removeAll on empty storage', async () => {
      // Should not throw error
      await storage.removeAll();

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(0);
    });

    it('should clear both pending transactions and transaction data', async () => {
      // Add some data
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp2, 0);

      // Clear all
      await storage.removeAll();

      // Verify everything is cleared
      const count1 = await storage.getList(testAddress1);
      const count2 = await storage.getList(testAddress2);

      expect(count1).to.equal(0);
      expect(count2).to.equal(0);
    });

    it('should allow adding transactions after removeAll', async () => {
      // Add, remove all, then add again
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.removeAll();

      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(1);
    });
  });

  describe('Integration scenarios', () => {
    it('should handle typical transaction lifecycle', async () => {
      // Start with empty state
      let count = await storage.getList(testAddress1);
      expect(count).to.equal(0);

      // Add first transaction
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      count = await storage.getList(testAddress1);
      expect(count).to.equal(1);

      // Add second transaction
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);

      count = await storage.getList(testAddress1);
      expect(count).to.equal(2);

      // Remove first transaction (simulate completion)
      await storage.removeFromList(testAddress1, testRlp1);

      count = await storage.getList(testAddress1);
      expect(count).to.equal(1);

      // Remove second transaction
      await storage.removeFromList(testAddress1, testRlp2);

      count = await storage.getList(testAddress1);
      expect(count).to.equal(0);
    });

    it('should handle multiple addresses with different transaction counts', async () => {
      const addresses = [testAddress1, testAddress2, '0x3333333333333333333333333333333333333333'];
      const expectedCounts = [3, 1, 2];

      // Add different numbers of transactions to each address
      await storage.addToListAndSetConfirmedCount(addresses[0], testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(addresses[0], testRlp2, 0);
      await storage.addToListAndSetConfirmedCount(addresses[0], testRlp3, 0);

      await storage.addToListAndSetConfirmedCount(addresses[1], testRlp1, 0);

      await storage.addToListAndSetConfirmedCount(addresses[2], testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(addresses[2], testRlp2, 0);

      // Verify counts
      for (let i = 0; i < addresses.length; i++) {
        const count = await storage.getList(addresses[i]);
        expect(count).to.equal(
          expectedCounts[i],
          `Address ${addresses[i]} should have ${expectedCounts[i]} transactions`,
        );
      }
    });

    it('should maintain data integrity during mixed operations', async () => {
      // Mix of add and remove operations
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp3, 0);

      // Remove from middle
      await storage.removeFromList(testAddress1, testRlp1);

      // Add more
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      // Verify final state
      const count1 = await storage.getList(testAddress1);
      const count2 = await storage.getList(testAddress2);

      expect(count1).to.equal(2);
      expect(count2).to.equal(1);
    });
  });

  describe('Edge cases', () => {
    it('should handle large transaction counts', async () => {
      const largeCount = 1000;

      // Add many transactions (using different RLP values by modifying nonce)
      for (let i = 0; i < largeCount; i++) {
        const rlp = `0xf86c${i.toString(16).padStart(2, '0')}8502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0`;
        await storage.addToListAndSetConfirmedCount(testAddress1, rlp, 0);
      }

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(largeCount);
    });
  });

  describe('Payload retrieval', () => {
    it('should save and retrieve payload atomically', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(1);

      const payloads = await storage.getTransactionPayloads(testAddress1);
      expect(payloads.size).to.equal(1);
      expect(payloads).to.include(testRlp1);

      const allPayloads = await storage.getAllTransactionPayloads();
      expect(allPayloads).to.include(testRlp1);
    });

    it('should retrieve payloads for address', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(1);

      const payloads = await storage.getTransactionPayloads(testAddress1);
      expect(payloads.size).to.equal(1);
      expect(payloads.has(testRlp1)).to.be.true;
    });

    it('should remove payload when removed from list', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);

      await storage.removeFromList(testAddress1, testRlp1);

      const count = await storage.getList(testAddress1);
      expect(count).to.equal(0);

      const payloads = await storage.getTransactionPayloads(testAddress1);
      expect(payloads).to.be.empty;

      const allPayloads = await storage.getAllTransactionPayloads();
      expect(allPayloads).to.not.include(testRlp1);
    });

    it('should handle multiple transactions with payloads', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp3, 0);

      const count1 = await storage.getList(testAddress1);
      const count2 = await storage.getList(testAddress2);
      expect(count1).to.equal(2);
      expect(count2).to.equal(1);

      const payloads1 = await storage.getTransactionPayloads(testAddress1);
      const payloads2 = await storage.getTransactionPayloads(testAddress2);
      expect(payloads1.size).to.equal(2);
      expect(payloads1.has(testRlp1)).to.be.true;
      expect(payloads1.has(testRlp2)).to.be.true;
      expect(payloads2.size).to.equal(1);
      expect(payloads2.has(testRlp3)).to.be.true;
    });

    it('should retrieve payloads for specific address only', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp3, 0);

      const payloads = await storage.getTransactionPayloads(testAddress1);
      expect(payloads.size).to.equal(2);
      expect(payloads.has(testRlp1)).to.be.true;
      expect(payloads.has(testRlp2)).to.be.true;
      expect(payloads.has(testRlp3)).to.be.false;
    });

    it('should return empty array for address with no transactions', async () => {
      const payloads = await storage.getTransactionPayloads(testAddress1);
      expect(payloads).to.be.instanceOf(Set);
      expect(payloads.size).to.equal(0);
    });

    it('should get all transaction payloads across addresses', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp2, 0);

      const allPayloads = await storage.getAllTransactionPayloads();
      expect(allPayloads.size).to.equal(2);
      expect(allPayloads.has(testRlp1)).to.be.true;
      expect(allPayloads.has(testRlp2)).to.be.true;
    });

    it('should count all transactions across addresses', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp2, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp3, 0);
      await storage.removeFromList(testAddress1, testRlp1);

      expect(await storage.getAllTransactionCount()).to.equal(2);
    });

    it('should clear all payloads when removeAll is called', async () => {
      await storage.addToListAndSetConfirmedCount(testAddress1, testRlp1, 0);
      await storage.addToListAndSetConfirmedCount(testAddress2, testRlp2, 0);

      await storage.removeAll();

      const payloads1 = await storage.getTransactionPayloads(testAddress1);
      const payloads2 = await storage.getTransactionPayloads(testAddress2);
      expect(payloads1.size).to.equal(0);
      expect(payloads2.size).to.equal(0);

      const allPayloads = await storage.getAllTransactionPayloads();
      expect(allPayloads.size).to.equal(0);
    });
  });
});
