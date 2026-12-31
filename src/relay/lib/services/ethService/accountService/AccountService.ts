// SPDX-License-Identifier: Apache-2.0

import { type Logger } from 'pino';

import { ConfigService } from '../../../../../config-service/services';
import { numberTo0x, parseNumericEnvVar } from '../../../../formatters';
import { Utils } from '../../../../utils';
import { type MirrorNodeClient } from '../../../clients';
import type { ICacheClient } from '../../../clients/cache/ICacheClient';
import constants from '../../../constants';
import { type JsonRpcError, predefined } from '../../../errors/JsonRpcError';
import type { RequestDetails } from '../../../types';
import {
  type IMirrorNodeTransactionRecord,
  type ITransfer,
  type LatestBlockNumberTimestamp,
  type MirrorNodeBlock,
} from '../../../types/mirrorNode';
import type { IPendingPoolStatusInfo } from '../../../types/transactionPool';
import { isBlockHash } from '../../../utils/blockParam';
import { type TransactionPoolService } from '../../transactionPoolService/transactionPoolService';
import { WorkersPool } from '../../workersService/WorkersPool';
import { type ICommonService } from '../ethCommonService/ICommonService';
import { type IAccountService } from './IAccountService';

/**
 * Result of resolving a block identifier for balance retrieval.
 *
 * Discriminated on `isLatest` so callers can route without having to re-inspect the
 * resolved block tag:
 *  - `isLatest: true`  → the request targets the chain tip; read the live balance (the caller
 *    already has everything it needs, so no extra fields are carried).
 *  - `isLatest: false` → the request targets a historical (archival) block; read the balance as of
 *    that block. `latestBlock` carries the finality timestamp the historical calculation needs; the
 *    block identifier itself is still the one the caller passed in, so it is not echoed back.
 */
type BalanceBlockResolution = { isLatest: true } | { isLatest: false; latestBlock: LatestBlockNumberTimestamp };

export class AccountService implements IAccountService {
  /**
   * The service used for caching items from requests.
   *
   * @private
   */
  private readonly cacheService: ICacheClient;

  /**
   * The Common Service implementation that contains logic shared by other services.
   *
   * @private
   */
  private readonly common: ICommonService;

  /**
   * @private
   */
  private readonly ethBlockNumberCacheTtlMs = parseNumericEnvVar(
    'ETH_BLOCK_NUMBER_CACHE_TTL_MS',
    'ETH_BLOCK_NUMBER_CACHE_TTL_MS_DEFAULT',
  );

  /**
   * @private
   */
  private readonly ethGetBalanceCacheTtlMs = parseNumericEnvVar(
    'ETH_GET_BALANCE_CACHE_TTL_MS',
    'ETH_GET_BALANCE_CACHE_TTL_MS_DEFAULT',
  );

  /**
   * @private
   */
  private readonly ethGetTransactionCountCacheTtl = parseNumericEnvVar(
    'ETH_GET_TRANSACTION_COUNT_CACHE_TTL',
    'ETH_GET_TRANSACTION_COUNT_CACHE_TTL',
  );

  /**
   * The logger used for logging all output from this class.
   *
   * @private
   */
  private readonly logger: Logger;

  /**
   * @private
   */
  private readonly maxBlockRange = parseNumericEnvVar('MAX_BLOCK_RANGE', 'MAX_BLOCK_RANGE');

  /**
   * The interface through which we interact with the mirror node.
   *
   * @private
   */
  private readonly mirrorNodeClient: MirrorNodeClient;

  /**
   * The interface through which we interact with the transaction pool.
   * @private
   */
  private readonly transactionPoolService: TransactionPoolService;

  /**
   * @constructor
   * @param cacheService
   * @param common
   * @param logger
   * @param mirrorNodeClient
   */
  constructor(
    cacheService: ICacheClient,
    common: ICommonService,
    logger: Logger,
    mirrorNodeClient: MirrorNodeClient,
    transactionPoolService: TransactionPoolService,
  ) {
    this.cacheService = cacheService;
    this.common = common;
    this.logger = logger;
    this.mirrorNodeClient = mirrorNodeClient;
    this.transactionPoolService = transactionPoolService;
  }

  /**
   * Gets the balance of an account as of the given block from the mirror node.
   *
   * @param {string} account The account to get the balance from
   * @param {string} blockNumberOrTagOrHash The block number or tag or hash to get the balance from
   * @param {RequestDetails} requestDetails The request details for logging and tracking
   */
  public async getBalance(
    account: string,
    blockNumberOrTagOrHash: string,
    requestDetails: RequestDetails,
  ): Promise<string> {
    return WorkersPool.run(
      {
        type: 'getBalance',
        account,
        blockNumberOrTagOrHash,
        requestDetails,
      },
      this.mirrorNodeClient,
      this.cacheService,
    );
  }

