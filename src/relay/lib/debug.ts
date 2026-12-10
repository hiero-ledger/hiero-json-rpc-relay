// SPDX-License-Identifier: Apache-2.0

import EventEmitter from 'events';
import type { Logger } from 'pino';
import type { Registry } from 'prom-client';

import { ConfigService } from '../../config-service/services';
import {
  decodeErrorMessage,
  isHex,
  mapKeysAndValues,
  nanOrNumberInt64To0x,
  nanOrNumberTo0x,
  numberTo0x,
  prepend0x,
  strip0x,
  tinybarsToWeibars,
  toHexString,
} from '../formatters';
import type { Debug } from '../index';
import { Utils } from '../utils';
import type { MirrorNodeClient } from './clients';
import type { ICacheClient } from './clients/cache/ICacheClient';
import type { IOpcode } from './clients/models/IOpcode';
import type { IOpcodesResponse } from './clients/models/IOpcodesResponse';
import type { IPrestateResponse } from './clients/models/IPrestateResponse';
import constants, { CallType, TracerType } from './constants';
import { cache, RPC_LAYOUT, rpcMethod, rpcParamLayoutConfig } from './decorators';
import { JsonRpcError, predefined } from './errors/JsonRpcError';
import { MirrorNodeClientError } from './errors/MirrorNodeClientError';
import { BlockFactory } from './factories/blockFactory';
import type { Block, Log } from './model';
import {
  AccountService,
  BlockService,
  CommonService,
  type IBlockService,
  type LockService,
  type TransactionPoolService,
  TransactionService,
  type TransactionTracingService,
} from './services';
import type { ITransactionService } from './services/ethService/transactionService/ITransactionService';
import type HAPIService from './services/hapiService/hapiService';
import type {
  BlockTracerConfig,
  CallTracerResult,
  EntityTraceStateMap,
  ICallTracerConfig,
  IOpcodeLoggerConfig,
  IPrestateTracerConfig,
  OpcodeLoggerResult,
  PrestateDiffResult,
  RequestDetails,
  TraceBlockTxResult,
  TransactionTracerConfig,
  TxHashToContractResultOrActionsMap,
  TypedEvents,
} from './types';
import type {
  ContractAction,
  IMirrorNodeEntity,
  MirrorNodeBlock,
  MirrorNodeContractResult,
  MirrorNodeContractResultDetails,
  MirrorNodeContractResultStateChange,
} from './types/mirrorNode';
import { ConcurrencyLimiter } from './utils/concurrencyLimiter';
import {
  applyPrestateDiffConfig,
  applyPrestateTracerConfig,
  mapPrestateDiffResponse,
  mapPrestateResponse,
  storageFromStateChanges,
} from './utils/prestate';
import { getRequestAbortSignal, isRequestAbortedError, throwIfRequestAborted } from './utils/requestAbort';
import { rpcParamValidationRules } from './validators';

/**
 * Represents pre-fetched data used during block tracing to avoid redundant mirror node requests.
 */
interface PreFetchedData {
  /**
   * A map of transaction hashes to their corresponding contract results or actions.
   */
  txHashMap: TxHashToContractResultOrActionsMap;
}

/**
 * Represents a DebugService for tracing and debugging transactions.
 *
 * @class
 * @implements {Debug}
 */
export class DebugImpl implements Debug {
  static debugTraceTransaction = 'debug_traceTransaction';
  static traceBlockByNumber = 'debug_traceBlockByNumber';
  static traceBlockByHash = 'debug_traceBlockByHash';
  static zeroHex = '0x0';

  /**
   * The interface through which we interact with the mirror node.
   * @private
   */
  private readonly mirrorNodeClient: MirrorNodeClient;

  /**
   * The logger used for logging all output from this class.
   * @private
   */
  private readonly logger: Logger;

  /**
   * The commonService containing useful functions
   * @private
   */
  private readonly common: CommonService;

  /**
   * The cacheService containing useful functions
   * @private
   */
  private readonly cacheService: ICacheClient;

  /**
   * The Block Service implementation that takes care of all block API operations.
   * @private
   */
  private readonly blockService: IBlockService;

  /**
   * The Transaction Service implementation that handles all transaction-related operations.
   * @private
   */
  private readonly transactionService: ITransactionService;

  /**
   * Creates an instance of DebugImpl.
   *
   * @constructor
   * @param {MirrorNodeClient} mirrorNodeClient - The client for interacting with the mirror node.
   * @param {Logger} logger - The logger used for logging output from this class.
   * @param {ICacheClient} cacheService - Service for managing cached data.
   * @param {string} chainId - The chain identifier for the current blockchain environment.
   */
  constructor(
    mirrorNodeClient: MirrorNodeClient,
    logger: Logger,
    cacheService: ICacheClient,
    chainId: string,
    hapiService: HAPIService,
    transactionPoolService: TransactionPoolService,
    lockService: LockService,
    registry: Registry,
    transactionTracingService: TransactionTracingService,
  ) {
    this.logger = logger;
    this.common = new CommonService(mirrorNodeClient, logger, cacheService);
    this.mirrorNodeClient = mirrorNodeClient;
    this.cacheService = cacheService;
    this.blockService = new BlockService(cacheService, chainId, this.common, mirrorNodeClient, logger);
    this.transactionService = new TransactionService(
      cacheService,
      chainId,
      this.common,
      new AccountService(cacheService, this.common, this.logger, this.mirrorNodeClient, transactionPoolService),
      new EventEmitter<TypedEvents>(),
      hapiService,
      logger,
      mirrorNodeClient,
      transactionPoolService,
      lockService,
      registry,
      transactionTracingService,
    );
  }

  /**
   * Checks if the Debug API is enabled
   * @public
   */
  static requireDebugAPIEnabled(): void {
    if (!ConfigService.get('DEBUG_API_ENABLED')) {
      throw predefined.UNSUPPORTED_METHOD;
    }
  }

  /**
   * Get a raw block for debugging purposes.
   *
   * @async
   * @rpcMethod Exposed as debug_getRawBlock RPC endpoint
   * @rpcParamValidationRules Applies JSON-RPC parameter validation according to the API specification
   *
   * @param {string} blockNrOrHash - The block number, tag or hash. Possible values are 'earliest', 'pending', 'latest', hex block number or 32 bytes hash.
   * @param {RequestDetails} requestDetails - Request details for logging and tracking
   *
   * @example
   * const result = await getRawBlock('0x160c', requestDetails);
   */
  @rpcMethod
  @rpcParamValidationRules({
    0: { type: ['blockNumber', 'blockHash'], required: true },
  })
  @cache({
    skipParams: [{ index: '0', value: constants.NON_CACHABLE_BLOCK_PARAMS }],
  })
  async getRawBlock(blockNrOrHash: string, requestDetails: RequestDetails): Promise<string | JsonRpcError> {
    DebugImpl.requireDebugAPIEnabled();

    const block: Block | null =
      blockNrOrHash.length === 66
        ? await this.blockService.getBlockByHash(blockNrOrHash, true, requestDetails)
        : await this.blockService.getBlockByNumber(blockNrOrHash, true, requestDetails);

    if (!block) {
      return constants.EMPTY_HEX;
    }

    return constants.EMPTY_HEX + Buffer.from(BlockFactory.rlpEncodeBlock(block)).toString('hex');
  }

