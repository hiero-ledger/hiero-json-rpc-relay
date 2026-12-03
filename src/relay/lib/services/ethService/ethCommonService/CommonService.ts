// SPDX-License-Identifier: Apache-2.0

import { ContractId } from '@hiero-ledger/sdk';
import * as _ from 'lodash';
import { type Logger } from 'pino';

import { ConfigService } from '../../../../../config-service/services';
import { numberTo0x, parseNumericEnvVar, prepend0x, trimPrecedingZeros } from '../../../../formatters';
import { Utils } from '../../../../utils';
import { type ILogsSizeLimits, isSyntheticContractRecord, MirrorNodeClient } from '../../../clients';
import type { ICacheClient } from '../../../clients/cache/ICacheClient';
import constants from '../../../constants';
import { JsonRpcError, predefined } from '../../../errors/JsonRpcError';
import { MirrorNodeClientError } from '../../../errors/MirrorNodeClientError';
import { SDKClientError } from '../../../errors/SDKClientError';
import { Log } from '../../../model';
import {
  type IAccountInfo,
  type IContractLogsResultsParams,
  type MirrorNodeBlock,
  type MirrorNodeContractLog,
  type MirrorNodeContractResult,
  type RequestDetails,
} from '../../../types';
import { type LogTopic } from '../../../types/requestParams';
import { assertAddressCountWithinLimit, dedupeAddresses } from '../../../utils/addressLimit';
import { isBlockHash } from '../../../utils/blockParam';
import { isRequestAbortedError, throwIfRequestAborted } from '../../../utils/requestAbort';
import { estimateLogsResponseSize } from '../../../utils/responseSizeBudget';
import { WorkersPool } from '../../workersService/WorkersPool';
import { type ICommonService } from './ICommonService';

export type PaymasterAccount = [accountId: string, keyFormat: string, privateKey: string, gasAllowance: number];
export type PaymasterAccountWhitelist = [accountId: string, whitelist: string[]];

/**
 * Create a new Common Service implementation.
 * @param mirrorNodeClient
 * @param logger
 * @param chain
 * @param registry
 * @param cacheService
 */
export class CommonService implements ICommonService {
  /**
   * The LRU cache used for caching items from requests.
   *
   * @private
   */
  private readonly cacheService: ICacheClient;

  /**
   * The interface through which we interact with the mirror node
   * @private
   */
  private readonly mirrorNodeClient: MirrorNodeClient;

  /**
   * The logger used for logging all output from this class.
   * @private
   */
  private readonly logger: Logger;

  /**
   * public constants
   */
  public static readonly latestBlockNumber = 'getLatestBlockNumber';

  /**
   * Slice count that disables parallel timestamp slicing, leaving log retrieval to sequential
   * pagination. This is the behaviour of every multi-block `eth_getLogs` query prior to
   * {@link CommonService.resolveRangeSliceCount}.
   */
  public static readonly SEQUENTIAL_SLICE_COUNT = 1;

  private readonly maxBlockRange = parseNumericEnvVar('MAX_BLOCK_RANGE', 'MAX_BLOCK_RANGE');
  private readonly maxTimestampParamRange = 604800; // 7 days

  /**
   * @private
   */
  private static getLogsBlockRangeLimit(): number {
    return ConfigService.get('ETH_GET_LOGS_BLOCK_RANGE_LIMIT');
  }

  /**
   * A global whitelist of addresses for the main operator if PAYMASTER_ENABLED is set to true.
   *
   * The list is sourced from the `PAYMASTER_WHITELIST` configuration entry and normalized to lowercase to support
   * case-insensitive address comparisons.
   *
   * This structure is introduced for efficient lookup.
   */
  public static readonly PAYMASTER_WHITELIST: string[] = ConfigService.get('PAYMASTER_WHITELIST').map((e) =>
    e.toLowerCase(),
  );

  /**
   * A map of paymaster accounts keyed by their unique account identifier.
   *
   * The map is built from the `PAYMASTER_ACCOUNTS` configuration entry, which is expected to be an array of tuples
   * in the form: `[accountId: string, account: PaymasterAccount]`.
   *
   * This structure is introduced for efficient lookup.
   */
  private static readonly PAYMASTER_ACCOUNTS_MAP: Map<string, PaymasterAccount> = new Map(
    ConfigService.get('PAYMASTER_ACCOUNTS').map(
      (acc) => [acc[0], [acc[0], acc[1], acc[2], Number(acc[3])]] as [string, PaymasterAccount],
    ),
  );

  /**
   * A reverse lookup map that associates whitelisted wallet addresses with their corresponding paymaster account IDs.
   *
   * The map is derived from the `PAYMASTER_ACCOUNTS_WHITELISTS` configuration, which is expected to be an array
   * of tuples: `[accountId: string, whitelist: string[]]`.
   *
   * Each address is normalized to lowercase to ensure case-insensitive matching.
   *
   * This structure is introduced for efficient lookup.
   */
  public static readonly PAYMASTER_ACCOUNTS_WHITELISTS_MAP: Map<string, string> = new Map(
    (ConfigService.get('PAYMASTER_ACCOUNTS_WHITELISTS') as unknown as PaymasterAccountWhitelist[]).flatMap(
      ([accountId, whitelist]) => whitelist.map((addr) => [addr.toLowerCase(), accountId]),
    ),
  );