  /**
   * Resolves whether a block identifier refers to the chain tip ("latest") or a historical
   * (archival) block, returning a discriminated union so callers can route without re-parsing
   * the block tag.
   *
   * The flow is:
   *  1. Resolve the latest block (from cache or the mirror node).
   *  2. Resolve the requested block identifier (hash or number) to a block number.
   *  3. If that block is beyond the latest block, throw `REQUEST_BEYOND_HEAD_BLOCK`. A block within
   *     `LATEST_BLOCK_TOLERANCE` of a cached latest block is first checked against a fresh one from the
   *     mirror node, since the cache can lag by about a block.
   *  4. If that block is within `LATEST_BLOCK_TOLERANCE` of the latest block, treat it as the tip
   *     and return `{ isLatest: true }`.
   *  5. Otherwise return `{ isLatest: false }`, ensuring the latest block timestamp is populated for
   *     the downstream historical balance calculation.
   *
   * @param blockNumberOrTagOrHash the block number or hash to resolve (never `latest`/`pending`;
   *   callers must short-circuit those tags before calling this method)
   * @param requestDetails the request details for logging and tracking
   * @throws {JsonRpcError} `REQUEST_BEYOND_HEAD_BLOCK` when the requested block is beyond the latest block
   */
  public async extractBlockNumberAndTimestamp(
    blockNumberOrTagOrHash: string,
    requestDetails: RequestDetails,
  ): Promise<BalanceBlockResolution> {
    let latestBlock = await this.getLatestBlockFromCacheOrMirror(requestDetails);

    const requestedBlockNumber = isBlockHash(blockNumberOrTagOrHash)
      ? await this.getBlockNumberByHash(blockNumberOrTagOrHash, requestDetails)
      : Number(blockNumberOrTagOrHash);

    if (requestedBlockNumber > Number(latestBlock.blockNumber)) {
      // the cached latest block lags the mirror node by at most about a block, so only a block just past it may exist
      const mayExist = requestedBlockNumber - Number(latestBlock.blockNumber) <= constants.LATEST_BLOCK_TOLERANCE;
      if (latestBlock.timeStampTo === '0' && mayExist) {
        latestBlock = await this.blockNumberTimestamp(constants.ETH_GET_BALANCE, requestDetails);
      }

      const latestBlockNumber = Number(latestBlock.blockNumber);
      if (requestedBlockNumber > latestBlockNumber) {
        throw predefined.REQUEST_BEYOND_HEAD_BLOCK(requestedBlockNumber, latestBlockNumber);
      }
    }

    const blockDiff = Number(latestBlock.blockNumber) - requestedBlockNumber;
    if (blockDiff <= constants.LATEST_BLOCK_TOLERANCE) {
      return { isLatest: true };
    }

    // The request targets an archival block. If the latest block came from cache it only carries the
    // block number (timeStampTo === '0'); fetch the full block so the historical balance calculation
    // has the finality timestamp. This should rarely happen.
    if (latestBlock.timeStampTo === '0') {
      latestBlock = await this.blockNumberTimestamp(constants.ETH_GET_BALANCE, requestDetails);
    }

    return { isLatest: false, latestBlock };
  }

  /**
   * Returns the latest block, preferring the cached block number when available. A cache hit yields
   * only the block number (with `timeStampTo` set to '0' as a sentinel for "not yet fetched");
   * callers that need the timestamp must fetch the full block separately.
   *
   * @param requestDetails the request details for logging and tracking
   * @private
   */
  private async getLatestBlockFromCacheOrMirror(requestDetails: RequestDetails): Promise<LatestBlockNumberTimestamp> {
    const cacheKey = `${constants.CACHE_KEY.ETH_BLOCK_NUMBER}`;
    const blockNumberCached = await this.cacheService.getAsync<string>(cacheKey, constants.ETH_GET_BALANCE);

    if (blockNumberCached) {
      if (this.logger.isLevelEnabled('trace')) {
        this.logger.trace(`returning cached value %s:%s`, cacheKey, JSON.stringify(blockNumberCached));
      }
      return { blockNumber: blockNumberCached, timeStampTo: '0' };
    }

    return this.blockNumberTimestamp(constants.ETH_GET_BALANCE, requestDetails);
  }