  /**
   * Get a raw block header for debugging purposes.
   *
   * @async
   * @rpcMethod Exposed as debug_getRawHeader RPC endpoint
   * @rpcParamValidationRules Applies JSON-RPC parameter validation according to the API specification
   *
   * @param {string} blockNrOrHash - The block number, tag or hash. Possible values are 'earliest', 'pending', 'latest', hex block number or 32 bytes hash.
   * @param {RequestDetails} requestDetails - Request details for logging and tracking
   *
   * @example
   * const result = await getRawHeader('0x160c', requestDetails);
   */
  @rpcMethod
  @rpcParamValidationRules({
    0: { type: ['blockNumber', 'blockHash'], required: true },
  })
  @cache({
    skipParams: [{ index: '0', value: constants.NON_CACHABLE_BLOCK_PARAMS }],
  })
  async getRawHeader(blockNrOrHash: string, requestDetails: RequestDetails): Promise<string | JsonRpcError> {
    DebugImpl.requireDebugAPIEnabled();

    const block: Block | null =
      blockNrOrHash.length === 66
        ? await this.blockService.getBlockByHash(blockNrOrHash, false, requestDetails)
        : await this.blockService.getBlockByNumber(blockNrOrHash, false, requestDetails);

    if (!block) {
      return constants.EMPTY_HEX;
    }

    return prepend0x(toHexString(BlockFactory.rlpEncodeBlockHeader(block)));
  }

  /**
   * Trace a transaction for debugging purposes.
   *
   * @async
   * @rpcMethod Exposed as debug_traceTransaction RPC endpoint
   * @rpcParamValidationRules Applies JSON-RPC parameter validation according to the API specification
   *
   * @param {string} transactionIdOrHash - The ID or hash of the transaction to be traced.
   * @param {TransactionTracerConfig} tracerObject - The configuration wrapper containing tracer type and config.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @throws {Error} Throws an error if the specified tracer type is not supported or if an exception occurs during the trace.
   * @returns {Promise<CallTracerResult | EntityTraceStateMap | OpcodeLoggerResult>} A Promise that resolves to the result of the trace operation.
   *
   * @example
   * const result = await traceTransaction('0x123abc', TracerType.CallTracer, {"tracerConfig": {"onlyTopCall": false}}, some request id);
   */
  @rpcMethod
  @rpcParamValidationRules({
    0: { type: 'transactionHash', required: true },
    1: { type: 'tracerConfigWrapper', required: false },
  })
  @rpcParamLayoutConfig(RPC_LAYOUT.custom((params) => [params[0], params[1]]))
  @cache()
  async traceTransaction(
    transactionIdOrHash: string,
    tracerObject: TransactionTracerConfig,
    requestDetails: RequestDetails,
  ): Promise<CallTracerResult | EntityTraceStateMap | OpcodeLoggerResult | PrestateDiffResult> {
    //we use a wrapper since we accept a transaction where a second param with tracer/tracerConfig may not be provided
    //and we will still default to opcodeLogger
    const tracer = tracerObject?.tracer ?? TracerType.OpcodeLogger;

    // Extract tracer config from either nested tracerConfig or top-level properties
    let tracerConfig = tracerObject?.tracerConfig ?? {};

    // If no nested tracerConfig is provided AND no tracer is explicitly set,
    // check for top-level opcodeLogger config properties (defaults to opcodeLogger)
    if (!tracerObject?.tracerConfig && !tracerObject?.tracer && tracerObject) {
      const topLevelConfig = Object.fromEntries(
        Object.entries(tracerObject).filter(([key]) => key !== 'tracer' && key !== 'tracerConfig'),
      );
      // Only include valid opcodeLogger config properties
      const validOpcodeLoggerKeys = ['enableMemory', 'disableStack', 'disableStorage', 'fullStorage'];
      const filteredConfig = Object.keys(topLevelConfig)
        .filter((key) => validOpcodeLoggerKeys.includes(key))
        .reduce(
          (obj, key) => {
            // Filter out non-standard parameters that shouldn't be passed to the actual tracer
            if (key !== 'fullStorage') {
              obj[key] = topLevelConfig[key];
            }
            return obj;
          },
          {} as Record<string, unknown>,
        );

      if (Object.keys(filteredConfig).length > 0) {
        tracerConfig = filteredConfig;
      }
    }

    try {
      DebugImpl.requireDebugAPIEnabled();
      if (tracer === TracerType.CallTracer) {
        return await this.callTracer(transactionIdOrHash, tracerConfig as ICallTracerConfig, requestDetails);
      }

      if (tracer === TracerType.PrestateTracer) {
        return await this.prestateTracer(transactionIdOrHash, tracerConfig as IPrestateTracerConfig, requestDetails);
      }

      if (!ConfigService.get('OPCODELOGGER_ENABLED')) {
        throw predefined.UNSUPPORTED_METHOD;
      }
      return await this.callOpcodeLogger(transactionIdOrHash, tracerConfig as IOpcodeLoggerConfig, requestDetails);
    } catch (e) {
      throw this.common.genericErrorHandler(e);
    }
  }

  /**
   * Trace a block by its number for debugging purposes.
   *
   * @async
   * @rpcMethod Exposed as debug_traceBlockByNumber RPC endpoint
   * @rpcParamValidationRules Applies JSON-RPC parameter validation according to the API specification
   *
   * @param {string} blockNumber - The block number to be traced (in hex format or as a tag like 'latest').
   * @param {BlockTracerConfig} tracerObject - The configuration wrapper containing tracer type and config.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @throws {Error} Throws an error if the debug API is not enabled or if an exception occurs during the trace.
   * @returns {Promise<TraceBlockTxResult[]>} A Promise that resolves to the result of the block trace operation.
   *
   * @example
   * const result = await traceBlockByNumber('0x1234', { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } }, requestDetails);
   */
  @rpcMethod
  @rpcParamValidationRules({
    0: { type: 'blockNumber', required: true },
    1: { type: 'tracerConfigWrapper', required: false },
  })
  @rpcParamLayoutConfig(RPC_LAYOUT.custom((params) => [params[0], params[1]]))
  @cache({
    skipParams: [{ index: '0', value: constants.NON_CACHABLE_BLOCK_PARAMS }],
  })
  async traceBlockByNumber(
    blockNumber: string,
    tracerObject: BlockTracerConfig,
    requestDetails: RequestDetails,
  ): Promise<TraceBlockTxResult[]> {
    return this.traceBlock(blockNumber, tracerObject, requestDetails);
  }

