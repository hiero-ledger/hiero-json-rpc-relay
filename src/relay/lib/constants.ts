// SPDX-License-Identifier: Apache-2.0

import { ConfigService } from '../../config-service/services';

enum CACHE_KEY {
  ACCOUNT = 'account',
  ADMIN_CONFIG = 'ADMIN_CONFIG',
  CUMULATIVE_GAS = 'cumulativeGas',
  CURRENT_NETWORK_EXCHANGE_RATE = 'currentNetworkExchangeRate',
  ETH_BLOCK_NUMBER = 'eth_block_number',
  ETH_CALL = 'eth_call',
  ETH_GET_BALANCE = 'eth_get_balance',
  ETH_GET_BLOCK_BY_HASH = 'eth_getBlockByHash',
  ETH_GET_BLOCK_BY_NUMBER = 'eth_getBlockByNumber',
  ETH_GET_BLOCK_RECEIPTS = 'eth_getBlockReceipts',
  ETH_GET_TRANSACTION_COUNT = 'eth_getTransactionCount',
  ETH_GET_TRANSACTION_COUNT_BY_HASH = 'eth_getBlockTransactionCountByHash',
  ETH_GET_TRANSACTION_COUNT_BY_NUMBER = 'eth_getBlockTransactionCountByNumber',
  ETH_GET_TRANSACTION_RECEIPT = 'eth_getTransactionReceipt',
  FEE_HISTORY = 'fee_history',
  FILTER = 'filter',
  FILTERID = 'filterId',
  GAS_PRICE = 'gas_price',
  GET_BLOCK = 'getBlock',
  GET_CONTRACT = 'getContract',
  GET_CONTRACT_RESULT = 'getContractResult',
  RESOLVE_ENTITY_TYPE = 'resolveEntityType',
  DEBUG_TRACE_BLOCK_BY_NUMBER = 'debug_traceBlockByNumber',
  PRESTATE_TRACER = 'prestateTracer',
  PRESTATE_ENDPOINT_RESPONSE = 'prestateEndpointResponse',
  PRESTATE_ENDPOINT_UNSUPPORTED = 'prestateEndpointUnsupported',
}

enum CACHE_TTL {
  FIFTEEN_MINUTES = 900_000,
  HALF_HOUR = 1_800_000,
  ONE_HOUR = 3_600_000,
  ONE_DAY = 86_400_000,
}

enum ORDER {
  ASC = 'asc',
  DESC = 'desc',
}

export enum TracerType {
  // Call tracer tracks all the call frames executed during a transaction
  CallTracer = 'callTracer',
  // Opcode logger executes a transaction and emits the opcodes  and context at every step
  OpcodeLogger = 'opcodeLogger',
  PrestateTracer = 'prestateTracer',
}

export enum CallType {
  CREATE2 = 'CREATE2',
  CREATE = 'CREATE',
  CALL = 'CALL',
}

// HTS create function selectors taken from https://github.com/hashgraph/hedera-smart-contracts/tree/main/contracts/system-contracts/hedera-token-service
const CREATE_NON_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V1 = '0x9dc711e0';
const CREATE_NON_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V2 = '0x9c89bb35';
const CREATE_NON_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V3 = '0xea83f293';
const CREATE_NON_FUNGIBLE_WITH_CUSTOM_FEES_TOKEN_FUNCTION_SELECTOR_V1 = '0x5bc7c0e6';
const CREATE_NON_FUNGIBLE_WITH_CUSTOM_FEES_TOKEN_FUNCTION_SELECTOR_V2 = '0x45733969';
const CREATE_NON_FUNGIBLE_WITH_CUSTOM_FEES_TOKEN_FUNCTION_SELECTOR_V3 = '0xabb54eb5';
const CREATE_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V1 = '0x27d97be3';
const CREATE_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V2 = '0xc23baeb6';
const CREATE_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V3 = '0x0fb65bf3';
const CREATE_FUNGIBLE_TOKEN_WITH_CUSTOM_FEES_FUNCTION_SELECTOR_V1 = '0xef2d1098';
const CREATE_FUNGIBLE_TOKEN_WITH_CUSTOM_FEES_FUNCTION_SELECTOR_V2 = '0xb937581a';
const CREATE_FUNGIBLE_TOKEN_WITH_CUSTOM_FEES_FUNCTION_SELECTOR_V3 = '0x2af0c59a';

