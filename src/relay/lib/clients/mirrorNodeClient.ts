// SPDX-License-Identifier: Apache-2.0

// Side-effect import: configures the json-bigint bignumber.js instance before any response is parsed.
import '../bigNumberConfig';

import Axios, {
  AxiosError,
  type AxiosInstance,
  type AxiosRequestConfig,
  type AxiosResponse,
  type AxiosResponseHeaders,
  type AxiosResponseTransformer,
  type InternalAxiosRequestConfig,
} from 'axios';
import axiosRetry, { type IAxiosRetryConfig } from 'axios-retry';
import { install as betterLookupInstall } from 'better-lookup';
import http from 'http';
import https from 'https';
import JSONBigInt from 'json-bigint';
import { performance } from 'perf_hooks';
import type { Logger } from 'pino';
import { type Counter, type Gauge, type Histogram, type Registry } from 'prom-client';
import { isMainThread } from 'worker_threads';

import { ConfigService } from '../../../config-service/services';
import { logsRequestLimitPerThread } from '../../../config-service/services/logsRequestLimit';
import { METRICS, MetricsFactory } from '../../../metrics';
import { formatTransactionId } from '../../formatters';
import { Utils } from '../../utils';
import { isClientHttpStatus } from '../errors/errorClassification';
import { JsonRpcError, predefined } from '../errors/JsonRpcError';
import { MirrorNodeClientError } from '../errors/MirrorNodeClientError';
import { DisabledTransactionTimestampIndex } from '../services/transactionTimestampIndexService/TransactionTimestampIndexFactory';
import { WorkersPool } from '../services/workersService/WorkersPool';
import {
  type IAccountRequestParams,
  type IContractCallRequest,
  type IContractCallResponse,
  type IContractLogsResultsParams,
  type IContractResultsParams,
  type ILimitOrderParams,
  type IMirrorNodeTransactionRecord,
  type ITimestamp,
  type ITransactionRecordMetric,
  type MirrorNodeContractLog,
  MirrorNodeTransactionRecord,
  RequestDetails,
} from '../types';
import { type ITransactionTimestampIndex } from '../types/ITransactionTimestampIndex';
import type {
  ContractAction,
  IAccountBalancesPage,
  IAccountInfo,
  IContractStatePage,
  IMirrorNodeContract,
  IMirrorNodeEntity,
  IMirrorNodeLinks,
  INetworkExchangeRate,
  INetworkFees,
  ITransactionsPage,
  MirrorNodeBlock,
  MirrorNodeBlocksPage,
  MirrorNodeContractResult,
  MirrorNodeContractResultDetails,
  MirrorNodeContractResultsPage,
  QueryParamObject,
  QueryParamValue,
} from '../types/mirrorNode';
import { ConcurrencyLimiter, type ReleasePermit } from '../utils/concurrencyLimiter';
import {
  getRequestAbortSignal,
  isRequestAborted,
  throwIfRequestAborted,
  waitUnlessAborted,
} from '../utils/requestAbort';
import { estimateLogsResponseSize, ResponseSizeBudget } from '../utils/responseSizeBudget';
import constants from './../constants';
import type { ICacheClient } from './cache/ICacheClient';
import { attemptSocketOf, attemptTimingsOf, type HttpAttemptTimings, timeRequestsOf } from './mirrorNodeHttpTimings';
import type { IOpcodesResponse } from './models/IOpcodesResponse';
import type { IPrestateResponse } from './models/IPrestateResponse';
type REQUEST_METHODS = 'GET' | 'POST';
type MirrorCounterName =
  | 'requests'
  | 'retries'
  | 'timeouts'
  | 'timeoutRetries'
  | 'logSliceFailures'
  | 'logSequentialFallbacks'
  | 'logAddressFetches'
  | 'blockRangeCacheWrites'
  | 'blockCacheHits';

/**
 * A block as stored in the per-block cache. `_src` is set only on entries written by
 * {@link MirrorNodeClient.getBlocksByRange}, so a later cache hit can be attributed to the range fetch.
 */
type CachedMirrorNodeBlock = MirrorNodeBlock & { _src?: typeof MirrorNodeClient.BLOCK_CACHE_SOURCE_RANGE };

/**
 * Optional per-page hooks of {@link MirrorNodeClient.getPaginatedResults}.
 */
interface IPaginationOptions<T> {
  /** Called with the items of every page as soon as it arrives; may throw to stop the pagination. */
  onPage?: (items: T[]) => void;
  /** Upper bound, in bytes, of a single page body; a larger page is stopped while it downloads. */
  maxPageBytes?: number;
  /** Hands pages only to `onPage` instead of collecting them, so each page can be freed once handled. */
  discardPages?: boolean;
}

/**
 * Limits applied while fetching the logs of one `eth_getLogs` call.
 */
export interface ILogsSizeLimits {
  /** Charged with the estimated JSON size of every page, shared by all slices and addresses of the call. */
  budget: ResponseSizeBudget;
  /** Upper bound, in bytes, of a single Mirror Node log page body. */
  maxPageBytes: number;
}

/**
 * Whether a Mirror Node contract-result / log record is "immature" - the block linkage is not (yet)
 * populated, so the record cannot be placed in a block.
 *
 * Immaturity is normally transient (the Mirror Node has not finished ingesting the block) and is polled
 * away by the retry helpers. It is permanent for a transaction that was rejected before execution
 * (e.g. `WRONG_NONCE`): it never lands in a block, so these fields never fill in. The retry helpers
 * skip polling for a record they can already identify as such - see
 * {@link Utils.isRejectedDueToHederaSpecificValidation}.
 *
 * @param record - The contract result or log record to classify; null/undefined is not immature.
 * @param logger - Logger instance.
 * @returns True when `transaction_index`, `block_number`, or `block_hash` is unpopulated.
 */
export const isImmatureContractRecord = (
  record:
    { transaction_index?: number | null; block_number?: number | null; block_hash?: string | null } | null | undefined,
  logger: Logger,
): boolean => {
  const isImmature =
    record != null &&
    (record.transaction_index == null || record.block_number == null || record.block_hash === constants.EMPTY_HEX);

  if (isImmature) {
    logger.debug(`Immature record detected: %s`, JSON.stringify(record));
  }

  return isImmature;
};

/**
 * Whether a Mirror Node contract-result record belongs to a child transaction (one with a parent, e.g. an
 * HTS system-contract call made from within an ethereum transaction) rather than to a top-level one.
 *
 * Ethereum has no notion of a child transaction: an inner call has no hash and no receipt of its own, so
 * these records are reported as not found rather than as a rejection.
 *
 * Relies on the Mirror Node `child` flag (v0.166+). The record shape alone cannot tell a child apart from a
 * HAPI-submitted CONTRACTCALL/CONTRACTCREATE: both carry a transaction index and neither carries an
 * ethereum nonce or signature. Without the flag (older Mirror Nodes) no record is treated as a child.
 *
 * @param record - The contract result record to classify; null/undefined is not a child record.
 * @returns True when the Mirror Node flags the record as a child.
 */
export const isChildContractRecord = (record?: { child?: boolean } | null): boolean => record?.child === true;

/**
 * Whether a Mirror Node contract-result record is synthetic: fabricated for a native Hedera transaction
 * (CRYPTOTRANSFER, TOKENMINT and the like) that never reached the EVM, so it has no gas limit.
 *
 * HAPI-submitted CONTRACTCALL records carry no ethereum signature either, but they did execute and are
 * resolvable by hash, so they are not synthetic.
 */
export const isSyntheticContractRecord = (
  record?: {
    gas_limit?: number | null;
    nonce?: number | null;
    v?: number | null;
    r?: string | null;
    s?: string | null;
  } | null,
): boolean =>
  record != null &&
  record.gas_limit === 0 &&
  record.nonce == null &&
  record.v == null &&
  record.r == null &&
  record.s == null;

export class MirrorNodeClient {
  private static readonly GET_BLOCK_ENDPOINT = 'blocks/';
  private static readonly GET_BLOCKS_ENDPOINT = 'blocks';
  private static readonly GET_TOKENS_ENDPOINT = 'tokens';
  private static readonly GET_SCHEDULES_ENDPOINT = 'schedules';
  private static readonly ADDRESS_PLACEHOLDER = '{address}';
  private static readonly GET_BALANCE_ENDPOINT = 'balances';
  private static readonly TIMESTAMP_PLACEHOLDER = '{timestamp}';
  private static readonly GET_CONTRACT_ENDPOINT = 'contracts/';
  private static readonly CONTRACT_RESULT_LOGS_PROPERTY = 'logs';
  private static readonly CONTRACT_ID_PLACEHOLDER = '{contractId}';
  private static readonly ACCOUNT_TRANSACTIONS_PROPERTY = 'transactions';
  private static readonly CONTRACT_CALL_ENDPOINT = 'contracts/call';
  private static readonly GET_ACCOUNTS_BY_ID_ENDPOINT = 'accounts/';
  private static readonly GET_NETWORK_FEES_ENDPOINT = 'network/fees';
  private static readonly GET_TRANSACTIONS_ENDPOINT = 'transactions';
  private static readonly TRANSACTION_ID_PLACEHOLDER = '{transactionId}';
  private static readonly GET_CONTRACT_RESULT_ENDPOINT = 'contracts/results/';
  private static readonly GET_CONTRACT_RESULTS_ENDPOINT = 'contracts/results';
  private static readonly GET_NETWORK_EXCHANGERATE_ENDPOINT = 'network/exchangerate';
  private static readonly GET_CONTRACT_RESULT_LOGS_ENDPOINT = 'contracts/results/logs';
  private static readonly CONTRACT_ADDRESS_STATE_ENDPOINT = `contracts/${MirrorNodeClient.ADDRESS_PLACEHOLDER}/state`;
  private static readonly GET_CONTRACT_RESULTS_BY_ADDRESS_ENDPOINT = `contracts/${MirrorNodeClient.ADDRESS_PLACEHOLDER}/results`;
  private static readonly GET_TRANSACTIONS_ENDPOINT_TRANSACTION_ID = `transactions/${MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER}`;
  private static readonly GET_CONTRACTS_RESULTS_ACTIONS = `contracts/results/${MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER}/actions`;
  private static readonly GET_CONTRACTS_RESULTS_OPCODES = `contracts/results/${MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER}/opcodes`;
  private static readonly GET_CONTRACTS_RESULTS_PRESTATE = `contracts/results/${MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER}/prestate`;
  private static readonly GET_CONTRACT_RESULT_LOGS_BY_ADDRESS_ENDPOINT = `contracts/${MirrorNodeClient.ADDRESS_PLACEHOLDER}/results/logs`;
  private static readonly GET_CONTRACT_RESULTS_DETAILS_BY_CONTRACT_ID_ENDPOINT = `contracts/${MirrorNodeClient.CONTRACT_ID_PLACEHOLDER}/results/${MirrorNodeClient.TIMESTAMP_PLACEHOLDER}`;
  private static readonly GET_CONTRACT_RESULTS_DETAILS_BY_ADDRESS_AND_TIMESTAMP_ENDPOINT = `contracts/${MirrorNodeClient.ADDRESS_PLACEHOLDER}/results/${MirrorNodeClient.TIMESTAMP_PLACEHOLDER}`;
  private readonly MIRROR_NODE_RETRY_DELAY = ConfigService.get('MIRROR_NODE_RETRY_DELAY');
  private readonly MIRROR_NODE_REQUEST_RETRY_COUNT = ConfigService.get('MIRROR_NODE_REQUEST_RETRY_COUNT');

  // GET endpoints served by the mirror node web3 module rather than the REST one, despite their REST-looking paths.
  private static readonly WEB3_GET_PATH_LABELS: ReadonlySet<string> = new Set([
    MirrorNodeClient.GET_CONTRACTS_RESULTS_OPCODES,
    MirrorNodeClient.GET_CONTRACTS_RESULTS_PRESTATE,
  ]);

  /**
   * Path labels of the log endpoints whose requests share {@link MirrorNodeClient.logsRequestLimiter}.
   */
  private static readonly LOGS_PATH_LABELS: ReadonlySet<string> = new Set([
    MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_ENDPOINT,
    MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_BY_ADDRESS_ENDPOINT,
  ]);

  /**
   * Limits the Mirror Node log requests in flight at once across every call, address and client of this thread,
   * since the per-call cap of {@link MirrorNodeClient.createLogsCallLimiter} does not bound their total.
   */
  private static readonly logsRequestLimiter = new ConcurrencyLimiter(() => MirrorNodeClient.logsRequestLimit());