  /**
   * Trace a block by its hash for debugging purposes.
   *
   * @async
   * @rpcMethod Exposed as debug_traceBlockByHash RPC endpoint
   * @rpcParamValidationRules Applies JSON-RPC parameter validation according to the API specification
   *
   * @param {string} blockHash - The block hash to be traced (32-byte hex string).
   * @param {BlockTracerConfig} tracerObject - The configuration wrapper containing tracer type and config.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @throws {Error} Throws an error if the debug API is not enabled or if an exception occurs during the trace.
   * @returns {Promise<TraceBlockTxResult[]>} A Promise that resolves to the result of the block trace operation.
   *
   * @example
   * const result = await traceBlockByHash('0x1234...', { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } }, requestDetails);
   */
  @rpcMethod
  @rpcParamValidationRules({
    0: { type: 'blockHash', required: true },
    1: { type: 'tracerConfigWrapper', required: false },
  })
  @rpcParamLayoutConfig(RPC_LAYOUT.custom((params) => [params[0], params[1]]))
  @cache()
  async traceBlockByHash(
    blockHash: string,
    tracerObject: BlockTracerConfig,
    requestDetails: RequestDetails,
  ): Promise<TraceBlockTxResult[]> {
    return this.traceBlock(blockHash, tracerObject, requestDetails);
  }

  /**
   * Returns a list of bad blocks that the client has seen.
   * Due to Hedera's architecture, bad blocks do not occur, so this method always returns an empty array.
   *
   * @async
   * @rpcMethod Exposed as debug_getBadBlocks RPC endpoint
   *
   * @returns {Promise<[]>} A Promise that resolves to an empty array.
   *
   * @example
   * const result = await getBadBlocks();
   * // result: []
   */
  @rpcMethod
  async getBadBlocks(): Promise<[]> {
    DebugImpl.requireDebugAPIEnabled();
    return [];
  }

  /**
   * Returns an array of EIP-2718 binary-encoded receipts.
   *
   * @async
   * @rpcMethod Exposed as debug_getRawReceipts RPC endpoint
   * @rpcParamValidationRules Applies JSON-RPC parameter validation according to the API specification
   *
   * @param {string} blockHashOrNumber - The block hash or block number.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @throws {Error} Throws an error if the debug API is not enabled or if an exception occurs.
   * @returns {Promise<string[]>} A Promise that resolves to an array of EIP-2718 binary-encoded receipts or empty array if block not found.
   *
   * @example
   * const result = await getRawReceipts('0x1234', requestDetails);
   * // result: ["0xe6808...", "0xe6809..."]
   */
  @rpcMethod
  @rpcParamValidationRules({
    0: { type: ['blockNumber', 'blockHash'], required: true },
  })
  @cache({
    skipParams: [{ index: '0', value: constants.NON_CACHABLE_BLOCK_PARAMS }],
  })
  async getRawReceipts(blockHashOrNumber: string, requestDetails: RequestDetails): Promise<string[]> {
    DebugImpl.requireDebugAPIEnabled();
    return await this.blockService.getRawReceipts(blockHashOrNumber, requestDetails);
  }

  /**
   * Returns the RLP-encoded transaction for the given transaction hash.
   * Reuses the same data-fetching and synthetic transaction handling approach as
   * {@link TransactionService.getTransactionByHash}, but instead of returning a
   * Transaction model, reconstructs the signed transaction and returns its RLP-encoded form.
   * For transactions not found, returns "0x".
   *
   * @async
   * @rpcMethod Exposed as debug_getRawTransaction RPC endpoint
   * @rpcParamValidationRules Applies JSON-RPC parameter validation according to the API specification
   *
   * @param {string} transactionHash - The hash of the transaction to retrieve.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @throws {Error} Throws an error if the debug API is not enabled or if an exception occurs.
   * @returns {Promise<string>} A Promise that resolves to the RLP-encoded transaction, or "0x" if not found.
   *
   * @example
   * const result = await getRawTransaction('0x4c4ef2a33ac952fab10bd9b1433486ee1258c5cb56700f98a9a6f45751db5d19', requestDetails);
   * // result: "0xe6808..."
   */
  @rpcMethod
  @rpcParamValidationRules({
    0: { type: 'transactionHash', required: true },
  })
  @cache()
  async getRawTransaction(transactionHash: string, requestDetails: RequestDetails): Promise<string> {
    DebugImpl.requireDebugAPIEnabled();
    const tx = await this.transactionService.getTransactionByHash(transactionHash, requestDetails);
    if (!tx) {
      return '0x';
    }
    return BlockFactory.rlpEncodeTx(tx);
  }

  /**
   * Formats the result from the actions endpoint to the expected response
   *
   * @async
   * @param {ContractAction[]} result - The response from the actions endpoint.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @returns {Promise<CallTracerResult[]>} The formatted actions response in an array.
   */
  async formatActionsResult(result: ContractAction[], requestDetails: RequestDetails): Promise<CallTracerResult[]> {
    return await Promise.all(
      result.map(async (action: ContractAction, index: number) => {
        const { resolvedFrom, resolvedTo } = await this.resolveMultipleAddresses(
          action.from,
          action.to,
          requestDetails,
        );

        // The actions endpoint does not return input and output for the calls so we get them from another endpoint
        // The first one is excluded because we take its input and output from the contracts/results/{transactionIdOrHash} endpoint
        const contract =
          index !== 0 &&
          (action.call_operation_type === CallType.CREATE || action.call_operation_type === CallType.CREATE2) &&
          action.to
            ? await this.mirrorNodeClient.getContract(action.to, requestDetails)
            : undefined;

        return {
          type: action.call_operation_type,
          from: resolvedFrom,
          to: resolvedTo,
          gas: numberTo0x(action.gas),
          gasUsed: numberTo0x(action.gas_used),
          input: contract?.bytecode ?? action.input,
          output: contract?.runtime_bytecode ?? action.result_data,
          value: numberTo0x(tinybarsToWeibars(action.value) ?? 0),
        };
      }),
    );
  }

  /**
   * Formats the result from the opcodes endpoint to the expected
   * response for the debug_traceTransaction method.
   *
   * @async
   * @param {IOpcodesResponse | null} result - The response from mirror node.
   * @param {object} options - The options used for the opcode tracer.
   * @returns {Promise<OpcodeLoggerResult>} The formatted opcode response.
   */
  async formatOpcodesResult(
    result: IOpcodesResponse | null,
    options: { memory?: boolean; stack?: boolean; storage?: boolean },
  ): Promise<OpcodeLoggerResult> {
    if (!result) {
      return {
        gas: 0,
        failed: true,
        returnValue: '',
        structLogs: [],
      };
    }
    const { gas, failed, return_value, opcodes } = result;

    return {
      gas,
      failed,
      returnValue: return_value ? strip0x(return_value) : '',
      structLogs: opcodes?.map((opcode: IOpcode) => {
        return {
          pc: opcode.pc,
          op: opcode.op,
          gas: opcode.gas,
          gasCost: opcode.gas_cost,
          depth: opcode.depth,
          stack: options.stack ? opcode.stack?.map(strip0x) || [] : null,
          memory: options.memory ? opcode.memory?.map(strip0x) || [] : null,
          storage: options.storage ? mapKeysAndValues(opcode.storage ?? {}, { key: strip0x, value: strip0x }) : null,
          reason: opcode.reason ? strip0x(opcode.reason) : null,
        };
      }),
    };
  }

