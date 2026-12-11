// SPDX-License-Identifier: Apache-2.0

import { type Transaction } from 'ethers/transaction';
import { type Logger } from 'pino';
import { type Counter, type Gauge, type Registry } from 'prom-client';

import { ConfigService } from '../../../../config-service/services';
import { METRICS, MetricsFactory } from '../../../../metrics';
import {
  type PendingTransactionStorage,
  type TransactionPoolService as ITransactionPoolService,
} from '../../types/transactionPool';
import { RedisPendingTransactionStorage } from './RedisPendingTransactionStorage';

/**
 * Service implementation that orchestrates pending transaction management.
 * Acts as a facade for the underlying storage layer and coordinates transaction lifecycle.
 */
export class TransactionPoolService implements ITransactionPoolService {
  /**
   * Gauge tracking number of unique addresses with pending transactions.
   */
  private readonly activeAddressesGauge: Gauge;

  /**
   * The logger used for logging transaction pool operations.
   *
   * @private
   */
  private readonly logger: Logger;

  /**
   * Counter tracking pool operations (add, remove).
   */
  private readonly operationsCounter: Counter;

  /**
   * Gauge tracking current total pending transactions across all addresses.
   */
  private readonly pendingCountGauge: Gauge;

  /**
   * Counter tracking storage operation failures by operation and backend type.
   */
  private readonly storageErrorsCounter: Counter;

  /**
   * The storage implementation for managing pending transactions.
   *
   * @private
   */
  private readonly storage: PendingTransactionStorage;

  /**
   * The type of storage backend used for managing pending transactions.
   * Value can be 'redis' for Redis-backed storage, or 'local' for in-memory storage.
   * Used for metric labeling and operation tracking.
   *
   * @private
   * @readonly
   */
  private readonly storageType: string;

  /**
   * Return if the transaction pool is enabled based on ENABLE_TX_POOL env
   */
  public static isEnabled(): boolean {
    return ConfigService.get('ENABLE_TX_POOL');
  }

  /**
   * Creates a new TransactionPoolService instance.
   *
   * @param storage - The storage backend for pending transactions.
   * @param logger - The logger instance for transaction pool operations.
   * @param register - Prometheus registry for metrics.
   */
  constructor(storage: PendingTransactionStorage, logger: Logger, register: Registry) {
    this.storage = storage;
    this.logger = logger.child({ module: 'transaction-pool-service' });
    this.storageType = storage instanceof RedisPendingTransactionStorage ? 'redis' : 'local';
    const metricsFactory = new MetricsFactory(register);

    this.pendingCountGauge = metricsFactory.gauge(METRICS.transactionPool.pendingCount, {
      collect: async (): Promise<void> => {
        try {
          const count = TransactionPoolService.isEnabled() ? await this.storage.getAllTransactionCount() : 0;
          this.pendingCountGauge.set(count);
        } catch (error) {
          this.logger.warn(error, 'Failed to collect pending count gauge, keeping the last value');
        }
      },
    });
    this.operationsCounter = metricsFactory.counter(METRICS.transactionPool.operations);
    this.storageErrorsCounter = metricsFactory.counter(METRICS.transactionPool.storageErrors);
    this.activeAddressesGauge = metricsFactory.gauge(METRICS.transactionPool.activeAddresses, {
      collect: async (): Promise<void> => {
        try {
          const count = await this.storage.getUniqueAddressCount();
          this.activeAddressesGauge.set(count);
        } catch (error) {
          this.logger.warn(error, 'Failed to collect active addresses gauge, keeping the last value');
        }
      },
    });
  }

  /**
   * Saves a transaction into the transaction pool for the given address.
   *
   * @param address - The account address that submits the transaction.
   * @param tx - The transaction object to be stored.
   * @param confirmedCount - Number of confirmed transactions count received from the mirror node.
   * @returns A promise that resolves once the transaction is stored.
   */
  async saveTransaction(address: string, tx: Transaction, confirmedCount: number): Promise<void> {
    if (!TransactionPoolService.isEnabled()) {
      return;
    }

    const addressLowerCased = address.toLowerCase();
    const rlpHex = tx.serialized;

    try {
      await this.storage.addToListAndSetConfirmedCount(addressLowerCased, rlpHex, confirmedCount);
      this.operationsCounter.labels('add').inc();
      this.logger.debug({ address, rlpHex: rlpHex.substring(0, 20) + '...' }, 'Transaction saved to pool');
    } catch (error) {
      this.logger.error(
        { address, error: (error as Error).message, rlpHex: rlpHex.substring(0, 20) + '...' },
        'Failed to save transaction to pool',
      );
      this.storageErrorsCounter.labels('add', this.storageType).inc();
      throw error;
    }
  }