  /**
   * Creates the limiter of one log retrieval (an `eth_getLogs` call, or the logs of one block): it caps, at
   * `MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY`, how many timestamp slices and address fetches the retrieval runs at
   * once across all of its addresses. A single retrieval then cannot take every permit of
   * {@link MirrorNodeClient.logsRequestLimiter} and keep the other retrievals waiting behind its whole backlog.
   *
   * @returns A new limiter, to be shared by every address of the retrieval.
   */
  static createLogsCallLimiter(): ConcurrencyLimiter {
    return new ConcurrencyLimiter(() => ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY'));
  }

  /**
   * Reports whether the log request limit is enabled. `MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS` of 0, the
   * default while the limit is being tested, disables both the process-wide limit and the per-call cap shared
   * by the addresses of a call, which restores the previous per-address `MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY`.
   *
   * @returns `true` when `MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS` is greater than 0.
   */
  static isLogsRequestLimitEnabled(): boolean {
    return ConfigService.get('MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS') > 0;
  }

  /**
   * Returns this thread's share of `MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS`; see {@link logsRequestLimitPerThread}.
   *
   * @returns The maximum number of log requests this thread may have in flight, at least 1, or 0 when the limit
   *   is disabled.
   */
  static logsRequestLimit(): number {
    return logsRequestLimitPerThread(
      ConfigService.get('MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS'),
      ConfigService.get('WORKERS_POOL_ENABLED'),
      ConfigService.get('WORKERS_POOL_MAX_THREADS'),
    );
  }

  static acceptedErrorStatusesResponsePerRequestPathMap: Map<string, Array<number>> = new Map([
    [MirrorNodeClient.GET_ACCOUNTS_BY_ID_ENDPOINT, [404]],
    [MirrorNodeClient.GET_BALANCE_ENDPOINT, [404]],
    [MirrorNodeClient.GET_BLOCK_ENDPOINT, [404]],
    [MirrorNodeClient.GET_BLOCKS_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACT_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACT_RESULTS_BY_ADDRESS_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACT_RESULTS_DETAILS_BY_CONTRACT_ID_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACT_RESULTS_DETAILS_BY_ADDRESS_AND_TIMESTAMP_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACT_RESULT_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_BY_ADDRESS_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACT_RESULTS_ENDPOINT, [404]],
    [MirrorNodeClient.GET_CONTRACTS_RESULTS_ACTIONS, [404]],
    [MirrorNodeClient.GET_CONTRACTS_RESULTS_OPCODES, [404]],
    [MirrorNodeClient.GET_CONTRACTS_RESULTS_PRESTATE, [404]],
    [MirrorNodeClient.GET_NETWORK_EXCHANGERATE_ENDPOINT, [404]],
    [MirrorNodeClient.GET_NETWORK_FEES_ENDPOINT, [404]],
    [MirrorNodeClient.GET_TOKENS_ENDPOINT, [404]],
    [MirrorNodeClient.GET_SCHEDULES_ENDPOINT, [404]],
    [MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT, [404]],
    [MirrorNodeClient.CONTRACT_CALL_ENDPOINT, [404]],
    [MirrorNodeClient.CONTRACT_ADDRESS_STATE_ENDPOINT, [404]],
  ]);

  private static readonly ETHEREUM_TRANSACTION_TYPE = 'ETHEREUMTRANSACTION';

  private static readonly ORDER = {
    ASC: 'asc',
    DESC: 'desc',
  };

  private static readonly unknownServerErrorHttpStatusCode = 567;

  // The following constants are used in requests objects
  private static readonly X_API_KEY = 'x-api-key';
  private static readonly FORWARD_SLASH = '/';
  private static readonly HTTPS_PREFIX = 'https://';
  private static readonly API_V1_POST_FIX = 'api/v1/';
  private static readonly HTTP_GET = 'GET';
  private static readonly REQUESTID_LABEL = 'requestId';

  /**
   * Controls routing of MN traffic through modularized services.
   * - false: Ensures traffic is not processed by modularized services.
   * - true: A percentage of traffic is routed to modularized services.
   */
  private static readonly IS_MODULARIZED = 'Is-Modularized';

  /**
   * Metrics related vars
   */
  public static readonly ADD_LABEL_TO_MIRROR_RESPONSE_HISTOGRAM = 'addLabelToMirrorResponseHistogram';
  public static readonly ADD_LABEL_TO_MIRROR_ERROR_CODE_COUNTER = 'addLabelToMirrorErrorCodeCounter';
  public static readonly INCREMENT_MIRROR_COUNTER = 'incrementMirrorCounter';

  /**
   * Values of the `source` label of the block cache hits counter: who wrote the per-block cache entry.
   */
  public static readonly BLOCK_CACHE_SOURCE_RANGE = 'range';
  public static readonly BLOCK_CACHE_SOURCE_GET_BLOCK = 'getBlock';

  /**
   * The logger used for logging all output from this class.
   * @private
   */
  private readonly logger: Logger;

  private readonly restClient: AxiosInstance;
  private readonly web3Client: AxiosInstance;

  public readonly restUrl: string;
  public readonly web3Url: string;

  /**
   * The histogram used for tracking the response time of the mirror node.
   * @private
   */
  private readonly mirrorResponseHistogram: Histogram;

  /**
   * The counter used for tracking error codes returned by the mirror node.
   * @private
   */
  private readonly mirrorErrorCodeCounter: Counter;

  /**
   * Request, retry and timeout counters, kept apart from the error code counter because it labels a client-side
   * timeout 504, the same as a real upstream 504.
   * @private
   */
  private readonly mirrorCounters: Record<MirrorCounterName, Counter>;

  /**
   * Phase split of each call, attempt and in-flight counts. Recorded on the local registry only, not forwarded from
   * worker threads: they describe this thread's own HTTP agents and event loop.
   */
  private readonly mirrorPhaseHistogram: Histogram;
  private readonly mirrorUpstreamHistogram: Histogram;
  private readonly contractCallGasLimitHistogram: Histogram;
  private readonly mirrorAttemptCounter: Counter;
  private readonly mirrorInFlightGauge: Gauge;
  private readonly mirrorTickBurstHistogram: Histogram;
  private readonly mirrorResponseSizeHistogram: Histogram;
  private readonly mirrorBigIntParseCounter: Counter;
  private readonly mirrorLogsLimiterWaitHistogram: Histogram;

  /** Calls in flight now, and the most at once since the last scrape. */
  private inFlight = 0;
  private inFlightPeak = 0;

  /** Requests and new sockets started in the current event-loop iteration, observed at its end. */
  private readonly tickBurst = { requests: 0, new_sockets: 0 };
  private tickBurstFlushScheduled = false;

  /**
   * The cache service used for caching responses.
   * @private
   */
  private readonly cacheService: ICacheClient;

  /**
   * Hash to consensus timestamp index for synthetic transactions, written while serving a block and read
   * when a by-hash lookup finds nothing. Disabled unless the composition root supplies one.
   */
  public readonly transactionTimestampIndex: ITransactionTimestampIndex;

  static readonly EVM_ADDRESS_REGEX: RegExp = /\/accounts\/([\d.]+)/;

  public static readonly mirrorNodeContractResultsPageMax = ConfigService.get('MIRROR_NODE_CONTRACT_RESULTS_PG_MAX');
  public static readonly mirrorNodeContractResultsLogsPageMax = ConfigService.get(
    'MIRROR_NODE_CONTRACT_RESULTS_LOGS_PG_MAX',
  );
  public static readonly mirrorNodeContractResultsLogsBlockRangePageMax = ConfigService.get(
    'MIRROR_NODE_CONTRACT_RESULTS_LOGS_BLOCK_RANGE_PG_MAX',
  );

  /**
   * Appends `hbar=false` to a mirror node path so that monetary fields
   * (`amount`, `gas_price`, EIP-1559 fee fields) are returned in weibars
   * instead of the default tinybars.
   *
   * @param path - The mirror node resource path, with or without existing query params.
   * @returns The path with `hbar=false` appended as a query parameter.
   */
  private static withHbarDisabled(path: string): string {
    const sep = path.includes('?') ? '&' : '?';
    return `${path}${sep}hbar=false`;
  }

  protected createAxiosClient(baseUrl: string): AxiosInstance {
    // defualt values for axios clients to mirror node
    const mirrorNodeTimeout = ConfigService.get('MIRROR_NODE_TIMEOUT');
    const mirrorNodeMaxRedirects = ConfigService.get('MIRROR_NODE_MAX_REDIRECTS');
    const mirrorNodeHttpKeepAlive = ConfigService.get('MIRROR_NODE_HTTP_KEEP_ALIVE');
    const mirrorNodeHttpKeepAliveMsecs = ConfigService.get('MIRROR_NODE_HTTP_KEEP_ALIVE_MSECS');
    const mirrorNodeHttpMaxSockets = ConfigService.get('MIRROR_NODE_HTTP_MAX_SOCKETS');
    const mirrorNodeHttpMaxTotalSockets = ConfigService.get('MIRROR_NODE_HTTP_MAX_TOTAL_SOCKETS');
    const mirrorNodeHttpSocketTimeout = ConfigService.get('MIRROR_NODE_HTTP_SOCKET_TIMEOUT');
    const mirrorNodeRetries = ConfigService.get('MIRROR_NODE_RETRIES'); // we are in the process of deprecating this feature
    const mirrorNodeRetryDelay = this.MIRROR_NODE_RETRY_DELAY;
    const mirrorNodeRetryErrorCodes = ConfigService.get('MIRROR_NODE_RETRY_CODES'); // we are in the process of deprecating this feature by default will be true, unless explicitly set to false.
    const useCacheableDnsLookup: boolean = ConfigService.get('MIRROR_NODE_AGENT_CACHEABLE_DNS');

    const httpAgent = new http.Agent({
      keepAlive: mirrorNodeHttpKeepAlive,
      keepAliveMsecs: mirrorNodeHttpKeepAliveMsecs,
      maxSockets: mirrorNodeHttpMaxSockets,
      maxTotalSockets: mirrorNodeHttpMaxTotalSockets,
      timeout: mirrorNodeHttpSocketTimeout,
    });

    const httpsAgent = new https.Agent({
      // @ts-ignore
      keepAlive: mirrorNodeHttpKeepAlive,
      keepAliveMsecs: mirrorNodeHttpKeepAliveMsecs,
      maxSockets: mirrorNodeHttpMaxSockets,
      maxTotalSockets: mirrorNodeHttpMaxTotalSockets,
      timeout: mirrorNodeHttpSocketTimeout,
    });

    if (useCacheableDnsLookup) {
      betterLookupInstall(httpAgent as Parameters<typeof betterLookupInstall>[0]);
      betterLookupInstall(httpsAgent as Parameters<typeof betterLookupInstall>[0]);
    }
    const onNewSocket = (): void => this.countInThisTick('new_sockets');
    timeRequestsOf(httpAgent, onNewSocket);
    timeRequestsOf(httpsAgent, onNewSocket);

    const axiosClient: AxiosInstance = Axios.create({
      baseURL: baseUrl,
      responseType: 'json' as const,
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: mirrorNodeTimeout,
      maxRedirects: mirrorNodeMaxRedirects,
      // set http agent options to optimize performance - https://nodejs.org/api/http.html#new-agentoptions
      httpAgent: httpAgent,
      httpsAgent: httpsAgent,
    });

    // Authorization header
    if (ConfigService.get('MIRROR_NODE_AUTH_HEADER')) {
      axiosClient.defaults.headers.common['Authorization'] = ConfigService.get('MIRROR_NODE_AUTH_HEADER');
    }

    // Custom headers
    if (ConfigService.get('MIRROR_NODE_URL_HEADER_X_API_KEY')) {
      axiosClient.defaults.headers.common[MirrorNodeClient.X_API_KEY] = ConfigService.get(
        'MIRROR_NODE_URL_HEADER_X_API_KEY',
      );
    }

    // Set the Is-Modularized header for Mirror Node requests only if the routing preference is explicitly configured.
    // This controls traffic flow between traditional and modularized Mirror Node services.
    const modularizedServices = ConfigService.get('USE_MIRROR_NODE_MODULARIZED_SERVICES');
    if (modularizedServices != null) {
      axiosClient.defaults.headers.common[MirrorNodeClient.IS_MODULARIZED] = modularizedServices.toString();
    }

    //@ts-ignore
    axiosRetry(axiosClient, {
      retries: mirrorNodeRetries,
      retryDelay: (retryCount, error) => {
        const delay = mirrorNodeRetryDelay * retryCount;
        this.logger.trace(`Retry delay %s ms on '%s'`, delay, error?.request?.path);
        return delay;
      },
      retryCondition: (error) => {
        if (Axios.isCancel(error) || MirrorNodeClient.isMaxContentLengthError(error)) {
          return false;
        }
        // @ts-ignore
        return !error?.response?.status || mirrorNodeRetryErrorCodes.includes(error?.response?.status);
      },
      shouldResetTimeout: true,
    });

    return axiosClient;
  }

  /**
   * Reports whether a request failed because its response body grew past the request's `maxContentLength`.
   *
   * @param error - The value thrown by the failed request.
   * @returns `true` for the error axios raises when it stops a response at `maxContentLength`.
   */
  static isMaxContentLengthError(error: unknown): boolean {
    return (
      Axios.isAxiosError(error) &&
      error.code === Axios.AxiosError.ERR_BAD_RESPONSE &&
      error.message.startsWith('maxContentLength size of')
    );
  }

  /**
   * Reports whether fetching logs failed because a size limit was reached: the call's budget, or a single page
   * stopped at its maximum size. Such failures must not be retried by another strategy, since it would only
   * download the same oversized logs again.
   *
   * @param error - The value thrown while fetching the logs.
   * @param limits - The size limits of the `eth_getLogs` call, if any.
   * @returns `true` when the error is a size limit error, or the call's budget is already exceeded.
   */
  private static isLogsSizeError(error: unknown, limits?: ILogsSizeLimits): boolean {
    return (
      ResponseSizeBudget.isExceededError(error) ||
      limits?.budget.isExceeded === true ||
      (error instanceof JsonRpcError && error.code === predefined.MIRROR_NODE_RESPONSE_SIZE_EXCEEDED(0).code)
    );
  }

  constructor(
    restUrl: string,
    logger: Logger,
    register: Registry,
    cacheService: ICacheClient,
    restClient?: AxiosInstance,
    web3Url?: string,
    web3Client?: AxiosInstance,
    transactionTimestampIndex: ITransactionTimestampIndex = new DisabledTransactionTimestampIndex(),
  ) {
    if (!web3Url) {
      web3Url = restUrl;
    }

    if (restClient) {
      this.restUrl = '';
      this.web3Url = '';

      this.restClient = restClient;
      this.web3Client = web3Client ?? restClient;
    } else {
      this.restUrl = this.buildUrl(restUrl);
      this.web3Url = this.buildUrl(web3Url);

      this.restClient = restClient ?? this.createAxiosClient(this.restUrl);
      this.web3Client = web3Client ?? this.createAxiosClient(this.web3Url);
    }

    this.logger = logger;

    const metricsFactory = new MetricsFactory(register);
    this.mirrorResponseHistogram = metricsFactory.histogram(METRICS.mirrorNode.responseLatency);
    this.mirrorErrorCodeCounter = metricsFactory.counter(METRICS.mirrorNode.httpErrorCodes);
    this.mirrorCounters = {
      requests: metricsFactory.counter(METRICS.mirrorNode.requests),
      retries: metricsFactory.counter(METRICS.mirrorNode.retries),
      timeouts: metricsFactory.counter(METRICS.mirrorNode.timeouts),
      timeoutRetries: metricsFactory.counter(METRICS.mirrorNode.timeoutRetries),
      logSliceFailures: metricsFactory.counter(METRICS.mirrorNode.logSliceFailures),
      logSequentialFallbacks: metricsFactory.counter(METRICS.mirrorNode.logSequentialFallbacks),
      logAddressFetches: metricsFactory.counter(METRICS.mirrorNode.logAddressFetches),
      blockRangeCacheWrites: metricsFactory.counter(METRICS.mirrorNode.blockRangeCacheWrites),
      blockCacheHits: metricsFactory.counter(METRICS.mirrorNode.blockCacheHits),
    };
    this.mirrorPhaseHistogram = metricsFactory.histogram(METRICS.mirrorNode.phaseDuration);
    this.mirrorUpstreamHistogram = metricsFactory.histogram(METRICS.mirrorNode.upstreamDuration);
    this.contractCallGasLimitHistogram = metricsFactory.histogram(METRICS.mirrorNode.contractCallGasLimit);
    this.mirrorAttemptCounter = metricsFactory.counter(METRICS.mirrorNode.attempts);
    this.mirrorInFlightGauge = metricsFactory.gauge(METRICS.mirrorNode.inFlight);
    this.mirrorTickBurstHistogram = metricsFactory.histogram(METRICS.mirrorNode.tickBurst);
    this.mirrorResponseSizeHistogram = metricsFactory.histogram(METRICS.mirrorNode.responseSize);
    this.mirrorBigIntParseCounter = metricsFactory.counter(METRICS.mirrorNode.bigIntParses);
    this.mirrorLogsLimiterWaitHistogram = metricsFactory.histogram(METRICS.mirrorNode.logsLimiterWait);
    metricsFactory.gauge(METRICS.mirrorNode.logsLimiterRequests, {
      collect(this: Gauge): void {
        this.labels('active').set(MirrorNodeClient.logsRequestLimiter.activeCount);
        this.labels('queued').set(MirrorNodeClient.logsRequestLimiter.queuedCount);
        this.labels('limit').set(MirrorNodeClient.logsRequestLimit());
      },
    });
    const inFlightPeakGauge: Gauge = metricsFactory.gauge(METRICS.mirrorNode.inFlightPeak, {
      collect: (): void => {
        inFlightPeakGauge.set(this.inFlightPeak);
        this.inFlightPeak = this.inFlight;
      },
    });
    const clients: Record<string, AxiosInstance> = { rest: this.restClient };
    if (this.web3Client !== this.restClient) {
      clients.web3 = this.web3Client;
    }
    metricsFactory.gauge(METRICS.mirrorNode.agentSockets, {
      collect(this: Gauge): void {
        for (const [client, axiosClient] of Object.entries(clients)) {
          const state = MirrorNodeClient.agentSocketCounts(axiosClient);
          this.labels(client, 'active').set(state.active);
          this.labels(client, 'free').set(state.free);
          this.labels(client, 'queued').set(state.queued);
        }
      },
    });

    if (isMainThread) {
      this.logger.info(
        `Mirror Node client successfully configured to REST url: %s and Web3 url: %s `,
        this.restUrl,
        this.web3Url,
      );
    }
    this.cacheService = cacheService;
    this.transactionTimestampIndex = transactionTimestampIndex;

    // set  up eth call  accepted error codes.
    const parsedAcceptedError = ConfigService.get('ETH_CALL_ACCEPTED_ERRORS');
    if (parsedAcceptedError.length !== 0) {
      MirrorNodeClient.acceptedErrorStatusesResponsePerRequestPathMap.set(
        MirrorNodeClient.CONTRACT_CALL_ENDPOINT,
        parsedAcceptedError,
      );
    }
  }

  private buildUrl(baseUrl: string): string {
    if (!baseUrl.match(/^https?:\/\//)) {
      baseUrl = `${MirrorNodeClient.HTTPS_PREFIX}${baseUrl}`;
    }

    if (!baseUrl.match(/\/$/)) {
      baseUrl = `${baseUrl}${MirrorNodeClient.FORWARD_SLASH}`;
    }

    return `${baseUrl}${MirrorNodeClient.API_V1_POST_FIX}`;
  }

  /**
   * Formats an IP address for RFC 7239 Forwarded header compliance.
   * IPv6 addresses are wrapped in brackets as required by the specification.
   * @param ip - The IP address to format
   * @returns The RFC 7239 compliant formatted IP address
   */
  private formatIpForForwardedHeader(ip: string): string {
    // IPv6 addresses must be wrapped in brackets per RFC 7239
    if (ip.includes(':') && !ip.startsWith('[')) {
      return `[${ip}]`;
    }
    return ip;
  }

  /**
   * Matches a JSON number literal that `json-bigint` would widen into a `BigNumber`.
   *
   * `json-bigint` widens a literal whose textual form is longer than 15 characters (`lib/parse.js`:
   * `if (string.length > 15)`) - the form it measures includes the sign, the decimal point and the
   * exponent, not just the integer digits. Both branches below therefore require a 16-character or
   * longer literal, so nothing json-bigint widens can slip through.
   *
   * A JSON number only ever appears at the start of the document, after `[` or `,` in an array, or
   * as an object value. Anchoring on those positions is what makes the probe usable at all: the
   * zero-padded `data`, `topics` and `bloom` fields of a log response are long digit runs, and an
   * unanchored scan would match nearly every response.
   */
  private static readonly WIDENED_NUMBER_LITERAL_REGEX = /(?:^|"\s*:|[,[])\s*(?:-[\d.eE+-]{15,}|\d[\d.eE+-]{15,})/;

  /**
   * Parses a response body and if there is a big number in it - uses JSONBigInt.parse instead of JSON.parse
   *
   * @param data - The raw response body.
   * @param pathLabel - The mirrored request path, to count responses that need json-bigint.
   * @returns The parsed body, or `data` unchanged when it is empty or cannot be parsed.
   */
  private parseResponseBody(data: unknown, pathLabel?: string): unknown {
    // if the data is not valid, just return it to stick to the current behaviour
    if (!data) {
      return data;
    }

    try {
      if (typeof data === 'string' && !MirrorNodeClient.WIDENED_NUMBER_LITERAL_REGEX.test(data)) {
        return JSON.parse(data);
      }
      if (pathLabel) {
        this.mirrorBigIntParseCounter.labels(pathLabel).inc();
      }
      return JSONBigInt.parse(data as string);
    } catch (error) {
      this.logger.debug(`Failed to parse response data from Mirror Node: %s`, error);
    }

    // return raw data so response can be processed properly by subsequent operations.
    return data;
  }

  /**
   * Sends a Mirror Node request. When the log request limit is enabled, requests to the log endpoints first wait
   * for a permit of the thread-wide {@link MirrorNodeClient.logsRequestLimiter}, and hold it until their response,
   * retries included, is handled.
   */
  private async request<T>(
    path: string,
    pathLabel: string,
    method: REQUEST_METHODS,
    requestDetails: RequestDetails,
    data?: unknown,
    retries?: number,
    maxContentLength?: number,
  ): Promise<T | null> {
    if (!MirrorNodeClient.LOGS_PATH_LABELS.has(pathLabel) || !MirrorNodeClient.isLogsRequestLimitEnabled()) {
      return this.sendRequest<T>(path, pathLabel, method, requestDetails, data, retries, maxContentLength);
    }

    const release = await this.acquireLogsRequestPermit(pathLabel, requestDetails);
    try {
      return await this.sendRequest<T>(path, pathLabel, method, requestDetails, data, retries, maxContentLength);
    } finally {
      release();
    }
  }

  /**
   * Waits for a permit of {@link MirrorNodeClient.logsRequestLimiter} and records how long the wait took.
   *
   * @param pathLabel - Template path of the request, used as the metric label.
   * @param requestDetails - The request details; aborting their signal takes the request out of the queue.
   * @returns The function that gives the permit back.
   * @throws The caller's abort reason, when the request is abandoned while it waits.
   */
  private async acquireLogsRequestPermit(pathLabel: string, requestDetails: RequestDetails): Promise<ReleasePermit> {
    const waitStart = performance.now();
    try {
      return await MirrorNodeClient.logsRequestLimiter.acquire(getRequestAbortSignal(requestDetails));
    } finally {
      this.mirrorLogsLimiterWaitHistogram.labels(pathLabel, 'global').observe(performance.now() - waitStart);
    }
  }

  /**
   * Waits for a permit of the limiter of a log retrieval (MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY) and records how
   * long the request waited since it was ready to be sent.
   *
   * @param callLimiter - Limiter of the log retrieval.
   * @param pathLabel - Template path of the request, used as the metric label.
   * @param signal - Aborting it takes the request out of the queue.
   * @param readyAt - When the request was ready to be sent; slices of one address are all ready when slicing starts.
   * @returns The function that gives the permit back.
   * @throws The abort reason, when the request is abandoned while it waits.
   */
  private async acquireLogsCallPermit(
    callLimiter: ConcurrencyLimiter,
    pathLabel: string,
    signal: AbortSignal | undefined,
    readyAt: number = performance.now(),
  ): Promise<ReleasePermit> {
    try {
      return await callLimiter.acquire(signal);
    } finally {
      this.mirrorLogsLimiterWaitHistogram.labels(pathLabel, 'call').observe(performance.now() - readyAt);
    }
  }

  private async sendRequest<T>(
    path: string,
    pathLabel: string,
    method: REQUEST_METHODS,
    requestDetails: RequestDetails,
    data?: unknown,
    retries?: number,
    maxContentLength?: number,
  ): Promise<T | null> {
    throwIfRequestAborted(requestDetails);
    this.incrementMirrorCounter('requests', pathLabel);
    this.mirrorInFlightGauge.labels(pathLabel).inc();
    this.inFlight++;
    this.inFlightPeak = Math.max(this.inFlightPeak, this.inFlight);
    this.countInThisTick('requests');

    const start = Date.now();
    const callStart = performance.now();
    // Timings of the attempts axios-retry gave up on; the last attempt is read from the response or the final error.
    const retriedAttempts: HttpAttemptTimings[] = [];
    let failedAttempts = 0;
    let parseMs = 0;
    let responseSize: number | undefined;
    const onParsed = (ms: number, body: unknown): void => {
      parseMs += ms;
      if (typeof body === 'string') {
        responseSize = body.length;
        this.mirrorResponseSizeHistogram.labels(pathLabel).observe(body.length);
      }
    };
    const controller = new AbortController();
    const callerSignal = getRequestAbortSignal(requestDetails);
    const onCallerAbort = (): void => controller.abort(callerSignal?.reason);
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const axiosRequestConfig: AxiosRequestConfig = {
        headers: {
          [MirrorNodeClient.REQUESTID_LABEL]: requestDetails.requestId,
        },
        signal: controller.signal,
      };

      // Add Forwarded header with client IP if available
      if (requestDetails.ipAddress && requestDetails.ipAddress.trim() !== '') {
        const formattedClientIp = this.formatIpForForwardedHeader(requestDetails.ipAddress);
        axiosRequestConfig.headers!['Forwarded'] = `for="${formattedClientIp}"`;
      }

      // Count retries here, since the catch below only sees the last attempt.
      const retryConfig: IAxiosRetryConfig = {
        onRetry: (_retryCount, retryError) => {
          failedAttempts++;
          const attempt = attemptTimingsOf(retryError.request);
          if (attempt) {
            retriedAttempts.push(attempt);
          }
          this.incrementMirrorCounter('retries', pathLabel);
          if (MirrorNodeClient.isTimeoutError(retryError)) {
            this.incrementMirrorCounter('timeoutRetries', pathLabel);
            this.warnTimedOutAttempt(method, path, failedAttempts, attempt, retryError.request);
          }
        },
      };
      if (retries != null) {
        retryConfig.retries = retries;
      }
      axiosRequestConfig['axios-retry'] = retryConfig;

      // stop the download as soon as the body grows past the limit, instead of buffering all of it
      if (maxContentLength != null) {
        axiosRequestConfig.maxContentLength = maxContentLength;
      }

      let response: AxiosResponse<T>;
      if (method === MirrorNodeClient.HTTP_GET) {
        // JavaScript supports integers only up to 53 bits. When a number exceeding this limit
        // is converted to a JS Number type, precision is lost due to rounding.
        // To prevent this, `transformResponse` is used to intercept
        // and process the response before Axios’s default JSON.parse conversion.
        axiosRequestConfig.transformResponse = MirrorNodeClient.timedTransforms(
          (data: unknown): unknown => this.parseResponseBody(data, pathLabel),
          onParsed,
        );

        if (MirrorNodeClient.WEB3_GET_PATH_LABELS.has(pathLabel)) {
          response = await this.web3Client.get<T>(path, axiosRequestConfig);
        } else {
          response = await this.restClient.get<T>(path, axiosRequestConfig);
        }
      } else {
        // JSON.stringify throws on bigint; json-bigint writes it as an exact JSON number.
        axiosRequestConfig['transformRequest'] = [(body: unknown): string => JSONBigInt.stringify(body)];
        axiosRequestConfig.transformResponse = MirrorNodeClient.timedTransforms(
          this.web3Client.defaults.transformResponse,
          onParsed,
        );
        response = await this.web3Client.post<T>(path, data, axiosRequestConfig);
      }

      const ms = Date.now() - start;
      const upstreamMs = this.observeCallPhases(
        pathLabel,
        retriedAttempts,
        attemptTimingsOf(response.request),
        parseMs,
        callStart,
      );
      this.logIfSlow(pathLabel, response.status, upstreamMs, responseSize, data);
      if (this.logger.isLevelEnabled('debug')) {
        this.logger.debug(
          `Successfully received response from mirror node server: method=%s, path=%s, status=%s, duration:%sms, data:%s`,
          method,
          path,
          response.status,
          ms,
          JSON.stringify(response.data),
        );
      }

      this.addLabelToMirrorResponseHistogram(pathLabel, response.status?.toString(), ms);

      return response.data;
    } catch (error) {
      const ms = Date.now() - start;
      const axiosError = error as { response?: { status?: number }; code?: string };

      if (isRequestAborted(requestDetails)) {
        this.logger.debug(
          `Mirror node request cancelled after the caller abandoned the request: method=%s, path=%s, duration=%sms`,
          method,
          path,
          ms,
        );
        throwIfRequestAborted(requestDetails);
      }

      // Calculate effective status code
      const effectiveStatusCode =
        axiosError.response?.status ||
        MirrorNodeClientError.ErrorCodes[axiosError.code as keyof typeof MirrorNodeClientError.ErrorCodes] ||
        MirrorNodeClient.unknownServerErrorHttpStatusCode; // Use custom 567 status code as fallback

      // Record metrics
      const failedRequest = (error as { request?: unknown }).request;
      const lastAttempt = attemptTimingsOf(failedRequest);
      const upstreamMs = this.observeCallPhases(pathLabel, retriedAttempts, lastAttempt, parseMs, callStart);
      this.logIfSlow(pathLabel, effectiveStatusCode, upstreamMs, responseSize, data);
      this.addLabelToMirrorResponseHistogram(pathLabel, effectiveStatusCode.toString(), ms);
      this.addLabelToMirrorErrorCodeCounter(pathLabel, effectiveStatusCode.toString());
      if (MirrorNodeClient.isTimeoutError(axiosError)) {
        this.incrementMirrorCounter('timeouts', pathLabel);
        this.warnTimedOutAttempt(method, path, failedAttempts + 1, lastAttempt, failedRequest);
      }

      // always abort the request on failure as the axios call can hang until the parent code/stack times out (might be a few minutes in a server-side applications)
      controller.abort();

      if (maxContentLength != null && MirrorNodeClient.isMaxContentLengthError(error)) {
        this.logger.warn(
          `Mirror node response stopped at the maximum size: method=%s, path=%s, maxContentLength=%s`,
          method,
          path,
          maxContentLength,
        );
        throw predefined.MIRROR_NODE_RESPONSE_SIZE_EXCEEDED(maxContentLength);
      }

      // either return null for accepted error codes or throw a MirrorNodeClientError
      return this.handleError(error, path, pathLabel, effectiveStatusCode, method);
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      this.mirrorInFlightGauge.labels(pathLabel).dec();
      this.inFlight--;
    }
  }

  /**
   * Logs where a timed-out attempt was stuck and the socket it ran on. A request stuck in `ttfb` on a reused socket
   * that sat idle in the pool points at a connection the network dropped without a reset; `local` (the relay's
   * address and port) and the log time let the connection be found in NAT or load balancer logs.
   *
   * @param method - HTTP method of the request.
   * @param path - Path of the request.
   * @param attemptNumber - 1 for the first attempt, then one more per retry.
   * @param timings - Phases of the attempt, from {@link attemptTimingsOf}.
   * @param request - `error.request` from axios.
   */
  private warnTimedOutAttempt(
    method: REQUEST_METHODS,
    path: string,
    attemptNumber: number,
    timings: HttpAttemptTimings | undefined,
    request: unknown,
  ): void {
    const socket = attemptSocketOf(request);
    const phases = Object.entries(timings?.phases ?? {});
    const round = (ms: number | undefined): number | undefined => (ms === undefined ? undefined : Math.round(ms));
    this.logger.warn(
      `Mirror node request timed out: method=%s, path=%s, attempt=%s, stuckIn=%s, phases=%s, socket=%s, local=%s, remote=%s, socketAgeMs=%s, idleBeforeMs=%s, attemptsOnSocket=%s`,
      method,
      path,
      attemptNumber,
      phases[phases.length - 1]?.[0],
      phases.map(([phase, ms]) => `${phase}:${Math.round(ms)}`).join('/'),
      socket?.kind,
      socket?.local,
      socket?.remote,
      round(socket?.ageMs),
      round(socket?.idleMs),
      socket?.attemptsOnSocket,
    );
  }

  /**
   * Counts Mirror Node work started in the current event-loop iteration. The first count of an iteration schedules a
   * `setImmediate` that observes the totals, so each iteration that started any work is one observation.
   *
   * @param kind - Requests started, or new sockets opened.
   */
  private countInThisTick(kind: keyof MirrorNodeClient['tickBurst']): void {
    this.tickBurst[kind]++;
    if (this.tickBurstFlushScheduled) {
      return;
    }
    this.tickBurstFlushScheduled = true;
    setImmediate(() => {
      this.tickBurstFlushScheduled = false;
      for (const counted of Object.keys(this.tickBurst) as (keyof MirrorNodeClient['tickBurst'])[]) {
        if (this.tickBurst[counted] > 0) {
          this.mirrorTickBurstHistogram.labels(counted).observe(this.tickBurst[counted]);
          this.tickBurst[counted] = 0;
        }
      }
    });
  }

  /**
   * Wraps axios response transformers so the time spent in them (JSON parsing) is reported. Called with axios's
   * request config as `this`, like the transformers it wraps.
   *
   * @param transforms - The transformers to run, in order.
   * @param onParsed - Receives the milliseconds spent and the raw body; called once per transformed response, so once
   * per attempt.
   * @returns A single transformer that runs `transforms` and times them.
   */
  private static timedTransforms(
    transforms: AxiosResponseTransformer | AxiosResponseTransformer[] | undefined,
    onParsed: (ms: number, body: unknown) => void,
  ): AxiosResponseTransformer[] {
    const chain = transforms == null ? [] : Array.isArray(transforms) ? transforms : [transforms];
    return [
      function (
        this: InternalAxiosRequestConfig,
        data: unknown,
        headers: AxiosResponseHeaders,
        status?: number,
      ): unknown {
        const parseStart = performance.now();
        try {
          return chain.reduce((value, transform) => transform.call(this, value, headers, status), data);
        } finally {
          onParsed(performance.now() - parseStart, data);
        }
      },
    ];
  }

  /**
   * Records how long each phase of a Mirror Node call took. The phases of all attempts, the parse time and `other`
   * add up to the call's total, so a stacked chart of `rpc_relay_mirror_node_phase_duration` by phase shows where the
   * time of `rpc_relay_mirror_response` went. Each attempt that was sent on a ready socket also records its `ttfb`
   * and `download` as one `rpc_relay_mirror_node_upstream_duration` value: the Mirror Node's own latency, which can
   * have percentiles, unlike a sum of two phase histograms. Nothing is recorded when the HTTP attempts were not
   * timed, for example with a mocked axios adapter.
   *
   * @param pathLabel - The `method` label: the mirrored request path.
   * @param retriedAttempts - Attempts that failed and were retried.
   * @param lastAttempt - The attempt that produced the response or the final error.
   * @param parseMs - Time spent parsing response bodies, over all attempts.
   * @param callStart - `performance.now()` when the call started.
   * @returns The upstream latency of the slowest attempt that reached the Mirror Node, or `undefined` when none did.
   */
  private observeCallPhases(
    pathLabel: string,
    retriedAttempts: readonly HttpAttemptTimings[],
    lastAttempt: HttpAttemptTimings | undefined,
    parseMs: number,
    callStart: number,
  ): number | undefined {
    const attempts = lastAttempt ? [...retriedAttempts, lastAttempt] : retriedAttempts;
    if (attempts.length === 0) {
      return undefined;
    }
    const totalMs = performance.now() - callStart;
    let accountedMs = parseMs;
    let slowestUpstreamMs: number | undefined;
    for (const attempt of attempts) {
      this.mirrorAttemptCounter.labels(pathLabel, attempt.socketKind).inc();
      for (const [phase, phaseMs] of Object.entries(attempt.phases)) {
        this.mirrorPhaseHistogram.labels(pathLabel, phase).observe(phaseMs);
        accountedMs += phaseMs;
      }
      // An attempt that never got a ready socket did not reach the Mirror Node, so it says nothing about its latency.
      if (attempt.phases.ttfb !== undefined) {
        const upstreamMs = attempt.phases.ttfb + (attempt.phases.download ?? 0);
        this.mirrorUpstreamHistogram.labels(pathLabel).observe(upstreamMs);
        slowestUpstreamMs = Math.max(slowestUpstreamMs ?? 0, upstreamMs);
      }
    }
    this.mirrorPhaseHistogram.labels(pathLabel, 'parse').observe(parseMs);
    this.mirrorPhaseHistogram.labels(pathLabel, 'other').observe(Math.max(0, totalMs - accountedMs));
    return slowestUpstreamMs;
  }

  /**
   * Logs a Mirror Node call whose slowest attempt took longer than `MIRROR_NODE_SLOW_CALL_THRESHOLD_MS` upstream,
   * so a heavy call can be found by its target contract and function. There is no counter for these calls: the
   * default threshold is a bucket boundary of `rpc_relay_mirror_node_upstream_duration`, so attempts above it are
   * `_count - _bucket{le="2500"}`. That matches these logs while the threshold stays at its default, except that a
   * retried call adds every slow attempt to the histogram but logs once. For `contracts/call` the log names
   * the RPC method, target address, 4-byte function selector, gas limit and block. It never logs the caller (`from`),
   * the rest of the calldata or the response body, which can hold user data. The request id comes from the
   * logger's request context.
   *
   * @param pathLabel - The `method` label: the mirrored request path.
   * @param statusCode - HTTP status of the response, or the status the failure was mapped to.
   * @param upstreamMs - Upstream latency of the slowest attempt, from {@link observeCallPhases}.
   * @param responseBytes - Size of the response body passed to the JSON parser, if one was parsed.
   * @param requestBody - The body sent with a POST request.
   */
  private logIfSlow(
    pathLabel: string,
    statusCode: number,
    upstreamMs: number | undefined,
    responseBytes: number | undefined,
    requestBody: unknown,
  ): void {
    if (upstreamMs === undefined || upstreamMs <= ConfigService.get('MIRROR_NODE_SLOW_CALL_THRESHOLD_MS')) {
      return;
    }
    this.logger.warn(
      {
        mnEndpoint: pathLabel,
        statusCode,
        durationMs: Math.round(upstreamMs),
        responseBytes,
        ...(pathLabel === MirrorNodeClient.CONTRACT_CALL_ENDPOINT
          ? MirrorNodeClient.contractCallLogFields(requestBody as IContractCallRequest | undefined)
          : {}),
      },
      'Slow mirror node call',
    );
  }

  /**
   * Picks the fields of a `contracts/call` body that identify the contract and function called, without user data.
   *
   * @param callData - The `contracts/call` request body.
   * @returns The RPC method, target address, 4-byte function selector, gas limit and block.
   */
  private static contractCallLogFields(callData: IContractCallRequest | undefined): Record<string, unknown> {
    const calldata = typeof callData?.data === 'string' ? callData.data.replace(/^0x/i, '') : '';
    return {
      rpcMethod: callData?.estimate ? 'eth_estimateGas' : 'eth_call',
      to: callData?.to ?? undefined,
      // the 4-byte function selector only, never the arguments
      selector: calldata.length >= 8 ? `0x${calldata.slice(0, 8)}` : undefined,
      gas: callData?.gas,
      block: callData?.block,
    };
  }

  /**
   * Counts the sockets of an axios client's HTTP and HTTPS agents.
   *
   * @param client - A Mirror Node axios client.
   * @returns Sockets serving a request, idle kept-alive sockets, and requests waiting for a socket.
   */
  private static agentSocketCounts(client: AxiosInstance): { active: number; free: number; queued: number } {
    const counts = { active: 0, free: 0, queued: 0 };
    const total = (byOrigin: NodeJS.ReadOnlyDict<unknown[]> | undefined): number =>
      Object.values(byOrigin ?? {}).reduce((sum, list) => sum + (list?.length ?? 0), 0);
    for (const agent of new Set([client.defaults.httpAgent, client.defaults.httpsAgent])) {
      if (agent instanceof http.Agent) {
        counts.active += total(agent.sockets);
        counts.free += total(agent.freeSockets);
        counts.queued += total(agent.requests);
      }
    }
    return counts;
  }

  /**
   * Records a mirror response duration in the response time histogram. This method observes the provided duration
   * value for the given path and result labels. When enabled, the same metric update is forwarded to the parent thread
   * via `parentPort`.
   *
   * @param pathLabel - Label identifying the mirrored request path.
   * @param value - Label value representing the response outcome (e.g., status or result).
   * @param ms - Response duration in milliseconds.
   */
  public addLabelToMirrorResponseHistogram(pathLabel: string, value: string, ms: number): void {
    WorkersPool.updateMetricViaWorkerOrLocal(
      MirrorNodeClient.ADD_LABEL_TO_MIRROR_RESPONSE_HISTOGRAM,
      {
        pathLabel,
        value,
        ms,
      },
      () => this.mirrorResponseHistogram.labels(pathLabel, value).observe(ms),
    );
  }

  /**
   * Increments the mirror error code counter for the given path and error label. This method updates the local
   * `mirrorErrorCodeCounter` metric and optionally propagates the increment to the parent thread via `parentPort`.
   *
   * @param pathLabel - Label identifying the mirrored request path.
   * @param value - Label value representing the error code or error category.
   */
  public addLabelToMirrorErrorCodeCounter(pathLabel: string, value: string): void {
    WorkersPool.updateMetricViaWorkerOrLocal(
      MirrorNodeClient.ADD_LABEL_TO_MIRROR_ERROR_CODE_COUNTER,
      {
        pathLabel,
        value,
      },
      () => this.mirrorErrorCodeCounter.labels(pathLabel, value).inc(),
    );
  }

  /**
   * Increments one of the mirror request, retry, timeout, log slice failure, log sequential fallback or block cache
   * counters, via the parent thread when called from a worker.
   *
   * @param counter - Which counter to increment.
   * @param label - Value of the counter's single label: the mirrored request path, the outcome of a failed log slice,
   *   the reason for a sequential fallback, or the block cache hit source.
   * @param amount - How much to increment by; defaults to 1.
   */
  public incrementMirrorCounter(counter: MirrorCounterName, label: string, amount: number = 1): void {
    WorkersPool.updateMetricViaWorkerOrLocal(
      MirrorNodeClient.INCREMENT_MIRROR_COUNTER,
      { counter, pathLabel: label, amount },
      () => this.mirrorCounters[counter].labels(label).inc(amount),
    );
  }

  /** Axios reports its own MIRROR_NODE_TIMEOUT expiry as ECONNABORTED, or ETIMEDOUT when clarifyTimeoutError is on. */
  private static isTimeoutError(error: { code?: string }): boolean {
    return error.code === AxiosError.ECONNABORTED || error.code === AxiosError.ETIMEDOUT;
  }

  /**
   * Both a relay-side timeout and a real upstream 504 end up with status 504, so the message is what tells them apart:
   * - the relay gave up waiting after MIRROR_NODE_TIMEOUT (no HTTP response at all), or
   * - the mirror node (or a gateway in front of it) answered with HTTP 504.
   * A 504 that carries the mirror node's own `_status` message keeps that message.
   *
   * @returns the message to use, or undefined to keep the original one.
   */
  private static gatewayTimeoutMessage(
    error: {
      code?: string;
      message?: string;
      config?: { timeout?: number };
      response?: { data?: unknown };
    },
    mirrorError: MirrorNodeClientError,
  ): string | undefined {
    // axios also uses ECONNABORTED for a plain "Request aborted", so only its timeout message counts as a timeout here
    const isClientTimeout =
      error.code === AxiosError.ETIMEDOUT ||
      (error.code === AxiosError.ECONNABORTED && /^timeout of \d+ms exceeded$/.test(error.message ?? ''));
    if (!error.response && isClientTimeout) {
      const timeout = error.config?.timeout || ConfigService.get('MIRROR_NODE_TIMEOUT');
      return `Relay timed out waiting for mirror node response after ${timeout}ms (MIRROR_NODE_TIMEOUT)`;
    }

    const statusMessages = (error.response?.data as { _status?: { messages?: unknown[] } } | undefined)?._status
      ?.messages;
    if (
      error.response &&
      mirrorError.statusCode === MirrorNodeClientError.statusCodes.GATEWAY_TIMEOUT &&
      !statusMessages?.length
    ) {
      return `Mirror node returned HTTP ${MirrorNodeClientError.statusCodes.GATEWAY_TIMEOUT}`;
    }

    return undefined;
  }

  async get<T = unknown>(
    path: string,
    pathLabel: string,
    requestDetails: RequestDetails,
    retries?: number,
    maxContentLength?: number,
  ): Promise<T | null> {
    return this.request<T>(path, pathLabel, 'GET', requestDetails, null, retries, maxContentLength);
  }

  async post<T = unknown>(
    path: string,
    data: unknown,
    pathLabel: string,
    requestDetails: RequestDetails,
    retries?: number,
  ): Promise<T | null> {
    if (!data) data = {};
    return this.request<T>(path, pathLabel, 'POST', requestDetails, data, retries);
  }

  /**
   * @returns null if the error code is in the accepted error responses,
   * @throws MirrorNodeClientError if the error code is not in the accepted error responses.
   */
  handleError(
    error: unknown,
    path: string,
    pathLabel: string,
    effectiveStatusCode: number,
    method: REQUEST_METHODS,
  ): null {
    const mirrorError = new MirrorNodeClientError(error, effectiveStatusCode);
    const err = error as {
      code?: string;
      message?: string;
      config?: { timeout?: number };
      response?: { statusText?: string; detail?: unknown; data?: unknown };
    };
    const gatewayTimeoutMessage = MirrorNodeClient.gatewayTimeoutMessage(err, mirrorError);
    if (gatewayTimeoutMessage) {
      mirrorError.message = gatewayTimeoutMessage;
    }
    const acceptedErrorResponses = MirrorNodeClient.acceptedErrorStatusesResponsePerRequestPathMap.get(pathLabel);

    if (err.response && acceptedErrorResponses?.includes(effectiveStatusCode)) {
      this.logger.debug(
        `An accepted error occurred while communicating with the mirror node server: method=%s, path=%s, status=%s}`,
        method,
        path,
        effectiveStatusCode,
      );
      return null;
    }

    // Contract Call returns 400 for a CONTRACT_REVERT but is a valid response, expected and should not be logged as error:
    if (pathLabel === MirrorNodeClient.CONTRACT_CALL_ENDPOINT && effectiveStatusCode === 400) {
      if (this.logger.isLevelEnabled('debug')) {
        this.logger.debug(
          `[%s] %s Contract Revert: ( StatusCode: '%s', StatusText: '%s', Detail: '%s',Data: '%s')`,
          method,
          path,
          effectiveStatusCode,
          err.response!.statusText,
          JSON.stringify(err.response!.detail),
          JSON.stringify(err.response!.data),
        );
      }
    } else {
      this.logger.debug(
        `Error encountered while communicating with the mirror node server: method=%s, path=%s, status=%s, message=%s`,
        method,
        path,
        effectiveStatusCode,
        mirrorError.message,
      );
    }

    // throw all errors that are not accepted
    throw mirrorError;
  }

  async getPaginatedResults<T = unknown>(
    url: string,
    pathLabel: string,
    resultProperty: string,
    requestDetails: RequestDetails,
    results: T[] = [],
    page = 1,
    pageMax: number = ConfigService.get('MIRROR_NODE_PAGINATION_MAX'),
    options?: IPaginationOptions<T>,
  ): Promise<T[]> {
    const result = await this.get<Record<string, T[]> & { links?: IMirrorNodeLinks }>(
      url,
      pathLabel,
      requestDetails,
      undefined,
      options?.maxPageBytes,
    );

    if (result && result[resultProperty]) {
      options?.onPage?.(result[resultProperty]);
      if (!options?.discardPages) {
        results = results.concat(result[resultProperty]);
      }
    }

    if (page === pageMax) {
      // max page reached
      this.logger.trace(`Max page reached %s with %s results`, pageMax, results.length);
      throw predefined.PAGINATION_MAX(pageMax);
    }

    if (result?.links?.next && page < pageMax) {
      page++;
      const next = result.links.next.replace(constants.NEXT_LINK_PREFIX, '');
      return this.getPaginatedResults(next, pathLabel, resultProperty, requestDetails, results, page, pageMax, options);
    } else {
      return results;
    }
  }

  /**
   * Probes the Mirror Node's dedicated readiness endpoint to determine whether the server
   * is ready to accept API requests.
   *
   * The probe targets `GET /health/readiness`, which the Mirror Node exposes specifically
   * for infrastructure health checks (Kubernetes readiness probes). Most HTTP responses
   * are treated as confirmation that the server is reachable at the network level, with
   * the exception of 502 (Bad Gateway), 503 (Service Unavailable), and 504 (Gateway
   * Timeout), which are thrown as errors so the startup retry loop can handle them as
   * transient unavailability.
   *
   * @throws {MirrorNodeClientError} When the server is not reachable due to a
   *   network-level failure (ECONNREFUSED, connection timeout, 502, 503, or 504).
   */
  public async checkServerReadiness(): Promise<void> {
    // When constructed with an injected Axios instance the base URL is unavailable;
    // skip the probe in that configuration.
    if (!this.restUrl) {
      return;
    }

    const healthUrl = `${new URL(this.restUrl).origin}/health/readiness`;
    try {
      await this.restClient.get(healthUrl);
    } catch (error: unknown) {
      const axiosError = error as { response?: { status?: number }; code?: string; message?: string };

      if (axiosError.response) {
        // HTTP response received, meaning network is up but might be temporarily unavailable due to migration process.
        // Throw only for transient gateway errors (502/503/504); all other responses mean the server is reachable.
        const httpStatus = axiosError.response.status ?? MirrorNodeClient.unknownServerErrorHttpStatusCode;
        if (
          httpStatus === MirrorNodeClientError.statusCodes.BAD_GATEWAY ||
          httpStatus === MirrorNodeClientError.statusCodes.SERVICE_UNAVAILABLE ||
          httpStatus === MirrorNodeClientError.statusCodes.GATEWAY_TIMEOUT
        ) {
          throw new MirrorNodeClientError(axiosError, httpStatus);
        }
        return;
      }

      // No HTTP response, meaning request never completed (ECONNREFUSED, ECONNABORTED, etc.).
      // Map the axios error code to an internal pseudo-code and always throw.
      const statusCode =
        MirrorNodeClientError.ErrorCodes[axiosError.code as keyof typeof MirrorNodeClientError.ErrorCodes] ??
        MirrorNodeClient.unknownServerErrorHttpStatusCode;
      throw new MirrorNodeClientError(axiosError, statusCode);
    }
  }

  public async getAccount(
    idOrAliasOrEvmAddress: string,
    requestDetails: RequestDetails,
    queryParamObject: IAccountRequestParams & ILimitOrderParams = { transactions: false },
    retries?: number,
  ): Promise<IAccountInfo | null> {
    const queryParamsFiltered = Object.fromEntries(
      Object.entries(queryParamObject).filter(([key, value]) => {
        if (key === MirrorNodeClient.ACCOUNT_TRANSACTIONS_PROPERTY && value) return false;
        return value !== undefined && value !== '';
      }),
    );
    const queryParams = this.getQueryParams(queryParamsFiltered);
    return this.get(
      `${MirrorNodeClient.GET_ACCOUNTS_BY_ID_ENDPOINT}${idOrAliasOrEvmAddress}${queryParams}`,
      MirrorNodeClient.GET_ACCOUNTS_BY_ID_ENDPOINT,
      requestDetails,
      retries,
    );
  }

  /**
   * Fetches all account transactions newer than `lowerBoundTimestamp` by paginating
   * the Mirror Node accounts endpoint. Used to reconstruct historical balances for
   * blocks within the last ~15 minutes, where the `/balances` snapshot is not yet
   * available.
   *
   * @param url - The Mirror Node `links.next` URL from the preceding account response,
   *   used to extract the account ID and the upper-bound (`lte:`) timestamp cursor.
   * @param requestDetails - Request metadata for logging and tracing.
   * @param lowerBoundTimestamp - Hedera consensus timestamp (e.g. `"1779454079.000000000"`)
   *   added as `timestamp=gte:` to bound pagination; typically `block.timestamp.to`.
   */
  public async getAccountPaginated(
    url: string,
    requestDetails: RequestDetails,
    lowerBoundTimestamp: string,
  ): Promise<IMirrorNodeTransactionRecord[]> {
    const queryParamObject = {};
    const accountId = this.extractAccountIdFromUrl(url);
    const params = new URLSearchParams(url.split('?')[1]);

    this.setQueryParam(queryParamObject, 'limit', ConfigService.get('MIRROR_NODE_LIMIT_PARAM'));
    this.setQueryParam(queryParamObject, 'timestamp', params.get('timestamp'));
    // scopes pagination to the lowerBoundTimestamp,
    // preventing from walking the full account history up to MIRROR_NODE_ACCOUNT_TXS_PG_MAX pages.
    this.setQueryParam(queryParamObject, 'timestamp', `gte:${lowerBoundTimestamp}`);

    const queryParams = this.getQueryParams(queryParamObject);

    return this.getPaginatedResults(
      `${MirrorNodeClient.GET_ACCOUNTS_BY_ID_ENDPOINT}${accountId}${queryParams}`,
      MirrorNodeClient.GET_ACCOUNTS_BY_ID_ENDPOINT,
      'transactions',
      requestDetails,
      [], // results
      1, // page
      ConfigService.get('MIRROR_NODE_ACCOUNT_TXS_PG_MAX'),
    );
  }

  public extractAccountIdFromUrl(url: string): string | null {
    const substringStartIndex = url.indexOf('/accounts/') + '/accounts/'.length;
    if (url.startsWith('0x', substringStartIndex)) {
      // evm addresss
      const regex = /\/accounts\/(0x[a-fA-F0-9]{40})/;
      const match = url.match(regex);
      const accountId = match ? match[1] : null;
      if (!accountId) {
        this.logger.error(`Unable to extract evm address from url %s`, url);
      }
      return String(accountId);
    } else {
      // account id
      const match = url.match(MirrorNodeClient.EVM_ADDRESS_REGEX);
      const accountId = match ? match[1] : null;
      if (!accountId) {
        this.logger.error(`Unable to extract account ID from url %s`, url);
      }
      return String(accountId);
    }
  }

  public async getTransactionsForAccount(
    accountId: string,
    timestampFrom: string,
    timestampTo: string,
    requestDetails: RequestDetails,
  ): Promise<IMirrorNodeTransactionRecord[]> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'account.id', accountId);
    this.setQueryParam(queryParamObject, 'timestamp', `gte:${timestampFrom}`);
    this.setQueryParam(queryParamObject, 'timestamp', `lt:${timestampTo}`);
    const queryParams = this.getQueryParams(queryParamObject);

    return this.getPaginatedResults(
      `${MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT}${queryParams}`,
      MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT,
      'transactions',
      requestDetails,
    );
  }