  /**
   * Returns an address' evm equivalence.
   *
   * @async
   * @param {string | null} address - The address to be resolved.
   * @param {[string]} types - The possible types of the address.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @returns {Promise<string | null>} The address returned as an EVM address.
   */
  async resolveAddress(
    address: string | null,
    requestDetails: RequestDetails,
    types: string[] = [constants.TYPE_CONTRACT, constants.TYPE_TOKEN, constants.TYPE_ACCOUNT],
  ): Promise<string | null> {
    // if the address is null or undefined we return it as is
    if (address == null) return null;

    const entity = await this.mirrorNodeClient.resolveEntityType(
      address,
      DebugImpl.debugTraceTransaction,
      requestDetails,
      types,
    );

    if (
      entity &&
      (entity.type === constants.TYPE_CONTRACT || entity.type === constants.TYPE_ACCOUNT) &&
      entity.entity?.evm_address
    ) {
      return entity.entity.evm_address;
    }

    return address;
  }

  async resolveMultipleAddresses(
    from: string,
    to: string | null,
    requestDetails: RequestDetails,
  ): Promise<{ resolvedFrom: string; resolvedTo: string | null }> {
    const [resolvedFrom, resolvedTo] = await Promise.all([
      this.resolveAddress(from, requestDetails, [
        constants.TYPE_CONTRACT,
        constants.TYPE_TOKEN,
        constants.TYPE_ACCOUNT,
      ]),
      this.resolveAddress(to, requestDetails, [constants.TYPE_CONTRACT, constants.TYPE_TOKEN, constants.TYPE_ACCOUNT]),
    ]);

    if (resolvedFrom == null) {
      throw predefined.INTERNAL_ERROR('Missing resolved sender address');
    }

    return { resolvedFrom, resolvedTo };
  }

  /**
   * Returns the final formatted response for opcodeLogger config.
   * @async
   * @param {string} transactionIdOrHash - The ID or hash of the transaction to be debugged.
   * @param {IOpcodeLoggerConfig} tracerConfig - The tracer config to be used.
   * @param {boolean} tracerConfig.enableMemory - Whether to enable memory.
   * @param {boolean} tracerConfig.disableStack - Whether to disable stack.
   * @param {boolean} tracerConfig.disableStorage - Whether to disable storage.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @returns {Promise<OpcodeLoggerResult>} The formatted response.
   */
  async callOpcodeLogger(
    transactionIdOrHash: string,
    tracerConfig: IOpcodeLoggerConfig,
    requestDetails: RequestDetails,
  ): Promise<OpcodeLoggerResult> {
    try {
      const options = {
        memory: !!tracerConfig.enableMemory,
        stack: !tracerConfig.disableStack,
        storage: !tracerConfig.disableStorage,
      };
      const response = await this.mirrorNodeClient.getContractsResultsOpcodes(
        transactionIdOrHash,
        requestDetails,
        options,
      );

      if (!response) {
        // Fetch contract result to check for pre-execution validation failure
        const contractResult =
          await this.mirrorNodeClient.getContractResultWithRetry<MirrorNodeContractResultDetails | null>(
            this.mirrorNodeClient.getContractResult.name,
            [transactionIdOrHash, requestDetails],
          );

        if (contractResult) {
          return this.getEmptyTracerObject(TracerType.OpcodeLogger) as OpcodeLoggerResult;
        }

        return (await this.handleSyntheticTransaction(
          transactionIdOrHash,
          TracerType.OpcodeLogger,
          requestDetails,
        )) as OpcodeLoggerResult;
      }

      return await this.formatOpcodesResult(response, options);
    } catch (e) {
      throw this.common.genericErrorHandler(e);
    }
  }

  /**
   * Returns the final formatted response for callTracer config.
   *
   * @async
   * @param {string} transactionHash - The hash of the transaction to be debugged.
   * @param {ICallTracerConfig} tracerConfig - The tracer config to be used.
   * @param {RequestDetails} requestDetails - The request details for logging and tracking.
   * @param {MirrorNodeContractResult} preFetchedTransactionsResponse - Optional pre-fetched contract result data.
   * @param {ContractAction[]} preFetchedActionsResponse - Optional pre-fetched actions data.
   * @returns {Promise<object>} The formatted response.
   */
  async callTracer(
    transactionHash: string,
    tracerConfig: ICallTracerConfig,
    requestDetails: RequestDetails,
    preFetchedTransactionsResponse?: MirrorNodeContractResult,
    preFetchedActionsResponse?: ContractAction[],
  ): Promise<CallTracerResult> {
    let actionsResponse = preFetchedActionsResponse;
    let transactionsResponse = preFetchedTransactionsResponse;
    if (!preFetchedTransactionsResponse && !preFetchedActionsResponse) {
      [actionsResponse, transactionsResponse] = await Promise.all([
        this.mirrorNodeClient.getContractsResultsActions(transactionHash, requestDetails),
        this.mirrorNodeClient.getContractResultWithRetry<MirrorNodeContractResult>(
          this.mirrorNodeClient.getContractResult.name,
          [transactionHash, requestDetails],
        ),
      ]);
    }

    try {
      if (transactionsResponse && DebugImpl.isSyntheticContractResult(transactionsResponse)) {
        const { resolvedFrom, resolvedTo } = await this.resolveMultipleAddresses(
          transactionsResponse.from,
          transactionsResponse.to ?? transactionsResponse.address,
          requestDetails,
        );
        return this.getEmptyTracerObject(TracerType.CallTracer, resolvedFrom, resolvedTo) as CallTracerResult;
      }

      if (transactionsResponse && !actionsResponse?.[0]?.call_operation_type) {
        const { resolvedFrom, resolvedTo } = await this.resolveMultipleAddresses(
          transactionsResponse.from,
          transactionsResponse.to,
          requestDetails,
        );
        const emptyTrace = this.getEmptyTracerObject(TracerType.CallTracer, resolvedFrom, resolvedTo);
        if (transactionsResponse.result === constants.SUCCESS) {
          return emptyTrace;
        }

        return {
          ...emptyTrace,
          error: transactionsResponse.result,
          revertReason: transactionsResponse.result,
          output: isHex(transactionsResponse.result)
            ? transactionsResponse.result
            : prepend0x(toHexString(transactionsResponse.result)),
        };
      }

      if (!transactionsResponse) {
        return (await this.handleSyntheticTransaction(
          transactionHash,
          TracerType.CallTracer,
          requestDetails,
        )) as CallTracerResult;
      }

      const actions = actionsResponse as ContractAction[];
      const { call_operation_type: type } = actions[0];
      const formattedActions = await this.formatActionsResult(actions, requestDetails);

      const {
        from,
        to,
        amount,
        gas_limit: gas,
        gas_used: gasUsed,
        function_parameters: input,
        call_result: output,
        error_message: error,
        result,
      } = transactionsResponse;

      const { resolvedFrom, resolvedTo } = await this.resolveMultipleAddresses(from, to, requestDetails);

      const value = nanOrNumberInt64To0x(amount);
      const errorResult = result !== constants.SUCCESS ? result : undefined;

      return {
        type,
        from: resolvedFrom,
        to: resolvedTo,
        value,
        gas: nanOrNumberTo0x(gas),
        gasUsed: nanOrNumberTo0x(gasUsed),
        input,
        output: result !== constants.SUCCESS && error ? (isHex(error) ? error : prepend0x(toHexString(error))) : output,
        ...(result !== constants.SUCCESS && { error: errorResult }),
        ...(result !== constants.SUCCESS && { revertReason: decodeErrorMessage(error ?? undefined) || result }),
        // if we have more than one call executed during the transactions we would return all calls
        // except the first one in the sub-calls array,
        // therefore we need to exclude the first one from the actions response
        calls: tracerConfig?.onlyTopCall || actions.length === 1 ? [] : formattedActions.slice(1),
      };
    } catch (e) {
      throw this.common.genericErrorHandler(e);
    }
  }