  constructor(mirrorNodeClient: MirrorNodeClient, logger: Logger, cacheService: ICacheClient) {
    this.mirrorNodeClient = mirrorNodeClient;
    this.logger = logger;
    this.cacheService = cacheService;
  }

  public static blockTagIsLatestOrPendingStrict(tag: string | null): boolean {
    return tag === constants.BLOCK_LATEST || tag === constants.BLOCK_PENDING;
  }

  public blockTagIsLatestOrPending = (tag: string | null | undefined): boolean => {
    return (
      tag == null ||
      tag === constants.BLOCK_LATEST ||
      tag === constants.BLOCK_PENDING ||
      tag === constants.BLOCK_SAFE ||
      tag === constants.BLOCK_FINALIZED
    );
  };

  public async validateBlockRangeAndAddTimestampToParams(
    params: IContractLogsResultsParams,
    fromBlock: string,
    toBlock: string,
    requestDetails: RequestDetails,
    address?: string | string[] | null,
    sliceCountWrapper?: { value: number },
    strictBlockRange: boolean = false,
  ): Promise<boolean> {
    if (this.blockTagIsLatestOrPending(toBlock)) {
      toBlock = constants.BLOCK_LATEST;
    } else {
      const latestBlockNumber: string = await this.getLatestBlockNumber(requestDetails);

      // - When `fromBlock` is not explicitly provided, it defaults to `latest`.
      // - Then if `toBlock` equals `latestBlockNumber`, it means both `toBlock` and `fromBlock` essentially refer to the latest block, so the `MISSING_FROM_BLOCK_PARAM` error is not necessary.
      // - If `toBlock` is explicitly provided and does not equals to `latestBlockNumber`, it establishes a solid upper bound.
      // - If `fromBlock` is missing, indicating the absence of a lower bound, throw the `MISSING_FROM_BLOCK_PARAM` error.
      if (Number(toBlock) !== Number(latestBlockNumber) && !fromBlock) {
        throw predefined.MISSING_FROM_BLOCK_PARAM;
      }

      // Only eth_getLogs rejects a range past the head, since filter polling starts one block past it on purpose.
      if (strictBlockRange && Number(toBlock) > Number(latestBlockNumber)) {
        throw predefined.BLOCK_RANGE_BEYOND_HEAD;
      }
    }

    if (this.blockTagIsLatestOrPending(fromBlock)) {
      fromBlock = constants.BLOCK_LATEST;
    }

    let fromBlockNum: number;
    let toBlockNum;
    params.timestamp = [];

    const fromBlockResponse = await this.getHistoricalBlockResponse(requestDetails, fromBlock, true);
    if (!fromBlockResponse) {
      // A missing fromBlock past the head means fromBlock > toBlock, since toBlock can't be past the head.
      if (strictBlockRange && Number(fromBlock) > Number(await this.getLatestBlockNumber(requestDetails))) {
        throw predefined.REVERSED_BLOCK_RANGE;
      }
      return false;
    }

    params.timestamp.push(`gte:${fromBlockResponse.timestamp.from}`);

    if (fromBlock === toBlock) {
      params.timestamp.push(`lte:${fromBlockResponse.timestamp.to}`);

      // Calculate slice count for parallel timestamp slicing optimization
      if (sliceCountWrapper) {
        sliceCountWrapper.value = Math.ceil(
          fromBlockResponse.count / ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_MAX_LOGS_PER_SLICE'),
        );
      }
    } else {
      fromBlockNum = fromBlockResponse.number;
      const toBlockResponse = await this.getHistoricalBlockResponse(requestDetails, toBlock, true);

      /**
       * If `toBlock` is not provided, the `lte` field cannot be set,
       * resulting in a request to the Mirror Node that includes only the `gte` parameter.
       * Such requests will be rejected, hence causing the whole request to fail.
       * Return false to handle this gracefully and return an empty response to end client.
       */
      if (!toBlockResponse) {
        return false;
      }

      params.timestamp.push(`lte:${toBlockResponse.timestamp.to}`);
      toBlockNum = toBlockResponse.number;

      // Validate timestamp range for Mirror Node requests (maximum: 7 days or 604,800 seconds) to prevent exceeding the limit,
      // as requests with timestamp parameters beyond 7 days are rejected by the Mirror Node.
      const timestampDiff = Number(toBlockResponse.timestamp.to) - Number(fromBlockResponse.timestamp.from);
      if (timestampDiff > this.maxTimestampParamRange) {
        throw predefined.TIMESTAMP_RANGE_TOO_LARGE(
          prepend0x(fromBlockNum.toString(16)),
          fromBlockResponse.timestamp.from,
          prepend0x(toBlockNum.toString(16)),
          toBlockResponse.timestamp.to,
        );
      }

      if (fromBlockNum > toBlockNum) {
        throw strictBlockRange ? predefined.REVERSED_BLOCK_RANGE : predefined.INVALID_BLOCK_RANGE;
      }

      const blockRangeLimit = CommonService.getLogsBlockRangeLimit();
      // Increasing it to more then one address may degrade mirror node performance
      // when addresses contains many log events.
      const isSingleAddress = Array.isArray(address)
        ? address.length === 1
        : typeof address === 'string' && address !== '';
      if (!isSingleAddress && toBlockNum - fromBlockNum > blockRangeLimit) {
        throw predefined.RANGE_TOO_LARGE(blockRangeLimit);
      }

      if (sliceCountWrapper) {
        // The bounds resolved by number above went through getBlock and are cached already.
        const alreadyCachedBlocks: number[] = [];
        if (this.isResolvedThroughBlockNumberCache(fromBlock)) alreadyCachedBlocks.push(fromBlockNum);
        if (this.isResolvedThroughBlockNumberCache(toBlock)) alreadyCachedBlocks.push(toBlockNum);
        sliceCountWrapper.value = await this.resolveRangeSliceCount(
          fromBlockNum,
          toBlockNum,
          requestDetails,
          alreadyCachedBlocks,
        );
      }
    }

    return true;
  }