  public async getBalanceAtTimestamp(
    accountId: string,
    requestDetails: RequestDetails,
    timestamp?: string,
  ): Promise<IAccountBalancesPage | null> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'account.id', accountId);
    this.setQueryParam(queryParamObject, 'timestamp', timestamp);
    const queryParams = this.getQueryParams(queryParamObject);
    return this.get(
      `${MirrorNodeClient.GET_BALANCE_ENDPOINT}${queryParams}`,
      MirrorNodeClient.GET_BALANCE_ENDPOINT,
      requestDetails,
    );
  }

  public async getBlock(hashOrBlockNumber: string | number, requestDetails: RequestDetails): Promise<MirrorNodeBlock> {
    const cachedLabel = `${constants.CACHE_KEY.GET_BLOCK}.${hashOrBlockNumber}`;
    const cachedResponse = await this.cacheService.getAsync<CachedMirrorNodeBlock>(
      cachedLabel,
      MirrorNodeClient.GET_BLOCK_ENDPOINT,
    );
    if (cachedResponse) {
      // Copy rather than delete: the LRU cache hands back the stored object itself, so mutating it would drop the
      // marker from the cache entry too.
      const { _src, ...block } = cachedResponse;
      this.incrementMirrorCounter(
        'blockCacheHits',
        _src === MirrorNodeClient.BLOCK_CACHE_SOURCE_RANGE
          ? MirrorNodeClient.BLOCK_CACHE_SOURCE_RANGE
          : MirrorNodeClient.BLOCK_CACHE_SOURCE_GET_BLOCK,
      );
      return block;
    }

    const block = await this.get<MirrorNodeBlock>(
      `${MirrorNodeClient.GET_BLOCK_ENDPOINT}${hashOrBlockNumber}`,
      MirrorNodeClient.GET_BLOCK_ENDPOINT,
      requestDetails,
    );

    if (block) {
      await this.cacheService.set(cachedLabel, block, MirrorNodeClient.GET_BLOCK_ENDPOINT);
    }

    return block!;
  }

  public async getBlocks(
    requestDetails: RequestDetails,
    blockNumber?: number | string[],
    timestamp?: string,
    limitOrderParams?: ILimitOrderParams,
  ): Promise<MirrorNodeBlocksPage | null> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'block.number', blockNumber);
    this.setQueryParam(queryParamObject, 'timestamp', timestamp);
    this.setLimitOrderParams(queryParamObject, limitOrderParams);
    const queryParams = this.getQueryParams(queryParamObject);
    return this.get(
      `${MirrorNodeClient.GET_BLOCKS_ENDPOINT}${queryParams}`,
      MirrorNodeClient.GET_BLOCKS_ENDPOINT,
      requestDetails,
    );
  }

  /**
   * Retrieves every block in the inclusive numeric range `[fromBlock, toBlock]` as a flat list
   * ordered from oldest to newest, following the Mirror Node `links.next` cursor so the full
   * range is returned regardless of the server's per-page limit.
   *
   * Traversal is capped at `pageMax` pages to bound the number of upstream requests a single
   * range can generate, limiting the relay's exposure to resource exhaustion from an excessively
   * wide range. The cap is caller-supplied because how wide a range may legitimately get is a
   * property of the calling method, not of this endpoint; exceeding it throws `PAGINATION_MAX`
   * rather than returning a partial range.
   *
   * @param requestDetails - Request metadata used for logging and tracing.
   * @param fromBlock - Inclusive lower bound block number (oldest).
   * @param toBlock - Inclusive upper bound block number (newest).
   * @param pageMax - Maximum number of pages to traverse before throwing `PAGINATION_MAX`.
   * @param alreadyCached - Numbers of blocks the caller has just cached through {@link getBlock}. They are not
   * written again, so their cache entries keep the `getBlock` source and later hits on them are not counted as
   * range reuse.
   * @returns Blocks in ascending order by block number.
   */
  public async getBlocksByRange(
    requestDetails: RequestDetails,
    fromBlock: number,
    toBlock: number,
    pageMax: number,
    alreadyCached: readonly number[] = [],
  ): Promise<MirrorNodeBlock[]> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'block.number', [`gte:${fromBlock}`, `lte:${toBlock}`]);
    this.setQueryParam(queryParamObject, 'limit', ConfigService.get('MIRROR_NODE_LIMIT_PARAM'));
    this.setQueryParam(queryParamObject, 'order', MirrorNodeClient.ORDER.ASC);
    const queryParams = this.getQueryParams(queryParamObject);

    const blocks: MirrorNodeBlock[] = await this.getPaginatedResults(
      `${MirrorNodeClient.GET_BLOCKS_ENDPOINT}${queryParams}`,
      MirrorNodeClient.GET_BLOCKS_ENDPOINT,
      'blocks',
      requestDetails,
      [],
      1,
      pageMax,
    );

    if (ConfigService.get('MIRROR_NODE_BLOCK_RANGE_CACHE_ENABLED')) {
      const skip = new Set(alreadyCached);
      const blocksToCache = blocks.filter((block) => !skip.has(block.number));
      // Each entry carries a source marker so getBlock can count hits on range-written entries separately.
      await Promise.all(
        blocksToCache.map((block) =>
          this.cacheService.set(
            `${constants.CACHE_KEY.GET_BLOCK}.${block.number}`,
            { ...block, _src: MirrorNodeClient.BLOCK_CACHE_SOURCE_RANGE } satisfies CachedMirrorNodeBlock,
            MirrorNodeClient.GET_BLOCK_ENDPOINT,
          ),
        ),
      );
      if (blocksToCache.length > 0) {
        this.incrementMirrorCounter(
          'blockRangeCacheWrites',
          MirrorNodeClient.GET_BLOCKS_ENDPOINT,
          blocksToCache.length,
        );
      }
    }

    return blocks;
  }

  public async getContract(
    contractIdOrAddress: string,
    requestDetails: RequestDetails,
    retries?: number,
    timestamp?: string,
  ): Promise<IMirrorNodeContract | null> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'timestamp', timestamp);
    const queryParams = this.getQueryParams(queryParamObject);

    return this.get<IMirrorNodeContract>(
      `${MirrorNodeClient.GET_CONTRACT_ENDPOINT}${contractIdOrAddress}${queryParams}`,
      MirrorNodeClient.GET_CONTRACT_ENDPOINT,
      requestDetails,
      retries,
    );
  }

  public getIsValidContractCacheLabel(contractIdOrAddress: string): string {
    return `${constants.CACHE_KEY.GET_CONTRACT}.valid.${contractIdOrAddress}`;
  }

  public async getIsValidContractCache(contractIdOrAddress: string): Promise<boolean | null> {
    const cachedLabel = this.getIsValidContractCacheLabel(contractIdOrAddress);
    return await this.cacheService.getAsync<boolean>(cachedLabel, MirrorNodeClient.GET_CONTRACT_ENDPOINT);
  }

  public async isValidContract(
    contractIdOrAddress: string,
    requestDetails: RequestDetails,
    retries?: number,
  ): Promise<boolean> {
    const cachedResponse = await this.getIsValidContractCache(contractIdOrAddress);
    if (cachedResponse != null) {
      return cachedResponse;
    }

    const contract = await this.getContractId(contractIdOrAddress, requestDetails, retries);
    const valid = contract != null;

    const cachedLabel = this.getIsValidContractCacheLabel(contractIdOrAddress);
    await this.cacheService.set(
      cachedLabel,
      valid,
      MirrorNodeClient.GET_CONTRACT_ENDPOINT,
      constants.CACHE_TTL.ONE_DAY,
    );
    return valid;
  }

  public async getContractId(
    contractIdOrAddress: string,
    requestDetails: RequestDetails,
    retries?: number,
  ): Promise<string | null> {
    const cachedLabel = `${constants.CACHE_KEY.GET_CONTRACT}.id.${contractIdOrAddress}`;
    const cachedResponse = await this.cacheService.getAsync<string>(
      cachedLabel,
      MirrorNodeClient.GET_CONTRACT_ENDPOINT,
    );
    if (cachedResponse != null) {
      return cachedResponse;
    }

    const contract = await this.get<IMirrorNodeContract>(
      `${MirrorNodeClient.GET_CONTRACT_ENDPOINT}${contractIdOrAddress}`,
      MirrorNodeClient.GET_CONTRACT_ENDPOINT,
      requestDetails,
      retries,
    );

    if (contract != null) {
      const id = contract.contract_id;
      await this.cacheService.set(cachedLabel, id, MirrorNodeClient.GET_CONTRACT_ENDPOINT, constants.CACHE_TTL.ONE_DAY);
      return id;
    }

    return null;
  }

  public async getContractResult(
    transactionIdOrHash: string,
    requestDetails: RequestDetails,
  ): Promise<MirrorNodeContractResultDetails | null> {
    const cacheKey = `${constants.CACHE_KEY.GET_CONTRACT_RESULT}.${transactionIdOrHash}`;
    const cachedResponse = await this.cacheService.getAsync<MirrorNodeContractResultDetails>(
      cacheKey,
      MirrorNodeClient.GET_CONTRACT_RESULT_ENDPOINT,
    );

    if (cachedResponse) {
      return cachedResponse;
    }

    const resourcePath = `${MirrorNodeClient.GET_CONTRACT_RESULT_ENDPOINT}${transactionIdOrHash}`;
    const response = await this.get<MirrorNodeContractResultDetails>(
      MirrorNodeClient.withHbarDisabled(resourcePath),
      MirrorNodeClient.GET_CONTRACT_RESULT_ENDPOINT,
      requestDetails,
    );

    if (
      response != null &&
      response.transaction_index != null &&
      response.block_number != null &&
      response.block_hash !== constants.EMPTY_HEX &&
      response.result === 'SUCCESS'
    ) {
      await this.cacheService.set(
        cacheKey,
        response,
        MirrorNodeClient.GET_CONTRACT_RESULT_ENDPOINT,
        constants.CACHE_TTL.ONE_HOUR,
      );
    }

    return response;
  }

  /**
   * Retrieves contract results with a retry mechanism to handle immature records.
   * When querying the /contracts/results api, there are cases where the records are "immature" - meaning
   * some fields are not yet properly populated in the mirror node DB at the time of the request.
   *
   * An immature record can be characterized by:
   * - `transaction_index` being null/undefined
   * - `block_number` being null/undefined
   * - `block_hash` being '0x' (empty hex)
   *
   * This method implements a retry mechanism to handle immature records by polling until either:
   * - The record matures (all fields are properly populated)
   * - The maximum retry count is reached
   *
   * @param methodName - The name of the method used to fetch contract results.
   * @param args - The arguments to be passed to the specified method for fetching contract results.
   * @returns - A promise resolving to the fetched contract result, either mature or the last fetched result after retries.
   */
  public async getContractResultWithRetry<T = unknown>(methodName: string, args: unknown[]): Promise<T> {
    const mirrorNodeRetryDelay = this.getMirrorNodeRetryDelay();
    const mirrorNodeRequestRetryCount = this.getMirrorNodeRequestRetryCount();

    let contractResult = await Reflect.get(this as MirrorNodeClient, methodName).apply(this, args);

    for (let i = 0; i < mirrorNodeRequestRetryCount; i++) {
      const isLastAttempt = i === mirrorNodeRequestRetryCount - 1;

      if (contractResult) {
        const contractObjects = Array.isArray(contractResult) ? contractResult : [contractResult];

        let foundImmatureRecord = false;

        for (const contractObject of contractObjects) {
          if (!isImmatureContractRecord(contractObject, this.logger)) continue;

          // A record rejected by a Hedera-specific validation never reached the EVM, so it is never part of
          // a block and no amount of polling can populate its block linkage. It is a final record, not an
          // immature one: skip it so it neither triggers a retry nor holds up the rest of the batch.
          if (Utils.isRejectedDueToHederaSpecificValidation(contractObject)) {
            if (this.logger.isLevelEnabled('debug')) {
              this.logger.debug(
                `Contract result was rejected before EVM execution and will never be part of a block; skipping immature-record polling: contract_result=%s`,
                JSON.stringify(contractObject),
              );
            }
            continue;
          }

          if (isChildContractRecord(contractObject)) {
            if (this.logger.isLevelEnabled('debug')) {
              this.logger.debug(
                `Contract result belongs to a child transaction and is never assigned an index; skipping polling: contract_result=%s`,
                JSON.stringify(contractObject),
              );
            }
            continue;
          }

          // Found immature record, log the info, set flag and exit record traversal
          if (this.logger.isLevelEnabled('debug')) {
            this.logger.debug(
              `Contract result contains nullable transaction_index or block_number, or block_hash is an empty hex (0x): contract_result=%s. %s}`,
              JSON.stringify(contractObject),
              !isLastAttempt ? `Retrying after a delay of ${mirrorNodeRetryDelay} ms.` : ``,
            );
          }

          // If immature records persist after the final polling attempt, throw DEPENDENT_SERVICE_IMMATURE_RECORDS
          if (isLastAttempt) {
            throw predefined.DEPENDENT_SERVICE_IMMATURE_RECORDS;
          }

          foundImmatureRecord = true;
          break;
        }

        // if foundImmatureRecord is still false after record traversal, it means no immature record was found. Simply return contractResult to stop the polling process
        if (!foundImmatureRecord) return contractResult;

        // if immature record found, wait and retry and update contractResult
        await new Promise((r) => setTimeout(r, mirrorNodeRetryDelay));
        contractResult = await Reflect.get(this as MirrorNodeClient, methodName).apply(this, args);
      } else {
        break;
      }
    }

    // Return final result after all retry attempts, regardless of record maturity
    return contractResult;
  }

  public async getContractResults(
    requestDetails: RequestDetails,
    contractResultsParams?: IContractResultsParams,
    limitOrderParams?: ILimitOrderParams,
    paginationOptions?: IPaginationOptions<MirrorNodeContractResult>,
  ): Promise<MirrorNodeContractResult[]> {
    const queryParamObject = {};
    this.setContractResultsParams(queryParamObject, contractResultsParams);
    this.setLimitOrderParams(queryParamObject, limitOrderParams);
    const queryParams = this.getQueryParams(queryParamObject);
    return this.getPaginatedResults<MirrorNodeContractResult>(
      MirrorNodeClient.withHbarDisabled(`${MirrorNodeClient.GET_CONTRACT_RESULTS_ENDPOINT}${queryParams}`),
      MirrorNodeClient.GET_CONTRACT_RESULTS_ENDPOINT,
      'results',
      requestDetails,
      [],
      1,
      MirrorNodeClient.mirrorNodeContractResultsPageMax,
      paginationOptions,
    );
  }

  /**
   * Returns the newest contract result sent by an address at or before a timestamp that `isAccepted` accepts.
   *
   * Reads one page at a time, newest first, and stops at the first accepted result, so a busy sender's
   * history is not read in full. `sender` matches the EVM alias, the long-zero address and the `0.0.x` ID alike.
   *
   * @param sender - The sender, as an EVM address or account ID.
   * @param timestampTo - The inclusive upper bound consensus timestamp, e.g. a block's `timestamp.to`.
   * @param isAccepted - Decides which results count; rejected ones are skipped.
   * @param requestDetails - Request metadata for logging and tracing.
   * @returns The newest accepted result, or null when the sender has none up to `timestampTo`.
   * @throws {JsonRpcError} `PAGINATION_MAX` when `MIRROR_NODE_CONTRACT_RESULTS_PG_MAX` pages hold no accepted result.
   */
  public async getLatestContractResultBySender(
    sender: string,
    timestampTo: string,
    isAccepted: (result: MirrorNodeContractResult) => boolean,
    requestDetails: RequestDetails,
  ): Promise<MirrorNodeContractResult | null> {
    const queryParamObject = {};
    this.setContractResultsParams(queryParamObject, { from: sender, timestamp: `lte:${timestampTo}` });
    this.setLimitOrderParams(
      queryParamObject,
      this.getLimitOrderQueryParam(ConfigService.get('MIRROR_NODE_LIMIT_PARAM'), constants.ORDER.DESC),
    );

    const pageMax = MirrorNodeClient.mirrorNodeContractResultsPageMax;
    let url: string | undefined = MirrorNodeClient.withHbarDisabled(
      `${MirrorNodeClient.GET_CONTRACT_RESULTS_ENDPOINT}${this.getQueryParams(queryParamObject)}`,
    );

    for (let page = 1; url; page++) {
      if (page > pageMax) {
        throw predefined.PAGINATION_MAX(pageMax);
      }

      const response: MirrorNodeContractResultsPage<MirrorNodeContractResult> | null = await this.get(
        url,
        MirrorNodeClient.GET_CONTRACT_RESULTS_ENDPOINT,
        requestDetails,
      );

      const accepted = response?.results.find(isAccepted);
      if (accepted) {
        return accepted;
      }

      url = response?.links.next?.replace(constants.NEXT_LINK_PREFIX, '');
    }

    return null;
  }

  /**
   * Returns the single most-recent contract result within a block's timestamp range
   * using a direct non-paginated GET.
   *
   * @param block - The block whose timestamp bounds define the query range.
   * @param requestDetails - Request metadata for logging/tracing.
   * @returns The latest contract result, or null when the block contains no contract results.
   */
  public async getLatestContractResultForBlock(
    block: MirrorNodeBlock,
    requestDetails: RequestDetails,
  ): Promise<MirrorNodeContractResult | null> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'timestamp', [`gte:${block.timestamp.from}`, `lte:${block.timestamp.to}`]);
    this.setQueryParam(queryParamObject, 'limit', 1);
    this.setQueryParam(queryParamObject, 'order', MirrorNodeClient.ORDER.DESC);
    const queryParams = this.getQueryParams(queryParamObject);

    const response = await this.get<{ results: MirrorNodeContractResult[] }>(
      MirrorNodeClient.withHbarDisabled(`${MirrorNodeClient.GET_CONTRACT_RESULTS_ENDPOINT}${queryParams}`),
      MirrorNodeClient.GET_CONTRACT_RESULTS_ENDPOINT,
      requestDetails,
    );
    return response?.results?.[0] ?? null;
  }

  public async getContractResultsDetails(
    contractId: string,
    timestamp: string,
    requestDetails: RequestDetails,
  ): Promise<MirrorNodeContractResultDetails | null> {
    return this.get<MirrorNodeContractResultDetails | null>(
      MirrorNodeClient.withHbarDisabled(this.getContractResultsDetailsByContractIdAndTimestamp(contractId, timestamp)),
      MirrorNodeClient.GET_CONTRACT_RESULTS_DETAILS_BY_CONTRACT_ID_ENDPOINT,
      requestDetails,
    );
  }

  public async getContractsResultsActions(
    transactionIdOrHash: string,
    requestDetails: RequestDetails,
  ): Promise<ContractAction[]> {
    return this.getPaginatedResults(
      `${this.getContractResultsActionsByTransactionIdPath(transactionIdOrHash)}`,
      MirrorNodeClient.GET_CONTRACTS_RESULTS_ACTIONS,
      'actions',
      requestDetails,
    );
  }

  public async getContractsResultsOpcodes(
    transactionIdOrHash: string,
    requestDetails: RequestDetails,
    params?: { memory?: boolean; stack?: boolean; storage?: boolean },
  ): Promise<IOpcodesResponse | null> {
    const queryParams = params ? this.getQueryParams(params) : '';
    return this.get<IOpcodesResponse>(
      `${this.getContractResultsOpcodesByTransactionIdPath(transactionIdOrHash)}${queryParams}`,
      MirrorNodeClient.GET_CONTRACTS_RESULTS_OPCODES,
      requestDetails,
    );
  }

  /**
   * Retrieves the state a transaction touched, as recorded by the mirror node.
   *
   * Unlike `/contracts/{id}/state`, the returned storage holds only the slots the transaction read or wrote.
   * Available from mirror node v0.165.0 and gated behind `hiero.mirror.web3.api.prestate.enabled`, so a 501
   * is expected wherever the flag is off.
   *
   * @param transactionIdOrHash - The transaction to trace.
   * @param requestDetails - Details for request tracking and logging.
   * @param params - Whether to include each account's code and storage, both by default, and whether to return
   * the diff between the state before and after the transaction.
   * @returns The prestate response, or null when the transaction has none.
   */
  public async getContractResultPrestate(
    transactionIdOrHash: string,
    requestDetails: RequestDetails,
    params: { code: boolean; storage: boolean; diff: boolean } = { code: true, storage: true, diff: false },
  ): Promise<IPrestateResponse | null> {
    const queryParams = this.getQueryParams({
      code: params.code,
      storage: params.storage,
      diff: params.diff,
    });

    return this.get<IPrestateResponse>(
      `${this.getContractResultsPrestateByTransactionIdPath(transactionIdOrHash)}${queryParams}`,
      MirrorNodeClient.GET_CONTRACTS_RESULTS_PRESTATE,
      requestDetails,
    );
  }

  public async getContractResultsByAddress(
    contractIdOrAddress: string,
    requestDetails: RequestDetails,
    contractResultsParams?: IContractResultsParams,
    limitOrderParams?: ILimitOrderParams,
  ): Promise<MirrorNodeContractResultsPage | null> {
    const queryParamObject = {};
    this.setContractResultsParams(queryParamObject, contractResultsParams);
    this.setLimitOrderParams(queryParamObject, limitOrderParams);
    const queryParams = this.getQueryParams(queryParamObject);
    return this.get(
      MirrorNodeClient.withHbarDisabled(
        `${MirrorNodeClient.getContractResultsByAddressPath(contractIdOrAddress)}${queryParams}`,
      ),
      MirrorNodeClient.GET_CONTRACT_RESULTS_BY_ADDRESS_ENDPOINT,
      requestDetails,
    );
  }

  public async getContractResultsByAddressAndTimestamp(
    contractIdOrAddress: string,
    timestamp: string,
    requestDetails: RequestDetails,
  ): Promise<MirrorNodeContractResultDetails | null> {
    const apiPath = MirrorNodeClient.getContractResultsByAddressAndTimestampPath(contractIdOrAddress, timestamp);
    return this.get<MirrorNodeContractResultDetails | null>(
      MirrorNodeClient.withHbarDisabled(apiPath),
      MirrorNodeClient.GET_CONTRACT_RESULTS_DETAILS_BY_ADDRESS_AND_TIMESTAMP_ENDPOINT,
      requestDetails,
    );
  }

  private prepareLogsParams(
    contractLogsResultsParams?: IContractLogsResultsParams,
    limitOrderParams?: ILimitOrderParams,
  ): string {
    const queryParamObject = {};
    if (contractLogsResultsParams) {
      this.setQueryParam(queryParamObject, 'transaction.hash', contractLogsResultsParams['transaction.hash']);
      this.setQueryParam(queryParamObject, 'index', contractLogsResultsParams.index);
      this.setQueryParam(queryParamObject, 'timestamp', contractLogsResultsParams.timestamp);
      this.setQueryParam(queryParamObject, 'topic0', contractLogsResultsParams.topic0);
      this.setQueryParam(queryParamObject, 'topic1', contractLogsResultsParams.topic1);
      this.setQueryParam(queryParamObject, 'topic2', contractLogsResultsParams.topic2);
      this.setQueryParam(queryParamObject, 'topic3', contractLogsResultsParams.topic3);
    }

    this.setLimitOrderParams(queryParamObject, limitOrderParams);
    return this.getQueryParams(queryParamObject);
  }

  private calculateMaxPage(params?: IContractLogsResultsParams): number {
    const timestamp = params?.timestamp;
    if (!Array.isArray(timestamp)) {
      return MirrorNodeClient.mirrorNodeContractResultsLogsPageMax;
    }
    const gte = Number(timestamp.find((v) => v.startsWith('gte' + ':'))?.split(':')[1]);
    const lte = Number(timestamp.find((v) => v.startsWith('lte' + ':'))?.split(':')[1]);

    // difference of less than 3 seconds guarantees that we're querying only 1 block
    return Number.isFinite(gte) && Number.isFinite(lte) && lte - gte < 3
      ? MirrorNodeClient.mirrorNodeContractResultsLogsBlockRangePageMax
      : MirrorNodeClient.mirrorNodeContractResultsLogsPageMax;
  }

  /**
   * Retrieves contract results log with a retry mechanism to handle immature records.
   * When querying the /contracts/results/logs api, there are cases where the records are "immature" - meaning
   * some fields are not yet properly populated in the mirror node DB at the time of the request.
   *
   * An immature record can be characterized by:
   * - `transaction_index` being null/undefined
   * - `log index` being null/undefined
   * - `block_number` being null/undefined
   * - `block_hash` being '0x' (empty hex)
   *
   * When size limits are given, every page is charged to the call's budget as it arrives. The bytes of an attempt
   * that is retried are released first, so the same logs are never counted twice.
   *
   * @param fetchFn - Async function that fetches the log results, reporting each page through the given options
   * @param requestDetails - Request details for logging
   * @param maxAttempts - Maximum total fetch attempts (initial + retries). For example, 10 means 1 initial + 9 retries.
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @param attempt - Current attempt number
   * @returns Array of mature log results
   * @throws DEPENDENT_SERVICE_IMMATURE_RECORDS error if immature records persist after all attempts
   * @throws LOGS_RESPONSE_SIZE_EXCEEDED once the call's budget is exceeded
   */
  private async fetchLogsWithImmatureRetry(
    fetchFn: (options?: IPaginationOptions<MirrorNodeContractLog>) => Promise<MirrorNodeContractLog[]>,
    requestDetails: RequestDetails,
    maxAttempts: number,
    limits?: ILogsSizeLimits,
    attempt: number = 0,
  ): Promise<MirrorNodeContractLog[]> {
    let chargedBytes = 0;
    const options: IPaginationOptions<MirrorNodeContractLog> | undefined = limits && {
      maxPageBytes: limits.maxPageBytes,
      onPage: (logs): void => {
        const bytes = estimateLogsResponseSize(logs);
        chargedBytes += bytes;
        limits.budget.consume(bytes);
      },
    };

    const logResults = await fetchFn(options);
    const hasImmatureRecords = logResults.some(
      (log) => log && (isImmatureContractRecord(log, this.logger) || log.index == null),
    );

    if (hasImmatureRecords) {
      const isLastAttempt = attempt >= maxAttempts - 1;
      if (!isLastAttempt) {
        // the retry fetches the same logs again, so the bytes of this attempt must not stay charged
        limits?.budget.release(chargedBytes);
        const retryDelay = this.getMirrorNodeRetryDelay();
        this.logger.debug(
          'Immature log records detected, retrying after %sms (attempt %s/%s)',
          retryDelay,
          attempt + 1,
          maxAttempts,
        );
        await new Promise((r) => setTimeout(r, retryDelay));
        limits?.budget.assertNotExceeded();
        return this.fetchLogsWithImmatureRetry(fetchFn, requestDetails, maxAttempts, limits, attempt + 1);
      } else {
        throw predefined.DEPENDENT_SERVICE_IMMATURE_RECORDS;
      }
    }

    return logResults || [];
  }

  /**
   * Retrieves contract results logs with retry mechanism for immature records.
   *
   * Supports parallel timestamp slicing for optimized performance on large result sets.
   * When sliceCount > 1, splits timestamp range into concurrent slices for parallel fetching.
   *
   * @param requestDetails - Request details for logging and tracking
   * @param sliceCount - Number of timestamp slices for parallel fetching. Default is 1 (sequential mode).
   * @param contractLogsResultsParams - Query parameters for contract logs results
   * @param limitOrderParams - Pagination limit and ordering parameters
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @returns Mature contract logs results array
   */
  public async getContractResultsLogsWithRetry(
    requestDetails: RequestDetails,
    sliceCount: number = 1,
    contractLogsResultsParams?: IContractLogsResultsParams,
    limitOrderParams?: ILimitOrderParams,
    limits?: ILogsSizeLimits,
  ): Promise<MirrorNodeContractLog[]> {
    return this.fetchContractLogsWithSlicingSupport(
      MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_ENDPOINT,
      MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_ENDPOINT,
      requestDetails,
      sliceCount,
      MirrorNodeClient.createLogsCallLimiter(),
      contractLogsResultsParams,
      limitOrderParams,
      limits,
    );
  }

  /**
   * Retrieves contract results logs for a specific address with retry mechanism for immature records.
   *
   * Supports parallel timestamp slicing for optimized performance on large result sets.
   * When sliceCount > 1, splits timestamp range into concurrent slices for parallel fetching.
   *
   * @param address - Contract address to fetch logs for
   * @param requestDetails - Request details for logging and tracking
   * @param sliceCount - Number of timestamp slices for parallel fetching. Default is 1 (sequential mode).
   * @param contractLogsResultsParams - Query parameters for contract logs results
   * @param limitOrderParams - Pagination limit and ordering parameters
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @param callLimiter - Limiter of the log retrieval, shared by all of its addresses; a new one by default
   * @returns Mature contract logs results array for the specified address
   */
  public async getContractResultsLogsByAddress(
    address: string,
    requestDetails: RequestDetails,
    sliceCount: number = 1,
    contractLogsResultsParams?: IContractLogsResultsParams,
    limitOrderParams?: ILimitOrderParams,
    limits?: ILogsSizeLimits,
    callLimiter: ConcurrencyLimiter = MirrorNodeClient.createLogsCallLimiter(),
  ): Promise<MirrorNodeContractLog[]> {
    if (address === constants.ZERO_ADDRESS_HEX) return [];

    const apiEndpoint = MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_BY_ADDRESS_ENDPOINT.replace(
      MirrorNodeClient.ADDRESS_PLACEHOLDER,
      address,
    );

    return this.fetchContractLogsWithSlicingSupport(
      apiEndpoint,
      MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_BY_ADDRESS_ENDPOINT,
      requestDetails,
      sliceCount,
      callLimiter,
      contractLogsResultsParams,
      limitOrderParams,
      limits,
    );
  }

  /**
   * Core implementation for fetching contract logs with optional parallel timestamp slicing.
   * Shared by both generic and address-specific log retrieval methods to eliminate duplication.
   *
   * Attempts timestamp slicing when sliceCount > 1 and timestamp range is provided. An address is sliced only when
   * its first page has a next link; otherwise that page is the result.
   * Falls back to sequential pagination when slicing is not applicable, the range cannot be split, or a slice
   * reached its page cap. Any other error from the slices is thrown to the caller.
   *
   * @param apiEndpoint - API endpoint to use for log retrieval
   * @param pathLabel - Template path for error handling categorization
   * @param requestDetails - Request details for logging and tracking
   * @param sliceCount - Number of timestamp slices for parallel fetching
   * @param callLimiter - Limiter of the log retrieval; every slice, or the sequential fetch, holds one of its permits
   * @param contractLogsResultsParams - Query parameters for contract logs results
   * @param limitOrderParams - Pagination limit and ordering parameters
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @returns Mature contract logs results array
   */
  private async fetchContractLogsWithSlicingSupport(
    apiEndpoint: string,
    pathLabel: string,
    requestDetails: RequestDetails,
    sliceCount: number,
    callLimiter: ConcurrencyLimiter,
    contractLogsResultsParams?: IContractLogsResultsParams,
    limitOrderParams?: ILimitOrderParams,
    limits?: ILogsSizeLimits,
  ): Promise<MirrorNodeContractLog[]> {
    const timestampRange = contractLogsResultsParams?.timestamp;
    const isSliced = Boolean(timestampRange) && sliceCount > 1;
    const isAddressFetch = pathLabel === MirrorNodeClient.GET_CONTRACT_RESULT_LOGS_BY_ADDRESS_ENDPOINT;

    // The slice count is sized for the whole range, and one address rarely has more than a page of it.
    if (isSliced && isAddressFetch) {
      const firstPage = await this.fetchFirstLogsPage(
        apiEndpoint,
        pathLabel,
        requestDetails,
        callLimiter,
        contractLogsResultsParams,
        limitOrderParams,
        limits,
      );

      this.incrementMirrorCounter('logAddressFetches', firstPage.hasNextPage ? 'sliced' : 'first_page');

      if (!firstPage.hasNextPage) {
        return firstPage.logs;
      }
    }

    // Attempt parallel timestamp slicing when applicable
    if (isSliced) {
      const slicesLimits: ILogsSizeLimits | undefined = limits && {
        ...limits,
        budget: limits.budget.createChild(),
      };
      try {
        return await this.getContractResultsLogsWithTimestampSlicing(
          apiEndpoint,
          pathLabel,
          requestDetails,
          timestampRange,
          sliceCount,
          callLimiter,
          contractLogsResultsParams,
          limitOrderParams,
          slicesLimits,
        );
      } catch (error) {
        // The range could not be split: no request was sent yet, so nothing is fetched twice.
        const isTimestampError =
          error instanceof Error &&
          (error.message.startsWith('Invalid timestamp range') || error.message.startsWith('Invalid Hedera timestamp'));

        // A slice had more pages than a slice may have; the sequential fetch has a higher page cap.
        const isSlicePageCapError = error instanceof JsonRpcError && error.code === predefined.PAGINATION_MAX(0).code;

        const isSizeLimitError = MirrorNodeClient.isLogsSizeError(error, limits);
        const isFetchedSequentially = (isTimestampError || isSlicePageCapError) && !isSizeLimitError;

        // Any other error goes to the caller: fetching the whole range again would only repeat the load.
        if (!isFetchedSequentially) {
          throw error;
        }

        this.logger.warn(
          'Timestamp slicing failed (%s), falling back to sequential: %s',
          isTimestampError ? 'configuration error' : 'slice page cap reached',
          (error as Error).message,
        );

        this.incrementMirrorCounter('logSequentialFallbacks', isTimestampError ? 'invalid_range' : 'slice_page_cap');

        slicesLimits?.budget.release(slicesLimits.budget.usedBytes);
      }
    }

    // Sequential fetching: fallback or when slicing not applicable
    const queryParams = this.prepareLogsParams(contractLogsResultsParams, limitOrderParams);

    const release = await this.acquireLogsCallPermit(callLimiter, pathLabel, getRequestAbortSignal(requestDetails));
    try {
      return await this.fetchLogsWithImmatureRetry(
        (options) =>
          this.getPaginatedResults(
            `${apiEndpoint}${queryParams}`,
            pathLabel,
            MirrorNodeClient.CONTRACT_RESULT_LOGS_PROPERTY,
            requestDetails,
            [],
            1,
            this.calculateMaxPage(contractLogsResultsParams),
            options,
          ),
        requestDetails,
        this.getMirrorNodeRequestRetryCount(),
        limits,
      );
    } finally {
      release();
    }
  }

  /**
   * Fetches the first page of the logs of an address over its whole timestamp range, without slicing.
   *
   * A page without a next link holds every log of the address in the range. A page with a next link is dropped,
   * and none of its bytes are charged to the size limits: the caller fetches the range again in slices.
   *
   * @param apiEndpoint - API endpoint of the address
   * @param pathLabel - Template path for error handling categorization
   * @param requestDetails - Request details for logging and tracking
   * @param callLimiter - Limiter of the log retrieval; the page holds one of its permits
   * @param contractLogsResultsParams - Query parameters for contract logs results
   * @param limitOrderParams - Pagination limit and ordering parameters
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @returns The mature logs of the page, and whether the address has more logs than the page holds
   */
  private async fetchFirstLogsPage(
    apiEndpoint: string,
    pathLabel: string,
    requestDetails: RequestDetails,
    callLimiter: ConcurrencyLimiter,
    contractLogsResultsParams?: IContractLogsResultsParams,
    limitOrderParams?: ILimitOrderParams,
    limits?: ILogsSizeLimits,
  ): Promise<{ logs: MirrorNodeContractLog[]; hasNextPage: boolean }> {
    const queryParams = this.prepareLogsParams(contractLogsResultsParams, limitOrderParams);
    let hasNextPage = false;

    const release = await this.acquireLogsCallPermit(callLimiter, pathLabel, getRequestAbortSignal(requestDetails));
    try {
      const logs = await this.fetchLogsWithImmatureRetry(
        async (options) => {
          const response = await this.get<Record<string, MirrorNodeContractLog[]> & { links?: IMirrorNodeLinks }>(
            `${apiEndpoint}${queryParams}`,
            pathLabel,
            requestDetails,
            undefined,
            options?.maxPageBytes,
          );

          hasNextPage = Boolean(response?.links?.next);
          if (hasNextPage) {
            return [];
          }

          const page = response?.[MirrorNodeClient.CONTRACT_RESULT_LOGS_PROPERTY] ?? [];
          options?.onPage?.(page);

          return page;
        },
        requestDetails,
        this.getMirrorNodeRequestRetryCount(),
        limits,
      );

      return { logs, hasNextPage };
    } finally {
      release();
    }
  }

  public async getEarliestBlock(requestDetails: RequestDetails): Promise<MirrorNodeBlock | null> {
    const cachedLabel = `${constants.CACHE_KEY.GET_BLOCK}.earliest`;
    const cachedResponse = await this.cacheService.getAsync<MirrorNodeBlock>(
      cachedLabel,
      MirrorNodeClient.GET_BLOCKS_ENDPOINT,
    );
    if (cachedResponse) {
      return cachedResponse;
    }

    const blocks = await this.getBlocks(
      requestDetails,
      undefined,
      undefined,
      this.getLimitOrderQueryParam(1, MirrorNodeClient.ORDER.ASC),
    );
    if (blocks && blocks.blocks.length > 0) {
      const block = blocks.blocks[0];
      await this.cacheService.set(
        cachedLabel,
        block,
        MirrorNodeClient.GET_BLOCKS_ENDPOINT,
        constants.CACHE_TTL.ONE_DAY,
      );
      return block;
    }

    return null;
  }

  public async getLatestBlock(requestDetails: RequestDetails): Promise<MirrorNodeBlocksPage | null> {
    return this.getBlocks(
      requestDetails,
      undefined,
      undefined,
      this.getLimitOrderQueryParam(1, MirrorNodeClient.ORDER.DESC),
    );
  }

  public getLimitOrderQueryParam(limit: number, order: string): ILimitOrderParams {
    return { limit: limit, order: order };
  }

  public async getNetworkExchangeRate(
    requestDetails: RequestDetails,
    timestamp?: string,
  ): Promise<INetworkExchangeRate | null> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'timestamp', timestamp);
    const queryParams = this.getQueryParams(queryParamObject);
    return this.get<INetworkExchangeRate>(
      `${MirrorNodeClient.GET_NETWORK_EXCHANGERATE_ENDPOINT}${queryParams}`,
      MirrorNodeClient.GET_NETWORK_EXCHANGERATE_ENDPOINT,
      requestDetails,
    );
  }

  public async getNetworkFees(
    requestDetails: RequestDetails,
    timestamp?: string,
    order?: string,
  ): Promise<INetworkFees | null> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'timestamp', timestamp);
    this.setQueryParam(queryParamObject, 'order', order);
    const queryParams = this.getQueryParams(queryParamObject);
    return this.get(
      `${MirrorNodeClient.GET_NETWORK_FEES_ENDPOINT}${queryParams}`,
      MirrorNodeClient.GET_NETWORK_FEES_ENDPOINT,
      requestDetails,
    );
  }

  private static getContractResultsByAddressPath(address: string): string {
    return MirrorNodeClient.GET_CONTRACT_RESULTS_BY_ADDRESS_ENDPOINT.replace(
      MirrorNodeClient.ADDRESS_PLACEHOLDER,
      address,
    );
  }

  private static getContractResultsByAddressAndTimestampPath(address: string, timestamp: string): string {
    return MirrorNodeClient.GET_CONTRACT_RESULTS_DETAILS_BY_ADDRESS_AND_TIMESTAMP_ENDPOINT.replace(
      MirrorNodeClient.ADDRESS_PLACEHOLDER,
      address,
    ).replace(MirrorNodeClient.TIMESTAMP_PLACEHOLDER, timestamp);
  }

  public getContractResultsDetailsByContractIdAndTimestamp(contractId: string, timestamp: string): string {
    return MirrorNodeClient.GET_CONTRACT_RESULTS_DETAILS_BY_CONTRACT_ID_ENDPOINT.replace(
      MirrorNodeClient.CONTRACT_ID_PLACEHOLDER,
      contractId,
    ).replace(MirrorNodeClient.TIMESTAMP_PLACEHOLDER, timestamp);
  }

  private getContractResultsActionsByTransactionIdPath(transactionIdOrHash: string): string {
    return MirrorNodeClient.GET_CONTRACTS_RESULTS_ACTIONS.replace(
      MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER,
      transactionIdOrHash,
    );
  }

  private getContractResultsOpcodesByTransactionIdPath(transactionIdOrHash: string): string {
    return MirrorNodeClient.GET_CONTRACTS_RESULTS_OPCODES.replace(
      MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER,
      transactionIdOrHash,
    );
  }

  private getContractResultsPrestateByTransactionIdPath(transactionIdOrHash: string): string {
    return MirrorNodeClient.GET_CONTRACTS_RESULTS_PRESTATE.replace(
      MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER,
      transactionIdOrHash,
    );
  }

  public async getTokenById(tokenId: string, requestDetails: RequestDetails, retries?: number): Promise<unknown> {
    return this.get(
      `${MirrorNodeClient.GET_TOKENS_ENDPOINT}/${tokenId}`,
      MirrorNodeClient.GET_TOKENS_ENDPOINT,
      requestDetails,
      retries,
    );
  }

  public async getScheduleById(scheduleId: string, requestDetails: RequestDetails, retries?: number): Promise<unknown> {
    return this.get(
      `${MirrorNodeClient.GET_SCHEDULES_ENDPOINT}/${scheduleId}`,
      MirrorNodeClient.GET_SCHEDULES_ENDPOINT,
      requestDetails,
      retries,
    );
  }

  public async getLatestContractResultsByAddress(
    address: string,
    blockEndTimestamp: string | undefined,
    limit: number,
    requestDetails: RequestDetails,
  ): Promise<MirrorNodeContractResultsPage | null> {
    // retrieve the timestamp of the contract
    const contractResultsParams: IContractResultsParams = blockEndTimestamp
      ? { timestamp: `lte:${blockEndTimestamp}` }
      : {};
    const limitOrderParams: ILimitOrderParams = this.getLimitOrderQueryParam(limit, 'desc');
    return this.getContractResultsByAddress(address, requestDetails, contractResultsParams, limitOrderParams);
  }

  public async getContractStateByAddressAndSlot(
    address: string,
    slot: string,
    requestDetails: RequestDetails,
    blockEndTimestamp?: string,
  ): Promise<IContractStatePage | null> {
    const limitOrderParams: ILimitOrderParams = this.getLimitOrderQueryParam(
      ConfigService.get('MIRROR_NODE_LIMIT_PARAM'),
      constants.ORDER.DESC,
    );
    const queryParamObject = {};

    if (blockEndTimestamp) {
      this.setQueryParam(queryParamObject, 'timestamp', blockEndTimestamp);
    }
    this.setQueryParam(queryParamObject, 'slot', slot);
    this.setLimitOrderParams(queryParamObject, limitOrderParams);
    const queryParams = this.getQueryParams(queryParamObject);
    const apiEndpoint = MirrorNodeClient.CONTRACT_ADDRESS_STATE_ENDPOINT.replace(
      MirrorNodeClient.ADDRESS_PLACEHOLDER,
      address,
    );
    return this.get(`${apiEndpoint}${queryParams}`, MirrorNodeClient.CONTRACT_ADDRESS_STATE_ENDPOINT, requestDetails);
  }

  /**
   * Send a contract call request to mirror node
   * @param callData {IContractCallRequest} contract call request data
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   */
  public async postContractCall(
    callData: IContractCallRequest,
    requestDetails: RequestDetails,
  ): Promise<IContractCallResponse | null> {
    // Without a gas limit the Mirror Node uses its own default, which the relay does not know, so nothing is observed.
    const gasLimit = Number(callData.gas);
    if (callData.gas != null && Number.isFinite(gasLimit)) {
      this.contractCallGasLimitHistogram.labels(callData.estimate ? 'eth_estimateGas' : 'eth_call').observe(gasLimit);
    }
    return this.post(
      MirrorNodeClient.CONTRACT_CALL_ENDPOINT,
      callData,
      MirrorNodeClient.CONTRACT_CALL_ENDPOINT,
      requestDetails,
      1, // historical blocks might need 1 retry due to possible timeout from mirror node
    );
  }

  public async getTransactionById(
    transactionId: string,
    requestDetails: RequestDetails,
    nonce?: number,
  ): Promise<ITransactionsPage | null> {
    const formattedId = formatTransactionId(transactionId);
    if (formattedId == null) {
      return formattedId;
    }
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'nonce', nonce);
    const queryParams = this.getQueryParams(queryParamObject);
    const apiEndpoint = MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT_TRANSACTION_ID.replace(
      MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER,
      formattedId,
    );
    return this.get(
      `${apiEndpoint}${queryParams}`,
      MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT_TRANSACTION_ID,
      requestDetails,
    );
  }

  /**
   * Gets the record of the transaction at a consensus timestamp, plus its child records when it is an Ethereum
   * transaction, since an Ethereum deployment records its contract creation as a child.
   *
   * @param timestamp - The consensus timestamp of the transaction.
   * @param requestDetails - The request details for logging and tracking.
   * @returns The transaction's records, or an empty array when none is recorded at that timestamp.
   */
  public async getTransactionRecordsByTimestamp(
    timestamp: string,
    requestDetails: RequestDetails,
  ): Promise<IMirrorNodeTransactionRecord[]> {
    const queryParamObject = {};
    this.setQueryParam(queryParamObject, 'timestamp', timestamp);
    const page = await this.get<ITransactionsPage>(
      `${MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT}${this.getQueryParams(queryParamObject)}`,
      MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT,
      requestDetails,
    );
    const transaction = page?.transactions?.[0];
    if (!transaction) return [];
    if (transaction.name !== MirrorNodeClient.ETHEREUM_TRANSACTION_TYPE) return [transaction];

    const records = await this.get<ITransactionsPage>(
      MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT_TRANSACTION_ID.replace(
        MirrorNodeClient.TRANSACTION_ID_PLACEHOLDER,
        transaction.transaction_id,
      ),
      MirrorNodeClient.GET_TRANSACTIONS_ENDPOINT_TRANSACTION_ID,
      requestDetails,
    );
    return records?.transactions ?? [];
  }

  getQueryParams(params: object): string {
    let paramString = '';
    for (const [key, value] of Object.entries(params)) {
      let additionalString: string;
      if (Array.isArray(value)) {
        additionalString = value.map((v) => `${key}=${v}`).join('&');
      } else {
        additionalString = `${key}=${value}`;
      }
      paramString += paramString === '' ? `?${additionalString}` : `&${additionalString}`;
    }
    return paramString;
  }

  setContractResultsParams(queryParamObject: QueryParamObject, contractResultsParams?: IContractResultsParams): void {
    if (contractResultsParams) {
      this.setQueryParam(queryParamObject, 'block.hash', contractResultsParams.blockHash);
      this.setQueryParam(queryParamObject, 'block.number', contractResultsParams.blockNumber);
      this.setQueryParam(queryParamObject, 'from', contractResultsParams.from);
      this.setQueryParam(queryParamObject, 'internal', contractResultsParams.internal);
      this.setQueryParam(queryParamObject, 'timestamp', contractResultsParams.timestamp);
      this.setQueryParam(queryParamObject, 'transaction.index', contractResultsParams.transactionIndex);
    }
  }

  setLimitOrderParams(queryParamObject: QueryParamObject, limitOrderParams?: ILimitOrderParams): void {
    if (limitOrderParams) {
      this.setQueryParam(queryParamObject, 'limit', limitOrderParams.limit);
      this.setQueryParam(queryParamObject, 'order', limitOrderParams.order);
    } else {
      this.setQueryParam(queryParamObject, 'limit', ConfigService.get('MIRROR_NODE_LIMIT_PARAM'));
      this.setQueryParam(queryParamObject, 'order', constants.ORDER.ASC);
    }
  }

  setQueryParam(queryParamObject: QueryParamObject, key: string, value: QueryParamValue): void {
    if (key && value != null && value !== '') {
      if (!queryParamObject[key]) {
        queryParamObject[key] = value;
      }

      // Allow for duplicating params
      else {
        queryParamObject[key] += `&${key}=${value}`;
      }
    }
  }

  /**
   * Parses timestamp range into nanosecond values.
   * Validates format and extracts boundaries from array containing 'gte:' and 'lte:' prefixed timestamps.
   * Preserves full nanosecond precision using BigInt arithmetic.
   *
   * @param timestampRange - Array containing two Hedera timestamp strings with 'gte:' and 'lte:' prefixes
   * @returns Object with parsed timestamp boundaries in nanoseconds as BigInt
   * @throws Error if timestamp format is invalid or missing required elements
   */
  private parseTimestampRange(timestampRange: unknown): { fromNanos: bigint; toNanos: bigint } {
    if (!Array.isArray(timestampRange)) {
      throw new Error('Invalid timestamp range: expected an array');
    }

    if (timestampRange.length !== 2) {
      throw new Error('Invalid timestamp range: expected exactly 2 elements');
    }

    if (!timestampRange.every((t) => typeof t === 'string')) {
      throw new Error('Invalid timestamp range: expected both elements to be strings');
    }

    const fromStr = timestampRange.find((t) => t.startsWith('gte:'))?.replace('gte:', '');
    const toStr = timestampRange.find((t) => t.startsWith('lte:'))?.replace('lte:', '');

    if (!fromStr || !toStr) {
      throw new Error('Invalid timestamp range format: missing gte: or lte: prefix');
    }

    const timestampPattern = /^\d+\.\d{1,9}$/;
    if (!timestampPattern.test(fromStr) || !timestampPattern.test(toStr)) {
      throw new Error('Invalid Hedera timestamp format: expected seconds.nanoseconds format');
    }

    return {
      fromNanos: this.timestampToNanos(fromStr),
      toNanos: this.timestampToNanos(toStr),
    };
  }

  /**
   * Converts Hedera timestamp string to total nanoseconds using BigInt.
   * Standard JavaScript number/float methods lose precision when handling 9-decimal nanoseconds;
   * this method ensures full precision is preserved for range arithmetic.
   *
   * @param timestamp - Timestamp string in "seconds.nanoseconds" format (e.g., "1707944548.002213864")
   * @returns Total nanoseconds as BigInt for precision arithmetic
   */
  private timestampToNanos(timestamp: string): bigint {
    const [secondsStr, nanosStr] = timestamp.split('.');
    const seconds = BigInt(secondsStr);
    const nanosPadded = nanosStr.padEnd(9, '0');
    const nanos = BigInt(nanosPadded);
    return seconds * constants.NANOS_PER_SECOND + nanos;
  }

  /**
   * Converts nanoseconds back to Hedera timestamp string format.
   * Restores the 9-decimal precision required by the Mirror Node API, ensuring
   * that arithmetic results remain consistent with original Hedera timestamps.
   *
   * @param nanos - Total nanoseconds as BigInt
   * @returns Hedera timestamp string in "seconds.nanoseconds" format
   */
  private nanosToTimestamp(nanos: bigint): string {
    const seconds = nanos / constants.NANOS_PER_SECOND;
    const remainingNanos = nanos % constants.NANOS_PER_SECOND;
    const nanosStr = remainingNanos.toString().padStart(9, '0');
    return `${seconds}.${nanosStr}`;
  }

  /**
   * Splits timestamp range into non-overlapping slices for parallel processing.
   * Uses exclusive upper bound (lt:) for non-final slices to prevent duplicate records.
   * Final slice uses inclusive upper bound (lte:) to ensure complete coverage.
   * Preserves full nanosecond precision using BigInt arithmetic.
   *
   * @param fromNanos - Start timestamp in nanoseconds (must be less than toNanos)
   * @param toNanos - End timestamp in nanoseconds (must be greater than fromNanos)
   * @param sliceCount - Number of slices to create (must be positive integer)
   * @returns Array of timestamp slice boundaries with Mirror Node API format
   * @throws Error if input validation fails
   */
  private splitTimestampRange(fromNanos: bigint, toNanos: bigint, sliceCount: number): ITimestamp[] {
    if (sliceCount <= 0) {
      throw new Error(`Invalid timestamp range: sliceCount must be positive, received ${sliceCount}`);
    }
    if (fromNanos >= toNanos) {
      throw new Error(`Invalid timestamp range: fromNanos (${fromNanos}) must be less than toNanos (${toNanos})`);
    }

    const blockDurationNanos = toNanos - fromNanos;
    if (blockDurationNanos <= BigInt(0)) {
      throw new Error(`Invalid timestamp range: blockDurationNanos must be positive, received ${blockDurationNanos}`);
    }

    const sliceDurationNanos = blockDurationNanos / BigInt(sliceCount);
    const slices: ITimestamp[] = [];

    for (let i = 0; i < sliceCount; i++) {
      const sliceFromNanos = fromNanos + sliceDurationNanos * BigInt(i);
      const sliceToNanos = fromNanos + sliceDurationNanos * BigInt(i + 1);
      const isLast = i === sliceCount - 1;

      slices.push({
        from: `gte:${this.nanosToTimestamp(sliceFromNanos)}`,
        to: isLast ? `lte:${this.nanosToTimestamp(toNanos)}` : `lt:${this.nanosToTimestamp(sliceToNanos)}`,
      });
    }

    return slices;
  }

  /**
   * Fetches contract result logs for a single timestamp slice with retry logic.
   * Delegates to shared retry helper for consistent immature record handling.
   *
   * @param apiEndpoint - API endpoint to use for log retrieval
   * @param pathLabel - Template path for error handling categorization
   * @param requestDetails - Request details for logging and tracking
   * @param slice - Timestamp boundaries for the current slice
   * @param maxAttempts - Maximum number of retry attempts for immature records
   * @param contractLogsResultsParams - Base query parameters
   * @param limitOrderParams - Pagination limit and ordering parameters
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @returns Mature contract logs results for the slice
   * @throws DEPENDENT_SERVICE_IMMATURE_RECORDS if immature records persist after all attempts
   */
  private async fetchLogSliceWithImmatureRetry(
    apiEndpoint: string,
    pathLabel: string,
    requestDetails: RequestDetails,
    slice: ITimestamp,
    maxAttempts: number,
    contractLogsResultsParams: IContractLogsResultsParams | undefined,
    limitOrderParams: ILimitOrderParams | undefined,
    limits: ILogsSizeLimits | undefined,
  ): Promise<MirrorNodeContractLog[]> {
    const { timestamp: _originalTimestamp, ...baseParams } = contractLogsResultsParams || {};
    const sliceParams: IContractLogsResultsParams = {
      ...baseParams,
      timestamp: [slice.from, slice.to],
    };

    const queryParams = this.prepareLogsParams(sliceParams, limitOrderParams);

    return this.fetchLogsWithImmatureRetry(
      (options) =>
        this.getPaginatedResults(
          `${apiEndpoint}${queryParams}`,
          pathLabel,
          MirrorNodeClient.CONTRACT_RESULT_LOGS_PROPERTY,
          requestDetails,
          undefined,
          undefined,
          undefined,
          options,
        ),
      requestDetails,
      maxAttempts,
      limits,
    );
  }

  /**
   * Fetches a timestamp slice, and fetches it once more when the first attempt fails with a Mirror Node timeout,
   * network error, 5xx or 429 response and the sliced fetch still has retries left.
   *
   * The bytes the failed attempt charged to the size limits are released before the retry, so the same logs are
   * never counted twice.
   *
   * @param fetchSlice - Fetches the slice from its first page, charging the given size limits
   * @param sliceRetries - Retries left for the sliced fetch, shared by all of its slices
   * @param requestDetails - Request details of the sliced fetch, aborted once the fetch is stopped
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @returns Mature contract logs results for the slice
   * @throws The error of the first attempt when it is not retried, or else the error of the retry
   */
  private async fetchLogSliceWithErrorRetry(
    fetchSlice: (attemptLimits?: ILogsSizeLimits) => Promise<MirrorNodeContractLog[]>,
    sliceRetries: { remaining: number },
    requestDetails: RequestDetails,
    limits?: ILogsSizeLimits,
  ): Promise<MirrorNodeContractLog[]> {
    const firstAttemptLimits: ILogsSizeLimits | undefined = limits && {
      ...limits,
      budget: limits.budget.createChild(),
    };

    try {
      return await fetchSlice(firstAttemptLimits);
    } catch (error) {
      const isRetryableFailure =
        MirrorNodeClient.isRetryableSliceError(error) &&
        !MirrorNodeClient.isLogsSizeError(error, limits) &&
        !isRequestAborted(requestDetails);

      if (!isRetryableFailure) {
        throw error;
      }

      if (sliceRetries.remaining === 0) {
        this.incrementMirrorCounter('logSliceFailures', 'not_retried_limit_reached');
        throw error;
      }

      sliceRetries.remaining--;
      firstAttemptLimits?.budget.release(firstAttemptLimits.budget.usedBytes);

      const retryDelay = this.getMirrorNodeRetryDelay();
      this.logger.debug('Timestamp slice failed, retrying after %sms: %s', retryDelay, (error as Error).message);

      await waitUnlessAborted(retryDelay, getRequestAbortSignal(requestDetails));
      throwIfRequestAborted(requestDetails);

      try {
        const logs = await fetchSlice(limits);
        this.incrementMirrorCounter('logSliceFailures', 'retry_succeeded');

        return logs;
      } catch (retryError) {
        // a retry that was stopped with the rest of the fetch did not fail
        if (!isRequestAborted(requestDetails)) {
          this.incrementMirrorCounter('logSliceFailures', 'retry_failed');
        }

        throw retryError;
      }
    }
  }

  /**
   * Reports whether a failed slice is worth fetching again: a Mirror Node timeout, network error, 5xx or 429
   * response. Any other 4xx response, and a 501, would only be answered the same way again.
   *
   * @param error - The value thrown while fetching the slice.
   * @returns `true` for a Mirror Node error with a status of 429, or of 500 or above except 501, which network
   *   errors are mapped to as well.
   */
  private static isRetryableSliceError(error: unknown): boolean {
    if (!(error instanceof MirrorNodeClientError) || error.isNotSupported()) {
      return false;
    }

    const isRateLimited = error.statusCode === MirrorNodeClientError.statusCodes.TOO_MANY_REQUESTS;

    return isRateLimited || error.statusCode >= 500;
  }

  /**
   * Executes timestamp slices with bounded concurrency for parallel log retrieval.
   * Every slice waits for a permit of the retrieval's limiter before it starts and holds it until it is done, so the
   * retrieval runs at most `MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY` slices at once across all of its addresses.
   * The slices are requested one at a time, so an address keeps at most one caller waiting in the limiter's queue.
   * Collects all results first, then performs deduplication to avoid race conditions.
   *
   * @param apiEndpoint - API endpoint to use for log retrieval
   * @param pathLabel - Template path for error handling categorization
   * @param requestDetails - Request details for logging and tracking
   * @param slices - Array of timestamp slice boundaries for parallel fetching
   * @param callLimiter - Limiter of the log retrieval, shared by all of its addresses
   * @param contractLogsResultsParams - Original query parameters excluding timestamp
   * @param limitOrderParams - Pagination limit and ordering parameters
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @returns Deduplicated and timestamp-sorted array of contract result logs
   * @throws Error if any slice fails after exhausting retries, once the other slices have stopped
   */
  private async executeLogsSlicesWithConcurrency(
    apiEndpoint: string,
    pathLabel: string,
    requestDetails: RequestDetails,
    slices: ITimestamp[],
    callLimiter: ConcurrencyLimiter,
    contractLogsResultsParams: IContractLogsResultsParams | undefined,
    limitOrderParams: ILimitOrderParams | undefined,
    limits: ILogsSizeLimits | undefined,
  ): Promise<MirrorNodeContractLog[]> {
    const maxAttempts = this.getMirrorNodeRequestRetryCount();
    const sliceRetries = { remaining: ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_MAX_RETRIES') };
    const sliceResults: MirrorNodeContractLog[][] = [];
    const activeRequestsPool = new Set<Promise<void>>();

    const slicesController = new AbortController();
    const callerSignal = getRequestAbortSignal(requestDetails);
    const slicesSignal = callerSignal
      ? AbortSignal.any([callerSignal, slicesController.signal])
      : slicesController.signal;
    const slicesRequestDetails = new RequestDetails({
      requestId: requestDetails.requestId,
      ipAddress: requestDetails.ipAddress,
      connectionId: requestDetails.connectionId,
      abortSignal: slicesSignal,
    });

    // The first slice to fail stops the others, and its error is the one rethrown.
    let failure: { error: unknown } | undefined;
    const onSliceFailure = (error: unknown): void => {
      if (!failure) {
        failure = { error };
        slicesController.abort();
      }
    };

    // every slice is ready now, so the wait of a later slice includes the time the earlier ones took to get a permit
    const slicesReadyAt = performance.now();
    for (const slice of slices) {
      let release: ReleasePermit;
      try {
        release = await this.acquireLogsCallPermit(callLimiter, pathLabel, slicesSignal, slicesReadyAt);
      } catch (error) {
        // the wait ends early only when a slice failed or the caller abandoned the request, both handled below
        failure ??= isRequestAborted(requestDetails) ? undefined : { error };
        break;
      }

      const sliceIndex = sliceResults.length;
      sliceResults.push([]); // Pre-allocate slot for ordered results

      // Start fetch request for the particular slice
      const fetchSlice = (attemptLimits?: ILogsSizeLimits): Promise<MirrorNodeContractLog[]> =>
        this.fetchLogSliceWithImmatureRetry(
          apiEndpoint,
          pathLabel,
          slicesRequestDetails,
          slice,
          maxAttempts,
          contractLogsResultsParams,
          limitOrderParams,
          attemptLimits,
        );

      const activeRequest = (async (): Promise<void> => {
        try {
          sliceResults[sliceIndex] = await this.fetchLogSliceWithErrorRetry(
            fetchSlice,
            sliceRetries,
            slicesRequestDetails,
            limits,
          );
        } finally {
          release();
        }
      })();

      // Add the activeRequest to the pool and set up self-cleanup
      activeRequestsPool.add(activeRequest);
      activeRequest.then(
        () => activeRequestsPool.delete(activeRequest),
        (error: unknown) => {
          activeRequestsPool.delete(activeRequest);
          onSliceFailure(error);
        },
      );

      if (failure || isRequestAborted(requestDetails)) {
        break;
      }
    }

    // Wait for all remaining requests to complete
    await Promise.allSettled(activeRequestsPool);

    if (failure) {
      throw failure.error;
    }
    throwIfRequestAborted(requestDetails);

    // Merge all slice results with deduplication (single-threaded, no race condition)
    const allLogs: MirrorNodeContractLog[] = [];
    const deduplicationKeys = new Set<string>();
    for (const sliceData of sliceResults) {
      for (const item of sliceData) {
        const primaryKey = `${item.transaction_hash}-${item.index}`;
        if (!deduplicationKeys.has(primaryKey)) {
          deduplicationKeys.add(primaryKey);
          allLogs.push(item);
        }
      }
    }

    // Sort by timestamp for consistent ordering (using BigInt for nanosecond precision)
    return allLogs.sort((a, b) => {
      const aNanos = this.timestampToNanos(a.timestamp || '0.0');
      const bNanos = this.timestampToNanos(b.timestamp || '0.0');
      return aNanos < bNanos ? -1 : aNanos > bNanos ? 1 : 0;
    });
  }

  /**
   * Fetches contract results logs using parallel timestamp slicing.
   * Optimized for large result sets typical of synthetic transactions.
   * Splits timestamp range into concurrent slices with immature record retry logic.
   * Preserves full nanosecond precision using BigInt arithmetic.
   *
   * @param apiEndpoint - API endpoint to use for log retrieval
   * @param pathLabel - Template path for error handling categorization
   * @param requestDetails - Request details for logging and tracking
   * @param timestampRange - Timestamp range array to validate and parse
   * @param sliceCount - Number of slices to create for parallel fetching
   * @param callLimiter - Limiter of the log retrieval, shared by all of its addresses
   * @param contractLogsResultsParams - Original query parameters excluding timestamp
   * @param limitOrderParams - Pagination limit and ordering parameters
   * @param limits - Optional size limits of the `eth_getLogs` call the logs are fetched for
   * @returns Deduplicated and sorted array of contract result logs from all slices
   */
  private async getContractResultsLogsWithTimestampSlicing(
    apiEndpoint: string,
    pathLabel: string,
    requestDetails: RequestDetails,
    timestampRange: unknown,
    sliceCount: number,
    callLimiter: ConcurrencyLimiter,
    contractLogsResultsParams: IContractLogsResultsParams | undefined,
    limitOrderParams: ILimitOrderParams | undefined,
    limits?: ILogsSizeLimits,
  ): Promise<MirrorNodeContractLog[]> {
    // Parse and validate timestamp range
    const { fromNanos, toNanos } = this.parseTimestampRange(timestampRange);

    // Split into timestamp slices for parallel fetching
    const slices = this.splitTimestampRange(fromNanos, toNanos, sliceCount);

    this.logger.debug(
      `Starting executing log retrieval with concurrency: slices=%s, concurrency=%s`,
      slices.length,
      ConfigService.get('MIRROR_NODE_TIMESTAMP_SLICING_CONCURRENCY'),
    );

    // Execute all slices with concurrency control and immature record retries
    return await this.executeLogsSlicesWithConcurrency(
      apiEndpoint,
      pathLabel,
      requestDetails,
      slices,
      callLimiter,
      contractLogsResultsParams,
      limitOrderParams,
      limits,
    );
  }

  /**
   * Get the contract results for a given address
   * @param entityIdentifier the address of the contract
   * @param searchableTypes the types to search for
   * @param callerName calling method name
   * @param requestDetails The request details for logging and tracking.
   * @param retries the number of retries
   * @returns entity object or null if not found
   */
  public async resolveEntityType(
    entityIdentifier: string,
    callerName: string,
    requestDetails: RequestDetails,
    searchableTypes: string[] = [constants.TYPE_CONTRACT, constants.TYPE_ACCOUNT, constants.TYPE_TOKEN],
    retries?: number,
    timestamp?: string,
  ): Promise<{ type: string; entity: IMirrorNodeEntity } | null> {
    const cachedLabel = `${constants.CACHE_KEY.RESOLVE_ENTITY_TYPE}_${entityIdentifier}${
      timestamp ? `_${timestamp}` : ''
    }`;
    const cachedResponse = await this.cacheService.getAsync<{ type: string; entity: IMirrorNodeEntity }>(
      cachedLabel,
      callerName,
    );
    if (cachedResponse) {
      return cachedResponse;
    }

    const buildPromise = (fn: Promise<unknown>): Promise<unknown> =>
      new Promise((resolve, reject) =>
        fn.then((values) => {
          if (values == null) reject();
          resolve(values);
        }),
      );

    // Every lookup error is turned into `null` below, so the method dispatcher never sees it: collect the
    // upstream failures and log them once per call at WARN, see `warnOnFailedLookups`.
    // A 4xx other than 429 is an answer, not a failure: the token and schedule lookups get a 400
    // ("Invalid parameter") for any address that is not a long-zero one, i.e. on most `eth_getCode` calls.
    const failedLookups: { type: string; error: unknown }[] = [];
    const recordFailedLookup =
      (type: string) =>
      (error: unknown): null => {
        const answered = error instanceof MirrorNodeClientError && isClientHttpStatus(error.statusCode);
        if (!answered && !isRequestAborted(requestDetails)) {
          failedLookups.push({ type, error });
        }
        return null;
      };
    const warnOnFailedLookups = (): void => {
      if (failedLookups.length === 0) return;
      this.logger.warn(
        { err: failedLookups[0].error },
        `Entity type lookups failed and were treated as not found: entity=%s, caller=%s, failed=%s`,
        entityIdentifier,
        callerName,
        failedLookups
          .map(
            ({ type, error }) =>
              `${type}(${error instanceof MirrorNodeClientError ? error.statusCode : (error as Error)?.message})`,
          )
          .join(', '),
      );
      // later failures of lookups still in flight do not change the result; they stay at DEBUG
      failedLookups.length = 0;
    };

    if (searchableTypes.includes(constants.TYPE_CONTRACT)) {
      const contract = await this.getContract(entityIdentifier, requestDetails, retries, timestamp).catch(
        recordFailedLookup(constants.TYPE_CONTRACT),
      );

      if (contract) {
        const response = {
          type: constants.TYPE_CONTRACT,
          entity: contract,
        };
        await this.cacheService.set(cachedLabel, response, callerName);
        return response;
      }
    }

    let data;
    try {
      const params = { timestamp, transactions: false };
      const promises = [
        searchableTypes.includes(constants.TYPE_ACCOUNT)
          ? buildPromise(
              this.getAccount(entityIdentifier, requestDetails, params, retries).catch(
                recordFailedLookup(constants.TYPE_ACCOUNT),
              ),
            )
          : Promise.reject(),
      ];

      const toEntityId = (address: string): string => {
        address = address.slice(2);
        const shardNum = address.slice(0, 8);
        const realmNum = address.slice(8, 24);
        const accountNum = address.slice(24);
        return `${parseInt(shardNum, 16)}.${parseInt(realmNum, 16)}.${parseInt(accountNum, 16)}`;
      };

      promises.push(
        searchableTypes.includes(constants.TYPE_TOKEN)
          ? buildPromise(
              this.getTokenById(toEntityId(entityIdentifier), requestDetails, retries).catch(
                recordFailedLookup(constants.TYPE_TOKEN),
              ),
            )
          : Promise.reject(),
      );

      promises.push(
        searchableTypes.includes(constants.TYPE_SCHEDULE)
          ? buildPromise(
              this.getScheduleById(toEntityId(entityIdentifier), requestDetails, retries).catch(
                recordFailedLookup(constants.TYPE_SCHEDULE),
              ),
            )
          : Promise.reject(),
      );

      // maps the promises with indices of the promises array
      // because there is no such method as Promise.anyWithIndex in js
      // the index is needed afterward for detecting the resolved promise type (contract, account, token, or schedule)
      // @ts-ignore
      data = await Promise.any(promises.map((promise, index) => promise.then((value) => ({ value, index }))));
    } catch {
      warnOnFailedLookups();
      return null;
    }

    warnOnFailedLookups();

    let type;
    switch (data.index) {
      case 0: {
        type = constants.TYPE_ACCOUNT;
        break;
      }
      case 1: {
        type = constants.TYPE_TOKEN;
        break;
      }
      case 2: {
        type = constants.TYPE_SCHEDULE;
        break;
      }
      default: {
        throw new Error(`Unexpected resolved entity index: ${data.index}`);
      }
    }

    const response = {
      type: type as string,
      entity: data.value as IMirrorNodeEntity,
    };

    // An account's EIP-7702 / HIP-1340 delegation designator (`delegation_address`) is mutable: an EOA can set,
    // change, or clear its delegation at any time. Caching a latest-state ACCOUNT entity would therefore serve a
    // stale `delegation_address` to `eth_getCode` and hide delegation changes until the TTL expires. Contracts,
    // tokens, and schedules are immutable, and historical (timestamped) account lookups reflect fixed state, so
    // those remain safe to cache.
    if (type !== constants.TYPE_ACCOUNT || timestamp) {
      await this.cacheService.set(cachedLabel, response, callerName);
    }

    return response;
  }

  // exposing mirror node instance for tests
  public getMirrorNodeRestInstance(): AxiosInstance {
    return this.restClient;
  }

  public getMirrorNodeWeb3Instance(): AxiosInstance {
    return this.web3Client;
  }
  public getMirrorNodeRequestRetryCount(): number {
    return this.MIRROR_NODE_REQUEST_RETRY_COUNT;
  }
  public getMirrorNodeRetryDelay(): number {
    return this.MIRROR_NODE_RETRY_DELAY;
  }

  /**
   * This method is intended to be used in cases when the default axios-retry settings do not provide
   * enough time for the expected data to be propagated to the Mirror node.
   * It provides a way to have an extended retry logic only in specific places
   */
  public async repeatedRequest<T = unknown>(methodName: string, args: unknown[], repeatCount: number): Promise<T> {
    let result;
    for (let i = 0; i < repeatCount; i++) {
      try {
        result = await Reflect.get(this as MirrorNodeClient, methodName).apply(this, args);
      } catch (e) {
        // note: for some methods, it will throw 404 not found error as the record is not yet recorded in mirror-node
        //       if error is 404, `result` would be assigned as null for it to not break out the loop.
        //       Any other error will be notified in logs
        if ((e as { statusCode?: number }).statusCode === 404) {
          result = null;
        } else {
          this.logger.warn(
            e,
            `Error raised during polling mirror node for updated records: method=%s, args=%s`,
            methodName,
            args,
          );
        }
      }

      if (result) {
        break;
      }

      if (this.logger.isLevelEnabled('debug')) {
        this.logger.debug(
          `Repeating request %s with args %s retry count %s of %s. Waiting %s ms before repeating request`,
          methodName,
          JSON.stringify(args),
          i,
          repeatCount,
          this.MIRROR_NODE_RETRY_DELAY,
        );
      }

      // Backoff before repeating request
      await new Promise((r) => setTimeout(r, this.MIRROR_NODE_RETRY_DELAY));
    }
    return result;
  }

  /**
   * Retrieves and processes transaction record metrics from the mirror node based on the provided transaction ID.
   *
   * @param {string} transactionId - The ID of the transaction for which the record is being retrieved.
   * @param {string} txConstructorName - The name of the transaction constructor associated with the transaction.
   * @param {string} operatorAccountId - The account ID of the operator, used to calculate transaction fees.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @returns {Promise<{ITransactionRecordMetric}>} - An object containing the transaction fee if available, or `undefined` if the transaction record is not found.
   * @throws {MirrorNodeClientError} - Throws an error if no transaction record is retrieved.
   */
  public async getTransactionRecordMetrics(
    transactionId: string,
    txConstructorName: string,
    operatorAccountId: string,
    requestDetails: RequestDetails,
  ): Promise<ITransactionRecordMetric> {
    this.logger.debug(
      `Get transaction record via mirror node: transactionId=%s, txConstructorName=%s`,
      transactionId,
      txConstructorName,
    );
    // Create a modified copy of requestDetails
    const modifiedRequestDetails = new RequestDetails({
      requestId: requestDetails.requestId,
      ipAddress: constants.MASKED_IP_ADDRESS,
    });

    const transactionRecords = await this.repeatedRequest<ITransactionsPage | null>(
      this.getTransactionById.name,
      [transactionId, modifiedRequestDetails, 0],
      this.MIRROR_NODE_REQUEST_RETRY_COUNT,
    );

    if (!transactionRecords) {
      const notFoundMessage = `No transaction record retrieved: transactionId=${transactionId}, txConstructorName=${txConstructorName}.`;
      throw new MirrorNodeClientError({ message: notFoundMessage }, MirrorNodeClientError.statusCodes.NOT_FOUND);
    }

    const transactionRecord = transactionRecords.transactions.find(
      (tx) => tx.transaction_id === formatTransactionId(transactionId),
    )!;

    const mirrorNodeTxRecord = new MirrorNodeTransactionRecord(transactionRecord);

    const transactionFee = this.getTransferAmountSumForAccount(mirrorNodeTxRecord, operatorAccountId);
    return { transactionFee, txRecordChargeAmount: 0, gasUsed: 0, status: mirrorNodeTxRecord.result };
  }

  /**
   * Calculates the total sum of transfer amounts for a specific account from a transaction record.
   * This method filters the transfers in the transaction record to match the specified account ID,
   * then sums up the amounts by subtracting each transfer's amount from the accumulator.
   *
   * @param {MirrorNodeTransactionRecord} transactionRecord - The transaction record containing transfer details.
   * @param {string} accountId - The ID of the account for which the transfer sum is to be calculated.
   * @returns {number} The total sum of transfer amounts for the specified account.
   */
  public getTransferAmountSumForAccount(transactionRecord: MirrorNodeTransactionRecord, accountId: string): number {
    return transactionRecord.transfers
      .filter((transfer) => transfer.account === accountId && transfer.amount < 0)
      .reduce((acc, transfer) => {
        return acc - transfer.amount;
      }, 0);
  }
}