  /**
   * Rebuilds the pre-state of a transaction out of its actions, its state changes and the account lookups.
   *
   * The storage it returns holds only the slots the transaction touched, taken from the state changes of its
   * contract result. It stays as the fallback for as long as the mirror node prestate endpoint is disabled, and
   * serves the block tracers, which cannot afford one throttled endpoint call per transaction.
   *
   * @async
   * @param {string} transactionHash - The hash of the transaction to trace.
   * @param {RequestDetails} requestDetails - Details for request tracking and logging.
   * @param {ContractAction[]} preFetchedActionsResponse - Optional pre-fetched actions data.
   * @param {MirrorNodeContractResult} preFetchedContractResult - Optional pre-fetched contract result.
   * @returns {Promise<object>} A Promise that resolves to an object containing the pre-state information.
   *                           The object keys are EVM addresses, and values contain balance, nonce, code, and storage data.
   * @throws {Error} Throws a RESOURCE_NOT_FOUND error if contract results cannot be retrieved.
   */
  async prestateFromContractState(
    transactionHash: string,
    requestDetails: RequestDetails,
    preFetchedActionsResponse?: ContractAction[],
    preFetchedContractResult?: MirrorNodeContractResult,
  ): Promise<EntityTraceStateMap> {
    // Try to get cached result first
    const cacheKey = `${constants.CACHE_KEY.PRESTATE_TRACER}_${transactionHash}`;

    const cachedResult = await this.cacheService.getAsync<EntityTraceStateMap>(
      cacheKey,
      this.prestateFromContractState.name,
    );
    if (cachedResult) {
      return cachedResult;
    }

    let actionsResponse = preFetchedActionsResponse;
    let transactionsResponse = preFetchedContractResult;
    if (!preFetchedContractResult && !preFetchedActionsResponse) {
      [actionsResponse, transactionsResponse] = await Promise.all([
        this.mirrorNodeClient.getContractsResultsActions(transactionHash, requestDetails),
        this.mirrorNodeClient.getContractResultWithRetry<MirrorNodeContractResult>(
          this.mirrorNodeClient.getContractResult.name,
          [transactionHash, requestDetails],
        ),
      ]);
    }

    if (!actionsResponse || actionsResponse.length === 0) {
      // Contract result exists but no actions -> synthetic or non-executed; empty prestate either way
      if (transactionsResponse) {
        return this.getEmptyTracerObject(TracerType.PrestateTracer) as EntityTraceStateMap;
      }

      // No contract result and no actions -> synthetic or truly missing
      return (await this.handleSyntheticTransaction(
        transactionHash,
        TracerType.PrestateTracer,
        requestDetails,
      )) as EntityTraceStateMap;
    }

    // Extract unique addresses involved in the transaction with their metadata
    const addressMap = new Map();
    actionsResponse.forEach((action) => {
      if (action.from) {
        addressMap.set(action.from, {
          address: action.from,
          type: action.caller_type,
          timestamp: action.timestamp,
        });
      }

      if (action.to) {
        addressMap.set(action.to, {
          address: action.to,
          type: action.recipient_type,
          timestamp: action.timestamp,
        });
      }
    });

    // Return empty result if no accounts are involved
    const accountEntities = Array.from(addressMap.values());
    if (accountEntities.length === 0) return {};

    const stateChanges = await this.getStateChanges(transactionHash, transactionsResponse, requestDetails);
    const createdContractIds = transactionsResponse?.created_contract_ids ?? [];
    const result: EntityTraceStateMap = {};

    await Promise.all(
      accountEntities.map(async (accountEntity) => {
        const entity = await this.getEntityOfAction(accountEntity, requestDetails);

        if (!entity?.evm_address) return;

        const evmAddress = entity.evm_address;

        // Process based on entity type
        if (accountEntity.type === constants.TYPE_CONTRACT) {
          const contractId = entity.contract_id;

          // A contract the transaction created has no state before it
          if (createdContractIds.includes(contractId!)) return;

          const balanceResponse = await this.mirrorNodeClient.getBalanceAtTimestamp(
            contractId!,
            requestDetails,
            accountEntity.timestamp,
          );

          // Add contract data to result
          result[evmAddress] = {
            balance: numberTo0x(tinybarsToWeibars(balanceResponse!.balances[0]?.balance ?? 0) ?? 0),
            nonce: entity.nonce!,
            code: entity.runtime_bytecode!,
            storage: storageFromStateChanges(stateChanges, contractId!),
          };
        } else if (accountEntity.type === constants.TYPE_ACCOUNT) {
          result[evmAddress] = {
            balance: numberTo0x(tinybarsToWeibars(entity.balance?.balance ?? 0) ?? 0),
            nonce: entity.ethereum_nonce!,
            code: '0x',
            storage: {},
          };
        }
      }),
    );

    // A lookup of an abandoned request can end as not found, so don't cache a partial prestate.
    throwIfRequestAborted(requestDetails);

    // Cache the result before returning
    await this.cacheService.set(cacheKey, result, this.prestateFromContractState.name);
    return result;
  }