  /**
   * Whether {@link getHistoricalBlockResponse} resolves this block tag through `getBlock(number)`, which caches the
   * block under its number. Latest-like tags go through the latest block endpoint instead, and hashes are cached
   * under the hash.
   */
  private isResolvedThroughBlockNumberCache(blockNumberOrTag: string): boolean {
    return !this.blockTagIsLatestOrPending(blockNumberOrTag) && blockNumberOrTag.length < 32;
  }

  /**
   * Resolves how many timestamp slices a multi-block log query should be split into.
   *
   * A range has no `count` field of its own, so the transaction count is summed over every block in
   * it. That costs one mirror node request per `MIRROR_NODE_LIMIT_PARAM` blocks and scales with the
   * width of the range rather than with the number of logs in it, so only ranges up to
   * `MIRROR_NODE_TIMESTAMP_SLICING_ENUMERATION_MAX_BLOCKS` wide are measured. The result is capped at
   * `MIRROR_NODE_TIMESTAMP_SLICING_MAX_SLICES`.
   *
   * Wider ranges and every failure mode resolve to {@link CommonService.SEQUENTIAL_SLICE_COUNT},
   * which disables slicing: it is an optimisation, and declining to apply it is always correct.
   *
   * @param fromBlockNumber - Inclusive lower bound block number of the range.
   * @param toBlockNumber - Inclusive upper bound block number of the range.
   * @param requestDetails - Request metadata used for logging and tracing.
   * @param alreadyCachedBlocks - Numbers of blocks already in the per-block cache, which the range fetch skips writing.
   * @returns Number of timestamp slices to use, or `SEQUENTIAL_SLICE_COUNT` to disable slicing.
   * @private
   */
  private async resolveRangeSliceCount(
    fromBlockNumber: number,
    toBlockNumber: number,
    requestDetails: RequestDetails,
    alreadyCachedBlocks: readonly number[] = [],
  ): Promise<number> {
    const maxLogsPerSlice = ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_MAX_LOGS_PER_SLICE');
    const maxSlices = ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_MAX_SLICES');
    const enumerationMaxBlocks = ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_ENUMERATION_MAX_BLOCKS');
    const blocksPerPage = ConfigService.get('MIRROR_NODE_LIMIT_PARAM');

    // Any of these at or below zero makes the slice arithmetic meaningless, so decline to slice rather
    // than divide by zero or clamp the result to nothing.
    if (maxLogsPerSlice < 1 || maxSlices < 1 || enumerationMaxBlocks < 1 || blocksPerPage < 1) {
      this.logger.warn(
        `Timestamp slicing disabled: non-positive slicing configuration (maxLogsPerSlice=%s, maxSlices=%s, enumerationMaxBlocks=%s, blocksPerPage=%s)`,
        maxLogsPerSlice,
        maxSlices,
        enumerationMaxBlocks,
        blocksPerPage,
      );
      return CommonService.SEQUENTIAL_SLICE_COUNT;
    }

    const blocksInRange = toBlockNumber - fromBlockNumber + 1;
    if (blocksInRange > enumerationMaxBlocks) {
      if (this.logger.isLevelEnabled('debug')) {
        this.logger.debug(
          `Timestamp slicing skipped: range of %s blocks exceeds the %s block enumeration limit`,
          blocksInRange,
          enumerationMaxBlocks,
        );
      }
      return CommonService.SEQUENTIAL_SLICE_COUNT;
    }

    // `getPaginatedResults` throws once it reaches its page cap, even when the traversal has already
    // completed, so the cap has to sit one page beyond what the range actually needs.
    const pageMax = Math.ceil(blocksInRange / blocksPerPage) + 1;

    let blocks: MirrorNodeBlock[];
    try {
      blocks = await this.mirrorNodeClient.getBlocksByRange(
        requestDetails,
        fromBlockNumber,
        toBlockNumber,
        pageMax,
        alreadyCachedBlocks,
      );
    } catch (error) {
      if (isRequestAbortedError(error)) throw error;

      this.logger.warn(
        error,
        `Timestamp slicing skipped: unable to fetch blocks %s-%s to size the slices`,
        fromBlockNumber,
        toBlockNumber,
      );
      return CommonService.SEQUENTIAL_SLICE_COUNT;
    }

    const transactionCount = blocks.reduce((total, block) => total + (block.count ?? 0), 0);
    if (transactionCount <= 0) {
      return CommonService.SEQUENTIAL_SLICE_COUNT;
    }

    return Math.min(Math.ceil(transactionCount / maxLogsPerSlice), maxSlices);
  }