  /**
   * @param nextPage
   * @param block
   * @param requestDetails
   * @private
   */
  private async getPagedTransactions(
    nextPage: string,
    block: MirrorNodeBlock,
    requestDetails: RequestDetails,
  ): Promise<IMirrorNodeTransactionRecord[]> {
    let pagedTransactions: IMirrorNodeTransactionRecord[] = [];
    // if we have a pagination link that falls within the block.timestamp.to, we need to paginate to get the transactions for the block.timestamp.to
    const nextPageParams = new URLSearchParams(nextPage.split('?')[1]);
    const nextPageTimeMarker = nextPageParams.get('timestamp');
    // if nextPageTimeMarker is greater than the block.timestamp.to, then we need to paginate to get the transactions for the block.timestamp.to
    if (nextPageTimeMarker && nextPageTimeMarker?.split(':')[1] >= block.timestamp.to) {
      pagedTransactions = await this.mirrorNodeClient.getAccountPaginated(nextPage, requestDetails, block.timestamp.to);
    }
    // if nextPageTimeMarker is less than the block.timestamp.to, then just run the getBalanceAtBlockTimestamp function in this case as well.

    return pagedTransactions;
  }

  /**
   * @param account
   * @param block
   * @param latestBlock
   * @param requestDetails
   */
  async getBalanceAtBlockNumber(
    account: string,
    block: MirrorNodeBlock,
    latestBlock: LatestBlockNumberTimestamp,
    requestDetails: RequestDetails,
  ): Promise<{ balanceFound: boolean; weibars: bigint }> {
    let balanceFound = false;
    let weibars = BigInt(0);
    let mirrorAccount;

    const latestTimestamp = Number(latestBlock.timeStampTo.split('.')[0]);
    const blockTimestamp = Number(block.timestamp.from.split('.')[0]);
    const timeDiff = latestTimestamp - blockTimestamp;
    // The block is NOT from the last 15 minutes, use /balances rest API
    if (timeDiff > constants.BALANCES_UPDATE_INTERVAL) {
      const balance = await this.mirrorNodeClient.getBalanceAtTimestamp(account, requestDetails, block.timestamp.from);
      balanceFound = true;
      if (balance?.balances?.length) {
        weibars = BigInt(balance.balances[0].balance) * BigInt(constants.TINYBAR_TO_WEIBAR_COEF);
      }
    }
    // The block is from the last 15 minutes, therefore the historical balance hasn't been imported in the Mirror Node yet
    else {
      let currentBalance = 0;
      let balanceFromTxs: number;
      mirrorAccount = await this.mirrorNodeClient.getAccount(account, requestDetails, {
        limit: ConfigService.get('MIRROR_NODE_LIMIT_PARAM'),
        transactions: true,
      });
      if (mirrorAccount) {
        if (mirrorAccount.balance) {
          currentBalance = mirrorAccount.balance.balance;
        }

        // The balance in the account is real time, so we simply subtract the transactions to the block.timestamp.to to get a block relevant balance.
        // needs to be updated below.
        const nextPage = mirrorAccount.links?.next;
        if (nextPage) {
          mirrorAccount.transactions = (mirrorAccount.transactions ?? []).concat(
            await this.getPagedTransactions(nextPage, block, requestDetails),
          );
        }

        balanceFromTxs = this.getBalanceAtBlockTimestamp(
          mirrorAccount.account,
          mirrorAccount.transactions ?? [],
          block.timestamp.to,
        );

        balanceFound = true;
        const tinybars = currentBalance - balanceFromTxs;
        if (tinybars < 0) {
          this.logger.warn(
            `Reconstructed a negative balance for account %s at block %s (current: %s, rewound: %s), returning 0`,
            account,
            block.number,
            currentBalance,
            balanceFromTxs,
          );
        }
        weibars = BigInt(Math.max(tinybars, 0)) * BigInt(constants.TINYBAR_TO_WEIBAR_COEF);
      }
    }

    return { balanceFound, weibars };
  }

