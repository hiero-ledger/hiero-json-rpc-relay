// SPDX-License-Identifier: Apache-2.0

import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { pino } from 'pino';
import { createClient, type RedisClientType } from 'redis';

import { RedisPendingTransactionStorage } from '../../../../../src/relay/lib/services/transactionPoolService/RedisPendingTransactionStorage';
import { useInMemoryRedisServer } from '../../../helpers';

chai.use(chaiAsPromised);

describe('RedisPendingTransactionStorage Test Suite', function () {
  this.timeout(10000);

  const logger = pino({ level: 'silent' });

  let redisClient: RedisClientType;
  let storage: RedisPendingTransactionStorage;

  useInMemoryRedisServer(logger, 6390);

  before(async () => {
    redisClient = createClient({ url: 'redis://127.0.0.1:6390' });
    await redisClient.connect();
    // Ignore benign shutdown noise when the in-memory Redis server closes
    // its socket during global teardown. We still surface any other errors.
    redisClient.on('error', (err: Error) => {
      const message: string = err?.message ?? '';
      if (message.includes('Socket closed') || message.includes('The client is closed')) {
        return;
      }
      // Surface unexpected errors
      throw err;
    });
    storage = new RedisPendingTransactionStorage(redisClient);
  });

  beforeEach(async () => {
    await redisClient.flushAll();
  });

  const addr1 = '0x1111111111111111111111111111111111111111';
  const addr2 = '0x2222222222222222222222222222222222222222';
  const tx1 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const tx2 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const tx3 = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
  const rlp1 = '0xf86c018502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0';
  const rlp2 = '0xf86c028502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0';
  const rlp3 = '0xf86c038502540be400825208947742d35cc6629c0532c262d2d73f4c8e1a1b7b7b780801ca0';

  describe('addToList (Set-based)', () => {
    it('adds first transaction and returns size 1', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      const count = await storage.getList(addr1);
      expect(count).to.equal(1);
    });

    it('deduplicates the same transaction hash', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      const count = await storage.getList(addr1);
      expect(count).to.equal(1);
    });

    it('adds multiple distinct tx hashes and returns correct size', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 0);
      const count = await storage.getList(addr1);
      expect(count).to.equal(2);
    });
  });

  describe('getList (Set-based)', () => {
    it('returns 0 for empty/non-existent key', async () => {
      const count = await storage.getList(addr2);
      expect(count).to.equal(0);
    });

    it('returns size after multiple adds', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 0);
      const count = await storage.getList(addr1);
      expect(count).to.equal(2);
    });
  });

  describe('removeFromList (Set-based)', () => {
    it('removes existing tx and returns new size', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 0);
      await storage.removeFromList(addr1, rlp1);
      const count = await storage.getList(addr1);
      expect(count).to.equal(1);
    });

    it('is idempotent when removing non-existent tx', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.removeFromList(addr1, rlp2);
      const count = await storage.getList(addr1);
      expect(count).to.equal(1);
    });
  });

  describe('getConfirmedCount', () => {
    it('returns null when no baseline is cached for address', async () => {
      const count = await storage.getConfirmedCount(addr1);
      expect(count).to.equal(null);
    });

    it('returns the baseline set via addToList and does not overwrite it while transactions are pending', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 10);
      let count = await storage.getConfirmedCount(addr1);
      expect(count).to.equal(10);

      // Attempt to set a different baseline while the first transaction is still pending
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 42);
      count = await storage.getConfirmedCount(addr1);
      expect(count).to.equal(10);
    });

    it('raises the baseline when nothing is pending', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);
      await storage.removeFromList(addr1, rlp1);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 9);

      expect(await storage.getConfirmedCount(addr1)).to.equal(9);
    });

    it('does not lower the baseline when given a count read before the last confirmation', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);
      await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 3);

      expect(await storage.getConfirmedCount(addr1)).to.equal(4);
    });

    it('refreshes the baseline TTL on every add', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);
      await redisClient.expire('txpool:pending:confirmed' + addr1, 1);

      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 3);

      expect(await redisClient.ttl('txpool:pending:confirmed' + addr1)).to.equal(storage.confirmedCountTtl);
    });

    it('increments baseline on confirmed removal', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);
      await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1);
      const count = await storage.getConfirmedCount(addr1);
      expect(count).to.equal(4);
    });

    it('does not increment baseline on rejected/unspecified removal', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 7);
      await storage.removeFromList(addr1, rlp1);
      let count = await storage.getConfirmedCount(addr1);
      expect(count).to.equal(7);

      // unspecified (undefined)
      await storage.removeFromList(addr1, rlp2);
      count = await storage.getConfirmedCount(addr1);
      expect(count).to.equal(7);
    });

    it('does not start from 1 when incrementing without pre-existing baseline (confirmedCount key expired)', async () => {
      // No addToList call to set NX baseline
      await storage.removeFromListAndIncrementConfirmedCount(addr2, rlp3);
      const count = await storage.getConfirmedCount(addr2);
      expect(count).to.be.null;
    });
  });

  describe('removeFromListAndIncrementConfirmedCount idempotency', () => {
    it('reports whether the transaction was actually removed', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);

      expect(await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1)).to.be.true;
      expect(await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1)).to.be.false;
      expect(await storage.removeFromList(addr1, rlp1)).to.be.false;
    });

    it('increments the confirmed count only once when the same transaction is confirmed twice', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);

      await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1);
      await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1);

      expect(await storage.getConfirmedCount(addr1)).to.equal(4);
      expect(await storage.getList(addr1)).to.equal(0);
      expect(await storage.getAllTransactionPayloads()).to.be.empty;
    });

    it('increments the confirmed count only once for concurrent confirmations', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);

      const results = await Promise.all([
        storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1),
        storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1),
        storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1),
      ]);

      expect(results.filter(Boolean)).to.have.lengthOf(1);
      expect(await storage.getConfirmedCount(addr1)).to.equal(4);
    });

    it('does not increment the confirmed count for a transaction that is not pending', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);

      expect(await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp2)).to.be.false;
      expect(await storage.getConfirmedCount(addr1)).to.equal(3);
      expect(await storage.getList(addr1)).to.equal(1);
    });

    it('does not increment the confirmed count after the transaction was removed as rejected', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);

      expect(await storage.removeFromList(addr1, rlp1)).to.be.true;
      expect(await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1)).to.be.false;
      expect(await storage.getConfirmedCount(addr1)).to.equal(3);
    });

    it('removes the transaction but does not recreate an expired confirmed count', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);
      await redisClient.del('txpool:pending:confirmed' + addr1);

      expect(await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1)).to.be.true;
      expect(await storage.getConfirmedCount(addr1)).to.be.null;
      expect(await storage.getList(addr1)).to.equal(0);
    });

    it('refreshes the confirmed count TTL on increment', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 3);
      await redisClient.expire('txpool:pending:confirmed' + addr1, 1);

      await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1);

      expect(await redisClient.ttl('txpool:pending:confirmed' + addr1)).to.equal(storage.confirmedCountTtl);
    });
  });

  describe('getUniqueAddressCount', () => {
    it('counts each address with pending transactions once, ignoring confirmed count keys', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 0);
      await storage.addToListAndSetConfirmedCount(addr2, rlp3, 0);

      expect(await storage.getUniqueAddressCount()).to.equal(2);
    });

    it('keeps the address while it still has pending transactions', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 0);

      await storage.removeFromList(addr1, rlp1);

      expect(await storage.getUniqueAddressCount()).to.equal(1);
    });

    it('drops the address once its last transaction is removed as rejected', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr2, rlp2, 0);

      await storage.removeFromList(addr1, rlp1);

      expect(await storage.getUniqueAddressCount()).to.equal(1);
    });

    it('drops the address once its last transaction is removed as confirmed', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr2, rlp2, 0);

      await storage.removeFromListAndIncrementConfirmedCount(addr1, rlp1);

      expect(await storage.getUniqueAddressCount()).to.equal(1);
    });

    it('stops counting an address once its pending set expires and prunes it on the next add', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await redisClient.zAdd('txpool:pending:addresses', { score: Date.now() - 1, value: addr1 });

      expect(await storage.getUniqueAddressCount()).to.equal(0);

      await storage.addToListAndSetConfirmedCount(addr2, rlp2, 0);
      expect(await redisClient.zScore('txpool:pending:addresses', addr1)).to.be.null;
      expect(await storage.getUniqueAddressCount()).to.equal(1);
    });

    it('drops an address whose pending set already expired when a removal arrives', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await redisClient.del('txpool:pending:' + addr1);

      expect(await storage.removeFromList(addr1, rlp1)).to.be.false;
      expect(await storage.getUniqueAddressCount()).to.equal(0);
    });
  });

  describe('getAllTransactionCount', () => {
    it('returns the number of pending transactions across all addresses', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 0);
      await storage.addToListAndSetConfirmedCount(addr2, rlp3, 0);
      await storage.removeFromList(addr1, rlp1);

      expect(await storage.getAllTransactionCount()).to.equal(2);
    });
  });

  describe('removeAll', () => {
    it('deletes all txpool:pending:* keys', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, tx1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, tx2, 0);
      await storage.addToListAndSetConfirmedCount(addr2, tx3, 0);

      await storage.removeAll();

      const c1 = await storage.getList(addr1);
      const c2 = await storage.getList(addr2);
      expect(c1).to.equal(0);
      expect(c2).to.equal(0);
    });

    it('should not delete keys from other namespaces (cache:, txpool:queue:)', async () => {
      // Add some txpool:pending keys
      await storage.addToListAndSetConfirmedCount(addr1, tx1, 0);
      await storage.addToListAndSetConfirmedCount(addr2, tx2, 0);

      // Add keys from other namespaces to simulate other services
      await redisClient.set('cache:eth_blockNumber', '123');
      await redisClient.set('cache:eth_gasPrice', '456');
      await redisClient.set('txpool:queue:someaddress', 'queuedtx');
      await redisClient.set('other:namespace:key', 'value');

      // Remove all txpool:pending keys
      await storage.removeAll();

      // Verify txpool:pending keys are gone
      const c1 = await storage.getList(addr1);
      const c2 = await storage.getList(addr2);
      expect(c1).to.equal(0);
      expect(c2).to.equal(0);

      // Verify other namespace keys are still present
      const cacheKey1 = await redisClient.get('cache:eth_blockNumber');
      const cacheKey2 = await redisClient.get('cache:eth_gasPrice');
      const queueKey = await redisClient.get('txpool:queue:someaddress');
      const otherKey = await redisClient.get('other:namespace:key');

      expect(cacheKey1).to.equal('123');
      expect(cacheKey2).to.equal('456');
      expect(queueKey).to.equal('queuedtx');
      expect(otherKey).to.equal('value');
    });
  });

  describe('Payload retrieval', () => {
    it('should save and retrieve payload atomically', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);

      const count = await storage.getList(addr1);
      expect(count).to.equal(1);

      const payloads = await storage.getTransactionPayloads(addr1);
      expect(payloads.size).to.equal(1);
      expect(payloads.has(rlp1)).to.be.true;

      const allPayloads = await storage.getAllTransactionPayloads();
      expect(allPayloads).to.include(rlp1);
    });

    it('should remove payload when removed from list', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);

      await storage.removeFromList(addr1, rlp1);

      const count = await storage.getList(addr1);
      expect(count).to.equal(0);

      const payloads = await storage.getTransactionPayloads(addr1);
      expect(payloads.size).to.equal(0);

      const allPayloads = await storage.getAllTransactionPayloads();
      expect(allPayloads).to.not.include(rlp1);
    });

    it('should handle multiple transactions with payloads', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 0);
      await storage.addToListAndSetConfirmedCount(addr2, rlp3, 0);

      const count1 = await storage.getList(addr1);
      const count2 = await storage.getList(addr2);
      expect(count1).to.equal(2);
      expect(count2).to.equal(1);

      const payloads1 = await storage.getTransactionPayloads(addr1);
      const payloads2 = await storage.getTransactionPayloads(addr2);
      expect(payloads1.size).to.equal(2);
      expect(payloads1.has(rlp1)).to.be.true;
      expect(payloads1.has(rlp2)).to.be.true;
      expect(payloads2.size).to.equal(1);
      expect(payloads2.has(rlp3)).to.be.true;
    });

    it('should retrieve payloads for specific address only', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr1, rlp2, 0);
      await storage.addToListAndSetConfirmedCount(addr2, rlp3, 0);

      const payloads = await storage.getTransactionPayloads(addr1);
      expect(payloads.size).to.equal(2);
      expect(payloads.has(rlp1)).to.be.true;
      expect(payloads.has(rlp2)).to.be.true;
      expect(payloads.has(rlp3)).to.be.false;
    });

    it('should return empty array for address with no transactions', async () => {
      const payloads = await storage.getTransactionPayloads(addr1);
      expect(payloads).to.be.instanceOf(Set);
      expect(payloads.size).to.equal(0);
    });

    it('should get all transaction payloads across addresses', async () => {
      await storage.addToListAndSetConfirmedCount(addr1, rlp1, 0);
      await storage.addToListAndSetConfirmedCount(addr2, rlp2, 0);

      const allPayloads = await storage.getAllTransactionPayloads();
      expect(allPayloads.size).to.equal(2);
      expect(allPayloads.has(rlp1)).to.be.true;
      expect(allPayloads.has(rlp2)).to.be.true;
    });
  });

  // Note: use disconnect() (no QUIT round-trip) to avoid hanging or
  // "Socket closed unexpectedly" when the in-memory Redis server is
  // shutting down in its own after-hook. This after() is declared after
  // useInMemoryRedisServer(...), so Mocha runs it first, ensuring the
  // client disconnects before the server stops.
  after(async () => {
    if (redisClient?.isOpen) {
      await redisClient.disconnect();
    }
  });
});