  /**
   * Looks up the contract or account behind an address of an action, at the action's timestamp.
   *
   * The action gives the type, so one lookup is enough. A failed lookup throws; it is not treated as not found.
   *
   * @private
   * @param action - The address, its type (`caller_type` or `recipient_type`) and the action's timestamp.
   * @param {RequestDetails} requestDetails - Details for request tracking and logging.
   * @returns {Promise<IMirrorNodeEntity | null>} The entity, or null when it is not found or is of another type.
   */
  private async getEntityOfAction(
    action: { address: string; type: string; timestamp: string },
    requestDetails: RequestDetails,
  ): Promise<IMirrorNodeEntity | null> {
    if (action.type === constants.TYPE_CONTRACT) {
      return this.mirrorNodeClient.getContract(action.address, requestDetails, 1, action.timestamp);
    }

    if (action.type === constants.TYPE_ACCOUNT) {
      const params = { timestamp: action.timestamp, transactions: false };

      return this.mirrorNodeClient.getAccount(action.address, requestDetails, params, 1);
    }

    return null;
  }

  /**
   * Returns the slots a transaction read or wrote, with their values before the transaction.
   *
   * A contract result from a block's list has no state changes, so the transaction's own result is fetched.
   *
   * @private
   * @param {string} transactionHash - The hash of the transaction.
   * @param contractResult - The contract result already fetched for the transaction, if any.
   * @param {RequestDetails} requestDetails - Details for request tracking and logging.
   * @returns {Promise<MirrorNodeContractResultStateChange[]>} The state changes, empty when there are none.
   */
  private async getStateChanges(
    transactionHash: string,
    contractResult: MirrorNodeContractResult | MirrorNodeContractResultDetails | null | undefined,
    requestDetails: RequestDetails,
  ): Promise<MirrorNodeContractResultStateChange[]> {
    if (contractResult && 'state_changes' in contractResult) {
      return contractResult.state_changes ?? [];
    }

    const contractResultDetails =
      await this.mirrorNodeClient.getContractResultWithRetry<MirrorNodeContractResultDetails | null>(
        this.mirrorNodeClient.getContractResult.name,
        [transactionHash, requestDetails],
      );

    return contractResultDetails?.state_changes ?? [];
  }

  /**
   * Reads a transaction's prestate from the mirror node prestate endpoint, cached per request.
   *
   * The endpoint is gated behind `hiero.mirror.web3.api.prestate.enabled` and answers 501 wherever that flag is off,
   * which is remembered for fifteen minutes. The caller decides what a failure means: prestate mode falls back,
   * diff mode cannot.
   *
   * @async
   * @param {string} transactionHash - The hash of the transaction to trace.
   * @param {RequestDetails} requestDetails - Details for request tracking and logging.
   * @param params - Whether the endpoint should include each account's code and storage, and return the diff.
   * @returns {Promise<IPrestateResponse | null>} The raw response, or null when the endpoint has no prestate for it.
   * @throws {JsonRpcError} UNSUPPORTED_OPERATION when the endpoint is disabled.
   * @throws {MirrorNodeClientError} On any other mirror node failure.
   */
  async prestateFromEndpoint(
    transactionHash: string,
    requestDetails: RequestDetails,
    params: { code: boolean; storage: boolean; diff: boolean },
  ): Promise<IPrestateResponse | null> {
    const cacheKey = `${constants.CACHE_KEY.PRESTATE_ENDPOINT_RESPONSE}_${transactionHash}_${params.code}_${params.storage}_${params.diff}`;

    const cachedResponse = await this.cacheService.getAsync<IPrestateResponse>(
      cacheKey,
      this.prestateFromEndpoint.name,
    );

    if (cachedResponse) {
      return cachedResponse;
    }

    const disabled = await this.cacheService.getAsync<boolean>(
      constants.CACHE_KEY.PRESTATE_ENDPOINT_UNSUPPORTED,
      this.prestateFromEndpoint.name,
    );

    if (disabled) {
      throw DebugImpl.prestateEndpointDisabled();
    }

    let response: IPrestateResponse | null;

    try {
      response = await this.mirrorNodeClient.getContractResultPrestate(transactionHash, requestDetails, params);
    } catch (error) {
      // Only a 501 is remembered: anything else is transient and would keep the relay off a recovered endpoint
      if (error instanceof MirrorNodeClientError && error.isNotSupported()) {
        this.logger.info(
          `Prestate endpoint is disabled on the mirror node, not calling it for the next %s ms`,
          constants.CACHE_TTL.FIFTEEN_MINUTES,
        );

        await this.cacheService.set(
          constants.CACHE_KEY.PRESTATE_ENDPOINT_UNSUPPORTED,
          true,
          this.prestateFromEndpoint.name,
          constants.CACHE_TTL.FIFTEEN_MINUTES,
        );

        throw DebugImpl.prestateEndpointDisabled();
      }

      throw error;
    }

    if (response) {
      await this.cacheService.set(cacheKey, response, this.prestateFromEndpoint.name);
    }

    return response;
  }

  private static prestateEndpointDisabled(): JsonRpcError {
    return predefined.UNSUPPORTED_OPERATION('The mirror node prestate endpoint is disabled on this network');
  }

  private static isPrestateEndpointDisabled(error: unknown): boolean {
    return error instanceof JsonRpcError && error.code === DebugImpl.prestateEndpointDisabled().code;
  }

  /**
   * Retrieves the state of the accounts a transaction touched, as it was just before the transaction ran.
   *
   * In diff mode it returns the changed accounts before the transaction and only what changed after it. Diff mode
   * has no fallback, because the contract state builder has no state after the transaction.
   *
   * @async
   * @param {string} transactionHash - The hash of the transaction to trace.
   * @param {IPrestateTracerConfig} tracerConfig - The prestateTracer options.
   * @param {RequestDetails} requestDetails - Details for request tracking and logging.
   * @returns {Promise<EntityTraceStateMap | PrestateDiffResult>} The state the transaction touched, keyed by EVM
   * address, or the diff in diff mode.
   */
  async prestateTracer(
    transactionHash: string,
    tracerConfig: IPrestateTracerConfig,
    requestDetails: RequestDetails,
  ): Promise<EntityTraceStateMap | PrestateDiffResult> {
    const { disableCode, disableStorage, includeEmpty = true, diffMode } = tracerConfig;

    // The empty-account check needs the code, so it is fetched whenever empty accounts are dropped
    const code = !disableCode || !includeEmpty;
    const storage = !disableStorage;

    if (diffMode) {
      return this.prestateDiff(transactionHash, tracerConfig, requestDetails, { code, storage });
    }

    let response: IPrestateResponse | null = null;

    try {
      response = await this.prestateFromEndpoint(transactionHash, requestDetails, { code, storage, diff: false });
    } catch (error) {
      if (isRequestAbortedError(error)) throw error;

      // A disabled endpoint was already logged when it was found
      if (!DebugImpl.isPrestateEndpointDisabled(error)) {
        this.logger.warn(
          `Prestate endpoint failed for transaction %s, falling back to the contract state: %s`,
          transactionHash,
          error,
        );
      }
    }

    if (response) {
      return applyPrestateTracerConfig(mapPrestateResponse(response), tracerConfig);
    }

    const fromContractState = await this.prestateFromContractState(transactionHash, requestDetails);

    return applyPrestateTracerConfig(fromContractState, tracerConfig);
  }