  public async validateBlockRange(
    fromBlock: string,
    toBlock: string,
    requestDetails: RequestDetails,
  ): Promise<boolean> {
    let fromBlockNumber: number | null = null;
    let toBlockNumber: number | null = null;

    if (this.blockTagIsLatestOrPending(toBlock)) {
      toBlock = constants.BLOCK_LATEST;
    } else {
      toBlockNumber = Number(toBlock);

      const latestBlockNumber: string = await this.getLatestBlockNumber(requestDetails);

      // - When `fromBlock` is not explicitly provided, it defaults to `latest`.
      // - Then if `toBlock` equals `latestBlockNumber`, it means both `toBlock` and `fromBlock` essentially refer to the latest block, so the `MISSING_FROM_BLOCK_PARAM` error is not necessary.
      // - If `toBlock` is explicitly provided and does not equals to `latestBlockNumber`, it establishes a solid upper bound.
      // - If `fromBlock` is missing, indicating the absence of a lower bound, throw the `MISSING_FROM_BLOCK_PARAM` error.
      if (Number(toBlock) !== Number(latestBlockNumber) && !fromBlock) {
        throw predefined.MISSING_FROM_BLOCK_PARAM;
      }
    }

    if (this.blockTagIsLatestOrPending(fromBlock)) {
      fromBlock = constants.BLOCK_LATEST;
    } else {
      fromBlockNumber = Number(fromBlock);
    }

    // If either or both fromBlockNumber and toBlockNumber are not set, it means fromBlock and/or toBlock is set to latest, involve MN to retrieve their block number.
    if (!fromBlockNumber || !toBlockNumber) {
      const fromBlockResponse = await this.getHistoricalBlockResponse(requestDetails, fromBlock, true);
      const toBlockResponse = await this.getHistoricalBlockResponse(requestDetails, toBlock, true);

      if (fromBlockResponse) {
        fromBlockNumber = fromBlockResponse.number;
      }

      if (toBlockResponse) {
        toBlockNumber = toBlockResponse.number;
      }
    }

    if (fromBlockNumber! > toBlockNumber!) {
      throw predefined.INVALID_BLOCK_RANGE;
    }

    return true;
  }

  /**
   * returns the block response
   * otherwise return undefined.
   *
   * @param requestDetails
   * @param blockNumberOrTagOrHash
   * @param returnLatest
   */
  public async getHistoricalBlockResponse(
    requestDetails: RequestDetails,
    blockNumberOrTagOrHash?: string | null,
    returnLatest: boolean = true,
  ): Promise<MirrorNodeBlock | null> {
    if (!returnLatest && this.blockTagIsLatestOrPending(blockNumberOrTagOrHash)) {
      this.logger.debug(
        `Detected a contradiction between blockNumberOrTagOrHash and returnLatest. The request does not target the latest block, yet blockNumberOrTagOrHash representing latest or pending: returnLatest=%s, blockNumberOrTagOrHash=%s`,
        returnLatest,
        blockNumberOrTagOrHash,
      );
      return null;
    }

    if (blockNumberOrTagOrHash === constants.EMPTY_HEX) {
      this.logger.debug(
        `Invalid input detected in getHistoricalBlockResponse(): blockNumberOrTagOrHash=%s.`,
        blockNumberOrTagOrHash,
      );
      return null;
    }

    const blockNumber = Number(blockNumberOrTagOrHash);
    if (blockNumberOrTagOrHash != null && blockNumberOrTagOrHash.length < 32 && !isNaN(blockNumber)) {
      const latestBlock = await this.getLatestBlockFromMirrorNode(requestDetails);
      if (blockNumber > latestBlock.number + this.maxBlockRange) {
        return null;
      }
    }

    if (blockNumberOrTagOrHash == null || this.blockTagIsLatestOrPending(blockNumberOrTagOrHash)) {
      return await this.getLatestBlockFromMirrorNode(requestDetails);
    }

    if (blockNumberOrTagOrHash === constants.BLOCK_EARLIEST) {
      return await this.mirrorNodeClient.getBlock(0, requestDetails);
    }

    if (blockNumberOrTagOrHash.length < 32) {
      return await this.mirrorNodeClient.getBlock(Number(blockNumberOrTagOrHash), requestDetails);
    }

    return await this.mirrorNodeClient.getBlock(blockNumberOrTagOrHash, requestDetails);
  }