  /**
   * Get transaction counts associated with an account.
   *
   * While the sender has pending transactions, the pool's own confirmed count is used: it is consistent with the
   * pending count, whereas the Mirror Node nonce may already include a transaction that is still in the pool.
   *
   * Once nothing is pending, that count is only a lower bound. It misses every transaction this pool did not see
   * confirmed (sent through another relay instance, or reflected by the Mirror Node after polling gave up), so the
   * higher of it and the Mirror Node nonce is used. The Mirror Node alone is not enough either: its account nonce
   * may lag behind a transaction the relay already reported as mined.
   *
   * @param {string} address The account address
   * @param {RequestDetails} requestDetails The request details for logging and tracking
   */
  public async getTransactionCounts(address: string, requestDetails: RequestDetails): Promise<IPendingPoolStatusInfo> {
    const [poolConfirmedCount, pendingCount] = await Promise.all([
      this.transactionPoolService.getConfirmedCount(address),
      this.transactionPoolService.getPendingCount(address),
    ]);
    if (poolConfirmedCount != null && pendingCount > 0) {
      return { pendingCount, confirmedCount: poolConfirmedCount, mirrorNodeArtifact: null };
    }

    const accountData = await this.mirrorNodeClient.getAccount(address, requestDetails);
    const toResult = (mirrorNodeCount: number): IPendingPoolStatusInfo => ({
      pendingCount,
      confirmedCount: Math.max(mirrorNodeCount, poolConfirmedCount ?? 0),
      mirrorNodeArtifact: accountData,
    });

    if (!accountData) return toResult(0);
    if (accountData.ethereum_nonce == null) return toResult(1);
    return toResult(Number(accountData.ethereum_nonce));
  }

  /**
   * Gets the number of transactions that have been executed for the given address.
   * This goes to the consensus nodes to determine the ethereumNonce.
   *
   * Queries mirror node for best effort and falls back to consensus node for contracts until HIP 729 is implemented.
   *
   * @param {string} address The account address
   * @param {string} blockNumOrTag Possible values are earliest/pending/latest or hex
   * @param {RequestDetails} requestDetails The request details for logging and tracking
   */
  public async getTransactionCount(
    address: string,
    blockNumOrTag: string,
    requestDetails: RequestDetails,
  ): Promise<string | JsonRpcError> {
    const blockNum = Number(blockNumOrTag);
    if (blockNum === 0 || blockNum === 1) {
      // previewnet and testnet bug have a genesis blockNumber of 1 but non system account were yet to be created
      return constants.ZERO_HEX;
    } else if (this.common.blockTagIsLatestOrPending(blockNumOrTag)) {
      const { confirmedCount, pendingCount } = await this.getTransactionCounts(address, requestDetails);
      return numberTo0x(blockNumOrTag === constants.BLOCK_PENDING ? confirmedCount + pendingCount : confirmedCount);
    } else if (blockNumOrTag === constants.BLOCK_EARLIEST) {
      return await this.getAccountNonceForEarliestBlock(requestDetails);
    } else if (!isNaN(blockNum) && blockNumOrTag.length !== constants.BLOCK_HASH_LENGTH && blockNum > 0) {
      return await this.getAccountNonceForHistoricBlock(address, blockNum, requestDetails);
    } else if (blockNumOrTag.length === constants.BLOCK_HASH_LENGTH && blockNumOrTag.startsWith(constants.EMPTY_HEX)) {
      return await this.getAccountNonceForHistoricBlock(address, blockNumOrTag, requestDetails);
    }

    // return a '-39001: Unknown block' error per api-spec
    throw predefined.UNKNOWN_BLOCK();
  }

  /**
   * Gets the most recent block number and timestamp.to which represents the block finality.
   */
  private async blockNumberTimestamp(
    caller: string,
    requestDetails: RequestDetails,
  ): Promise<LatestBlockNumberTimestamp> {
    const cacheKey = `${constants.CACHE_KEY.ETH_BLOCK_NUMBER}`;

    const blocksResponse = await this.mirrorNodeClient.getLatestBlock(requestDetails);
    const blocks = blocksResponse !== null ? blocksResponse.blocks : null;
    if (Array.isArray(blocks) && blocks.length > 0) {
      const currentBlock = numberTo0x(blocks[0].number);
      const timestamp = blocks[0].timestamp.to;
      const blockTimeStamp: LatestBlockNumberTimestamp = { blockNumber: currentBlock, timeStampTo: timestamp };
      // save the latest block number in cache
      await this.cacheService.set(cacheKey, currentBlock, caller, this.ethBlockNumberCacheTtlMs);

      return blockTimeStamp;
    }

    throw predefined.COULD_NOT_RETRIEVE_LATEST_BLOCK;
  }

  /**
   * Returns the difference between the balance of the account and the transactions summed up to the block number queried.
   * @param account
   * @param transactions
   * @param blockTimestamp
   * @private
   */
  private getBalanceAtBlockTimestamp(
    account: string,
    transactions: IMirrorNodeTransactionRecord[],
    blockTimestamp: string,
  ): number {
    return transactions
      .filter((transaction) => {
        return transaction.consensus_timestamp > blockTimestamp;
      })
      .flatMap((transaction) => {
        return transaction.transfers.filter((transfer: ITransfer) => {
          return transfer.account === account;
        });
      })
      .map((transfer) => {
        return transfer.amount;
      })
      .reduce((total, amount) => {
        return total + amount;
      }, 0);
  }