  /**
   * Retrieves the diff of a transaction from the prestate endpoint, with no fallback.
   *
   * @private
   * @param {string} transactionHash - The hash of the transaction to trace.
   * @param {IPrestateTracerConfig} tracerConfig - The prestateTracer options.
   * @param {RequestDetails} requestDetails - Details for request tracking and logging.
   * @param params - Whether the endpoint should include each account's code and storage.
   * @returns {Promise<PrestateDiffResult>} The diff in geth's shape.
   * @throws {JsonRpcError} UNSUPPORTED_OPERATION when the endpoint is disabled, RESOURCE_NOT_FOUND for an unknown hash.
   */
  private async prestateDiff(
    transactionHash: string,
    tracerConfig: IPrestateTracerConfig,
    requestDetails: RequestDetails,
    params: { code: boolean; storage: boolean },
  ): Promise<PrestateDiffResult> {
    let response: IPrestateResponse | null;

    try {
      response = await this.prestateFromEndpoint(transactionHash, requestDetails, { ...params, diff: true });
    } catch (error) {
      if (DebugImpl.isPrestateEndpointDisabled(error)) {
        throw predefined.UNSUPPORTED_OPERATION(
          'diffMode requires the mirror node prestate endpoint, which is disabled on this network',
        );
      }

      throw error;
    }

    if (!response) {
      // Throws RESOURCE_NOT_FOUND unless the transaction is a synthetic one, whose trace is empty
      await this.handleSyntheticTransaction(transactionHash, TracerType.PrestateTracer, requestDetails);

      return { pre: {}, post: {} };
    }

    return applyPrestateDiffConfig(mapPrestateDiffResponse(response), tracerConfig);
  }

  /**
   * Retrieves all transaction hashes in a block (EVM + synthetic) along with pre-fetched data.
   *
   * Since mirror node v0.157.0 the `/contracts/results` endpoint also returns the synthetic
   * transactions of the block (HAPI transactions that only emitted synthetic logs, e.g. a
   * `CryptoTransfer` of an HTS token), so a single query covers every transaction of the block
   * and the logs of the block no longer have to be fetched to discover them.
   *
   * @private
   * @param blockResponse - Block metadata including timestamp range and transaction count
   * @param requestDetails - Request tracking details
   * @returns Object containing transaction hashes and pre-fetched data (contract results and actions)
   */
  private async getBlockTransactionDetails(
    blockResponse: MirrorNodeBlock,
    requestDetails: RequestDetails,
  ): Promise<{
    transactionHashes: string[];
    preFetchedData: PreFetchedData;
  }> {
    const timestampRange = [`gte:${blockResponse.timestamp.from}`, `lte:${blockResponse.timestamp.to}`];

    const contractResults = await this.mirrorNodeClient.getContractResultWithRetry<MirrorNodeContractResult[]>(
      this.mirrorNodeClient.getContractResults.name,
      [requestDetails, { timestamp: timestampRange }, undefined],
    );

    // Collect all unique transaction hashes
    const transactionHashes = new Set<string>();

    // Create a map of contract results by hash for quick lookup
    // Include all transactions, even pre-execution failures and synthetic ones - they return empty traces
    const contractResultsByHash = new Map<string, MirrorNodeContractResult>();
    contractResults?.forEach((cr) => {
      contractResultsByHash.set(cr.hash, cr);
      transactionHashes.add(cr.hash);
    });

    const txHashArray = Array.from(transactionHashes);

    const actionsPromises = txHashArray.map(async (txHash) => {
      const cr = contractResultsByHash.get(txHash);
      if (cr && (DebugImpl.isSyntheticContractResult(cr) || Utils.isRejectedDueToHederaSpecificValidation(cr))) {
        return { txHash, actions: [] };
      }
      try {
        const actions = await this.mirrorNodeClient.getContractsResultsActions(txHash, requestDetails);
        return { txHash, actions };
      } catch (error) {
        if (isRequestAbortedError(error)) throw error;

        // If actions fetch fails, return empty array (synthetic transactions may not have actions)
        this.logger.warn(`Failed to fetch actions for transaction ${txHash}: ${error}`);
        return { txHash, actions: [] };
      }
    });

    const actionsResults = await Promise.all(actionsPromises);

    // Build pre-fetched data object
    const preFetchedData: PreFetchedData = {
      txHashMap: {},
    };

    const actionsMap = new Map<string, ContractAction[]>(
      actionsResults.map(({ txHash, actions }) => [txHash, actions]),
    );
    txHashArray.forEach((txHash) => {
      const contractResult = contractResultsByHash.get(txHash);
      const actionsResult = actionsMap.get(txHash);
      preFetchedData.txHashMap[txHash] = {
        ...(contractResult && { contractResult }),
        ...(actionsResult && actionsResult.length > 0 && { actions: actionsResult }),
      };
    });

    return {
      transactionHashes: txHashArray,
      preFetchedData,
    };
  }

  /**
   * Checks whether a mirror node contract result belongs to a synthetic transaction - a HAPI
   * transaction (e.g. a `CryptoTransfer` of an HTS token) that never executed on the EVM.
   *
   * Since mirror node v0.157.0 those transactions are returned by `/contracts/results` as well, built
   * out of their synthetic contract logs, so every EVM execution field is empty: `gas_limit` is `0`,
   * `gas_used`/`gas_consumed`/`amount`/`nonce` and the `r`/`s`/`v` signature components are `null`,
   * while `bloom`, `call_result` and `function_parameters` are `0x`.
   *
   * Executed contract results - including the ones rejected by a hedera-specific validation before the
   * EVM ran - always carry a gas limit and a nonce, so the absence of both, together with a missing
   * signature, identifies a synthetic entry. A failed transaction is never reported as synthetic, so
   * that its failure reason keeps being traced.
   *
   * @private
   * @param contractResult - The mirror node contract result to inspect.
   * @returns True when the contract result belongs to a synthetic transaction.
   */
  private static isSyntheticContractResult(contractResult: MirrorNodeContractResult): boolean {
    return (
      contractResult.result === constants.SUCCESS &&
      !contractResult.error_message &&
      contractResult.gas_used == null &&
      !contractResult.gas_limit &&
      contractResult.nonce == null &&
      !contractResult.r
    );
  }