  /**
   * Removes a specific transaction from the pending pool.
   * This is typically called when a transaction is confirmed or fails on the consensus layer.
   *
   * @param address - The account address of the transaction sender.
   * @param rlpHex - The RLP-encoded transaction as a hex string.
   * @param status - The status of the transaction.
   * @returns A promise that resolves to the new pending transaction count for the address.
   */
  async removeTransaction(address: string, rlpHex: string, status?: 'rejected' | 'confirmed'): Promise<void> {
    if (!TransactionPoolService.isEnabled()) {
      return;
    }

    const addressLowerCased = address.toLowerCase();

    try {
      const removed =
        status === 'confirmed'
          ? await this.storage.removeFromListAndIncrementConfirmedCount(addressLowerCased, rlpHex)
          : await this.storage.removeFromList(addressLowerCased, rlpHex);
      // The same transaction can be removed more than once (e.g. by the receipt path and the Mirror Node poll),
      // only the call that actually removed it counts.
      if (!removed) {
        this.logger.debug(
          { address, rlpHex: rlpHex.substring(0, 20) + '...' },
          'Transaction already removed from pool, skipping',
        );
        return;
      }
      this.pendingCountGauge.dec();
      this.operationsCounter.labels('remove').inc();
      this.logger.debug({ address, rlpHex: rlpHex.substring(0, 20) + '...' }, 'Transaction removed from pool');
    } catch (error) {
      this.logger.error(
        { address, error: (error as Error).message, rlpHex: rlpHex.substring(0, 20) + '...' },
        'Failed to remove transaction from pool',
      );
      this.storageErrorsCounter.labels('remove', this.storageType).inc();
      throw error;
    }
  }

  /**
   * Retrieves the number of pending transactions for a given address.
   *
   * @param address - The account address to query.
   * @param fallbackValue - When provided, returns this value instead of throwing on storage errors.
   *                        When undefined (default), errors propagate to the caller.
   * @returns A promise that resolves to the number of pending transactions.
   *          Returns 0 if the transaction pool is disabled.
   */
  async getPendingCount(address: string, fallbackValue?: number): Promise<number> {
    if (!TransactionPoolService.isEnabled()) {
      return fallbackValue ?? 0;
    }

    const addressLowerCased = address.toLowerCase();

    try {
      return await this.storage.getList(addressLowerCased);
    } catch (error) {
      if (fallbackValue !== undefined) {
        this.logger.warn(error, `getPendingCount storage error, falling back to ${fallbackValue}`);
        return fallbackValue;
      }
      this.logger.error({ address, error: (error as Error).message }, 'Failed to get pending count');
      this.storageErrorsCounter.labels('get', this.storageType).inc();
      throw error;
    }
  }

  /**
   * Retrieves all pending transaction RLP payloads for a given address.
   *
   * @param address - The account address to query.
   * @returns A promise that resolves to a Set of RLP hex strings.
   *          Returns an empty set if the transaction pool is disabled.
   */
  async getTransactions(address: string): Promise<Set<string>> {
    if (!TransactionPoolService.isEnabled()) {
      return new Set();
    }

    const addressLowerCased = address.toLowerCase();

    try {
      const payloads = await this.storage.getTransactionPayloads(addressLowerCased);
      this.logger.debug({ address, totalPayloads: payloads.size }, 'Retrieved transactions for address');
      return payloads;
    } catch (error) {
      this.logger.error({ address, error: (error as Error).message }, 'Failed to get transactions for address');
      this.storageErrorsCounter.labels('get', this.storageType).inc();
      throw error;
    }
  }

  /**
   * Retrieves all pending transaction RLP payloads across all addresses.
   *
   * @returns A promise that resolves to a Set of RLP hex strings.
   *          Returns an empty set if the transaction pool is disabled.
   */
  async getAllTransactions(): Promise<Set<string>> {
    if (!TransactionPoolService.isEnabled()) {
      return new Set();
    }

    try {
      return await this.storage.getAllTransactionPayloads();
    } catch (error) {
      this.logger.error({ error: (error as Error).message }, 'Failed to get all transactions');
      this.storageErrorsCounter.labels('get', this.storageType).inc();
      throw error;
    }
  }

  /**
   * Retrieves the number of pending transactions across all addresses, without loading their payloads.
   *
   * @returns A promise that resolves to the total pending transaction count.
   *          Returns 0 if the transaction pool is disabled.
   */
  async getAllTransactionsCount(): Promise<number> {
    if (!TransactionPoolService.isEnabled()) {
      return 0;
    }

    try {
      return await this.storage.getAllTransactionCount();
    } catch (error) {
      this.logger.error({ error: (error as Error).message }, 'Failed to get all transactions count');
      this.storageErrorsCounter.labels('get', this.storageType).inc();
      throw error;
    }
  }

  /**
   * Retrieves the number of unique addresses with pending transactions.
   *
   * @returns A promise that resolves to the count of unique addresses.
   */
  async getUniqueAddressesCount(): Promise<number> {
    try {
      return await this.storage.getUniqueAddressCount();
    } catch (error) {
      this.logger.error({ error: (error as Error).message }, 'Failed to get unique addresses count');
      this.storageErrorsCounter.labels('get', this.storageType).inc();
      throw error;
    }
  }

  /**
   * Returns the cached sender's initial nonce baseline
   * as returned by the mirror node for the first transaction in a burst; returns null if absent
   * or if no cache service is configured.
   *
   * Notes:
   * - This cache does NOT track the evolving expected nonce; it only stores the initial baseline.
   * - Callers should derive subsequent expected nonces relative to this value.
   *
   * @param address - The sender's EVM address.
   */
  async getConfirmedCount(address: string): Promise<number | null> {
    if (!ConfigService.get('ENABLE_NONCE_ORDERING')) return null;
    return await this.storage.getConfirmedCount(address.toLowerCase());
  }
}