  /**
   * Fetches the latest block from the mirror node.
   *
   * Acts as the single source of truth for "latest" within this service: callers that need either the
   * latest block object or just its number should go through here so the empty/null mirror-node response
   * is handled in one place. The mirror node can transiently return an empty `blocks` array (e.g. right
   * after a network reset, or against a freshly deployed mirror node that has not finished its initial
   * sync); in those cases this method throws `COULD_NOT_RETRIEVE_LATEST_BLOCK` rather than letting an
   * undefined block propagate to callers and crash with a `TypeError`.
   *
   * @param requestDetails - request metadata used for logging and tracing
   * @returns the latest mirror node block
   * @throws {JsonRpcError} `COULD_NOT_RETRIEVE_LATEST_BLOCK` when the mirror node returns no blocks
   */
  private async getLatestBlockFromMirrorNode(requestDetails: RequestDetails): Promise<MirrorNodeBlock> {
    const blocksResponse = await this.mirrorNodeClient.getLatestBlock(requestDetails);
    if (Array.isArray(blocksResponse?.blocks) && blocksResponse.blocks.length > 0) {
      return blocksResponse.blocks[0];
    }

    throw predefined.COULD_NOT_RETRIEVE_LATEST_BLOCK;
  }

  /**
   * Gets the most recent block number from the mirror node (the `latest` block).
   *
   * @param {RequestDetails} requestDetails - Request metadata used for logging and tracing.
   * @returns {Promise<string>} The block number as a 0x-prefixed hexadecimal string (JSON-RPC quantity).
   */
  public async getLatestBlockNumber(requestDetails: RequestDetails): Promise<string> {
    const latestBlock = await this.getLatestBlockFromMirrorNode(requestDetails);
    return numberTo0x(latestBlock.number);
  }

  /**
   * Rethrows an error to the method dispatcher, which logs it at the level its class calls for:
   * client errors at DEBUG, everything else at ERROR with its stack and a summary of the params.
   * Unexpected exceptions are wrapped in INTERNAL_ERROR with the original error as the cause.
   *
   * The error is only logged here at DEBUG, so every layer stays visible at `LOG_LEVEL=debug` while
   * the dispatcher writes the single line that reaches `INFO` and above.
   *
   * @param error - The error to rethrow.
   * @param logMessage - Context for the error, logged at DEBUG.
   * @throws Always.
   */
  public genericErrorHandler(error: unknown, logMessage?: string): void {
    if (isRequestAbortedError(error)) {
      throw error;
    }

    this.logger.debug(error, logMessage ?? 'Rethrowing error to the method dispatcher');

    // preserve the original error and throw to the upper layer
    if (error instanceof JsonRpcError || error instanceof SDKClientError || error instanceof MirrorNodeClientError) {
      throw error;
    }
    throw predefined.INTERNAL_ERROR((error as Error).message.toString(), error);
  }

  public async validateBlockHashAndAddTimestampToParams(
    params: IContractLogsResultsParams,
    blockHash: string,
    requestDetails: RequestDetails,
    sliceCountWrapper?: { value: number },
  ): Promise<boolean> {
    try {
      const block = await this.mirrorNodeClient.getBlock(blockHash, requestDetails);
      if (block) {
        params.timestamp = [`gte:${block.timestamp.from}`, `lte:${block.timestamp.to}`];

        // Calculate slice count for parallel timestamp slicing optimization
        if (sliceCountWrapper) {
          sliceCountWrapper.value = Math.ceil(
            block.count / ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_MAX_LOGS_PER_SLICE'),
          );
        }
      } else {
        return false;
      }
    } catch (e) {
      if (e instanceof MirrorNodeClientError && e.isNotFound()) {
        return false;
      }

      throw e;
    }

    return true;
  }

  /**
   * @param params
   * @param topics
   */
  public addTopicsToParams(params: IContractLogsResultsParams, topics: LogTopic[] | null): void {
    const topicParams = params as Record<string, string | string[]>;
    if (topics) {
      if (topics.length > constants.LOG_TOPICS_MAX_POSITIONS) {
        throw predefined.INVALID_PARAMETER(
          'topics',
          `A maximum of ${constants.LOG_TOPICS_MAX_POSITIONS} topic positions are allowed`,
        );
      }

      const maxSubTopics = ConfigService.get('ETH_GET_LOGS_SUB_TOPICS_LIMIT');
      for (let i = 0; i < topics.length; i++) {
        const topic = topics[i];
        if (!_.isNil(topic)) {
          if (Array.isArray(topic)) {
            if (topic.length > maxSubTopics) {
              throw predefined.INVALID_PARAMETER(i, `Topic ${i} exceeds maximum nested length of ${maxSubTopics}`);
            }
            const trimmedTopics = topic.map((t: string, j: number) => {
              const trimmed = trimPrecedingZeros(t);
              if (trimmed === null) {
                throw predefined.INVALID_PARAMETER(i, `Topic ${i}[${j}] is not a valid hex string`);
              }
              return trimmed;
            });
            topicParams[`topic${i}`] = trimmedTopics;
          } else {
            const trimmed = trimPrecedingZeros(topic);
            if (trimmed === null) {
              throw predefined.INVALID_PARAMETER(i, `Topic ${i} is not a valid hex string`);
            }
            topicParams[`topic${i}`] = trimmed;
          }
        }
      }
    }
  }