  /**
   * Resolves a block hash to its block number.
   *
   * @param blockHash the 32 byte block hash to resolve
   * @param requestDetails the request details for logging and tracking
   * @returns the number of the block with that hash
   * @throws {JsonRpcError} `-32001 Requested resource not found` when no block has that hash, as EIP-1898 recommends
   */
  private async getBlockNumberByHash(blockHash: string, requestDetails: RequestDetails): Promise<number> {
    const block = await this.mirrorNodeClient.getBlock(blockHash, requestDetails);
    if (!block) {
      throw predefined.RESOURCE_NOT_FOUND(`block '${blockHash}'.`).asClientError();
    }
    return Number(block.number);
  }

  /**
   * Get nonce for historical block
   * @param address
   * @param blockNumOrHash
   * @param requestDetails
   * @private
   */
  private async getAccountNonceForHistoricBlock(
    address: string,
    blockNumOrHash: number | string,
    requestDetails: RequestDetails,
  ): Promise<string> {
    const isParamBlockNum = typeof blockNumOrHash === 'number';

    if (isParamBlockNum && (blockNumOrHash as number) < 0) {
      throw predefined.UNKNOWN_BLOCK();
    }

    let blockNum: number;
    if (isParamBlockNum) {
      blockNum = blockNumOrHash;
    } else {
      blockNum = await this.getBlockNumberByHash(blockNumOrHash, requestDetails);
    }

    // check if on latest block, if so get latest ethereumNonce from mirror node account API
    const blockResponse = await this.mirrorNodeClient.getLatestBlock(requestDetails); // consider caching error responses
    if (blockResponse == null || blockResponse.blocks.length === 0) {
      throw predefined.UNKNOWN_BLOCK();
    }

    if (blockResponse.blocks[0].number - blockNum <= this.maxBlockRange) {
      return this.getAccountLatestEthereumNonce(address, requestDetails);
    }

    // if valid block number, get block timestamp
    return await this.getAccountNonceFromContractResult(address, blockNum, requestDetails);
  }

  private async getAccountLatestEthereumNonce(address: string, requestDetails: RequestDetails): Promise<string> {
    const accountData = await this.mirrorNodeClient.getAccount(address, requestDetails);
    if (accountData) {
      // with HIP 729 ethereum_nonce should always be 0+ and null. Historical contracts may have a null value as the nonce was not tracked, return default EVM compliant 0x1 in this case
      return accountData.ethereum_nonce != null ? numberTo0x(accountData.ethereum_nonce) : constants.ONE_HEX;
    }

    return constants.ZERO_HEX;
  }

  /**
   * Returns the nonce an address had at a block, from the newest Ethereum transaction it sent up to that block.
   *
   * Hedera-native contract calls (null nonce) and transactions rejected before execution (e.g. `WRONG_NONCE`)
   * do not move the nonce, so they are skipped. Contracts are not covered: their nonce comes from deployments.
   *
   * @param address - The account address
   * @param blockNumOrHash - The block number or hash
   * @param requestDetails - The request details for logging and tracking
   * @returns The nonce as hex, or `0x0` when the address sent no counted transaction up to the block
   */
  private async getAccountNonceFromContractResult(
    address: string,
    blockNumOrHash: string | number,
    requestDetails: RequestDetails,
  ): Promise<string> {
    const block = await this.mirrorNodeClient.getBlock(blockNumOrHash, requestDetails);
    if (block == null) {
      throw predefined.UNKNOWN_BLOCK();
    }

    const latestSent = await this.mirrorNodeClient.getLatestContractResultBySender(
      address,
      block.timestamp.to,
      (result) => result.nonce != null && !Utils.isRejectedDueToHederaSpecificValidation(result),
      requestDetails,
    );
    if (latestSent == null) {
      return constants.ZERO_HEX;
    }

    return numberTo0x(latestSent.nonce + 1);
  }

  /**
   * Get nonce for earliest block
   * @param requestDetails
   * @private
   */
  private async getAccountNonceForEarliestBlock(requestDetails: RequestDetails): Promise<string> {
    const block = await this.mirrorNodeClient.getEarliestBlock(requestDetails);
    if (block == null) {
      throw predefined.INTERNAL_ERROR('No network blocks found');
    }

    if (block.number <= 1) {
      // if the earliest block is the genesis block or 1 , then the nonce is 0 as only system accounts are present
      return constants.ZERO_HEX;
    }

    // note the mirror node may be a partial one, in which case there may be a valid block with number greater 1.
    throw predefined.INTERNAL_ERROR(`Partial mirror node encountered, earliest block number is ${block.number}`);
  }
}
