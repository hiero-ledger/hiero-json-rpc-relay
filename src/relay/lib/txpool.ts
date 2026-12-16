// SPDX-License-Identifier: Apache-2.0

import { type Transaction } from 'ethers/transaction';

import { ConfigService } from '../../config-service/services';
import { numberTo0x } from '../formatters';
import { predefined, type TxPool } from '../index';
import constants from './constants';
import { rpcMethod } from './decorators';
import { type TransactionPoolService } from './services';
import { decodeRawTransaction } from './utils/rawTransaction';
import { rpcParamValidationRules } from './validators';

export interface TxPoolTransaction {
  blockHash: string;
  blockNumber: null;
  transactionIndex: null;
  from: string;
  gas: string;
  hash: string;
  input: string;
  nonce: string;
  to: string | null; // recipient address (null for contract creation)
  value: string;
  type: string;
  v: string | null;
  r: string | null;
  s: string | null;
  chainId?: string; // handle optional chain id for EIP-155
  gasPrice?: string; // handle optional gas price for legacy transactions
  maxFeePerGas?: string; // handle optional field for EIP-1559
  maxPriorityFeePerGas?: string; // handle optional field for EIP-1559
}

export interface TxPoolTransactionsByNonce {
  [nonce: string]: TxPoolTransaction;
}

export interface TxPoolTransactionsByAddressAndNonce {
  [address: string]: TxPoolTransactionsByNonce;
}

export interface TxPoolContent {
  pending: TxPoolTransactionsByAddressAndNonce;
  queued: TxPoolTransactionsByAddressAndNonce;
}

export interface TxPoolContentFrom {
  pending: TxPoolTransactionsByNonce;
  queued: TxPoolTransactionsByNonce;
}

export interface TxPoolStatus {
  pending: string;
  queued: string;
}

/**
 * Provides methods to query pending transactions and pool status.
 */
export class TxPoolImpl implements TxPool {
  /**
   * TransactionPoolService txPoolService
   * @private
   */
  private readonly txPoolService: TransactionPoolService;

  // The poller re-reads the whole pool every interval, so keep each pooled transaction decoded until it leaves.
  private decodedPendingTxs = new Map<string, TxPoolTransaction>();

  /**
   * Creates a new instance of TxPoolImpl.
   *
   * @param transactionPoolService - Service managing the pending transaction pool.
   */
  constructor(transactionPoolService: TransactionPoolService) {
    this.txPoolService = transactionPoolService;
  }

  /**
   * Checks if the Tx Pool API is enabled
   * @public
   */
  static requireTxPoolAPIEnabled(): void {
    if (!ConfigService.get('TXPOOL_API_ENABLED') || !ConfigService.get('ENABLE_TX_POOL')) {
      throw predefined.UNSUPPORTED_METHOD;
    }
  }

  /**
   * Converts a set of RLP-encoded transactions into structured TxPoolTransaction objects.
   *
   * @param rlpTxs - Array of RLP-encoded transactions.
   * @returns Array of decoded and formatted transactions.
   */
  private convertRlpEncodedTxToTransactionPoolTx(rlpTxs: Set<string>): TxPoolTransaction[] {
    const txs: TxPoolTransaction[] = [];

    rlpTxs.forEach((rlpTx: string) => {
      const tx: Transaction = decodeRawTransaction(rlpTx);

      const txPoolTransaction: TxPoolTransaction = {
        blockHash: constants.ZERO_HEX_32_BYTE,
        blockNumber: null,
        transactionIndex: null,
        from: tx.from,
        gas: numberTo0x(tx.gasLimit),
        hash: tx.hash,
        input: tx.data,
        nonce: numberTo0x(tx.nonce),
        to: tx.to,
        value: numberTo0x(tx.value),
        type: numberTo0x(tx.type ?? 0),
        v: tx.signature?.v ? numberTo0x(tx.signature?.v) : null,
        r: tx.signature?.r,
        s: tx.signature?.s,
      } as TxPoolTransaction;

      // include optional EIP-155 and EIP-1559 fields if present
      if (tx.chainId) txPoolTransaction.chainId = numberTo0x(tx.chainId);
      if (tx.gasPrice) txPoolTransaction.gasPrice = numberTo0x(tx.gasPrice);
      if (tx.maxFeePerGas) txPoolTransaction.maxFeePerGas = numberTo0x(tx.maxFeePerGas);
      if (tx.maxPriorityFeePerGas) txPoolTransaction.maxPriorityFeePerGas = numberTo0x(tx.maxPriorityFeePerGas);

      txs.push(txPoolTransaction);
    });

    return txs;
  }

  /**
   * Groups transactions by sender address and nonce.
   *
   * @param txs - Array of transactions to group.
   * @returns Nested map of address - nonce - transaction.
   */
  private groupByAddressAndNonce(txs: TxPoolTransaction[]): TxPoolTransactionsByAddressAndNonce {
    return txs.reduce((acc: TxPoolTransactionsByAddressAndNonce, item: TxPoolTransaction) => {
      const from: string = item.from;
      const nonce: number = Number(item.nonce);

      if (!acc[from]) acc[from] = {};
      acc[from][nonce] = item;

      return acc;
    }, {});
  }

  /**
   * Groups transactions by nonce only.
   *
   * @param txs - Array of transactions to group.
   * @returns Map of nonce - transaction.
   */
  private groupByNonce(txs: TxPoolTransaction[]): TxPoolTransactionsByNonce {
    return txs.reduce((acc: TxPoolTransactionsByNonce, item: TxPoolTransaction) => {
      acc[Number(item.nonce)] = item;
      return acc;
    }, {});
  }

  async pendingTransactions(): Promise<TxPoolTransaction[]> {
    const decoded = new Map<string, TxPoolTransaction>();
    for (const rlpTx of await this.txPoolService.getAllTransactions()) {
      decoded.set(
        rlpTx,
        this.decodedPendingTxs.get(rlpTx) ?? this.convertRlpEncodedTxToTransactionPoolTx(new Set([rlpTx]))[0],
      );
    }
    this.decodedPendingTxs = decoded;
    return [...decoded.values()];
  }

  @rpcMethod
  @rpcParamValidationRules({})
  async content(): Promise<TxPoolContent> {
    TxPoolImpl.requireTxPoolAPIEnabled();

    const rlpTxs = await this.txPoolService.getAllTransactions();
    const txs = this.convertRlpEncodedTxToTransactionPoolTx(rlpTxs);

    return {
      pending: this.groupByAddressAndNonce(txs),
      queued: {},
    };
  }

  @rpcMethod
  @rpcParamValidationRules({
    0: { type: 'address', required: true },
  })
  async contentFrom(address: string): Promise<TxPoolContentFrom> {
    TxPoolImpl.requireTxPoolAPIEnabled();

    const rlpTxs = await this.txPoolService.getTransactions(address);
    const txs = this.convertRlpEncodedTxToTransactionPoolTx(rlpTxs);

    return {
      pending: this.groupByNonce(txs),
      queued: {},
    };
  }

  @rpcMethod
  @rpcParamValidationRules({})
  async status(): Promise<TxPoolStatus> {
    TxPoolImpl.requireTxPoolAPIEnabled();

    const txs = await this.txPoolService.getAllTransactions();
    return {
      pending: numberTo0x(txs.size),
      queued: constants.ZERO_HEX,
    };
  }
}