  /**
   * Retrieves logs for one or more contract addresses with optional parallel timestamp slicing.
   *
   * @param address - Single address or array of addresses to fetch logs for
   * @param params - Query parameters including timestamp range
   * @param requestDetails - Request details for logging and tracking
   * @param sliceCount - Number of timestamp slices for parallel fetching. Default is 1 (sequential mode).
   * @param limits - Optional size limits of the `eth_getLogs` call, shared by all addresses
   * @returns Sorted array of logs from all specified addresses
   */
  public async getLogsByAddress(
    address: string | string[],
    params: IContractLogsResultsParams,
    requestDetails: RequestDetails,
    sliceCount: number = 1,
    limits?: ILogsSizeLimits,
  ): Promise<MirrorNodeContractLog[]> {
    throwIfRequestAborted(requestDetails);

    // Dedupe case-insensitively so a repeated address is fetched from the Mirror Node once, and so identical
    // logs are not returned twice in the flattened response.
    const addresses = dedupeAddresses(address);
    // One limiter for all addresses, so the call as a whole stays within MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY.
    // With the log request limit disabled, every address gets its own limiter, as before the limit was added.
    const callLimiter = MirrorNodeClient.isLogsRequestLimitEnabled()
      ? MirrorNodeClient.createLogsCallLimiter()
      : undefined;
    const logPromises = addresses.map(async (addr) => {
      throwIfRequestAborted(requestDetails);
      return this.mirrorNodeClient.getContractResultsLogsByAddress(
        addr,
        requestDetails,
        sliceCount,
        params,
        undefined,
        limits,
        callLimiter,
      );
    });

    const logResults = await Promise.all(logPromises);
    const logs = logResults.flatMap((logResult) => (logResult ? logResult : []));
    logs.sort((a: MirrorNodeContractLog, b: MirrorNodeContractLog) => {
      return a.timestamp >= b.timestamp ? 1 : -1;
    });

    return logs;
  }

  /**
   * Retrieves logs matching the given Mirror Node query params and converts them to `eth_getLogs` entries.
   *
   * @param address - Optional single address or array of addresses to filter by
   * @param params - Query parameters including timestamp range and topics
   * @param requestDetails - Request details for logging and tracking
   * @param sliceCount - Number of timestamp slices for parallel fetching. Default is 1 (sequential mode).
   * @param limits - Optional size limits of the `eth_getLogs` call
   * @returns The logs, sorted by timestamp
   */
  public async getLogsWithParams(
    address: string | string[] | null,
    params: IContractLogsResultsParams,
    requestDetails: RequestDetails,
    sliceCount: number = 1,
    limits?: ILogsSizeLimits,
  ): Promise<Log[]> {
    const EMPTY_RESPONSE: Log[] = [];

    let logResults: MirrorNodeContractLog[];
    if (address) {
      logResults = await this.getLogsByAddress(address, params, requestDetails, sliceCount, limits);
    } else {
      logResults = await this.mirrorNodeClient.getContractResultsLogsWithRetry(
        requestDetails,
        sliceCount,
        params,
        undefined,
        limits,
      );
    }

    if (!logResults) {
      return EMPTY_RESPONSE;
    }

    const logs: Log[] = [];
    for (const log of logResults as MirrorNodeContractLog[]) {
      logs.push(Log.fromMirrorNodeContractLog(log));
    }

    return logs;
  }

  public async getLogs(
    blockHash: string | null,
    fromBlock: string | 'latest',
    toBlock: string | 'latest',
    address: string | string[] | null,
    topics: LogTopic[] | null,
    requestDetails: RequestDetails,
    strictBlockRange: boolean = false,
  ): Promise<Log[]> {
    // Bound the address fan-out before dispatching to the worker, so an oversized array is rejected up front.
    assertAddressCountWithinLimit(address);

    const logs: Log[] = await WorkersPool.run(
      {
        type: 'getLogs',
        blockHash,
        fromBlock,
        toBlock,
        address,
        topics,
        requestDetails,
        strictBlockRange,
      },
      this.mirrorNodeClient,
      this.cacheService,
    );

    // A worker thread cannot reach the request's share, so its pages were not counted; count the result here.
    if (ConfigService.get('WORKERS_POOL_ENABLED')) {
      requestDetails.responseMemoryShare?.consume(estimateLogsResponseSize(logs));
    }

    return logs;
  }

  public async resolveEvmAddress(
    address: string | null,
    requestDetails: RequestDetails,
    searchableTypes = [constants.TYPE_CONTRACT, constants.TYPE_TOKEN, constants.TYPE_ACCOUNT],
  ): Promise<string | null> {
    if (!address) return address;

    const entity = await this.mirrorNodeClient.resolveEntityType(
      address,
      constants.ETH_GET_CODE,
      requestDetails,
      searchableTypes,
      0,
    );
    let resolvedAddress = address;
    if (
      entity &&
      (entity.type === constants.TYPE_CONTRACT || entity.type === constants.TYPE_ACCOUNT) &&
      entity.entity?.evm_address
    ) {
      resolvedAddress = entity.entity.evm_address;
    }

    return resolvedAddress;
  }