export default {
  HEDERA_NODE_REWARD_ACCOUNT_ADDRESS: '0x0000000000000000000000000000000000000321', // more info https://hips.hedera.com/hip/hip-1259
  HBAR_TO_TINYBAR_COEF: 100_000_000,
  NANOS_PER_SECOND: BigInt('1000000000'),
  // Inclusive upper bounds for unsigned integer fields. EIP-7702 authorization tuples encode
  // `nonce` as a uint64 and `chainId` as a uint256; values above these bounds are invalid.
  INT64_MAX: BigInt('9223372036854775807'),
  UINT64_MAX: BigInt('18446744073709551615'),
  STATE_OVERRIDE_MAX_ADDRESSES: 10,
  STATE_OVERRIDE_MAX_SLOTS: 100,
  STATE_OVERRIDE_MAX_CODE_LENGTH: 24576 * 2,
  UINT256_MAX: BigInt('115792089237316195423570985008687907853269984665640564039457584007913129639935'),
  TINYBAR_TO_WEIBAR_COEF: 10_000_000_000,
  TOTAL_SUPPLY_TINYBARS: 5_000_000_000_000_000_000,
  CACHE_KEY,
  CACHE_TTL,
  DEFAULT_TINY_BAR_GAS: 72, // (853454 / 1000) * (1 / 12)

  // First EthereumTransaction gas price in each network's fee schedule, in tinybars, for blocks recorded before it.
  // mainnet: block 36,401,332 (fee schedule at 1660671751), testnet: block 2,425 (fee schedule at 1706820309)
  EARLIEST_GAS_PRICE_TINYBARS_BY_CHAIN_ID: {
    '0x127': 110,
    '0x128': 71,
  } as Record<string, number>,

  TYPE_CONTRACT: 'CONTRACT',
  TYPE_ACCOUNT: 'ACCOUNT',
  TYPE_TOKEN: 'TOKEN',
  TYPE_SCHEDULE: 'SCHEDULE',
  CONTRACT_CREATE_TRANSACTION_NAME: 'CONTRACTCREATEINSTANCE',

  DEFAULT_FEE_HISTORY_MAX_RESULTS: 10,
  FEE_HISTORY_REWARD_PERCENTILES_MAX_SIZE: 100,

  LOG_TOPICS_MAX_POSITIONS: 4,

  ORDER,

  DEFAULT_BLOCK_GAS_LIMIT: 30_000_000,
  ISTANBUL_TX_DATA_NON_ZERO_COST: 16,
  MAX_GAS_PER_SEC: 15_000_000,
  CONTRACT_CALL_GAS_LIMIT: 50_000_000,
  TX_BASE_COST: 21_000,
  MIN_TX_HOLLOW_ACCOUNT_CREATION_GAS: 610_000,
  TX_CONTRACT_CALL_AVERAGE_GAS: 500_000,
  TX_DEFAULT_GAS_DEFAULT: 400_000,
  TX_CREATE_EXTRA: 32_000,

  STANDARD_TOKEN_COST: 4,

  // EIP-7623: Calldata floor pricing constants
  TOTAL_COST_FLOOR_PER_TOKEN: 10,

  // EIP-3860: Initcode cost and size limit for contract creation
  INITCODE_WORD_COST: 2,
  MAX_INITCODE_SIZE: 49152,

  // EIP-7702: Authorization list cost for type 4 transactions
  PER_EMPTY_ACCOUNT_COST: 25_000,

  // EIP-2930 Access List cost of a single storage key
  ACCESS_LIST_STORAGE_KEY_COST: 1_900,

  // EIP-2930 Access List cost of a single address
  ACCESS_LIST_ADDRESS_COST: 2_400,

  BALANCES_UPDATE_INTERVAL: 900, // 15 minutes
  NEXT_LINK_PREFIX: '/api/v1/',
  TX_TIMESTAMP_INDEX_KEY_PREFIX: 'txtimestamp:hash:',
  QUERY_COST_INCREMENTATION_STEP: 1.1,

  ETH_CALL_CACHE_TTL_DEFAULT: 200,
  ETH_BLOCK_NUMBER_CACHE_TTL_MS_DEFAULT: 1000,
  ETH_GET_BALANCE_CACHE_TTL_MS_DEFAULT: 1000,
  ETH_GET_TRANSACTION_COUNT_CACHE_TTL: 500,
  ETH_GET_BLOCK_BY_RESULTS_BATCH_SIZE: 25,
  DEFAULT_SYNTHETIC_LOG_CACHE_TTL: `${CACHE_TTL.ONE_DAY}`,
  ETH_GET_GAS_PRICE_CACHE_TTL_MS_DEFAULT: `${CACHE_TTL.FIFTEEN_MINUTES}`,
  ETH_GAS_FEE_TTL: `${CACHE_TTL.HALF_HOUR}`,
  ETH_FEE_HISTORY_TTL: `${CACHE_TTL.HALF_HOUR}`,
  TRANSACTION_ID_REGEX: /\d{1}\.\d{1}\.\d{1,10}@\d{1,10}\.\d{1,9}/,

  CHAIN_IDS: {
    mainnet: 0x127,
    testnet: 0x128,
    previewnet: 0x129,
  },

  // block ranges
  MAX_BLOCK_RANGE: 5,

  DEFAULT_RATE_LIMIT: {
    TIER_1: 100,
    TIER_2: 800,
    TIER_3: 1600,
    DURATION: 60000,
  },

  HBAR_RATE_LIMIT_DURATION: ConfigService.get('HBAR_RATE_LIMIT_DURATION'),
  HBAR_RATE_LIMIT_TOTAL: BigInt(ConfigService.get('HBAR_RATE_LIMIT_TINYBAR')),
  HBAR_RATE_LIMIT_BASIC: BigInt(ConfigService.get('HBAR_RATE_LIMIT_BASIC')),
  HBAR_RATE_LIMIT_EXTENDED: BigInt(ConfigService.get('HBAR_RATE_LIMIT_EXTENDED')),
  HBAR_RATE_LIMIT_PRIVILEGED: BigInt(ConfigService.get('HBAR_RATE_LIMIT_PRIVILEGED')),
  GAS_PRICE_TINY_BAR_BUFFER: ConfigService.get('GAS_PRICE_TINY_BAR_BUFFER'),
  WEB_SOCKET_PORT: ConfigService.get('WEB_SOCKET_PORT'),
  WEB_SOCKET_HTTP_PORT: ConfigService.get('WEB_SOCKET_HTTP_PORT'),

  RELAY_PORT: ConfigService.get('SERVER_PORT'),
  RELAY_HOST: ConfigService.get('SERVER_HOST'),

  FUNCTION_SELECTOR_CHAR_LENGTH: 10,
  BASE_HEX_REGEX: '^0[xX][a-fA-F0-9]',

  TRANSACTION_RESULT_STATUS: {
    WRONG_NONCE: 'WRONG_NONCE',
  },

  PRECHECK_STATUS_ERROR_STATUS_CODES: {
    INVALID_CONTRACT_ID: 16,
    CONTRACT_DELETED: 66,
  },

  FILTER: {
    TYPE: {
      NEW_BLOCK: 'newBlock',
      LOG: 'log',
      PENDING_TRANSACTION: 'pendingTransaction',
    },
    TTL: ConfigService.get('FILTER_TTL'),
  },

  METHODS: {
    ETH_SUBSCRIBE: 'eth_subscribe',
    ETH_UNSUBSCRIBE: 'eth_unsubscribe',
    ETH_CHAIN_ID: 'eth_chainId',
    ETH_SEND_RAW_TRANSACTION: 'eth_sendRawTransaction',
    BATCH_REQUEST: 'batch_request',
  },

  SUBSCRIBE_EVENTS: {
    LOGS: 'logs',
    NEW_HEADS: 'newHeads',
    NEW_PENDING_TRANSACTIONS: 'newPendingTransactions',
  },

  SUCCESS: 'SUCCESS',

  // signature has been truncated
  INVALID_TRANSACTION:
    '0xf8748201280585800e8dfc0085800e8dfc00832dc6c094aca85ef7e1fce27079bbf99b60fcf6fd19b99b248502540be40080c001a0210446cfb671c3174392410d52fa3cd58723d8417e40cc67c6225b8f7e3ff693a02674b392846c59f783ea96655d39560956dd987051972064a5d853cea0b6f6d711',
  // @source: Related constants below can be found at https://github.com/Arachnid/deterministic-deployment-proxy?tab=readme-ov-file#latest-outputs
  DETERMINISTIC_DEPLOYER_TRANSACTION:
    '0xf8a58085174876e800830186a08080b853604580600e600039806000f350fe7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf31ba02222222222222222222222222222222222222222222222222222222222222222a02222222222222222222222222222222222222222222222222222222222222222',
  DETERMINISTIC_DEPLOYMENT_SIGNER: '0x3fab184622dc19b6109349b94811493bf2a45362',
  DETERMINISTIC_PROXY_CONTRACT: '0x4e59b44847b379578588920ca78fbf26c0b4956c',

  // computed hash of an empty Trie object
  DEFAULT_ROOT_HASH: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',

  MASKED_IP_ADDRESS: 'xxx.xxx.xxx.xxx',
  HTS_CREATE_FUNCTIONS_SELECTORS: [
    CREATE_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V1,
    CREATE_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V2,
    CREATE_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V3,
    CREATE_FUNGIBLE_TOKEN_WITH_CUSTOM_FEES_FUNCTION_SELECTOR_V1,
    CREATE_FUNGIBLE_TOKEN_WITH_CUSTOM_FEES_FUNCTION_SELECTOR_V2,
    CREATE_FUNGIBLE_TOKEN_WITH_CUSTOM_FEES_FUNCTION_SELECTOR_V3,
    CREATE_NON_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V1,
    CREATE_NON_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V2,
    CREATE_NON_FUNGIBLE_TOKEN_FUNCTION_SELECTOR_V3,
    CREATE_NON_FUNGIBLE_WITH_CUSTOM_FEES_TOKEN_FUNCTION_SELECTOR_V1,
    CREATE_NON_FUNGIBLE_WITH_CUSTOM_FEES_TOKEN_FUNCTION_SELECTOR_V2,
    CREATE_NON_FUNGIBLE_WITH_CUSTOM_FEES_TOKEN_FUNCTION_SELECTOR_V3,
  ],

  // Fees below reflect the HIP-1261 "Simple Fees" schedule (enabled in consensus node v0.73+), which
  // repriced HFS operations to roughly 5x the previous schedule. Values are in USD cents, calibrated
  // from actual on-chain fees (charged_tx_fee) at an exchange rate of 12 cents/HBAR.
  // The maximum fileAppendChunkSize is 5KB by default, so FILE_CREATE/FILE_APPEND_PER_5_KB assume a full 5KB chunk.
  // FILE_APPEND_BASE_FEE & FILE_APPEND_RATE_PER_BYTE (per hex char of call data) fit the measured points:
  // - 1576 chars = 11.14 cents  (-6.201 + 1576 * 0.011)
  // - 1710 chars = 12.61 cents  (-6.201 + 1710 * 0.011)
  // - 5120 chars = 50.11 cents  (-6.201 + 5120 * 0.011) ≈ FILE_APPEND_PER_5_KB
  // final equation: cost_in_cents = base_cost + (chars × rate_per_byte); intercept is negative because
  // the measured fees are linear over the chunk-size range with a sub-zero extrapolated intercept.
  NETWORK_FEES_IN_CENTS: {
    TRANSACTION_GET_RECORD: 0.01,
    FILE_CREATE_PER_5_KB: 50.184,
    FILE_APPEND_PER_5_KB: 50.141,
    FILE_APPEND_BASE_FEE: -6.201,
    FILE_APPEND_RATE_PER_BYTE: 0.011,
  },

  EXECUTION_MODE: {
    QUERY: `QUERY`,
    RECORD: `RECORD`,
    TRANSACTION: `TRANSACTION`,
  },

  SEND_RAW_TRANSACTION_SIZE_LIMIT: ConfigService.get('SEND_RAW_TRANSACTION_SIZE_LIMIT'),
  CALL_DATA_SIZE_LIMIT: ConfigService.get('CALL_DATA_SIZE_LIMIT'),

  INVALID_EVM_INSTRUCTION: '0xfe',
  EMPTY_BLOOM: '0x' + '0'.repeat(512),
  ZERO_HEX: '0x0',
  ZERO_ADDRESS_HEX: '0x' + '0'.repeat(40),
  EMPTY_ARRAY_HEX: '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347',
  ZERO_HEX_8_BYTE: '0x0000000000000000',
  ZERO_HEX_32_BYTE: '0x0000000000000000000000000000000000000000000000000000000000000000',
  EMPTY_HEX: '0x',
  ONE_HEX: '0x1',
  TWO_HEX: '0x2',
  HTS_ADDRESS: '0x0000000000000000000000000000000000000167',
  HSS_ADDRESS: '0x000000000000000000000000000000000000016b',
  DEFAULT_GAS_USED_RATIO: 0.5,

  BLOCK_LATEST: 'latest',
  BLOCK_EARLIEST: 'earliest',
  BLOCK_PENDING: 'pending',
  BLOCK_SAFE: 'safe',
  BLOCK_FINALIZED: 'finalized',
  BLOCK_HASH_LENGTH: 66,

  // Maximum number of blocks a requested block can lag behind the latest block while still being
  // treated as the chain tip ("latest") for balance resolution. A tolerance of 1 absorbs the small
  // race between a client reading the latest block number and passing it back here as an explicit
  // number (e.g. Metamask), so a request for the second-to-latest block still resolves the live
  // balance instead of triggering a needless historical lookup.
  LATEST_BLOCK_TOLERANCE: 1,

  /** EIP-7702 / HIP-1340: prefix returned by eth_getCode for code-delegated addresses (EOAs, HTS tokens, HSS schedules). */
  EOA_DELEGATION_DESIGNATOR_PREFIX: '0xef0100',

  ETH_FEE_HISTORY: 'eth_feeHistory',
  ETH_GET_BLOCK_RECEIPTS: 'eth_getBlockReceipts',
  ETH_GET_TRANSACTION_COUNT_BY_HASH: 'eth_getTransactionCountByHash',
  ETH_GET_TRANSACTION_COUNT_BY_NUMBER: 'eth_getTransactionCountByNumber',
  ETH_GAS_PRICE: 'eth_gasPrice',
  ETH_ESTIMATE_GAS: 'eth_estimateGas',
  ETH_CALL: 'eth_call',
  ETH_GET_BALANCE: 'eth_getBalance',
  ETH_GET_CODE: 'eth_getCode',
  ETH_GET_TRANSACTION_COUNT: 'eth_getTransactionCount',
  ETH_GET_TRANSACTION_RECEIPT: 'eth_GetTransactionReceipt',
  ETH_SEND_RAW_TRANSACTION: 'eth_sendRawTransaction',
  NON_CACHABLE_BLOCK_PARAMS: 'latest|pending|finalized|safe',
};