  /**
   * Returns an empty/minimal tracer result object for a given tracer type.
   * Used for pre-execution validation failures and synthetic transactions that have no EVM execution.
   * When resolvedTo params is null - the type is CREATE and when not null it is type CALL
   *
   * @private
   * @param tracer - The tracer type to build the empty object for.
   * @param resolvedFrom - Optional resolved 'from' address (used by CallTracer).
   * @param resolvedTo - Optional resolved 'to' address (used by CallTracer).
   * @returns The empty tracer result object.
   */
  private getEmptyTracerObject(
    tracer: TracerType.CallTracer,
    resolvedFrom: string,
    resolvedTo: string | null,
  ): CallTracerResult;
  private getEmptyTracerObject(
    tracer: TracerType.PrestateTracer | TracerType.OpcodeLogger,
  ): EntityTraceStateMap | OpcodeLoggerResult;
  private getEmptyTracerObject(
    tracer: TracerType,
    resolvedFrom?: string,
    resolvedTo?: string | null,
  ): EntityTraceStateMap | OpcodeLoggerResult | CallTracerResult {
    switch (tracer) {
      case TracerType.PrestateTracer:
        return {} as EntityTraceStateMap;
      case TracerType.OpcodeLogger:
        return {
          gas: 0,
          failed: false,
          returnValue: '',
          structLogs: [],
        } as OpcodeLoggerResult;
      case TracerType.CallTracer:
        return {
          type: resolvedTo == null ? CallType.CREATE : CallType.CALL,
          from: resolvedFrom,
          to: resolvedTo,
          gas: numberTo0x(constants.TX_DEFAULT_GAS_DEFAULT),
          gasUsed: constants.ZERO_HEX,
          value: constants.ZERO_HEX,
          input: constants.EMPTY_HEX,
          output: constants.EMPTY_HEX,
          calls: [],
        } as CallTracerResult;
    }
  }

  /**
   * Handles synthetic HTS transactions by fetching logs and building
   * a minimal synthetic trace object for the appropriate trace.
   *
   * Only reached when the transaction has no contract result at all - the mirror node still answers
   * `/contracts/results/{transactionIdOrHash}` with a 404 for synthetic transactions, so the trace of a
   * single synthetic transaction is derived from its logs. Block traces take the contract result route,
   * see {@link callTracer}.
   *
   * @private
   * @param transactionIdOrHash - The ID or hash of the transaction.
   * @param tracer - The tracer type to use for building the synthetic trace.
   * @param requestDetails - The request details for logging and tracking.
   * @returns The synthetic trace result.
   * @throws Throws RESOURCE_NOT_FOUND if no logs are found.
   */
  private async handleSyntheticTransaction(
    transactionIdOrHash: string,
    tracer: TracerType,
    requestDetails: RequestDetails,
  ): Promise<EntityTraceStateMap | OpcodeLoggerResult | CallTracerResult> {
    const log: Log = await this.common
      .getLogsWithParams(null, { 'transaction.hash': transactionIdOrHash }, requestDetails)
      .then((fetchedLogs: Log[]): Log => {
        if (fetchedLogs.length === 0) {
          throw predefined
            .RESOURCE_NOT_FOUND(`Failed to retrieve transaction information for ${transactionIdOrHash}`)
            .asClientError();
        }
        return fetchedLogs[0];
      });

    if (tracer === TracerType.CallTracer) {
      let from = log.address;
      let to = log.address;

      // For HTS token transfer logs, the 'from' and 'to' addresses are typically in topics[1] and topics[2]
      if (log.topics && log.topics.length >= 3) {
        // Extract addresses from topics - topics are 32-byte hex strings, addresses are last 20 bytes
        from = prepend0x(log.topics[1].slice(-40));
        to = prepend0x(log.topics[2].slice(-40));
      }

      // Resolve addresses to their EVM equivalents
      const { resolvedFrom, resolvedTo } = await this.resolveMultipleAddresses(from, to, requestDetails);

      return this.getEmptyTracerObject(TracerType.CallTracer, resolvedFrom, resolvedTo) as CallTracerResult;
    }

    return this.getEmptyTracerObject(tracer) as EntityTraceStateMap | OpcodeLoggerResult;
  }

  /**
   * Shared implementation for tracing all transactions in a block.
   * Used by both debug_traceBlockByNumber and debug_traceBlockByHash.
   *
   * @private
   * @param blockIdentifier - The block number (hex) or block hash to trace.
   * @param tracerObject - The configuration wrapper containing tracer type and config.
   * @param requestDetails - The request details for logging and tracking.
   * @returns A Promise that resolves to an array of trace results for each transaction in the block.
   */
  private async traceBlock(
    blockIdentifier: string,
    tracerObject: BlockTracerConfig,
    requestDetails: RequestDetails,
  ): Promise<TraceBlockTxResult[]> {
    try {
      DebugImpl.requireDebugAPIEnabled();

      if ((tracerObject?.tracerConfig as IPrestateTracerConfig | undefined)?.diffMode) {
        throw predefined.UNSUPPORTED_OPERATION('diffMode is only supported by debug_traceTransaction');
      }

      const blockResponse = await this.common.getHistoricalBlockResponse(requestDetails, blockIdentifier, true);

      if (blockResponse == null) {
        throw predefined.RESOURCE_NOT_FOUND(`Block ${blockIdentifier} not found`).asClientError();
      }

      // Get ALL transaction hashes (EVM + synthetic) along with pre-fetched data
      const { transactionHashes, preFetchedData } = await this.getBlockTransactionDetails(
        blockResponse,
        requestDetails,
      );

      if (transactionHashes.length === 0) {
        return [];
      }

      const tracer = tracerObject?.tracer ?? TracerType.CallTracer;
      const tracerConfig = tracerObject?.tracerConfig ?? {};
      const onlyTopCall = (tracerConfig as ICallTracerConfig).onlyTopCall;

      // Trace all transactions using existing tracer methods with pre-fetched data
      if (tracer === TracerType.CallTracer) {
        return await Promise.all(
          transactionHashes.map(async (txHash) => ({
            txHash,
            result: await this.callTracer(
              txHash,
              { onlyTopCall },
              requestDetails,
              preFetchedData.txHashMap[txHash]?.contractResult,
              preFetchedData.txHashMap[txHash]?.actions,
            ),
          })),
        );
      }

      if (tracer === TracerType.PrestateTracer) {
        const limiter = new ConcurrencyLimiter(() => ConfigService.get('DEBUG_TRACE_BLOCK_PRESTATE_CONCURRENCY'));
        const abortSignal = getRequestAbortSignal(requestDetails);

        return await Promise.all(
          transactionHashes.map(async (txHash) => {
            const release = await limiter.acquire(abortSignal);

            try {
              const prestate = await this.prestateFromContractState(
                txHash,
                requestDetails,
                preFetchedData.txHashMap[txHash]?.actions,
                preFetchedData.txHashMap[txHash]?.contractResult,
              );

              return { txHash, result: applyPrestateTracerConfig(prestate, tracerConfig as IPrestateTracerConfig) };
            } finally {
              release();
            }
          }),
        );
      }

      return [];
    } catch (error) {
      throw this.common.genericErrorHandler(error);
    }
  }
}