  /**
   * Tells whether a contract result deployed the contract it executed, since block-stream mirror nodes leave
   * `created_contract_ids` empty.
   *
   * @param contractResult - The contract result to check.
   * @param requestDetails - The request details for logging and tracking.
   * @returns True when the transaction deployed the contract in `contract_id`.
   */
  public async isContractDeployment(
    contractResult: MirrorNodeContractResult,
    requestDetails: RequestDetails,
  ): Promise<boolean> {
    // Record-stream imports list the created contracts, so trust the list whenever it is filled.
    if (contractResult.created_contract_ids?.length) {
      return contractResult.created_contract_ids.includes(contractResult.contract_id);
    }

    // A failed, synthetic or contract-less transaction deployed nothing, so skip the lookup.
    if (
      contractResult.status !== constants.ONE_HEX ||
      !contractResult.contract_id ||
      isSyntheticContractRecord(contractResult)
    ) {
      return false;
    }

    // The mirror node reports a deployment's `to` as its contract's long-zero address, so any other `to` is a call.
    const longZeroAddress = prepend0x(ContractId.fromString(contractResult.contract_id).toEvmAddress());
    if (contractResult.to && contractResult.to.toLowerCase() !== longZeroAddress) {
      return false;
    }

    // Record files list deployments in created_contract_ids (on mainnet since late 2021), so trust an empty list there
    // as the relay always has.
    const block = await this.mirrorNodeClient.getBlock(contractResult.block_hash, requestDetails);
    if (block?.name?.includes('.rcd')) {
      return false;
    }

    // A deployment has a contract-create record for its contract, either the transaction itself or one of its children.
    const records = await this.mirrorNodeClient.getTransactionRecordsByTimestamp(
      contractResult.timestamp,
      requestDetails,
    );
    return records.some(
      (record) =>
        record.name === constants.CONTRACT_CREATE_TRANSACTION_NAME && record.entity_id === contractResult.contract_id,
    );
  }

  /**
   * Retrieves the current network gas price in weibars from the mirror node.
   *
   * This method fetches network fees from the mirror node for a specific timestamp (if provided)
   * and converts the gas price from tinybars to weibars for Ethereum compatibility.
   *
   * If the fee schedule at the given timestamp has no `EthereumTransaction` price, the network's earliest
   * recorded price is returned.
   *
   * @param {RequestDetails} requestDetails - The details of the request for logging and tracking
   * @param {string} [timestamp] - Optional timestamp to get historical gas prices
   * @returns {Promise<number>} The gas price in weibars
   * @throws {Error} If the gas price cannot be estimated
   */
  public async getGasPriceInWeibars(requestDetails: RequestDetails, timestamp?: string): Promise<number> {
    const networkFees = await this.mirrorNodeClient.getNetworkFees(requestDetails, timestamp, undefined);

    if (networkFees && Array.isArray(networkFees.fees)) {
      const ethereumTransactionTypeFee = networkFees.fees.find(
        ({ transaction_type }: { transaction_type: string }) => transaction_type === 'EthereumTransaction',
      );

      if (ethereumTransactionTypeFee?.gas) {
        // convert tinyBars into weiBars and return the value
        return ethereumTransactionTypeFee.gas * constants.TINYBAR_TO_WEIBAR_COEF;
      }
    }

    // Fee schedules before the network's first EthereumTransaction price have none
    const earliestGasPriceTinybars = constants.EARLIEST_GAS_PRICE_TINYBARS_BY_CHAIN_ID[ConfigService.get('CHAIN_ID')];

    if (timestamp && earliestGasPriceTinybars) {
      return earliestGasPriceTinybars * constants.TINYBAR_TO_WEIBAR_COEF;
    }

    throw predefined.INTERNAL_ERROR('Failed to retrieve gas price from network fees');
  }

  /**
   * Retrieves the current network gas price in weibars.
   *
   * @returns {Promise<string>} The current gas price in weibars as a hexadecimal string.
   * @throws Will throw an error if unable to retrieve the gas price.
   * @param requestDetails
   */
  public async gasPrice(requestDetails: RequestDetails): Promise<string> {
    try {
      const gasPrice = Utils.addPercentageBufferToGasPrice(await this.getGasPriceInWeibars(requestDetails));

      return numberTo0x(gasPrice);
    } catch (error) {
      throw this.genericErrorHandler(error, `Failed to retrieve gasPrice`);
    }
  }

  /**
   * Translates a block tag into a number. 'latest', 'pending', and null are the most recent block, 'earliest' is 0, numbers become numbers.
   *
   * @param tag null, a number, or 'latest', 'pending', or 'earliest'
   * @param requestDetails
   * @private
   */
  public async translateBlockTag(tag: string | null, requestDetails: RequestDetails): Promise<number> {
    if (this.blockTagIsLatestOrPending(tag)) {
      return Number(await this.getLatestBlockNumber(requestDetails));
    } else if (tag === constants.BLOCK_EARLIEST) {
      return 0;
    } else {
      return Number(tag);
    }
  }

  private isBlockTagEarliest = (tag: string): boolean => {
    return tag === constants.BLOCK_EARLIEST;
  };

  private isBlockTagFinalized = (tag: string): boolean => {
    return (
      tag === constants.BLOCK_FINALIZED ||
      tag === constants.BLOCK_LATEST ||
      tag === constants.BLOCK_PENDING ||
      tag === constants.BLOCK_SAFE
    );
  };

  private isBlockNumValid = (num: string): boolean => {
    return /^0[xX]([1-9A-Fa-f]+[0-9A-Fa-f]{0,13}|0)$/.test(num) && Number.MAX_SAFE_INTEGER >= Number(num);
  };

  public isBlockParamValid = (tag: string | null): boolean => {
    return (
      tag == null ||
      this.isBlockTagEarliest(tag) ||
      this.isBlockTagFinalized(tag) ||
      this.isBlockNumValid(tag) ||
      isBlockHash(tag)
    );
  };

  /**
   * Tries to get the account with the given address from the cache,
   * if not found, it fetches it from the mirror node.
   *
   * @param {string} address the address of the account
   * @param {RequestDetails} requestDetails the request details for logging and tracking
   * @returns {Promise<IAccountInfo | null>} the account (if such exists for the given address)
   */
  public async getAccount(address: string, requestDetails: RequestDetails): Promise<IAccountInfo | null> {
    const key = `${constants.CACHE_KEY.ACCOUNT}_${address}`;
    let account = await this.cacheService.getAsync<IAccountInfo | null>(key, constants.ETH_ESTIMATE_GAS);
    if (!account) {
      account = await this.mirrorNodeClient.getAccount(address, requestDetails);
      await this.cacheService.set(key, account, constants.ETH_ESTIMATE_GAS);
    }
    return account;
  }

  public async getCurrentGasPriceForBlock(blockHash: string, requestDetails: RequestDetails): Promise<string> {
    const block = await this.mirrorNodeClient.getBlock(blockHash, requestDetails);
    const timestampDecimalString = block ? block.timestamp.from.split('.')[0] : '';
    const gasPriceForTimestamp = await this.getGasPriceInWeibars(requestDetails, timestampDecimalString);

    return numberTo0x(gasPriceForTimestamp);
  }

  /**
   * Builds an EIP-7702 delegation designator pointing at the given system-contract
   * address, per HIP-1340. The relay returns this 23-byte value from `eth_getCode`
   * for HTS token and HSS schedule facade addresses, replacing the previous
   * hand-rolled proxy bytecode.
   *
   * @param systemContractAddress 20-byte hex address (with or without `0x` prefix)
   *   of the target system contract (e.g. HTS at 0x167, HSS at 0x16b).
   * @returns `0xef0100` || 20-byte system contract address.
   */
  public static getDelegationDesignator(systemContractAddress: string): string {
    const trimmed = systemContractAddress.toLowerCase().replace(/^0x/, '');
    return `${constants.EOA_DELEGATION_DESIGNATOR_PREFIX}${trimmed}`;
  }

  /**
   * Determines whether a transaction can be subsidized by a dedicated paymaster
   * and returns the corresponding paymaster information if eligible.
   *
   * The method performs the following checks in order:
   * 1. If a specific paymaster is mapped to the given `toAddress` in the `PAYMASTER_ACCOUNTS_WHITELISTS_MAP`,
   *    the corresponding account details are retrieved from `PAYMASTER_ACCOUNTS_MAP` and returned. A specific paymaster
   *    can NOT be used for contract deployment.
   * 2. If the default paymaster feature is enabled and the provided `toAddress` is whitelisted (or a wildcard `*`
   *    is present), it returns the main operator paymaster configuration.
   *
   * @param toAddress - The destination address of the transaction. If `null`, it is assumed to be a contract deployment.
   *
   * @returns An object containing:
   * - `accountId`: The paymaster account ID to be used for subsidizing gas.
   * - `gasAllowance`: The maximum gas allowance (in HBAR) provided by the paymaster.
   *
   * Returns `null` if the transaction is not eligible for paymaster subsidization.
   */
  public static getPaymasterIfTxCanBeSubsidized(
    toAddress: string | null,
  ): { accountId: string; gasAllowance: number } | null {
    // handle paymaster accounts
    if (toAddress) {
      const paymasterAccountId = CommonService.PAYMASTER_ACCOUNTS_WHITELISTS_MAP.get(
        prepend0x(toAddress.toLowerCase()),
      );
      if (paymasterAccountId) {
        const paymasterAccount = CommonService.PAYMASTER_ACCOUNTS_MAP.get(paymasterAccountId);
        if (paymasterAccount) {
          const [accountId, , , gasAllowance] = paymasterAccount;
          return {
            accountId,
            gasAllowance,
          };
        }
      }
    }

    // handle default paymaster functionality
    if (ConfigService.get('PAYMASTER_ENABLED')) {
      if (
        CommonService.PAYMASTER_WHITELIST.includes('*') ||
        (toAddress && CommonService.PAYMASTER_WHITELIST.includes(prepend0x(toAddress.toLowerCase())))
      ) {
        return {
          accountId: ConfigService.get('OPERATOR_ID_MAIN')!,
          gasAllowance: ConfigService.get('MAX_GAS_ALLOWANCE_HBAR')!,
        };
      }
    }

    return null;
  }
}
