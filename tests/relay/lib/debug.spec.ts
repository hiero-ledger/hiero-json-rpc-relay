// SPDX-License-Identifier: Apache-2.0

import MockAdapter from 'axios-mock-adapter';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { ethers } from 'ethers';
import pino from 'pino';
import { register, Registry } from 'prom-client';
import sinon from 'sinon';

import { ConfigService } from '../../../src/config-service/services';
import { type JsonRpcError, predefined } from '../../../src/relay';
import { numberTo0x, strip0x } from '../../../src/relay/formatters';
import { MirrorNodeClient } from '../../../src/relay/lib/clients';
import { type IOpcodesResponse } from '../../../src/relay/lib/clients/models/IOpcodesResponse';
import constants, { CallType, TracerType } from '../../../src/relay/lib/constants';
import { EvmAddressHbarSpendingPlanRepository } from '../../../src/relay/lib/db/repositories/hbarLimiter/evmAddressHbarSpendingPlanRepository';
import { HbarSpendingPlanRepository } from '../../../src/relay/lib/db/repositories/hbarLimiter/hbarSpendingPlanRepository';
import { IPAddressHbarSpendingPlanRepository } from '../../../src/relay/lib/db/repositories/hbarLimiter/ipAddressHbarSpendingPlanRepository';
import { DebugImpl } from '../../../src/relay/lib/debug';
import { type Block } from '../../../src/relay/lib/model';
import { CommonService } from '../../../src/relay/lib/services';
import HAPIService from '../../../src/relay/lib/services/hapiService/hapiService';
import { HbarLimitService } from '../../../src/relay/lib/services/hbarLimitService';
import {
  type BlockTracerConfig,
  type CallTracerResult,
  type ContractAction,
  type EntityTraceStateMap,
  type IAccountBalancesPage,
  type IAccountInfo,
  type IMirrorNodeContract,
  type IMirrorNodeEntity,
  type MirrorNodeContractResult,
  type MirrorNodeContractResultDetails,
  type MirrorNodeContractResultStateChange,
  RequestDetails,
} from '../../../src/relay/lib/types';
import { assertExists } from '../../helpers/typeAssertions';
import RelayAssertions from '../assertions';
import { getQueryParams, withOverriddenEnvsInMochaTest } from '../helpers';
import { generateEthTestEnv } from './eth/eth-helpers';

type SyntheticContractResult = Omit<MirrorNodeContractResult, 'gas_consumed' | 'nonce'> & {
  gas_consumed: null;
  nonce: null;
};

chai.use(chaiAsPromised);

const logger = pino({ level: 'silent' });
const registry = new Registry();

let restMock: MockAdapter;
let web3Mock: MockAdapter;
let mirrorNodeInstance: MirrorNodeClient;
let debugService: DebugImpl;

describe('Debug API Test Suite', async function () {
  this.timeout(10000);
  const { cacheService, hapiServiceInstance, transactionPoolService, transactionTracingService, lockService } =
    generateEthTestEnv(true);
  const requestDetails = new RequestDetails({ requestId: 'debugTest', ipAddress: '0.0.0.0' });
  const transactionHash = '0xb7a433b014684558d4154c73de3ed360bd5867725239938c2143acb7a76bca82';
  const nonExistentTransactionHash = '0xb8a433b014684558d4154c73de3ed360bd5867725239938c2143acb7a76bca82';
  const contractAddress = '0x0000000000000000000000000000000000000409';
  const senderAddress = '0x00000000000000000000000000000000000003f8';
  const accountAddress = '0x00000000000000000000000000000000000003f7';
  const contractAddress2 = '0x000000000000000000000000000000000000040a';
  const tracerConfigTrue = { onlyTopCall: true };
  const tracerConfigFalse = { onlyTopCall: false };
  const callTracer: TracerType = TracerType.CallTracer;
  const opcodeLogger: TracerType = TracerType.OpcodeLogger;
  const tracerObjectCallTracerFalse = { tracer: callTracer, tracerConfig: tracerConfigFalse };
  const tracerObjectCallTracerTrue = { tracer: callTracer, tracerConfig: tracerConfigTrue };
  const CONTRACTS_RESULTS_OPCODES = `contracts/results/${transactionHash}/opcodes`;
  const CONTARCTS_RESULTS_ACTIONS = `contracts/results/${transactionHash}/actions`;
  const CONTRACTS_RESULTS_BY_HASH = `contracts/results/${transactionHash}?hbar=false`;
  const CONTRACT_BY_ADDRESS = `contracts/${contractAddress}`;
  const SENDER_BY_ADDRESS = `accounts/${senderAddress}?transactions=false`;
  const ACCOUNT_BY_ADDRESS = `accounts/${accountAddress}?transactions=false`;
  const CONTRACT_BY_ADDRESS2 = `contracts/${contractAddress2}`;
  const CONTRACTS_RESULTS_BY_NON_EXISTENT_HASH = `contracts/results/${nonExistentTransactionHash}?hbar=false`;
  const CONTRACT_RESULTS_BY_ACTIONS_NON_EXISTENT_HASH = `contracts/results/${nonExistentTransactionHash}/actions`;

  // Synthetic transaction test data
  const syntheticTxHash = '0xb9a433b014684558d4154c73de3ed360bd5867725239938c2143acb7a76bca82';
  const syntheticTxHash2 = '0xb9a433b014684558d4154c73de3ed360bd5867725239938c2143acb7a76bca83';
  const CONTRACT_RESULTS_LOGS_SYNTHETIC = `contracts/results/logs?transaction.hash=${syntheticTxHash}&limit=100&order=asc`;
  const CONTRACTS_RESULTS_ACTIONS_SYNTHETIC = `contracts/results/${syntheticTxHash}/actions`;
  const CONTRACTS_RESULTS_SYNTHETIC = `contracts/results/${syntheticTxHash}?hbar=false`;
  const CONTRACTS_RESULTS_OPCODES_SYNTHETIC = `contracts/results/${syntheticTxHash}/opcodes`;

  // Standard ERC-20/HTS Transfer event signature: keccak256("Transfer(address,address,uint256)")
  const TRANSFER_EVENT_SIGNATURE = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

  const syntheticLog = {
    address: contractAddress,
    bloom: '0x1111',
    contract_id: '0.0.1033',
    block_hash: '0xa4c97b684587a2f1fc42e14ae743c336b97c58f752790482d12e44919f2ccb062807df5c9c0fa9a373b4d9726707f8b5',
    block_number: 668,
    data: '0x0000000000000000000000000000000000000000000000000000000000000064',
    index: 0,
    timestamp: '1696438011.462526383',
    topics: [
      TRANSFER_EVENT_SIGNATURE,
      `0x000000000000000000000000${senderAddress.slice(2)}`,
      `0x000000000000000000000000${accountAddress.slice(2)}`,
    ],
    transaction_hash: syntheticTxHash,
    transaction_index: 1,
  };

  const syntheticLog2 = {
    address: contractAddress2,
    bloom: '0x2222',
    contract_id: '0.0.1034',
    block_hash: '0xa4c97b684587a2f1fc42e14ae743c336b97c58f752790482d12e44919f2ccb062807df5c9c0fa9a373b4d9726707f8b5',
    block_number: 668,
    data: '0x00000000000000000000000000000000000000000000000000000000000000c8',
    index: 1,
    timestamp: '1696438012.462526383',
    topics: [
      TRANSFER_EVENT_SIGNATURE,
      `0x000000000000000000000000${accountAddress.slice(2)}`,
      `0x000000000000000000000000${senderAddress.slice(2)}`,
    ],
    transaction_hash: syntheticTxHash2,
    transaction_index: 2,
  };

  // Contract result of a synthetic transaction, as returned by /contracts/results since mirror node
  // v0.157.0: built from the synthetic contract logs, so it holds no EVM execution data
  const toSyntheticContractResult = (log: typeof syntheticLog): SyntheticContractResult => ({
    address: log.address,
    amount: null,
    bloom: '0x',
    call_result: '0x',
    contract_id: log.contract_id,
    created_contract_ids: [],
    error_message: null,
    from: senderAddress,
    function_parameters: '0x',
    gas_consumed: null,
    gas_limit: 0,
    gas_used: null,
    timestamp: log.timestamp,
    to: log.address,
    hash: log.transaction_hash,
    block_hash: log.block_hash,
    block_number: log.block_number,
    result: 'SUCCESS',
    transaction_index: log.transaction_index,
    status: '0x1',
    failed_initcode: null,
    access_list: null,
    block_gas_used: 0,
    chain_id: '0x12a',
    gas_price: '0x56',
    max_fee_per_gas: null,
    max_priority_fee_per_gas: null,
    r: null,
    s: null,
    type: 0,
    v: null,
    nonce: null,
  });

  const syntheticContractResult = toSyntheticContractResult(syntheticLog);
  const syntheticContractResult2 = toSyntheticContractResult(syntheticLog2);

  const syntheticCallTracerResult1 = {
    type: 'CALL',
    from: senderAddress,
    to: accountAddress,
    value: '0x64',
    gas: '0x0',
    gasUsed: '0x0',
    input: '0x',
    output: '0x',
  };

  const syntheticCallTracerResult2 = {
    type: 'CALL',
    from: accountAddress,
    to: senderAddress,
    value: '0xc8',
    gas: '0x0',
    gasUsed: '0x0',
    input: '0x',
    output: '0x',
  };

  // Helper to reduce repetition when creating CREATE actions for tests
  const makeCreateAction = (overrides: Record<string, unknown> = {}): ContractAction =>
    ({
      call_depth: 0,
      call_operation_type: 'CREATE',
      call_type: 'CREATE',
      caller: '0.0.1016',
      caller_type: 'ACCOUNT',
      from: senderAddress,
      gas: 247000,
      gas_used: 77324,
      index: 0,
      input: '0x',
      recipient: '0.0.1033',
      recipient_type: 'CONTRACT',
      result_data: '0x',
      result_data_type: 'OUTPUT',
      timestamp: '1696438011.462526383',
      to: contractAddress,
      value: 0,
      ...overrides,
    }) as ContractAction;

  const opcodeLoggerConfigs = [
    {
      disableStack: true,
    },
    {
      enableMemory: true,
    },
    {
      disableStorage: true,
    },
    {
      enableMemory: true,
      disableStack: true,
      disableStorage: true,
    },
    {
      enableMemory: false,
      disableStack: false,
      disableStorage: false,
    },
  ];

  const opcodesResponse: IOpcodesResponse = {
    gas: 52139,
    failed: false,
    return_value: '0x0000000000000000000000000000000000000000000000000000000000000001',
    opcodes: [
      {
        pc: 1273,
        op: 'PUSH1',
        gas: 2731,
        gas_cost: 3,
        depth: 2,
        stack: [
          '000000000000000000000000000000000000000000000000000000004700d305',
          '00000000000000000000000000000000000000000000000000000000000000a7',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '000000000000000000000000000000000000000000000000000000000000016c',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000004',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000521',
          '0000000000000000000000000000000000000000000000000000000000000024',
        ],
        memory: [
          '4e487b7100000000000000000000000000000000000000000000000000000000',
          '0000001200000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000080',
        ],
        storage: {},
        reason: null,
      },
      {
        pc: 1275,
        op: 'REVERT',
        gas: 2728,
        gas_cost: 0,
        depth: 2,
        stack: [
          '000000000000000000000000000000000000000000000000000000004700d305',
          '00000000000000000000000000000000000000000000000000000000000000a7',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '000000000000000000000000000000000000000000000000000000000000016c',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000004',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000521',
          '0000000000000000000000000000000000000000000000000000000000000024',
          '0000000000000000000000000000000000000000000000000000000000000000',
        ],
        memory: [
          '4e487b7100000000000000000000000000000000000000000000000000000000',
          '0000001200000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000080',
        ],
        storage: {},
        reason: '0x4e487b710000000000000000000000000000000000000000000000000000000000000012',
      },
      {
        pc: 682,
        op: 'SWAP3',
        gas: 2776,
        gas_cost: 3,
        depth: 1,
        stack: [
          '000000000000000000000000000000000000000000000000000000000135b7d0',
          '00000000000000000000000000000000000000000000000000000000000000a0',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '00000000000000000000000096769c2405eab9fdc59b25b178041e517ddc0f32',
          '000000000000000000000000000000000000000000000000000000004700d305',
          '0000000000000000000000000000000000000000000000000000000000000084',
          '0000000000000000000000000000000000000000000000000000000000000000',
        ],
        memory: [
          '0000000000000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '0000000000000000000000000000000000000000000000000000000000000080',
          '0000000000000000000000000000000000000000000000000000000000000000',
          '4e487b7100000000000000000000000000000000000000000000000000000000',
        ],
        storage: {},
        reason: null,
      },
    ],
  };

  const contractsResultsByHashResult = {
    address: '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b',
    amount: 0,
    call_result: '0x2',
    error_message: null,
    from: '0x00000000000000000000000000000000000003f8',
    function_parameters: '0x1',
    gas_limit: 300000,
    gas_used: 240000,
    timestamp: '1696438011.462526383',
    to: '0x0000000000000000000000000000000000000409',
    hash: '0xe815a3403c81f277902000d7916606e9571c3a8c0854ef6871595466a43b5b1f',
    block_hash: '0xa4c97b684587a2f1fc42e14ae743c336b97c58f752790482d12e44919f2ccb062807df5c9c0fa9a373b4d9726707f8b5',
    block_number: 668,
    logs: [],
    result: 'SUCCESS',
    transaction_index: 5,
    status: '0x1',
    failed_initcode: null,
    access_list: [],
    block_gas_used: 240000,
    chain_id: '0x12a',
    gas_price: '0x',
    max_fee_per_gas: '0x47',
    max_priority_fee_per_gas: '0x47',
    type: 2,
    nonce: 0,
  };

  const contractsResultsActionsResult = {
    actions: [
      makeCreateAction({ index: 0 }),
      makeCreateAction({
        call_depth: 1,
        caller: '0.0.1033',
        caller_type: 'CONTRACT',
        from: contractAddress,
        gas: 189733,
        gas_used: 75,
        index: 1,
        recipient: '0.0.1034',
        recipient_type: 'CONTRACT',
        to: contractAddress2,
      }),
    ],
  };

  const accountsResult = {
    evm_address: '0xc37f417fa09933335240fca72dd257bfbde9c275',
  };

  const contractResult = {
    evm_address: '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b',
  };

  const contractResultSecond = {
    evm_address: '0x91b1c451777122afc9b83f9b96160d7e59847ad7',
  };

  const blockInfo = {
    timestamp: '0x698afa66',
    difficulty: '0x0',
    extraData: '0x',
    gasLimit: '0x8f0d180',
    baseFeePerGas: '0xd63445f000',
    gasUsed: '0xa32c1',
    logsBloom:
      '0x0000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000800000000000000',
    miner: '0x0000000000000000000000000000000000000000',
    mixHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    nonce: '0x0000000000000000',
    receiptsRoot: '0x26c9ecffe4aa9e2e19f814a570bd1e9093ff55e9e6c18f39f4192de6e36153db',
    sha3Uncles: '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347',
    size: '0x1b81',
    stateRoot: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
    totalDifficulty: '0x0',
    transactions: [
      {
        blockHash: '0xcf55eb0655b5d21c38413afe1919099a83140514cb6c531aebd77e3d2c5506ce',
        blockNumber: '0x1de1f54',
        chainId: '0x128',
        from: '0xbe04a4900b02fe715c75ff307f0b531894184c91',
        gas: '0xc2860',
        gasPrice: '0x0',
        hash: '0x4454bdc6328e6cafb477c76af5e6a72dcb9f97e5aa79d76900f8ca65712a8151',
        input:
          '0xef7615ce00000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000012000000000000000000000000085614ea608c5dd326ba83aeaaacc7eb9d090e0d40000000000000000000000000000000000000000000000000000000000000160000000000000000000000000000000000000000000000000000000000000019800000000000000000000000000000000000000000000000000000000000002e0000000000000000000000000000000000000000000000000000000000000002436623739366561382d303635622d343133322d383266642d38653766613334626338623900000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000672616e616a69000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001586b615258536e5a6f62384c6c5a6c3270327351367134426337385977553175564473746b42756b66724652306556304f6e3750504c4a324a7262655157717443474c5170797579367559686a725138685a6c4f646242485831484741616277544147397a61483068504d4765336c7136682f665a5a5266316b6161626b356c34476d352f4b6a516e4746654a52776a55753565546775305242507338314b416238444735304e6c77524544616f5547635762376c514c504b656e6b354d4f5064662f31504c58546f383461793333307a77446e61786a46584f30783239373761786e4548365879696c5941784b636c7954397963793766477a6b4d724a6a757a376850486767436d4652315a68664a5252334778684c647a366f4336424b497554506154524b52566e63345742585432454577494c2f514d4542422f764d4a695a326733665a576e563572595962446c6e42326338773d3d000000000000000000000000000000000000000000000000000000000000000000000000000000415f0770f2c509e8cb0c3dacceca295e43657f1232c62c9f2d542d8754a6a94720500abc4b95446945a686675fc1e1768506390f5aa2be98ef2e58727d8893b99f1c00000000000000000000000000000000000000000000000000000000000000',
        nonce: '0x168a',
        r: '0xabbfb012c0b774997edcf782a256e55590325962f7a96ffb64467a323c84733f',
        s: '0x60627cc8fc5be8d28dbec3de0835769f1140604eae6bb732dbc60b7aba4274aa',
        to: '0xdd902a9d02d570d92e5d94b095bf6b7a4106773a',
        transactionIndex: '0xf',
        type: '0x2',
        v: '0x0',
        value: '0x0',
        yParity: '0x0',
        accessList: [],
        maxPriorityFeePerGas: '0x62',
        maxFeePerGas: '0x62',
      },
    ],
    transactionsRoot: '0xcf55eb0655b5d21c38413afe1919099a83140514cb6c531aebd77e3d2c5506ce',
    uncles: [],
    withdrawals: [],
    withdrawalsRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
    number: '0x1de1f54',
    hash: '0xcf55eb0655b5d21c38413afe1919099a83140514cb6c531aebd77e3d2c5506ce',
    parentHash: '0xd7dbe6b1379e3e1d71729a92e167af28d6b79aa9e40b0f6d845fe7b85c500bfa',
  };

  const blockNumber = '0x160c';

  const blockHash = '0xcf55eb0655b5d21c38413afe1919099a83140514cb6c531aebd77e3d2c5506ce';

  this.beforeAll(() => {
    mirrorNodeInstance = new MirrorNodeClient(
      ConfigService.get('MIRROR_NODE_URL')!,
      logger.child({ module: `mirror-node` }),
      registry,
      cacheService,
    );
    const duration = constants.HBAR_RATE_LIMIT_DURATION;

    const hbarSpendingPlanRepository = new HbarSpendingPlanRepository(cacheService, logger);
    const evmAddressHbarSpendingPlanRepository = new EvmAddressHbarSpendingPlanRepository(cacheService, logger);
    const ipAddressHbarSpendingPlanRepository = new IPAddressHbarSpendingPlanRepository(cacheService, logger);
    const hbarLimitService = new HbarLimitService(
      hbarSpendingPlanRepository,
      evmAddressHbarSpendingPlanRepository,
      ipAddressHbarSpendingPlanRepository,
      logger,
      register,
      duration,
    );
    new HAPIService(logger, registry, hbarLimitService);

    restMock = new MockAdapter(mirrorNodeInstance.getMirrorNodeRestInstance(), { onNoMatch: 'throwException' });

    web3Mock = new MockAdapter(mirrorNodeInstance.getMirrorNodeWeb3Instance(), { onNoMatch: 'throwException' });

    // Create the debug service
    debugService = new DebugImpl(
      mirrorNodeInstance,
      logger,
      cacheService,
      ConfigService.get('CHAIN_ID'),
      hapiServiceInstance,
      transactionPoolService,
      lockService,
      registry,
      transactionTracingService,
    );
  });

  this.beforeEach(() => {
    cacheService.clear();
  });

  describe('debug_getRawHeader', async function () {
    beforeEach(() => {
      sinon.restore();
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should return "0x" when block is not found using block number', async function () {
        sinon.stub(debugService['blockService'], 'getBlockByNumber').resolves(null);
        const result = await debugService.getRawHeader(blockNumber, requestDetails);
        expect(result).to.equal('0x');
      });

      it('should return "0x" when block is not found using block hash', async function () {
        sinon.stub(debugService['blockService'], 'getBlockByHash').resolves(null);
        const result = await debugService.getRawHeader(blockHash, requestDetails);
        expect(result).to.equal('0x');
      });

      it('should return a RLP block for existing block', async () => {
        const expectedRlpHex =
          '0xf90223' +
          'a0' +
          'd7dbe6b1379e3e1d71729a92e167af28d6b79aa9e40b0f6d845fe7b85c500bfa' + // parent hash
          'a0' +
          '1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347' + // ommersHash
          '94' +
          '0000000000000000000000000000000000000321' + // beneficiary
          'a0' +
          '56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421' + // stateRoot
          'a0' +
          'cf55eb0655b5d21c38413afe1919099a83140514cb6c531aebd77e3d2c5506ce' + // transactionsRoot
          'a0' +
          '26c9ecffe4aa9e2e19f814a570bd1e9093ff55e9e6c18f39f4192de6e36153db' + // receiptsRoot
          'b9' +
          '01000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000800000000000000' + // logsBloom
          '00' + // difficulty
          '84' +
          '01de1f54' + // number
          '84' +
          '08f0d180' + // gasLimit
          '83' +
          '0a32c1' + // gasUsed
          '84' +
          '698afa66' + // timestamp
          '80' + // extraData
          'a0' +
          '0000000000000000000000000000000000000000000000000000000000000000' + // prevrandao
          '88' +
          '0000000000000000' + // nonce
          '85' +
          'd63445f000' + // baseFeePerGas
          'a0' +
          '0000000000000000000000000000000000000000000000000000000000000000'; // withdrawalsRoot

        sinon.stub(debugService['blockService'], 'getBlockByHash').resolves(blockInfo as unknown as Block);
        const result = await debugService.getRawHeader(blockHash, requestDetails);
        expect(result).to.equal(expectedRlpHex);
      });
    });
  });

  describe('debug_getRawBlock', async function () {
    beforeEach(() => {
      sinon.restore();
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should return "0x" when block is not found using block number', async function () {
        sinon.stub(debugService['blockService'], 'getBlockByNumber').resolves(null);
        const result = await debugService.getRawBlock(blockNumber, requestDetails);
        expect(result).to.equal('0x');
      });

      it('should return "0x" when block is not found using block hash', async function () {
        sinon.stub(debugService['blockService'], 'getBlockByHash').resolves(null);
        const result = await debugService.getRawBlock(blockHash, requestDetails);
        expect(result).to.equal('0x');
      });

      it('should return a RLP block for existing block', async () => {
        const expectedRlpHex =
          '0xf905fc' +
          'a0' +
          'd7dbe6b1379e3e1d71729a92e167af28d6b79aa9e40b0f6d845fe7b85c500bfa' + // parent hash
          'a0' +
          '1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347' + // ommersHash
          '94' +
          '0000000000000000000000000000000000000321' + // beneficiary
          'a0' +
          '56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421' + // stateRoot
          'a0' +
          'cf55eb0655b5d21c38413afe1919099a83140514cb6c531aebd77e3d2c5506ce' + // transactionsRoot
          'a0' +
          '26c9ecffe4aa9e2e19f814a570bd1e9093ff55e9e6c18f39f4192de6e36153db' + // receiptsRoot
          'b9' +
          '01000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000800000000000000' + // logsBloom
          '00' + // difficulty
          '84' +
          '01de1f54' + // number
          '84' +
          '08f0d180' + // gasLimit
          '83' +
          '0a32c1' + // gasUsed
          '84' +
          '698afa66' + // timestamp
          '80' + // extraData
          'a0' +
          '0000000000000000000000000000000000000000000000000000000000000000' + // prevrandao
          '88' +
          '0000000000000000' + // nonce
          '85' +
          'd63445f000' + // baseFeePerGas
          'a0' +
          '0000000000000000000000000000000000000000000000000000000000000000' + // withdrawalsRoot
          'f903d4b903d1' + // transactions array
          '02' + // type
          'f903cd' + // length
          '82' +
          '0128' + // chain id
          '82' +
          '168a' + // nonce
          '62' + // max priority fee per gas
          '62' + // max fee per gas
          '83' +
          '0c2860' + // gas limit
          '94' +
          'dd902a9d02d570d92e5d94b095bf6b7a4106773a' + // to
          '80' + // value
          'b90364' +
          'ef7615ce00000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000012000000000000000000000000085614ea608c5dd326ba83aeaaacc7eb9d090e0d40000000000000000000000000000000000000000000000000000000000000160000000000000000000000000000000000000000000000000000000000000019800000000000000000000000000000000000000000000000000000000000002e0000000000000000000000000000000000000000000000000000000000000002436623739366561382d303635622d343133322d383266642d38653766613334626338623900000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000672616e616a69000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001586b615258536e5a6f62384c6c5a6c3270327351367134426337385977553175564473746b42756b66724652306556304f6e3750504c4a324a7262655157717443474c5170797579367559686a725138685a6c4f646242485831484741616277544147397a61483068504d4765336c7136682f665a5a5266316b6161626b356c34476d352f4b6a516e4746654a52776a55753565546775305242507338314b416238444735304e6c77524544616f5547635762376c514c504b656e6b354d4f5064662f31504c58546f383461793333307a77446e61786a46584f30783239373761786e4548365879696c5941784b636c7954397963793766477a6b4d724a6a757a376850486767436d4652315a68664a5252334778684c647a366f4336424b497554506154524b52566e63345742585432454577494c2f514d4542422f764d4a695a326733665a576e563572595962446c6e42326338773d3d000000000000000000000000000000000000000000000000000000000000000000000000000000415f0770f2c509e8cb0c3dacceca295e43657f1232c62c9f2d542d8754a6a94720500abc4b95446945a686675fc1e1768506390f5aa2be98ef2e58727d8893b99f1c00000000000000000000000000000000000000000000000000000000000000' + // input
          'c0' + // access list
          '80' + // v
          'a0' +
          'abbfb012c0b774997edcf782a256e55590325962f7a96ffb64467a323c84733f' + // r
          'a0' +
          '60627cc8fc5be8d28dbec3de0835769f1140604eae6bb732dbc60b7aba4274aa' + // s
          'c0' + // ommers
          'c0'; // withdrawals

        sinon.stub(debugService['blockService'], 'getBlockByHash').resolves(blockInfo as unknown as Block);
        const result = await debugService.getRawBlock(blockHash, requestDetails);
        expect(result).to.equal(expectedRlpHex);
      });
    });
  });

  describe('debug_traceTransaction', async function () {
    beforeEach(() => {
      restMock.onGet(CONTARCTS_RESULTS_ACTIONS).reply(200, JSON.stringify(contractsResultsActionsResult));
      restMock.onGet(CONTRACTS_RESULTS_BY_HASH).reply(200, JSON.stringify(contractsResultsByHashResult));
      restMock.onGet(CONTRACT_BY_ADDRESS).reply(200, JSON.stringify(contractResult));
      restMock.onGet(SENDER_BY_ADDRESS).reply(200, JSON.stringify(accountsResult));
      restMock.onGet(CONTRACT_BY_ADDRESS2).reply(200, JSON.stringify(contractResultSecond));
      restMock.onGet(`contracts/${senderAddress}`).reply(
        404,
        JSON.stringify({
          _status: {
            messages: [
              {
                message: 'Not found',
              },
            ],
          },
        }),
      );
      for (const config of opcodeLoggerConfigs) {
        const opcodeLoggerParams = getQueryParams({
          memory: !!config.enableMemory,
          stack: !config.disableStack,
          storage: !config.disableStorage,
        });

        web3Mock.onGet(`${CONTRACTS_RESULTS_OPCODES}${opcodeLoggerParams}`).reply(
          200,
          JSON.stringify({
            ...opcodesResponse,
            opcodes: opcodesResponse.opcodes?.map((opcode) => ({
              ...opcode,
              stack: config.disableStack ? [] : opcode.stack,
              memory: config.enableMemory ? opcode.memory : [],
              storage: config.disableStorage ? {} : opcode.storage,
            })),
          }),
        );
      }
    });

    afterEach(() => {
      restMock.reset();
      web3Mock.reset();
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: undefined }, () => {
      it('should throw UNSUPPORTED_METHOD', async function () {
        await RelayAssertions.assertRejection(
          predefined.UNSUPPORTED_METHOD,
          debugService.traceTransaction,
          true,
          debugService,
          [transactionHash, callTracer, tracerConfigFalse, requestDetails],
        );
      });
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: false }, () => {
      it('should throw UNSUPPORTED_METHOD', async function () {
        await RelayAssertions.assertRejection(
          predefined.UNSUPPORTED_METHOD,
          debugService.traceTransaction,
          true,
          debugService,
          [transactionHash, callTracer, tracerConfigFalse, requestDetails],
        );
      });
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should successfully debug a transaction', async function () {
        const traceTransaction = await debugService.traceTransaction(
          transactionHash,
          tracerObjectCallTracerFalse,
          requestDetails,
        );
        expect(traceTransaction).to.exist;
      });

      it('should return empty opcode trace when contract result exists but opcodes are missing', async function () {
        const defaultOpcodeParams = getQueryParams({ memory: false, stack: true, storage: true });

        web3Mock.onGet(`${CONTRACTS_RESULTS_OPCODES}${defaultOpcodeParams}`).reply(404);

        // Non-synthetic contract result (status not in HEDERA_SPECIFIC_REVERT_STATUSES)
        const rejectedContractResult = {
          ...contractsResultsByHashResult,
          result: 'SOME_NON_EXECUTED_STATUS',
          error_message: null,
        };
        restMock.onGet(CONTRACTS_RESULTS_BY_HASH).reply(200, JSON.stringify(rejectedContractResult));

        const tracerObject = { tracer: opcodeLogger, tracerConfig: {} };
        const result = await debugService.traceTransaction(transactionHash, tracerObject, requestDetails);

        expect(result).to.deep.equal({
          gas: 0,
          failed: false,
          returnValue: '',
          structLogs: [],
        });
      });

      describe('callTracer', async function () {
        it('Test call tracer with onlyTopCall false', async function () {
          const expectedResult = {
            type: 'CREATE',
            from: '0xc37f417fa09933335240fca72dd257bfbde9c275',
            to: '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b',
            value: '0x0',
            gas: '0x493e0',
            gasUsed: '0x3a980',
            input: '0x1',
            output: '0x2',
            calls: [
              {
                type: 'CREATE',
                from: '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b',
                to: '0x91b1c451777122afc9b83f9b96160d7e59847ad7',
                gas: '0x2e525',
                gasUsed: '0x4b',
                input: '0x',
                output: '0x',
                value: '0x0',
              },
            ],
          };

          const result = await debugService.traceTransaction(
            transactionHash,
            tracerObjectCallTracerFalse,
            requestDetails,
          );

          expect(result).to.deep.equal(expectedResult);
        });

        it('Test call tracer with onlyTopCall true', async function () {
          const expectedResult = {
            type: 'CREATE',
            from: '0xc37f417fa09933335240fca72dd257bfbde9c275',
            to: '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b',
            value: '0x0',
            gas: '0x493e0',
            gasUsed: '0x3a980',
            input: '0x1',
            output: '0x2',
            calls: [],
          };
          const result = await debugService.traceTransaction(
            transactionHash,
            tracerObjectCallTracerTrue,
            requestDetails,
          );

          expect(result).to.deep.equal(expectedResult);
        });
        it('should return empty calls array when using callTracer with single action (no internal calls)', async function () {
          const singleActionResponse = {
            actions: [contractsResultsActionsResult.actions[0]], // Only the root action
          };
          restMock.onGet(CONTARCTS_RESULTS_ACTIONS).reply(200, JSON.stringify(singleActionResponse));

          const result = await debugService.traceTransaction(
            transactionHash,
            tracerObjectCallTracerFalse,
            requestDetails,
          );

          const expectedResult = {
            type: 'CREATE',
            from: accountsResult.evm_address,
            to: contractResult.evm_address,
            value: '0x0',
            gas: '0x493e0',
            gasUsed: '0x3a980',
            input: '0x1',
            output: '0x2',
            calls: [],
          };

          expect(result).to.deep.equal(expectedResult);
        });

        it('should return empty call trace when contract result exists but actions are missing', async function () {
          restMock.onGet(CONTARCTS_RESULTS_ACTIONS).reply(200, JSON.stringify({ actions: [] }));

          // Non-synthetic contract result with a non-success status
          const rejectedContractResult = {
            ...contractsResultsByHashResult,
            result: 'INVALID_SOLIDITY_ADDRESS',
            error_message: '0x',
          };
          restMock.onGet(CONTRACTS_RESULTS_BY_HASH).reply(200, JSON.stringify(rejectedContractResult));

          const result = (await debugService.traceTransaction(
            transactionHash,
            tracerObjectCallTracerFalse,
            requestDetails,
          )) as CallTracerResult;

          // Should not go through synthetic/logs; should return an "empty" call trace
          expect(result.type).to.equal('CALL'); // to is non-null so type must be CALL
          expect(result.to).to.equal(contractResult.evm_address);
          expect(result.calls).to.deep.equal([]);
          expect(result.gasUsed).to.equal('0x0');
          expect(result.value).to.equal('0x0');
          expect(result.input).to.equal('0x');
          expect(result.output).to.equal('0x494e56414c49445f534f4c49444954595f41444452455353'); // INVALID_SOLIDITY_ADDRESS in hex
          expect(result).to.have.property('error', 'INVALID_SOLIDITY_ADDRESS');
          expect(result.revertReason).to.equal('INVALID_SOLIDITY_ADDRESS');
        });

        it('should report the result as revert reason when the failure carries no error message', async function () {
          restMock.onGet(CONTARCTS_RESULTS_ACTIONS).reply(200, JSON.stringify(contractsResultsActionsResult));
          restMock.onGet(CONTRACTS_RESULTS_BY_HASH).reply(
            200,
            JSON.stringify({
              ...contractsResultsByHashResult,
              result: 'WRONG_NONCE',
              error_message: null,
            }),
          );

          const result = (await debugService.traceTransaction(
            transactionHash,
            tracerObjectCallTracerTrue,
            requestDetails,
          )) as CallTracerResult;

          expect(result).to.have.property('error', 'WRONG_NONCE');
          expect(result.revertReason).to.equal('WRONG_NONCE');
        });

        it('should not report an error for a successful transaction without actions', async function () {
          restMock.onGet(CONTARCTS_RESULTS_ACTIONS).reply(200, JSON.stringify({ actions: [] }));
          restMock.onGet(CONTRACTS_RESULTS_BY_HASH).reply(200, JSON.stringify(contractsResultsByHashResult));

          const result = (await debugService.traceTransaction(
            transactionHash,
            tracerObjectCallTracerFalse,
            requestDetails,
          )) as CallTracerResult;

          expect(result.type).to.equal('CALL');
          expect(result.calls).to.deep.equal([]);
          expect(result).to.not.have.property('error');
          expect(result).to.not.have.property('revertReason');
        });

        it('should return type=CREATE and to=null when contract result has to=null and actions are missing', async function () {
          // Regression: pre-execution failure on a contract deploy — contract result exists, to is null (no deployed address), actions array is empty.
          // Before the fix: type was always CALL and to was forced to 0x0.
          // After the fix: type is CREATE when to is null, and to is propagated as null.
          restMock.onGet(CONTARCTS_RESULTS_ACTIONS).reply(200, JSON.stringify({ actions: [] }));

          const deployContractResult = {
            ...contractsResultsByHashResult,
            to: null,
            result: 'WRONG_NONCE',
            error_message: null,
          };
          restMock.onGet(CONTRACTS_RESULTS_BY_HASH).reply(200, JSON.stringify(deployContractResult));

          const result = (await debugService.traceTransaction(
            transactionHash,
            tracerObjectCallTracerFalse,
            requestDetails,
          )) as CallTracerResult;

          expect(result.type).to.equal('CREATE');
          expect(result.to).to.be.null;
          expect(result.from).to.equal(accountsResult.evm_address);
          expect(result.calls).to.deep.equal([]);
          expect(result.gasUsed).to.equal('0x0');
          expect(result.value).to.equal('0x0');
          expect(result.input).to.equal('0x');
          expect(result.output).to.equal('0x57524f4e475f4e4f4e4345'); // WRONG_NONCE as hex
          expect(result).to.have.property('error', 'WRONG_NONCE');
          expect(result.revertReason).to.equal('WRONG_NONCE');
        });

        it('should return type=CALL for direct precompile call', async () => {
          const directPrecompileCallActions = {
            actions: [
              makeCreateAction({
                call_type: 'SYSTEM',
                call_operation_type: 'CALL',
              }),
            ],
          };
          restMock.onGet(CONTARCTS_RESULTS_ACTIONS).reply(200, JSON.stringify(directPrecompileCallActions));

          const result = (await debugService.traceTransaction(
            transactionHash,
            tracerObjectCallTracerFalse,
            requestDetails,
          )) as CallTracerResult;

          expect(result.type).to.equal('CALL');
        });

        describe('synthetic transaction handling', async function () {
          it('should return minimal trace for synthetic transaction with Transfer event topics', async function () {
            restMock.onGet(CONTRACTS_RESULTS_ACTIONS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACTS_RESULTS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [syntheticLog] }));
            // Mock address resolution for synthetic transaction addresses
            restMock.onGet(SENDER_BY_ADDRESS).reply(200, JSON.stringify(accountsResult));
            restMock.onGet(ACCOUNT_BY_ADDRESS).reply(200, JSON.stringify({ evm_address: accountAddress }));

            const result = await debugService.traceTransaction(
              syntheticTxHash,
              tracerObjectCallTracerFalse,
              requestDetails,
            );

            const expectedResult = {
              type: 'CALL',
              from: accountsResult.evm_address,
              to: accountAddress,
              gas: '0x61a80',
              gasUsed: '0x0',
              value: '0x0',
              input: '0x',
              output: '0x',
              calls: [],
            };

            expect(result).to.deep.equal(expectedResult);
          });

          it('should use log address as from/to when topics are insufficient', async function () {
            const logWithoutTopics = {
              ...syntheticLog,
              topics: [TRANSFER_EVENT_SIGNATURE], // Only event signature
            };

            restMock.onGet(CONTRACTS_RESULTS_ACTIONS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACTS_RESULTS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [logWithoutTopics] }));
            // Mock address resolution for log.address
            restMock.onGet(CONTRACT_BY_ADDRESS).reply(200, JSON.stringify(contractResult));

            const result = (await debugService.traceTransaction(
              syntheticTxHash,
              tracerObjectCallTracerFalse,
              requestDetails,
            )) as CallTracerResult;

            expect(result.from).to.equal(contractResult.evm_address);
            expect(result.to).to.equal(contractResult.evm_address);
            expect(result.type).to.equal('CALL');
          });

          it('should throw RESOURCE_NOT_FOUND when no contract results and no logs exist', async function () {
            restMock.onGet(CONTRACTS_RESULTS_ACTIONS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACTS_RESULTS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [] }));

            await RelayAssertions.assertRejection(
              predefined.RESOURCE_NOT_FOUND(`Failed to retrieve transaction information for ${syntheticTxHash}`),
              debugService.traceTransaction,
              true,
              debugService,
              [syntheticTxHash, tracerObjectCallTracerFalse, requestDetails],
            );
          });

          [
            { label: 'empty', result: [] },
            { label: 'missing', result: undefined },
            { label: 'malformed', result: [{}] },
          ].forEach(({ label, result }) => {
            it(`should fallback to synthetic transaction handling for ${label} non-synthetic data`, async function () {
              restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [syntheticLog] }));
              restMock.onGet(CONTRACTS_RESULTS_ACTIONS_SYNTHETIC).reply(200, JSON.stringify({ actions: result }));
              restMock.onGet(CONTRACTS_RESULTS_SYNTHETIC).reply(200, JSON.stringify(contractsResultsByHashResult));
              restMock.onGet(SENDER_BY_ADDRESS).reply(200, JSON.stringify(accountsResult));
              restMock.onGet(ACCOUNT_BY_ADDRESS).reply(200, JSON.stringify({ evm_address: accountAddress }));
              const { type } = (await debugService.traceTransaction(
                syntheticTxHash,
                tracerObjectCallTracerFalse,
                requestDetails,
              )) as CallTracerResult;
              expect(type).to.equal('CALL');
            });
          });
        });

        describe('amount field as hex value', async function () {
          const conversionTestCases = [
            {
              name: 'should use amount directly as value',
              amount: 100,
              expectedValue: '0x64',
            },
            {
              name: 'should return 0x0 for zero amount',
              amount: 0,
              expectedValue: '0x0',
            },
            {
              name: 'should return 0x0 for null amount',
              amount: null,
              expectedValue: '0x0',
            },
            {
              name: 'should handle large amount correctly',
              amount: 100_000_000,
              expectedValue: '0x5f5e100',
            },
          ];

          conversionTestCases.forEach(({ name, amount, expectedValue }) => {
            it(`${name} in callTracer response`, async function () {
              const contractsResultsWithAmount = {
                ...contractsResultsByHashResult,
                amount,
              };

              restMock.onGet(CONTRACTS_RESULTS_BY_HASH).reply(200, JSON.stringify(contractsResultsWithAmount));

              const result = (await debugService.traceTransaction(
                transactionHash,
                tracerObjectCallTracerFalse,
                requestDetails,
              )) as CallTracerResult;

              expect(result.value).to.equal(expectedValue);
            });
          });
        });
      });

      describe('opcodeLogger', async function () {
        withOverriddenEnvsInMochaTest({ OPCODELOGGER_ENABLED: false }, () => {
          it('should throw UNSUPPORTED_METHOD', async function () {
            await RelayAssertions.assertRejection(
              predefined.UNSUPPORTED_METHOD,
              debugService.traceTransaction,
              true,
              debugService,
              [transactionHash, callTracer, tracerConfigFalse, requestDetails],
            );
          });
        });

        for (const config of opcodeLoggerConfigs) {
          const opcodeLoggerParams = Object.keys(config)
            .map((key) => `${key}=${config[key as keyof typeof config]}`)
            .join(', ');

          describe(`When opcode logger is called with ${opcodeLoggerParams}`, async function () {
            const emptyFields = Object.keys(config)
              .filter(
                (key) =>
                  (key.startsWith('disable') && config[key as keyof typeof config]) ||
                  (key.startsWith('enable') && !config[key as keyof typeof config]),
              )
              .map((key) =>
                config[key as keyof typeof config] ? key.replace('disable', '') : key.replace('enable', ''),
              )
              .map((key) => key.toLowerCase());

            it(`Then ${
              emptyFields.length ? `'${emptyFields}' should be empty` : 'all should be returned'
            }`, async function () {
              const expectedResult = {
                gas: opcodesResponse.gas,
                failed: opcodesResponse.failed,
                returnValue: strip0x(opcodesResponse.return_value!),
                structLogs: opcodesResponse.opcodes?.map((opcode) => ({
                  pc: opcode.pc,
                  op: opcode.op,
                  gas: opcode.gas,
                  gasCost: opcode.gas_cost,
                  depth: opcode.depth,
                  stack: config.disableStack ? null : opcode.stack,
                  memory: config.enableMemory ? opcode.memory : null,
                  storage: config.disableStorage ? null : opcode.storage,
                  reason: opcode.reason ? strip0x(opcode.reason) : null,
                })),
              };

              const tracerObject = { tracer: opcodeLogger, tracerConfig: config };
              const result = await debugService.traceTransaction(transactionHash, tracerObject, requestDetails);

              expect(result).to.deep.equal(expectedResult);
            });
          });
        }

        describe('synthetic transaction handling', async function () {
          it('should return minimal opcode result for synthetic transaction', async function () {
            const defaultOpcodeParams = getQueryParams({ memory: false, stack: true, storage: true });
            web3Mock.onGet(`${CONTRACTS_RESULTS_OPCODES_SYNTHETIC}${defaultOpcodeParams}`).reply(404);
            // Mock contract result (returns 404 for synthetic tx)
            restMock.onGet(CONTRACTS_RESULTS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [syntheticLog] }));

            const tracerObject = { tracer: opcodeLogger, tracerConfig: {} };
            const result = await debugService.traceTransaction(syntheticTxHash, tracerObject, requestDetails);

            const expectedResult = {
              gas: 0,
              failed: false,
              returnValue: '',
              structLogs: [],
            };

            expect(result).to.deep.equal(expectedResult);
          });

          it('should throw RESOURCE_NOT_FOUND when no opcodes and no logs exist', async function () {
            const defaultOpcodeParams = getQueryParams({ memory: false, stack: true, storage: true });
            web3Mock.onGet(`${CONTRACTS_RESULTS_OPCODES_SYNTHETIC}${defaultOpcodeParams}`).reply(404);
            // Mock contract result (returns 404)
            restMock.onGet(CONTRACTS_RESULTS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [] }));

            const tracerObject = { tracer: opcodeLogger, tracerConfig: {} };
            await RelayAssertions.assertRejection(
              predefined.RESOURCE_NOT_FOUND(`Failed to retrieve transaction information for ${syntheticTxHash}`),
              debugService.traceTransaction,
              true,
              debugService,
              [syntheticTxHash, tracerObject, requestDetails],
            );
          });
        });
      });

      describe('prestateTracer', async function () {
        const prestateTracer: TracerType = TracerType.PrestateTracer;
        const mockPrestateResult = {
          '0xc37f417fa09933335240fca72dd257bfbde9c275': {
            balance: '0x100000000',
            nonce: 2,
            code: '0x',
            storage: {},
          },
          '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b': {
            balance: '0x200000000',
            nonce: 1,
            code: '0x608060405234801561001057600080fd5b50600436106100415760003560e01c8063',
            storage: {
              '0x0': '0x1',
              '0x1': '0x2',
            },
          },
        };

        beforeEach(() => {
          sinon.stub(debugService, 'prestateTracer').resolves(mockPrestateResult);
        });

        afterEach(() => {
          sinon.restore();
        });

        it('should successfully trace transaction with prestateTracer', async function () {
          const tracerObject = { tracer: prestateTracer };
          const result = await debugService.traceTransaction(transactionHash, tracerObject, requestDetails);

          expect(result).to.deep.equal(mockPrestateResult);
          expect(result).to.be.an('object');
          expect(Object.keys(result)).to.have.lengthOf(2);

          const prestateResult = result as EntityTraceStateMap;
          for (const address of Object.keys(prestateResult)) {
            expect(prestateResult[address]).to.have.all.keys(['balance', 'nonce', 'code', 'storage']);
            expect(prestateResult[address].nonce).to.be.a('number');
            expect(prestateResult[address].code).to.exist;
            expect(prestateResult[address].storage).to.be.an('object');
          }
        });

        // Geth's prestate tracer has no onlyTopCall option, so the field is accepted and ignored.
        it('should accept onlyTopCall for prestateTracer', async function () {
          const tracerObject = { tracer: prestateTracer, tracerConfig: { onlyTopCall: true } };
          const result = await debugService.traceTransaction(transactionHash, tracerObject, requestDetails);

          expect(result).to.deep.equal(mockPrestateResult);
        });

        it('should forward the prestateTracer options', async function () {
          const tracerConfig = { disableCode: true, disableStorage: true, includeEmpty: true };
          const tracerObject = { tracer: prestateTracer, tracerConfig };

          await debugService.traceTransaction(transactionHash, tracerObject, requestDetails);

          const prestateTracerStub = debugService.prestateTracer as sinon.SinonStub;
          expect(prestateTracerStub.calledOnceWithExactly(transactionHash, tracerConfig, requestDetails)).to.be.true;
        });

        it('should forward empty options when no tracerConfig is given', async function () {
          await debugService.traceTransaction(transactionHash, { tracer: prestateTracer }, requestDetails);

          const prestateTracerStub = debugService.prestateTracer as sinon.SinonStub;
          expect(prestateTracerStub.calledOnceWithExactly(transactionHash, {}, requestDetails)).to.be.true;
        });

        it('should handle empty prestate result', async function () {
          const emptyResult = {};
          (debugService.prestateTracer as sinon.SinonStub).resolves(emptyResult);

          const tracerObject = { tracer: prestateTracer };
          const result = await debugService.traceTransaction(transactionHash, tracerObject, requestDetails);

          expect(result).to.deep.equal(emptyResult);
          expect(result).to.be.an('object');
          expect(Object.keys(result)).to.have.lengthOf(0);
        });

        describe('non-synthetic missing actions handling', async function () {
          // Use real prestateTracer implementation instead of the stub from the parent beforeEach
          beforeEach(() => {
            sinon.restore();
          });

          it('should return empty prestate when contract result exists but actions are missing', async function () {
            // No actions for this transaction
            restMock.onGet(CONTARCTS_RESULTS_ACTIONS).reply(200, JSON.stringify({ actions: [] }));
            // Non-synthetic contract result present
            restMock.onGet(CONTRACTS_RESULTS_BY_HASH).reply(200, JSON.stringify(contractsResultsByHashResult));

            const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

            expect(result).to.deep.equal({});
            expect(result).to.be.an('object');
          });
        });

        it('should propagate errors from prestateTracer', async function () {
          const expectedError = predefined.RESOURCE_NOT_FOUND('Failed to retrieve contract results');
          (debugService.prestateTracer as sinon.SinonStub).rejects(expectedError);

          const tracerObject = { tracer: prestateTracer };

          await RelayAssertions.assertRejection(expectedError, debugService.traceTransaction, true, debugService, [
            transactionHash,
            tracerObject,
            requestDetails,
          ]);
        });

        describe('synthetic transaction handling', async function () {
          beforeEach(() => {
            sinon.restore();
          });

          it('should return empty prestate for synthetic transaction', async function () {
            restMock.onGet(CONTRACTS_RESULTS_ACTIONS_SYNTHETIC).reply(404);
            // Mock contract result (returns 404 for synthetic tx)
            restMock.onGet(CONTRACTS_RESULTS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [syntheticLog] }));

            const result = await debugService.prestateFromContractState(syntheticTxHash, requestDetails);

            expect(result).to.deep.equal({});
            expect(result).to.be.an('object');
          });

          it('should throw RESOURCE_NOT_FOUND when no actions and no logs exist', async function () {
            restMock.onGet(CONTRACTS_RESULTS_ACTIONS_SYNTHETIC).reply(404);
            // Mock contract result (returns 404)
            restMock.onGet(CONTRACTS_RESULTS_SYNTHETIC).reply(404);
            restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [] }));

            await expect(debugService.prestateFromContractState(syntheticTxHash, requestDetails)).to.be.rejectedWith(
              'Failed to retrieve transaction information',
            );
          });
        });
      });

      describe('Invalid scenarios', async function () {
        let notFound: { _status: { messages: { message: string }[] } };

        beforeEach(() => {
          notFound = {
            _status: {
              messages: [
                {
                  message: 'Not found',
                },
              ],
            },
          };
          restMock.onGet(CONTRACTS_RESULTS_BY_NON_EXISTENT_HASH).reply(404, JSON.stringify(notFound));
          restMock.onGet(CONTRACT_RESULTS_BY_ACTIONS_NON_EXISTENT_HASH).reply(404, JSON.stringify(notFound));
          restMock
            .onGet(`contracts/results/logs?transaction.hash=${nonExistentTransactionHash}&limit=100&order=asc`)
            .reply(200, JSON.stringify({ logs: [] }));
        });

        afterEach(() => {
          restMock.reset();
        });

        it('test case for non-existing transaction hash', async function () {
          const expectedError = predefined.RESOURCE_NOT_FOUND(
            `Failed to retrieve transaction information for ${nonExistentTransactionHash}`,
          );

          await RelayAssertions.assertRejection(expectedError, debugService.traceTransaction, true, debugService, [
            nonExistentTransactionHash,
            tracerObjectCallTracerTrue,
            requestDetails,
          ]);
        });

        it('should return empty result with invalid parameters in formatOpcodeResult', async function () {
          const opcodeResult = await debugService.formatOpcodesResult(null, {});
          expect(opcodeResult.gas).to.eq(0);
          expect(opcodeResult.failed).to.eq(true);
          expect(opcodeResult.returnValue).to.eq('');
          expect(opcodeResult.structLogs).to.be.an('array').that.is.empty;
        });

        describe('resolveAddress', async function () {
          it('should return null address with invalid parameters in resolveAddress', async function () {
            const address = await debugService.resolveAddress(null, requestDetails);
            expect(address).to.be.null;
          });

          it('should return passed address on notFound entity from the mirror node', async function () {
            restMock.onGet(ACCOUNT_BY_ADDRESS).reply(404, JSON.stringify(notFound));
            const address = await debugService.resolveAddress(accountAddress, requestDetails);
            expect(address).to.eq(accountAddress);
          });
        });

        describe('formatActionsResult with CREATE actions', async function () {
          it('should handle CREATE with to=null and return expected fields', async function () {
            const createActionWithNullTo = {
              actions: [makeCreateAction({ to: null, input: '0x608060405234801561001057600080fd5b50', index: 0 })],
            };

            restMock.onGet(SENDER_BY_ADDRESS).reply(200, JSON.stringify(accountsResult));

            const result = await debugService.formatActionsResult(createActionWithNullTo.actions, requestDetails);

            expect(result).to.be.an('array').with.lengthOf(1);
            expect(result[0]).to.have.property('type', 'CREATE');
            expect(result[0]).to.have.property('from', '0xc37f417fa09933335240fca72dd257bfbde9c275');
            expect(result[0]).to.have.property('to', null);
            expect(result[0]).to.have.property('input', '0x608060405234801561001057600080fd5b50');
          });

          it('should handle CREATE with to=null and skip getContract call', async function () {
            const createActionWithNullTo = {
              actions: [makeCreateAction({ to: null, input: '0x608060405234801561001057600080fd5b50', index: 1 })],
            };

            restMock.onGet(SENDER_BY_ADDRESS).reply(200, JSON.stringify(accountsResult));
            // No mock for getContract call - should not be called
            const getContractSpy = sinon.spy(mirrorNodeInstance, 'getContract');
            const result = await debugService.formatActionsResult(createActionWithNullTo.actions, requestDetails);

            expect(result).to.be.an('array').with.lengthOf(1);
            expect(result[0]).to.have.property('type', 'CREATE');
            expect(result[0]).to.have.property('to', null);
            expect(result[0]).to.have.property('input', '0x608060405234801561001057600080fd5b50');
            expect(result[0]).to.have.property('output', '0x');
            // Ensure getContract was never invoked with a null/undefined id (i.e., for 'to')
            const calledWithNullId = getContractSpy.getCalls().some((c) => c.args[0] == null);
            expect(calledWithNullId).to.be.false;
            getContractSpy.restore();
          });
        });

        describe('formatActionsResult tinybars to weibars conversion', async function () {
          const singleActionTestCases = [
            {
              name: 'should convert action value from tinybars to weibars',
              value: 100,
              expectedValue: '0xe8d4a51000', // 100 tinybars = 100 * 10^10 weibars
            },
            {
              name: 'should return 0x0 for zero value',
              value: 0,
              expectedValue: '0x0',
            },
            {
              name: 'should return 0x0 for null value',
              value: null,
              expectedValue: '0x0',
            },
            {
              name: 'should return 0x0 for undefined value',
              value: undefined,
              expectedValue: '0x0',
            },
            {
              name: 'should convert large value (1 HBAR) from tinybars to weibars',
              value: 100_000_000, // 1 HBAR = 100_000_000 tinybars = 10^18 weibars
              expectedValue: '0xde0b6b3a7640000',
            },
          ];

          singleActionTestCases.forEach(({ name, value, expectedValue }) => {
            it(`${name} in formatActionsResult`, async function () {
              const actionWithValue = {
                actions: [makeCreateAction({ value, index: 0 })],
              };

              restMock.onGet(SENDER_BY_ADDRESS).reply(200, JSON.stringify(accountsResult));

              const result = await debugService.formatActionsResult(actionWithValue.actions, requestDetails);

              expect(result).to.be.an('array').with.lengthOf(1);
              expect(result[0]).to.have.property('value', expectedValue);
            });
          });

          it('should convert multiple action values from tinybars to weibars', async function () {
            const multipleActionsTestCases = [
              { value: 100, expectedValue: '0xe8d4a51000' },
              { value: 200, expectedValue: '0x1d1a94a2000' },
            ];

            const actionsWithValues = {
              actions: [
                makeCreateAction({ value: multipleActionsTestCases[0].value, index: 0 }),
                makeCreateAction({
                  call_depth: 1,
                  value: multipleActionsTestCases[1].value,
                  index: 1,
                  from: contractAddress,
                  to: contractAddress2,
                }),
              ],
            };

            restMock.onGet(SENDER_BY_ADDRESS).reply(200, JSON.stringify(accountsResult));
            restMock.onGet(CONTRACT_BY_ADDRESS).reply(200, JSON.stringify(contractResult));
            restMock.onGet(CONTRACT_BY_ADDRESS2).reply(200, JSON.stringify(contractResultSecond));

            const result = await debugService.formatActionsResult(actionsWithValues.actions, requestDetails);

            expect(result).to.be.an('array').with.lengthOf(2);
            multipleActionsTestCases.forEach((testCase, index) => {
              expect(result[index]).to.have.property('value', testCase.expectedValue);
            });
          });
        });
      });
    });
  });

  describe('debug_traceBlockByNumber', async function () {
    const blockNumber = '0x123';
    const blockNumberInDecimal = 291;
    const blockResponse = {
      number: blockNumberInDecimal,
      timestamp: {
        from: '1696438000.000000000',
        to: '1696438020.000000000',
      },
    };
    const contractResult1 = {
      hash: '0xabc123',
      result: 'SUCCESS',
      gas_limit: 300000,
      gas_used: 240000,
      nonce: 1,
    };
    const contractResult2 = {
      hash: '0xdef456',
      result: 'SUCCESS',
      gas_limit: 300000,
      gas_used: 240000,
      nonce: 2,
    };
    const contractResultWrongNonce = {
      hash: '0xghi789',
      result: 'WRONG_NONCE',
      from: '0x00000000000000000000000000000000005d9d73',
      to: null,
      gas_limit: 100000,
      amount: 0,
      function_parameters: '0x',
      error_message: null,
    };
    const contractResultMaxGasLimitExceeded = {
      hash: '0xjkl012',
      result: 'MAX_GAS_LIMIT_EXCEEDED',
      from: '0x00000000000000000000000000000000005d9d73',
      to: null,
      gas_limit: 100000000,
      amount: 0,
      function_parameters: '0x',
      error_message: '0x4d41585f4741535f4c494d49545f4558434545444544',
    };
    const emptyCallTracerResult = {
      type: 'CALL',
      from: '0x00000000000000000000000000000000005d9d73',
      to: '0x0',
      gas: '0x0',
      gasUsed: '0x0',
      input: '0x',
      output: '0x',
      value: '0x0',
      error: 'WRONG_NONCE',
      revertReason: 'WRONG_NONCE',
      calls: [],
    };
    const emptyCallTracerResultMaxGas = {
      type: 'CALL',
      from: '0x00000000000000000000000000000000005d9d73',
      to: '0x0',
      gas: '0x0',
      gasUsed: '0x0',
      input: '0x',
      output: '0x',
      value: '0x0',
      error: 'MAX_GAS_LIMIT_EXCEEDED',
      revertReason: 'MAX_GAS_LIMIT_EXCEEDED',
      calls: [],
    };
    const callTracerResult1 = {
      type: 'CREATE',
      from: '0xc37f417fa09933335240fca72dd257bfbde9c275',
      to: '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b',
      value: '0x0',
      gas: '0x493e0',
      gasUsed: '0x3a980',
      input: '0x1',
      output: '0x2',
    };
    const callTracerResult2 = {
      type: 'CALL',
      from: '0xc37f417fa09933335240fca72dd257bfbde9c275',
      to: '0x91b1c451777122afc9b83f9b96160d7e59847ad7',
      value: '0x0',
      gas: '0x493e0',
      gasUsed: '0x3a980',
      input: '0x3',
      output: '0x4',
    };
    const prestateTracerResult1 = {
      '0xc37f417fa09933335240fca72dd257bfbde9c275': {
        balance: '0x100000000',
        nonce: 2,
        code: '0x',
        storage: {},
      },
    };
    const prestateTracerResult2 = {
      '0x91b1c451777122afc9b83f9b96160d7e59847ad7': {
        balance: '0x200000000',
        nonce: 1,
        code: '0x608060405234801561001057600080fd5b50600436106100415760003560e01c8063',
        storage: {
          '0x0': '0x1',
          '0x1': '0x2',
        },
      },
    };

    beforeEach(() => {
      sinon.restore();
      restMock.reset();
      web3Mock.reset();
      cacheService.clear();
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: undefined }, () => {
      it('should throw UNSUPPORTED_METHOD', async function () {
        await RelayAssertions.assertRejection(
          predefined.UNSUPPORTED_METHOD,
          debugService.traceBlockByNumber,
          true,
          debugService,
          [blockNumber, { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } }, requestDetails],
        );
      });
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: false }, () => {
      it('should throw UNSUPPORTED_METHOD', async function () {
        await RelayAssertions.assertRejection(
          predefined.UNSUPPORTED_METHOD,
          debugService.traceBlockByNumber,
          true,
          debugService,
          [blockNumber, { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } }, requestDetails],
        );
      });
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should throw RESOURCE_NOT_FOUND if block is not found', async function () {
        const getHistoricalBlockResponseStub = sinon.stub().resolves(null);
        sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

        try {
          await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );
          expect.fail('Expected the traceBlockByNumber to throw an error but it did not');
        } catch (error) {
          const thrown = error as JsonRpcError;
          expect(thrown.code).to.equal(predefined.RESOURCE_NOT_FOUND().code);
          expect(thrown.message).to.include(`Block ${blockNumber} not found`);
        }
      });

      it('should return empty array if no contract results are found for the block', async function () {
        const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
        sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

        sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([]);

        const result = await debugService.traceBlockByNumber(
          blockNumber,
          { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
          requestDetails,
        );

        expect(result).to.be.an('array').that.is.empty;
      });

      it('should return cached result if available', async function () {
        const cachedResult = [{ txHash: '0xabc123', result: callTracerResult1 }];

        const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
        sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

        sinon.stub(cacheService, 'getAsync').resolves(cachedResult);

        const result = await debugService.traceBlockByNumber(
          blockNumber,
          { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
          requestDetails,
        );

        expect(result).to.deep.equal(cachedResult);
      });

      describe('with CallTracer', async function () {
        beforeEach(() => {
          const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
          sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

          sinon.stub(cacheService, 'getAsync').resolves(null);
          sinon.stub(cacheService, 'set').resolves();
        });

        it('should trace block with CallTracer and return empty trace for WRONG_NONCE results', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, contractResult2, contractResultWrongNonce]);

          sinon
            .stub(debugService, 'callTracer')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1)
            .withArgs(contractResult2.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult2)
            .withArgs(contractResultWrongNonce.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(emptyCallTracerResult);

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(3);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResult2.hash, result: callTracerResult2 });
          expect(result[2]).to.deep.equal({ txHash: contractResultWrongNonce.hash, result: emptyCallTracerResult });
        });

        it('should fail the block trace and cache nothing when the actions of one transaction cannot be fetched', async function () {
          const actionsError = new Error('Failed to fetch the actions');

          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1, contractResult2]);
          sinon
            .stub(mirrorNodeInstance, 'getContractsResultsActions')
            .withArgs(contractResult1.hash, sinon.match.any)
            .resolves([])
            .withArgs(contractResult2.hash, sinon.match.any)
            .rejects(actionsError);
          const callTracerStub = sinon.stub(debugService, 'callTracer').resolves(callTracerResult1);

          await expect(
            debugService.traceBlockByNumber(
              blockNumber,
              { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
              requestDetails,
            ),
          ).to.be.rejected;

          expect(callTracerStub.called).to.be.false;
          expect((cacheService.set as sinon.SinonStub).called).to.be.false;
        });

        it('should trace block with CallTracer and return empty trace for MAX_GAS_LIMIT_EXCEEDED results', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, contractResult2, contractResultMaxGasLimitExceeded]);

          sinon
            .stub(debugService, 'callTracer')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1)
            .withArgs(contractResult2.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult2)
            .withArgs(
              contractResultMaxGasLimitExceeded.hash,
              sinon.match.any,
              sinon.match.any,
              sinon.match.any,
              sinon.match.any,
            )
            .resolves(emptyCallTracerResultMaxGas);

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(3);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResult2.hash, result: callTracerResult2 });
          expect(result[2]).to.deep.equal({
            txHash: contractResultMaxGasLimitExceeded.hash,
            result: emptyCallTracerResultMaxGas,
          });
        });

        it('should use default CallTracer when no tracer is specified', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1]);
          sinon.stub(debugService, 'callTracer').resolves(callTracerResult1);

          // Pass undefined with type assertion for the second parameter
          // In the implementation, undefined tracerObject triggers default behavior (using CallTracer)
          // TypeScript requires type assertion since the parameter is normally required
          const result = await debugService.traceBlockByNumber(
            blockNumber,
            undefined as unknown as BlockTracerConfig,
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(1);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
        });

        it("should pass each transaction its own actions, not another transaction's", async function () {
          // Distinct action arrays per hash
          const actionsForHash1 = [makeCreateAction({ index: 0, from: contractResult1.hash })];
          const actionsForHash2 = [
            makeCreateAction({ index: 0, from: contractResult2.hash }),
            makeCreateAction({ index: 1, from: contractResult2.hash }),
          ];

          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1, contractResult2]);
          const getActionsStub = sinon.stub(mirrorNodeInstance, 'getContractsResultsActions');
          getActionsStub.withArgs(contractResult1.hash, sinon.match.any).resolves(actionsForHash1);
          getActionsStub.withArgs(contractResult2.hash, sinon.match.any).resolves(actionsForHash2);

          const callTracerSpy = sinon.stub(debugService, 'callTracer');
          callTracerSpy
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1);
          callTracerSpy
            .withArgs(contractResult2.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult2);

          await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          const callForHash1 = callTracerSpy.getCalls().find((c) => c.args[0] === contractResult1.hash);
          const callForHash2 = callTracerSpy.getCalls().find((c) => c.args[0] === contractResult2.hash);

          expect(callForHash1?.args[4]).to.deep.equal(actionsForHash1);
          expect(callForHash2?.args[4]).to.deep.equal(actionsForHash2);
        });

        it('should pass undefined actions (not []) to callTracer when one transaction has empty actions', async function () {
          // hash1 has real actions; hash2 returns [] - the length > 0 guard must exclude it from preFetchedData
          const actionsForHash1 = [makeCreateAction({ index: 0, from: contractResult1.hash })];

          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1, contractResult2]);

          const getActionsStub = sinon.stub(mirrorNodeInstance, 'getContractsResultsActions');
          getActionsStub.withArgs(contractResult1.hash, sinon.match.any).resolves(actionsForHash1);
          getActionsStub.withArgs(contractResult2.hash, sinon.match.any).resolves([]);

          const callTracerSpy = sinon.stub(debugService, 'callTracer');
          callTracerSpy
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1);
          callTracerSpy
            .withArgs(contractResult2.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult2);

          await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          const callForHash1 = callTracerSpy.getCalls().find((c) => c.args[0] === contractResult1.hash);
          const callForHash2 = callTracerSpy.getCalls().find((c) => c.args[0] === contractResult2.hash);

          expect(callForHash1?.args[4]).to.deep.equal(actionsForHash1);
          // empty actions - callTracer must receive undefined
          expect(callForHash2?.args[4]).to.be.undefined;
        });
      });

      describe('with PrestateTracer', async function () {
        beforeEach(() => {
          const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
          sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

          sinon.stub(cacheService, 'getAsync').resolves(null);
          sinon.stub(cacheService, 'set').resolves();
        });

        it('should trace block with PrestateTracer and return empty prestate for WRONG_NONCE results', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, contractResult2, contractResultWrongNonce]);

          sinon
            .stub(debugService, 'prestateFromContractState')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(prestateTracerResult1)
            .withArgs(contractResult2.hash, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(prestateTracerResult2)
            .withArgs(contractResultWrongNonce.hash, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves({});

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.PrestateTracer },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(3);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: prestateTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResult2.hash, result: prestateTracerResult2 });
          expect(result[2]).to.deep.equal({ txHash: contractResultWrongNonce.hash, result: {} });
        });

        describe('concurrency limit', async function () {
          const limit = 3;
          const markerAddress = '0x00000000000000000000000000000000000004d2';

          // More transactions than two rounds of the limit
          const contractResults = Array.from({ length: limit * 2 + 5 }, (_, index) => ({
            ...contractResult1,
            hash: `0x${index.toString(16).padStart(64, '0')}`,
          }));

          const waitForNextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

          withOverriddenEnvsInMochaTest({ DEBUG_TRACE_BLOCK_PRESTATE_CONCURRENCY: limit }, () => {
            beforeEach(() => {
              sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves(contractResults);
              sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
            });

            it('should trace no more transactions at once than the limit', async function () {
              let inFlight = 0;
              let maxInFlight = 0;

              sinon.stub(debugService, 'prestateFromContractState').callsFake(async () => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);

                await waitForNextTick();

                inFlight--;

                return {};
              });

              await debugService.traceBlockByNumber(blockNumber, { tracer: TracerType.PrestateTracer }, requestDetails);

              expect(maxInFlight).to.equal(limit);
            });

            it('should return every transaction in block order', async function () {
              // The transaction hash is returned as the balance, to tell the results apart
              sinon.stub(debugService, 'prestateFromContractState').callsFake(async (txHash) => {
                await waitForNextTick();

                return { [markerAddress]: { balance: txHash, nonce: 0, code: '0x', storage: {} } };
              });

              const result = await debugService.traceBlockByNumber(
                blockNumber,
                { tracer: TracerType.PrestateTracer },
                requestDetails,
              );

              const expected = contractResults.map(({ hash }) => ({
                txHash: hash,
                result: { [markerAddress]: { balance: hash, nonce: 0, code: '0x', storage: {} } },
              }));

              expect(result).to.deep.equal(expected);
            });

            it('should not start the waiting transactions when the request is abandoned', async function () {
              const abortError = new Error('The request was abandoned');
              const controller = new AbortController();
              const abandonedRequestDetails = new RequestDetails({
                requestId: 'debugTest',
                ipAddress: '0.0.0.0',
                abortSignal: controller.signal,
              });

              const prestateStub = sinon.stub(debugService, 'prestateFromContractState').callsFake(async () => {
                controller.abort(abortError);

                await waitForNextTick();

                return {};
              });

              await expect(
                debugService.traceBlockByNumber(
                  blockNumber,
                  { tracer: TracerType.PrestateTracer },
                  abandonedRequestDetails,
                ),
              ).to.be.rejected;

              expect(prestateStub.callCount).to.equal(limit);
            });

            it('should give the permit back when a transaction fails', async function () {
              const failingHash = contractResults[0].hash;
              const prestateStub = sinon.stub(debugService, 'prestateFromContractState').callsFake(async (txHash) => {
                await waitForNextTick();

                if (txHash === failingHash) {
                  throw new Error('Failed to trace the transaction');
                }

                return {};
              });

              await expect(
                debugService.traceBlockByNumber(blockNumber, { tracer: TracerType.PrestateTracer }, requestDetails),
              ).to.be.rejected;

              // The rest still gets a permit, so none is left waiting forever
              for (let tick = 0; tick < 20 && prestateStub.callCount < contractResults.length; tick++) {
                await waitForNextTick();
              }

              expect(prestateStub.callCount).to.equal(contractResults.length);
            });
          });

          it('should trace 50 transactions at once by default', async function () {
            const manyContractResults = Array.from({ length: 60 }, (_, index) => ({
              ...contractResult1,
              hash: `0x${index.toString(16).padStart(64, '0')}`,
            }));
            let inFlight = 0;
            let maxInFlight = 0;

            sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves(manyContractResults);
            sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
            sinon.stub(debugService, 'prestateFromContractState').callsFake(async () => {
              inFlight++;
              maxInFlight = Math.max(maxInFlight, inFlight);

              await waitForNextTick();

              inFlight--;

              return {};
            });

            await debugService.traceBlockByNumber(blockNumber, { tracer: TracerType.PrestateTracer }, requestDetails);

            expect(maxInFlight).to.equal(50);
          });
        });

        it('should fail the block trace when an account lookup of one transaction fails', async function () {
          const balanceError = new Error('Failed to fetch the balance');
          const contractAddress = '0x0000000000000000000000000000000000000409';
          const action = {
            from: contractAddress,
            caller_type: constants.TYPE_CONTRACT,
            timestamp: '1696438011.462526383',
          } as ContractAction;

          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1]);
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([action]);
          sinon
            .stub(mirrorNodeInstance, 'getContract')
            .resolves({ contract_id: '0.0.1033', evm_address: contractAddress });
          sinon.stub(mirrorNodeInstance, 'getBalanceAtTimestamp').rejects(balanceError);

          await expect(
            debugService.traceBlockByNumber(blockNumber, { tracer: TracerType.PrestateTracer }, requestDetails),
          ).to.be.rejected;
        });

        it('should fail the block trace and cache nothing when the actions of one transaction cannot be fetched', async function () {
          const actionsError = new Error('Failed to fetch the actions');

          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1, contractResult2]);
          sinon
            .stub(mirrorNodeInstance, 'getContractsResultsActions')
            .withArgs(contractResult1.hash, sinon.match.any)
            .resolves([])
            .withArgs(contractResult2.hash, sinon.match.any)
            .rejects(actionsError);
          const prestateStub = sinon.stub(debugService, 'prestateFromContractState').resolves({});

          await expect(
            debugService.traceBlockByNumber(blockNumber, { tracer: TracerType.PrestateTracer }, requestDetails),
          ).to.be.rejected;

          expect(prestateStub.called).to.be.false;
          expect((cacheService.set as sinon.SinonStub).called).to.be.false;
        });

        it('should apply the prestateTracer options to every transaction', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          const emptyAccount = {
            '0x00000000000000000000000000000000000004d2': { balance: '0x0', nonce: 0, code: '0x', storage: {} },
          };
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1, contractResult2]);

          sinon
            .stub(debugService, 'prestateFromContractState')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves({ ...prestateTracerResult1, ...emptyAccount })
            .withArgs(contractResult2.hash, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(prestateTracerResult2);

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            {
              tracer: TracerType.PrestateTracer,
              tracerConfig: { disableCode: true, disableStorage: true, includeEmpty: false },
            },
            requestDetails,
          );

          expect(result).to.deep.equal([
            {
              txHash: contractResult1.hash,
              result: { '0xc37f417fa09933335240fca72dd257bfbde9c275': { balance: '0x100000000', nonce: 2 } },
            },
            {
              txHash: contractResult2.hash,
              result: { '0x91b1c451777122afc9b83f9b96160d7e59847ad7': { balance: '0x200000000', nonce: 1 } },
            },
          ]);
        });
      });

      describe('with synthetic transactions', async function () {
        beforeEach(() => {
          const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
          sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

          sinon.stub(cacheService, 'getAsync').resolves(null);
          sinon.stub(cacheService, 'set').resolves();
        });

        it('should trace block with both EVM and synthetic transactions using CallTracer', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          // Mock contract results (EVM + synthetic transactions)
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, syntheticContractResult, syntheticContractResult2]);

          // Mock callTracer for both EVM and synthetic transactions
          sinon
            .stub(debugService, 'callTracer')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1)
            .withArgs(syntheticTxHash, sinon.match.any, sinon.match.any)
            .resolves(syntheticCallTracerResult1)
            .withArgs(syntheticTxHash2, sinon.match.any, sinon.match.any)
            .resolves(syntheticCallTracerResult2);

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(3);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: syntheticTxHash, result: syntheticCallTracerResult1 });
          expect(result[2]).to.deep.equal({ txHash: syntheticTxHash2, result: syntheticCallTracerResult2 });
        });

        it('should trace block with only synthetic transactions using CallTracer', async function () {
          // Mock contract results holding the synthetic transaction only (no EVM transactions)
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([syntheticContractResult]);

          // Mock callTracer for synthetic transaction
          sinon
            .stub(debugService, 'callTracer')
            .withArgs(syntheticTxHash, sinon.match.any, sinon.match.any)
            .resolves(syntheticCallTracerResult1);

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(1);
          expect(result[0]).to.deep.equal({ txHash: syntheticTxHash, result: syntheticCallTracerResult1 });
        });

        it('should trace block with both EVM and synthetic transactions using PrestateTracer', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          // Mock contract results (EVM + synthetic transactions)
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, syntheticContractResult]);

          // Mock prestateTracer for both EVM and synthetic transactions
          sinon
            .stub(debugService, 'prestateFromContractState')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any)
            .resolves(prestateTracerResult1)
            .withArgs(syntheticTxHash, sinon.match.any, sinon.match.any)
            .resolves({});

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.PrestateTracer },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(2);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: prestateTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: syntheticTxHash, result: {} });
        });

        it('should include WRONG_NONCE transactions with empty traces and skip actions fetch for them', async function () {
          // Mock contract results with the WRONG_NONCE and the synthetic transaction
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, contractResultWrongNonce, syntheticContractResult]);

          // Mock callTracer - WRONG_NONCE should be called with pre-fetched contract result (returns empty trace)
          sinon
            .stub(debugService, 'callTracer')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1)
            .withArgs(contractResultWrongNonce.hash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(emptyCallTracerResult)
            .withArgs(syntheticTxHash, sinon.match.any, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(syntheticCallTracerResult1);

          // Spy on getContractsResultsActions to verify it's not called for WRONG_NONCE
          const getActionsStub = sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(3);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResultWrongNonce.hash, result: emptyCallTracerResult });
          expect(result[2]).to.deep.equal({ txHash: syntheticTxHash, result: syntheticCallTracerResult1 });

          // Verify actions were NOT fetched for the WRONG_NONCE transaction
          const wrongNonceActionsCalls = getActionsStub
            .getCalls()
            .filter((call) => call.args[0] === contractResultWrongNonce.hash);
          expect(wrongNonceActionsCalls).to.be.empty;
        });

        it('should include WRONG_NONCE transactions with empty prestate and skip actions fetch for them (PrestateTracer)', async function () {
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, contractResultWrongNonce, syntheticContractResult]);

          const prestateTracerStub = sinon.stub(debugService, 'prestateFromContractState');
          prestateTracerStub
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves(prestateTracerResult1);
          prestateTracerStub
            .withArgs(contractResultWrongNonce.hash, sinon.match.any, sinon.match.any, sinon.match.any)
            .resolves({});
          prestateTracerStub.withArgs(syntheticTxHash, sinon.match.any, sinon.match.any, sinon.match.any).resolves({});

          const getActionsStub = sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.PrestateTracer },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(3);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: prestateTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResultWrongNonce.hash, result: {} });
          expect(result[2]).to.deep.equal({ txHash: syntheticTxHash, result: {} });

          // Verify actions were NOT fetched for the WRONG_NONCE transaction
          const wrongNonceActionsCalls = getActionsStub
            .getCalls()
            .filter((call) => call.args[0] === contractResultWrongNonce.hash);
          expect(wrongNonceActionsCalls).to.be.empty;
        });

        it('should not make per-transaction log API calls for synthetic transactions', async function () {
          // The synthetic transaction is described by its contract result, no logs are needed
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([syntheticContractResult]);
          const getActionsStub = sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          // Address resolution of the payer and of the token the synthetic transaction transferred
          restMock.onGet(SENDER_BY_ADDRESS).reply(200, JSON.stringify(accountsResult));
          restMock.onGet(CONTRACT_BY_ADDRESS).reply(200, JSON.stringify(contractResult));

          // Spy before the call - no logs are fetched for a synthetic transaction anymore
          const getLogsWithParamsSpy = sinon.stub(CommonService.prototype, 'getLogsWithParams');

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(getLogsWithParamsSpy.callCount).to.equal(0);
          expect(getActionsStub.callCount).to.equal(0);
          expect(result).to.be.an('array').with.lengthOf(1);
          expect(result[0].txHash).to.equal(syntheticTxHash);
          const traceResult = result[0].result;
          assertExists(traceResult);
          expect(traceResult.type).to.equal(CallType.CALL);
          expect(traceResult.from).to.equal(accountsResult.evm_address);
          expect(traceResult.to).to.equal(contractResult.evm_address);
          expect(traceResult.gasUsed).to.equal('0x0');
          expect(traceResult.value).to.equal('0x0');
          expect(traceResult.calls).to.deep.equal([]);
        });

        it('should not make per-transaction log API calls for synthetic transactions (PrestateTracer)', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([syntheticContractResult]);
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);

          // Spy before the call - no logs are fetched for a synthetic transaction anymore
          const getLogsWithParamsSpy = sinon.stub(CommonService.prototype, 'getLogsWithParams');

          const result = await debugService.traceBlockByNumber(
            blockNumber,
            { tracer: TracerType.PrestateTracer },
            requestDetails,
          );

          expect(getLogsWithParamsSpy.callCount).to.equal(0);
          expect(result).to.be.an('array').with.lengthOf(1);
          expect(result[0].txHash).to.equal(syntheticTxHash);
          expect(result[0].result).to.deep.equal({});
        });
      });

      it('should handle error scenarios', async function () {
        const jsonRpcError = predefined.INTERNAL_ERROR('Test error');

        const getHistoricalBlockResponseStub = sinon.stub().throws(jsonRpcError);
        sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

        const genericErrorHandlerStub = sinon.stub().returns(jsonRpcError);
        sinon.stub(CommonService.prototype, 'genericErrorHandler').callsFake(genericErrorHandlerStub);

        await RelayAssertions.assertRejection(jsonRpcError, debugService.traceBlockByNumber, true, debugService, [
          blockNumber,
          { tracer: TracerType.CallTracer },
          requestDetails,
        ]);
      });
    });
  });

  describe('debug_getBadBlocks', async function () {
    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should return an empty array', async function () {
        const result = await debugService.getBadBlocks();
        expect(result).to.deep.equal([]);
      });
    });

    [undefined, false].forEach((debugApiEnabled) =>
      withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: debugApiEnabled }, () => {
        it('should throw UNSUPPORTED_METHOD', async function () {
          await RelayAssertions.assertRejection(
            predefined.UNSUPPORTED_METHOD,
            debugService.getBadBlocks,
            true,
            debugService,
            [],
          );
        });
      }),
    );
  });

  describe('debug_traceBlockByHash', async function () {
    const blockHash =
      '0x3c08bbbee74d287b1dcd3f0ca6d1d2cb92c90883c4acf9747de9f3f3162ad25b999fc7e86699f60f2a3fb3ed9a646c6b';
    const blockNumberInDecimal = 291;
    const blockResponse = {
      number: blockNumberInDecimal,
      timestamp: {
        from: '1696438000.000000000',
        to: '1696438020.000000000',
      },
    };
    const contractResult1 = {
      hash: '0xabc123',
      result: 'SUCCESS',
      gas_limit: 300000,
      gas_used: 240000,
      nonce: 1,
    };
    const contractResult2 = {
      hash: '0xdef456',
      result: 'SUCCESS',
      gas_limit: 300000,
      gas_used: 240000,
      nonce: 2,
    };
    const contractResultWrongNonce = {
      hash: '0xghi789',
      result: 'WRONG_NONCE',
    };
    const callTracerResult1 = {
      type: 'CREATE',
      from: '0xc37f417fa09933335240fca72dd257bfbde9c275',
      to: '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b',
      value: '0x0',
      gas: '0x493e0',
      gasUsed: '0x3a980',
      input: '0x1',
      output: '0x2',
    };
    const callTracerResult2 = {
      type: 'CALL',
      from: '0xc37f417fa09933335240fca72dd257bfbde9c275',
      to: '0x91b1c451777122afc9b83f9b96160d7e59847ad7',
      value: '0x0',
      gas: '0x493e0',
      gasUsed: '0x3a980',
      input: '0x3',
      output: '0x4',
    };
    const callTracerWrongNonce = {
      type: 'CALL',
      from: '0x2cd9e9e416c816f5ad3496d9c31e6b4eb573670e',
      to: '0xe8bf85ee602cb26402b73b3d0bb5b7442a2c3543',
      gas: '0x61a80',
      gasUsed: '0x0',
      value: '0x0',
      input: '0x',
      output: '0x',
      calls: [],
      error: 'WRONG_NONCE',
      revertReason: 'WRONG_NONCE',
    };
    const prestateTracerResult1 = {
      '0xc37f417fa09933335240fca72dd257bfbde9c275': {
        balance: '0x100000000',
        nonce: 2,
        code: '0x',
        storage: {},
      },
    };
    const prestateTracerResult2 = {
      '0x91b1c451777122afc9b83f9b96160d7e59847ad7': {
        balance: '0x200000000',
        nonce: 1,
        code: '0x608060405234801561001057600080fd5b50600436106100415760003560e01c8063',
        storage: {
          '0x0': '0x1',
          '0x1': '0x2',
        },
      },
    };

    beforeEach(() => {
      sinon.restore();
      restMock.reset();
      web3Mock.reset();
      cacheService.clear();
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: undefined }, () => {
      it('should throw UNSUPPORTED_METHOD', async function () {
        await RelayAssertions.assertRejection(
          predefined.UNSUPPORTED_METHOD,
          debugService.traceBlockByHash,
          true,
          debugService,
          [blockHash, { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } }, requestDetails],
        );
      });
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: false }, () => {
      it('should throw UNSUPPORTED_METHOD', async function () {
        await RelayAssertions.assertRejection(
          predefined.UNSUPPORTED_METHOD,
          debugService.traceBlockByHash,
          true,
          debugService,
          [blockHash, { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } }, requestDetails],
        );
      });
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should throw RESOURCE_NOT_FOUND if block is not found', async function () {
        const getHistoricalBlockResponseStub = sinon.stub().resolves(null);
        sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

        try {
          await debugService.traceBlockByHash(
            blockHash,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );
          expect.fail('Expected the traceBlockByHash to throw an error but it did not');
        } catch (error) {
          const thrown = error as JsonRpcError;
          expect(thrown.code).to.equal(predefined.RESOURCE_NOT_FOUND().code);
          expect(thrown.message).to.include(`Block ${blockHash} not found`);
        }
      });

      it('should return empty array if no contract results are found for the block', async function () {
        const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
        sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

        sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([]);

        const result = await debugService.traceBlockByHash(
          blockHash,
          { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
          requestDetails,
        );

        expect(result).to.be.an('array').that.is.empty;
      });

      it('should return cached result if available', async function () {
        const cachedResult = [{ txHash: '0xabc123', result: callTracerResult1 }];

        const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
        sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

        sinon.stub(cacheService, 'getAsync').resolves(cachedResult);

        const result = await debugService.traceBlockByHash(
          blockHash,
          { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
          requestDetails,
        );

        expect(result).to.deep.equal(cachedResult);
      });

      describe('with CallTracer', async function () {
        beforeEach(() => {
          const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
          sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

          sinon.stub(cacheService, 'getAsync').resolves(null);
          sinon.stub(cacheService, 'set').resolves();
        });

        it('should trace all transactions in a block using callTracer', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1, contractResult2]);

          const callTracerStub = sinon.stub(debugService, 'callTracer');
          callTracerStub.onFirstCall().resolves(callTracerResult1);
          callTracerStub.onSecondCall().resolves(callTracerResult2);

          const result = await debugService.traceBlockByHash(
            blockHash,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.have.length(2);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResult2.hash, result: callTracerResult2 });
        });

        it('should NOT filter out WRONG_NONCE transactions', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, contractResultWrongNonce]);

          sinon
            .stub(debugService, 'callTracer')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1)
            .withArgs(contractResultWrongNonce.hash, sinon.match.any, sinon.match.any)
            .resolves(callTracerWrongNonce);

          const result = await debugService.traceBlockByHash(
            blockHash,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.have.length(2);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResultWrongNonce.hash, result: callTracerWrongNonce });
        });
      });

      describe('with CallTracer - default', async function () {
        beforeEach(() => {
          const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
          sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

          sinon.stub(cacheService, 'getAsync').resolves(null);
          sinon.stub(cacheService, 'set').resolves();
        });

        it('should use default CallTracer when no tracer is specified', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1]);
          sinon.stub(debugService, 'callTracer').resolves(callTracerResult1);

          const result = await debugService.traceBlockByHash(
            blockHash,
            undefined as unknown as BlockTracerConfig,
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(1);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
        });
      });

      describe('with PrestateTracer', async function () {
        beforeEach(() => {
          const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
          sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

          sinon.stub(cacheService, 'getAsync').resolves(null);
          sinon.stub(cacheService, 'set').resolves();
        });

        it('should trace all transactions in a block using prestateTracer', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([contractResult1, contractResult2]);

          const prestateTracerStub = sinon.stub(debugService, 'prestateFromContractState');
          prestateTracerStub.onFirstCall().resolves(prestateTracerResult1);
          prestateTracerStub.onSecondCall().resolves(prestateTracerResult2);

          const result = await debugService.traceBlockByHash(
            blockHash,
            { tracer: TracerType.PrestateTracer },
            requestDetails,
          );

          expect(result).to.have.length(2);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: prestateTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResult2.hash, result: prestateTracerResult2 });
        });
      });

      describe('with synthetic transactions', async function () {
        beforeEach(() => {
          const getHistoricalBlockResponseStub = sinon.stub().resolves(blockResponse);
          sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

          sinon.stub(cacheService, 'getAsync').resolves(null);
          sinon.stub(cacheService, 'set').resolves();
        });

        it('should trace block with both EVM and synthetic transactions using CallTracer', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, syntheticContractResult, syntheticContractResult2]);

          sinon
            .stub(debugService, 'callTracer')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1)
            .withArgs(syntheticTxHash, sinon.match.any, sinon.match.any)
            .resolves(syntheticCallTracerResult1)
            .withArgs(syntheticTxHash2, sinon.match.any, sinon.match.any)
            .resolves(syntheticCallTracerResult2);

          const result = await debugService.traceBlockByHash(
            blockHash,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(3);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: syntheticTxHash, result: syntheticCallTracerResult1 });
          expect(result[2]).to.deep.equal({ txHash: syntheticTxHash2, result: syntheticCallTracerResult2 });
        });

        it('should trace block with only synthetic transactions using CallTracer', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves([syntheticContractResult]);

          sinon
            .stub(debugService, 'callTracer')
            .withArgs(syntheticTxHash, sinon.match.any, sinon.match.any)
            .resolves(syntheticCallTracerResult1);

          const result = await debugService.traceBlockByHash(
            blockHash,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(1);
          expect(result[0]).to.deep.equal({ txHash: syntheticTxHash, result: syntheticCallTracerResult1 });
        });

        it('should trace block with both EVM and synthetic transactions using PrestateTracer', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, syntheticContractResult]);

          sinon
            .stub(debugService, 'prestateFromContractState')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any)
            .resolves(prestateTracerResult1)
            .withArgs(syntheticTxHash, sinon.match.any, sinon.match.any)
            .resolves({});

          const result = await debugService.traceBlockByHash(
            blockHash,
            { tracer: TracerType.PrestateTracer },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(2);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: prestateTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: syntheticTxHash, result: {} });
        });

        it('should NOT filter out WRONG_NONCE transactions and still trace synthetic transactions', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves([contractResult1, contractResultWrongNonce, syntheticContractResult]);

          sinon
            .stub(debugService, 'callTracer')
            .withArgs(contractResult1.hash, sinon.match.any, sinon.match.any)
            .resolves(callTracerResult1)
            .withArgs(syntheticTxHash, sinon.match.any, sinon.match.any)
            .resolves(syntheticCallTracerResult1)
            .withArgs(contractResultWrongNonce.hash, sinon.match.any, sinon.match.any)
            .resolves(callTracerWrongNonce);

          const result = await debugService.traceBlockByHash(
            blockHash,
            { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
            requestDetails,
          );

          expect(result).to.be.an('array').with.lengthOf(3);
          expect(result[0]).to.deep.equal({ txHash: contractResult1.hash, result: callTracerResult1 });
          expect(result[1]).to.deep.equal({ txHash: contractResultWrongNonce.hash, result: callTracerWrongNonce });
          expect(result[2]).to.deep.equal({ txHash: syntheticTxHash, result: syntheticCallTracerResult1 });
        });
      });

      it('should handle error scenarios', async function () {
        const jsonRpcError = predefined.INTERNAL_ERROR('Test error');

        const getHistoricalBlockResponseStub = sinon.stub().throws(jsonRpcError);
        sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse').callsFake(getHistoricalBlockResponseStub);

        const genericErrorHandlerStub = sinon.stub().returns(jsonRpcError);
        sinon.stub(CommonService.prototype, 'genericErrorHandler').callsFake(genericErrorHandlerStub);

        await RelayAssertions.assertRejection(jsonRpcError, debugService.traceBlockByHash, true, debugService, [
          blockHash,
          { tracer: TracerType.CallTracer },
          requestDetails,
        ]);
      });
    });
  });

  describe('debug_getBadBlocks', async function () {
    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should return an empty array', async function () {
        const result = await debugService.getBadBlocks();
        expect(result).to.deep.equal([]);
      });
    });

    [undefined, false].forEach((debugApiEnabled) =>
      withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: debugApiEnabled }, () => {
        it('should throw UNSUPPORTED_METHOD', async function () {
          await RelayAssertions.assertRejection(
            predefined.UNSUPPORTED_METHOD,
            debugService.getBadBlocks,
            true,
            debugService,
            [],
          );
        });
      }),
    );
  });

  describe('debug_getRawReceipts', async function () {
    beforeEach(() => {
      sinon.restore();
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should return an empty array if block not found', async function () {
        sinon.stub(debugService['blockService'], 'getRawReceipts').resolves([]);
        const result = await debugService.getRawReceipts('0x1234', requestDetails);
        expect(result).to.be.an('array').with.lengthOf(0);
      });

      it('should return an empty array if no receipts are found', async function () {
        sinon.stub(debugService['blockService'], 'getRawReceipts').resolves([]);
        const result = await debugService.getRawReceipts('0x32026E', requestDetails);
        expect(result).to.be.an('array').with.lengthOf(0);
      });

      it('should return raw receipts that match pre-captured debug_getRawReceipts payload for block 0x23592c0 from Monad Quicknode RPC', async function () {
        const expectedRawReceipts = [
          '0xf901c50180b9010000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000000000400000000000000000000200000000000000000000000000000000000000000002000000000008000000000000000000000000020000000000000000000000000000000000000010000000000000000000000000000000000004000000000000000000400000000000000000000000000000000000000000000000000004000000010000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000f8bef8bc940000000000000000000000000000000000001000f863a03a420a01486b6b28d6ae89c51f5c3bde3e0e74eecbb646a0c481ccba3aae3754a00000000000000000000000000000000000000000000000000000000000000056a00000000000000000000000006f49a8f621353f12378d0046e7d7e4b9b249dc9eb840000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002e6',
          '0x02f90241018303a980b9010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000042000000000000000000f90136f89994368ee51e47a594fe1e9908b48228748a30bc7ca4e1a0f36866d965ee70c8632ff558f5cf8d41ee9ca1d0d0bc7700786e57be60747390b8600000000000000000000000000000000000000000000000000000003fb482bae245544800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000069208301f89994368ee51e47a594fe1e9908b48228748a30bc7ca4e1a0f36866d965ee70c8632ff558f5cf8d41ee9ca1d0d0bc7700786e57be60747390b860000000000000000000000000000000000000000000000000000007a4dfeb5fe242544300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000069208301',
        ];

        sinon.stub(debugService['blockService'], 'getRawReceipts').resolves(expectedRawReceipts);
        const result = await debugService.getRawReceipts('0x23592c0', requestDetails);

        expect(result).to.not.be.null;
        expect(result).to.have.lengthOf(2);
        expect(result).to.deep.equal(expectedRawReceipts);
      });

      ['earliest', 'latest', 'pending', 'finalized', 'safe'].forEach((blockTag) => {
        const expectedRawReceipts = ['0x1234', '0x5678'];

        it(`should return receipts if block tag ${blockTag} is passed`, async function () {
          sinon.stub(debugService['blockService'], 'getRawReceipts').resolves(expectedRawReceipts);
          const result = await debugService.getRawReceipts(blockTag, requestDetails);
          expect(result).to.be.an('array').with.lengthOf(2);
          expect(result).to.deep.equal(expectedRawReceipts);
        });
      });
    });

    [undefined, false].forEach((debugApiEnabled) =>
      withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: debugApiEnabled }, () => {
        it('should throw UNSUPPORTED_METHOD', async function () {
          await RelayAssertions.assertRejection(
            predefined.UNSUPPORTED_METHOD,
            debugService.getRawReceipts,
            true,
            debugService,
            ['0x1234'],
          );
        });
      }),
    );
  });

  describe('debug_getRawTransaction', async function () {
    const txHash = '0xb7a433b014684558d4154c73de3ed360bd5867725239938c2143acb7a76bca82';

    // A type 2 (EIP-1559) transaction as returned by eth_getTransactionByHash
    const mockTransaction1559 = {
      blockHash: '0xa4c97b684587a2f1fc42e14ae743c336b97c58f752790482d12e44919f2ccb06',
      blockNumber: '0x29c',
      chainId: '0x12a',
      from: '0xc37f417fa09933335240fca72dd257bfbde9c275',
      gas: '0x493e0',
      gasPrice: '0x47',
      hash: txHash,
      input: '0x01',
      nonce: '0x0',
      r: '0x617a994b794b634a59c000341b656be0fce142647de35c64d719b9a06b92506a',
      s: '0x5033c9fe6227db7545e5bdc7133e36df4b49171b9c00cd3cc4e6f984c850d3e1',
      to: '0x0000000000000000000000000000000000000409',
      transactionIndex: '0x0',
      type: '0x2',
      v: '0x1',
      value: '0x0',
      maxFeePerGas: '0x47',
      maxPriorityFeePerGas: '0x47',
      accessList: [],
      yParity: '0x1',
    };

    // A type 0 (legacy) transaction
    const mockTransactionLegacy = {
      blockHash: '0xa4c97b684587a2f1fc42e14ae743c336b97c58f752790482d12e44919f2ccb06',
      blockNumber: '0x29c',
      chainId: '0x12a',
      from: '0xc37f417fa09933335240fca72dd257bfbde9c275',
      gas: '0x493e0',
      gasPrice: '0x47',
      hash: txHash,
      input: '0x01',
      nonce: '0x0',
      r: '0x617a994b794b634a59c000341b656be0fce142647de35c64d719b9a06b92506a',
      s: '0x5033c9fe6227db7545e5bdc7133e36df4b49171b9c00cd3cc4e6f984c850d3e1',
      to: '0x0000000000000000000000000000000000000409',
      transactionIndex: '0x0',
      type: '0x0',
      v: '0x277',
      value: '0x0',
    };

    // Synthetic transaction (from createTransactionFromLog — has empty r/s)
    const mockSyntheticTransaction = {
      blockHash: '0xa4c97b684587a2f1fc42e14ae743c336b97c58f752790482d12e44919f2ccb06',
      blockNumber: '0x29c',
      chainId: '0x12a',
      from: '0x0000000000000000000000000000000000000409',
      gas: '0x3d090',
      gasPrice: '0xfe',
      hash: txHash,
      input: '0x0000000000000000',
      nonce: '0x0',
      r: '0x',
      s: '0x',
      to: '0x0000000000000000000000000000000000000409',
      transactionIndex: '0x0',
      type: '0x0',
      v: '0x0',
      value: '0x0',
      maxFeePerGas: '0x0',
      maxPriorityFeePerGas: '0x0',
      accessList: [],
      yParity: '0x0',
    };

    afterEach(() => {
      sinon.restore();
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: undefined }, () => {
      it('should throw UNSUPPORTED_METHOD when DEBUG_API_ENABLED is undefined', async function () {
        await RelayAssertions.assertRejection(
          predefined.UNSUPPORTED_METHOD,
          debugService.getRawTransaction,
          true,
          debugService,
          [txHash, requestDetails],
        );
      });
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: false }, () => {
      it('should throw UNSUPPORTED_METHOD when DEBUG_API_ENABLED is false', async function () {
        await RelayAssertions.assertRejection(
          predefined.UNSUPPORTED_METHOD,
          debugService.getRawTransaction,
          true,
          debugService,
          [txHash, requestDetails],
        );
      });
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      it('should return "0x" when transaction is not found', async function () {
        sinon.stub(debugService['transactionService'], 'getTransactionByHash').resolves(null);
        const result = await debugService.getRawTransaction(txHash, requestDetails);
        expect(result).to.equal('0x');
      });

      it('should return a value that can be decoded back to the original transaction fields', async function () {
        sinon.stub(debugService['transactionService'], 'getTransactionByHash').resolves(mockTransaction1559);
        const result = await debugService.getRawTransaction(txHash, requestDetails);

        // Decode the RLP back using ethers to verify round-trip
        const decoded = ethers.Transaction.from(result);
        expect(decoded.to?.toLowerCase()).to.equal(mockTransaction1559.to.toLowerCase());
        expect(decoded.nonce).to.equal(parseInt(mockTransaction1559.nonce, 16));
        expect(decoded.type).to.equal(parseInt(mockTransaction1559.type, 16));
        expect(decoded.data).to.equal(mockTransaction1559.input);
        expect(decoded.value).to.equal(BigInt(mockTransaction1559.value));
        expect(decoded.chainId).to.equal(BigInt(mockTransaction1559.chainId));
      });

      it('should return a value that can be decoded back for a legacy transaction', async function () {
        sinon.stub(debugService['transactionService'], 'getTransactionByHash').resolves(mockTransactionLegacy);
        const result = await debugService.getRawTransaction(txHash, requestDetails);

        const decoded = ethers.Transaction.from(result);
        expect(decoded.to?.toLowerCase()).to.equal(mockTransactionLegacy.to.toLowerCase());
        expect(decoded.nonce).to.equal(parseInt(mockTransactionLegacy.nonce, 16));
        expect(decoded.type).to.equal(0);
        expect(decoded.gasPrice).to.equal(BigInt(mockTransactionLegacy.gasPrice));
      });

      it('should return a value that can be decoded back for a synthetic transaction', async function () {
        sinon.stub(debugService['transactionService'], 'getTransactionByHash').resolves(mockSyntheticTransaction);
        const result = await debugService.getRawTransaction(txHash, requestDetails);

        const decoded = ethers.Transaction.from(result);
        expect(decoded.to?.toLowerCase()).to.equal(mockSyntheticTransaction.to.toLowerCase());
        expect(decoded.nonce).to.equal(parseInt(mockSyntheticTransaction.nonce, 16));
        expect(decoded.type).to.equal(0);
        expect(decoded.data).to.equal(mockSyntheticTransaction.input);
        expect(decoded.value).to.equal(BigInt(mockSyntheticTransaction.value));
        expect(decoded.chainId).to.equal(BigInt(mockSyntheticTransaction.chainId));
        expect(decoded.maxFeePerGas).to.be.null;
        expect(decoded.maxPriorityFeePerGas).to.be.null;
        expect(decoded.signature).to.be.null;
      });
    });
  });

  describe('prestateFromContractState', async function () {
    const mockTimestamp = '1696438011.462526383';
    const contractId = '0.0.1033';
    const accountId = '0.0.1016';
    const contractEvmAddress = '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b';
    const accountEvmAddress = '0xc37f417fa09933335240fca72dd257bfbde9c275';
    const contractAddress = '0x0000000000000000000000000000000000000409';
    const accountAddress = '0x00000000000000000000000000000000000003f8';

    const actionsResponseMock = [
      makeCreateAction({
        caller: accountId,
        caller_type: 'ACCOUNT',
        from: accountAddress,
        recipient: contractId,
        to: contractAddress,
        timestamp: mockTimestamp,
        index: 0,
      }),
      makeCreateAction({
        call_depth: 1,
        caller: contractId,
        caller_type: 'CONTRACT',
        from: contractAddress,
        recipient: '0.0.1034',
        to: '0x000000000000000000000000000000000000040a',
        timestamp: mockTimestamp,
        index: 1,
      }),
    ];

    const contractEntityMock = {
      type: constants.TYPE_CONTRACT,
      entity: {
        contract_id: contractId,
        evm_address: contractEvmAddress,
        runtime_bytecode: '0x608060405234801561001057600080fd5b50600436106100415760003560e01c8063',
        nonce: 1,
      },
    } as unknown as { type: string; entity: IMirrorNodeEntity };

    const accountEntityMock = {
      type: constants.TYPE_ACCOUNT,
      entity: {
        evm_address: accountEvmAddress,
        ethereum_nonce: 2,
        balance: {
          balance: 100_000_000,
        },
      },
    } as unknown as { type: string; entity: IMirrorNodeEntity };

    const contractBalanceMock = {
      balances: [
        {
          account: contractId,
          balance: 200_000_000,
        },
      ],
    } as unknown as IAccountBalancesPage;

    const otherContractId = '0.0.1034';
    const otherContractEvmAddress = '0x000000000000000000000000000000000000040a';

    const writtenSlot = '0x0000000000000000000000000000000000000000000000000000000000000001';
    const readSlot = '0x0000000000000000000000000000000000000000000000000000000000000002';
    const zeroSlot = '0x0000000000000000000000000000000000000000000000000000000000000003';
    const valueBefore = '0x000000000000000000000000000000000000000000000000000000000000000a';
    const valueAfter = '0x000000000000000000000000000000000000000000000000000000000000000b';

    const makeStateChange = (
      overrides: Partial<MirrorNodeContractResultStateChange>,
    ): MirrorNodeContractResultStateChange => ({
      address: contractEvmAddress,
      contract_id: contractId,
      slot: writtenSlot,
      value_read: valueBefore,
      value_written: valueAfter,
      ...overrides,
    });

    // A written slot, a slot that was only read, a zero-valued slot, and a slot of another contract
    const stateChangesMock: MirrorNodeContractResultStateChange[] = [
      makeStateChange({}),
      makeStateChange({ slot: readSlot, value_written: null }),
      makeStateChange({ slot: zeroSlot, value_read: constants.ZERO_HEX_32_BYTE }),
      makeStateChange({ address: otherContractEvmAddress, contract_id: otherContractId, slot: readSlot }),
    ];

    const contractResultMock = { result: 'SUCCESS', state_changes: stateChangesMock };

    const expectedResult = {
      [contractEvmAddress]: {
        balance: '0x1bc16d674ec80000', // 2 hbar in weibars
        nonce: 1,
        code: '0x608060405234801561001057600080fd5b50600436106100415760003560e01c8063',
        storage: {
          [writtenSlot]: valueBefore,
          [readSlot]: valueBefore,
          [zeroSlot]: constants.ZERO_HEX_32_BYTE,
        },
      },
      [accountEvmAddress]: {
        balance: '0xde0b6b3a7640000', // 1 hbar in weibars
        nonce: 2,
        code: '0x',
        storage: {},
      },
    };

    beforeEach(() => {
      sinon.restore();
      restMock.reset();
      web3Mock.reset();
      cacheService.clear();
    });

    withOverriddenEnvsInMochaTest({ DEBUG_API_ENABLED: true }, () => {
      const contractMock = contractEntityMock.entity as IMirrorNodeContract;
      const accountMock = accountEntityMock.entity as IAccountInfo;

      // Stubs the contract and account lookups; any other address is not found
      const stubEntityLookups = (
        contract: IMirrorNodeContract | null = contractMock,
        account: IAccountInfo | null = accountMock,
      ): { getContractStub: sinon.SinonStub; getAccountStub: sinon.SinonStub } => {
        const getContractStub = sinon
          .stub(mirrorNodeInstance, 'getContract')
          .callsFake(async (address) => (address === contractAddress ? contract : null));

        const getAccountStub = sinon
          .stub(mirrorNodeInstance, 'getAccount')
          .callsFake(async (address) => (address === accountAddress ? account : null));

        return { getContractStub, getAccountStub };
      };

      // Stubs the lookups of the two accounts of `actionsResponseMock`
      const stubAccountLookups = (): void => {
        stubEntityLookups();

        sinon
          .stub(mirrorNodeInstance, 'getBalanceAtTimestamp')
          .withArgs(contractId, sinon.match.any, sinon.match.any)
          .resolves(contractBalanceMock);
      };

      it('should fetch and format prestate data for a transaction', async function () {
        sinon
          .stub(mirrorNodeInstance, 'getContractsResultsActions')
          .withArgs(transactionHash, sinon.match.any)
          .resolves(actionsResponseMock);

        const getContractResultStub = sinon
          .stub(mirrorNodeInstance, 'getContractResultWithRetry')
          .resolves(contractResultMock);

        stubAccountLookups();

        const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

        expect(result).to.deep.equal(expectedResult);
        expect(getContractResultStub.calledOnce).to.be.true;
      });

      describe('storage from the state changes', async function () {
        const traceWithStateChanges = async (
          stateChanges: MirrorNodeContractResultStateChange[] | undefined,
        ): Promise<EntityTraceStateMap> => {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves(actionsResponseMock);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves({ result: 'SUCCESS', state_changes: stateChanges });

          stubAccountLookups();

          return debugService.prestateFromContractState(transactionHash, requestDetails);
        };

        it('should return only the slots the transaction touched on the contract', async function () {
          const result = await traceWithStateChanges(stateChangesMock);

          expect(result[contractEvmAddress].storage).to.deep.equal({
            [writtenSlot]: valueBefore,
            [readSlot]: valueBefore,
            [zeroSlot]: constants.ZERO_HEX_32_BYTE,
          });
        });

        it('should return the value before the transaction, not the written one', async function () {
          const result = await traceWithStateChanges([makeStateChange({})]);

          expect(result[contractEvmAddress].storage).to.deep.equal({ [writtenSlot]: valueBefore });
        });

        it('should return a 32-byte zero for a slot without a value read', async function () {
          const result = await traceWithStateChanges([makeStateChange({ value_read: null })]);

          expect(result[contractEvmAddress].storage).to.deep.equal({ [writtenSlot]: constants.ZERO_HEX_32_BYTE });
        });

        it('should return an empty storage for a contract with no touched slot', async function () {
          const result = await traceWithStateChanges([
            makeStateChange({ address: otherContractEvmAddress, contract_id: otherContractId }),
          ]);

          expect(result[contractEvmAddress].storage).to.deep.equal({});
        });

        it('should return an empty storage when the transaction has no state changes', async function () {
          const result = await traceWithStateChanges([]);

          expect(result[contractEvmAddress].storage).to.deep.equal({});
        });

        it('should return an empty storage when the contract result has no state changes field', async function () {
          const result = await traceWithStateChanges(undefined);

          expect(result[contractEvmAddress].storage).to.deep.equal({});
        });

        it('should not request the contract state', async function () {
          await traceWithStateChanges(stateChangesMock);

          const stateRequests = restMock.history.get.filter((request) => request.url?.includes('/state'));

          expect(stateRequests).to.be.empty;
        });

        it('should fetch the contract result by hash when the given one is from the block list', async function () {
          const getContractResultStub = sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves(contractResultMock);

          stubAccountLookups();

          // An entry of the block's contract results list has no state changes
          const contractResultFromList = { result: 'SUCCESS', hash: transactionHash } as MirrorNodeContractResult;

          const result = await debugService.prestateFromContractState(
            transactionHash,
            requestDetails,
            actionsResponseMock,
            contractResultFromList,
          );

          expect(result).to.deep.equal(expectedResult);
          expect(getContractResultStub.calledOnce).to.be.true;
          expect(getContractResultStub.firstCall.args).to.deep.equal([
            mirrorNodeInstance.getContractResult.name,
            [transactionHash, requestDetails],
          ]);
        });

        it('should not fetch the contract result again when the given one has the state changes', async function () {
          const getContractResultStub = sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry');

          stubAccountLookups();

          const result = await debugService.prestateFromContractState(
            transactionHash,
            requestDetails,
            actionsResponseMock,
            contractResultMock as MirrorNodeContractResultDetails,
          );

          expect(result).to.deep.equal(expectedResult);
          expect(getContractResultStub.called).to.be.false;
        });
      });

      describe('contracts created by the transaction', async function () {
        const traceWithCreatedContracts = async (createdContractIds: string[]): Promise<EntityTraceStateMap> => {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves(actionsResponseMock);
          sinon
            .stub(mirrorNodeInstance, 'getContractResultWithRetry')
            .resolves({ ...contractResultMock, created_contract_ids: createdContractIds });

          stubAccountLookups();

          return debugService.prestateFromContractState(transactionHash, requestDetails);
        };

        it('should leave out a contract the transaction created', async function () {
          const result = await traceWithCreatedContracts([contractId]);

          expect(result).to.not.have.property(contractEvmAddress);
        });

        it('should still return the other accounts of the transaction', async function () {
          const result = await traceWithCreatedContracts([contractId]);

          expect(result).to.deep.equal({ [accountEvmAddress]: expectedResult[accountEvmAddress] });
        });

        it('should return a contract that another contract ID was created for', async function () {
          const result = await traceWithCreatedContracts([otherContractId]);

          expect(result).to.deep.equal(expectedResult);
        });

        it('should not fetch the balance of a created contract', async function () {
          await traceWithCreatedContracts([contractId]);

          const getBalanceAtTimestampStub = mirrorNodeInstance.getBalanceAtTimestamp as sinon.SinonStub;

          expect(getBalanceAtTimestampStub.called).to.be.false;
        });

        it('should leave out a created contract when the contract result is from the block list', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves(contractResultMock);

          stubAccountLookups();

          const contractResultFromList = {
            result: 'SUCCESS',
            hash: transactionHash,
            created_contract_ids: [contractId],
          } as MirrorNodeContractResult;

          const result = await debugService.prestateFromContractState(
            transactionHash,
            requestDetails,
            actionsResponseMock,
            contractResultFromList,
          );

          expect(result).to.deep.equal({ [accountEvmAddress]: expectedResult[accountEvmAddress] });
        });
      });

      it('should return cached results when available', async function () {
        // Create stubs that return expected data AND track calls
        const getContractsResultsActionsStub = sinon
          .stub(mirrorNodeInstance, 'getContractsResultsActions')
          .withArgs(transactionHash, sinon.match.any)
          .resolves(actionsResponseMock);

        sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves(contractResultMock);

        const { getContractStub, getAccountStub } = stubEntityLookups();

        const getBalanceAtTimestampStub = sinon
          .stub(mirrorNodeInstance, 'getBalanceAtTimestamp')
          .withArgs(contractId, sinon.match.any, sinon.match.any)
          .resolves(contractBalanceMock);

        // First call should fetch from API
        const firstResult = await debugService.prestateFromContractState(transactionHash, requestDetails);

        // Verify the first result is correct
        expect(firstResult).to.deep.equal(expectedResult);

        // Verify that the methods were called during the first request
        expect(getContractsResultsActionsStub.called).to.be.true;
        expect(getContractStub.called).to.be.true;
        expect(getAccountStub.called).to.be.true;

        // Reset call counts for the stubs
        getContractsResultsActionsStub.resetHistory();
        getContractStub.resetHistory();
        getAccountStub.resetHistory();
        getBalanceAtTimestampStub.resetHistory();

        // Second call should use cache
        const secondResult = await debugService.prestateFromContractState(transactionHash, requestDetails);

        // Results should be identical
        expect(secondResult).to.deep.equal(firstResult);

        // Verify that the methods were NOT called during the second request
        expect(getContractsResultsActionsStub.called).to.be.false;
        expect(getContractStub.called).to.be.false;
        expect(getAccountStub.called).to.be.false;
        expect(getBalanceAtTimestampStub.called).to.be.false;
      });

      it('should handle empty actions array', async function () {
        // Set up empty actions response
        sinon
          .stub(mirrorNodeInstance, 'getContractsResultsActions')
          .withArgs(transactionHash, sinon.match.any)
          .resolves([]);

        // Mock contract result (returns SUCCESS so not a pre-execution failure)
        sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves({ result: 'SUCCESS' });

        // Mock logs call to return empty array (no synthetic transaction)
        restMock
          .onGet(`contracts/results/logs?transaction.hash=${transactionHash}&limit=100&order=asc`)
          .reply(200, JSON.stringify({ logs: [] }));

        const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

        expect(result).to.deep.equal({});
      });

      it('should return empty array when the transaction hash is not found', async function () {
        // Create a separate DebugImpl instance just for this test
        const isolatedDebugService = new DebugImpl(
          mirrorNodeInstance,
          logger,
          cacheService,
          ConfigService.get('CHAIN_ID'),
          hapiServiceInstance,
          transactionPoolService,
          lockService,
          registry,
          transactionTracingService,
        );

        // Mock the API calls for actions and contract result to return 404
        restMock.onGet(`contracts/results/${nonExistentTransactionHash}/actions`).reply(
          404,
          JSON.stringify({
            _status: {
              messages: [{ message: 'Not found' }],
            },
          }),
        );

        restMock.onGet(`contracts/results/${nonExistentTransactionHash}?hbar=false`).reply(
          404,
          JSON.stringify({
            _status: {
              messages: [{ message: 'Not found' }],
            },
          }),
        );

        // Mock logs call to return empty array (no synthetic transaction)
        restMock
          .onGet(`contracts/results/logs?transaction.hash=${nonExistentTransactionHash}&limit=100&order=asc`)
          .reply(200, JSON.stringify({ logs: [] }));

        // Make sure no sinon stubs interfere
        const getContractsResultsActionsStub = sinon.stub(mirrorNodeInstance, 'getContractsResultsActions');
        getContractsResultsActionsStub.callThrough(); // Let it use the original method which will hit the mock

        // The test should now properly throw the expected error
        await expect(
          isolatedDebugService.prestateFromContractState(nonExistentTransactionHash, requestDetails),
        ).to.be.rejectedWith('Failed to retrieve transaction information');
      });

      describe('a failed account lookup', async function () {
        const lookupError = new Error('Failed to look up the entity');
        const balanceError = new Error('Failed to fetch the balance');
        const cacheKey = `${constants.CACHE_KEY.PRESTATE_TRACER}_${transactionHash}`;

        beforeEach(() => {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves(actionsResponseMock);
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves(contractResultMock);
        });

        const stubFailingContractLookup = (): void => {
          const { getContractStub } = stubEntityLookups();

          getContractStub.rejects(lookupError);
          sinon.stub(mirrorNodeInstance, 'getBalanceAtTimestamp').resolves(contractBalanceMock);
        };

        const stubFailingAccountLookup = (): void => {
          const { getAccountStub } = stubEntityLookups();

          getAccountStub.rejects(lookupError);
          sinon.stub(mirrorNodeInstance, 'getBalanceAtTimestamp').resolves(contractBalanceMock);
        };

        const stubFailingBalanceFetch = (): void => {
          stubEntityLookups();

          sinon.stub(mirrorNodeInstance, 'getBalanceAtTimestamp').rejects(balanceError);
        };

        it('should fail when the lookup of a contract fails', async function () {
          stubFailingContractLookup();

          await expect(debugService.prestateFromContractState(transactionHash, requestDetails)).to.be.rejectedWith(
            lookupError,
          );
        });

        it('should fail when the lookup of an account fails', async function () {
          stubFailingAccountLookup();

          await expect(debugService.prestateFromContractState(transactionHash, requestDetails)).to.be.rejectedWith(
            lookupError,
          );
        });

        it('should fail when the balance fetch of a contract fails', async function () {
          stubFailingBalanceFetch();

          await expect(debugService.prestateFromContractState(transactionHash, requestDetails)).to.be.rejectedWith(
            balanceError,
          );
        });

        it('should not cache the prestate when the lookup of a contract fails', async function () {
          stubFailingContractLookup();

          await expect(debugService.prestateFromContractState(transactionHash, requestDetails)).to.be.rejected;

          const cached = await cacheService.getAsync(cacheKey, 'test');

          expect(cached).to.be.null;
        });

        it('should not cache the prestate when the lookup of an account fails', async function () {
          stubFailingAccountLookup();

          await expect(debugService.prestateFromContractState(transactionHash, requestDetails)).to.be.rejected;

          const cached = await cacheService.getAsync(cacheKey, 'test');

          expect(cached).to.be.null;
        });

        it('should not cache the prestate when the balance fetch of a contract fails', async function () {
          stubFailingBalanceFetch();

          await expect(debugService.prestateFromContractState(transactionHash, requestDetails)).to.be.rejected;

          const cached = await cacheService.getAsync(cacheKey, 'test');

          expect(cached).to.be.null;
        });

        it('should return the whole prestate on the next call after a failed one', async function () {
          stubFailingBalanceFetch();

          await expect(debugService.prestateFromContractState(transactionHash, requestDetails)).to.be.rejected;

          (mirrorNodeInstance.getBalanceAtTimestamp as sinon.SinonStub).resolves(contractBalanceMock);

          const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

          expect(result).to.deep.equal(expectedResult);
        });
      });

      describe('entity lookups', async function () {
        beforeEach(() => {
          sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves(contractResultMock);
          sinon.stub(mirrorNodeInstance, 'getBalanceAtTimestamp').resolves(contractBalanceMock);
        });

        it('should look a contract up as a contract, at the timestamp of the action', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves(actionsResponseMock);
          const { getContractStub } = stubEntityLookups();

          await debugService.prestateFromContractState(transactionHash, requestDetails);

          expect(getContractStub.calledWith(contractAddress, requestDetails, 1, mockTimestamp)).to.be.true;
          expect(getContractStub.calledWith(accountAddress)).to.be.false;
        });

        it('should look an account up as an account, at the timestamp of the action', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves(actionsResponseMock);
          const { getAccountStub } = stubEntityLookups();

          await debugService.prestateFromContractState(transactionHash, requestDetails);

          expect(
            getAccountStub.calledWith(
              accountAddress,
              requestDetails,
              { timestamp: mockTimestamp, transactions: false },
              1,
            ),
          ).to.be.true;
          expect(getAccountStub.calledWith(contractAddress)).to.be.false;
        });

        it('should skip a contract that is not found and return the rest', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves(actionsResponseMock);
          stubEntityLookups(null);

          const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

          expect(result).to.deep.equal({ [accountEvmAddress]: expectedResult[accountEvmAddress] });
        });

        it('should skip an account that is not found and return the rest', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves(actionsResponseMock);
          stubEntityLookups(contractMock, null);

          const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

          expect(result).to.deep.equal({ [contractEvmAddress]: expectedResult[contractEvmAddress] });
        });

        it('should skip an address that is neither a contract nor an account without a lookup', async function () {
          const tokenAddress = '0x00000000000000000000000000000000000004d2';
          const tokenAction = makeCreateAction({
            from: accountAddress,
            to: tokenAddress,
            recipient_type: constants.TYPE_TOKEN,
            timestamp: mockTimestamp,
          });

          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([tokenAction]);
          const { getContractStub, getAccountStub } = stubEntityLookups();

          const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

          expect(result).to.deep.equal({ [accountEvmAddress]: expectedResult[accountEvmAddress] });
          expect(getContractStub.calledWith(tokenAddress)).to.be.false;
          expect(getAccountStub.calledWith(tokenAddress)).to.be.false;
        });

        it('should not use the lookup that treats a failure as not found', async function () {
          sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves(actionsResponseMock);
          stubEntityLookups();
          const resolveEntityTypeSpy = sinon.spy(mirrorNodeInstance, 'resolveEntityType');

          await debugService.prestateFromContractState(transactionHash, requestDetails);

          expect(resolveEntityTypeSpy.called).to.be.false;
        });
      });

      it('should handle entities without EVM address', async function () {
        sinon
          .stub(mirrorNodeInstance, 'getContractsResultsActions')
          .withArgs(transactionHash, sinon.match.any)
          .resolves(actionsResponseMock);

        // Mock contract result (returns SUCCESS so not a pre-execution failure)
        sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves({ result: 'SUCCESS' });

        // The contract type models a missing EVM address as absent; the payload uses `null`.
        stubEntityLookups({ ...contractMock, evm_address: null } as unknown as IMirrorNodeContract);

        sinon
          .stub(mirrorNodeInstance, 'getBalanceAtTimestamp')
          .withArgs(sinon.match.any, sinon.match.any, sinon.match.any)
          .resolves(contractBalanceMock);

        const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

        expect(Object.keys(result)).to.have.lengthOf(1);
        expect(result).to.have.property(accountEvmAddress);

        expect(result[accountEvmAddress]).to.deep.equal({
          balance: '0xde0b6b3a7640000',
          nonce: 2,
          code: '0x',
          storage: {},
        });
      });
    });
  });

  describe('prestate endpoint and fallback', async function () {
    const prestatePath = `contracts/results/${transactionHash}/prestate?code=true&storage=true&diff=false`;
    const fullParams = { code: true, storage: true, diff: false };
    const contractEvmAddress = '0x637a6a8e5a69c087c24983b05261f63f64ed7e9b';
    const slot = '0x0000000000000000000000000000000000000000000000000000000000000001';
    const value = '0x0000000000000000000000000000000000000000000000000000000000000024';

    const prestateResponse = {
      pre: [
        {
          address: contractEvmAddress,
          balance: 100,
          code: '0x6080604052',
          nonce: 3,
          storage: { [slot]: value },
        },
      ],
    };

    const mappedPrestate = {
      [contractEvmAddress]: {
        balance: '0xe8d4a51000',
        nonce: 3,
        code: '0x6080604052',
        storage: { [slot]: value },
      },
    };

    beforeEach(() => {
      sinon.restore();
      web3Mock.reset();
      restMock.reset();
    });

    describe('prestateFromEndpoint', async function () {
      it('should return the response of the endpoint', async function () {
        web3Mock.onGet(prestatePath).reply(200, JSON.stringify(prestateResponse));

        const result = await debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams);

        expect(result).to.deep.equal(prestateResponse);
      });

      it('should serve a repeated trace from the cache', async function () {
        web3Mock.onGet(prestatePath).reply(200, JSON.stringify(prestateResponse));

        await debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams);
        await debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams);

        expect(web3Mock.history.get.filter((call) => call.url === prestatePath)).to.have.lengthOf(1);
      });

      it('should return null when the transaction has no prestate', async function () {
        web3Mock.onGet(prestatePath).reply(404, JSON.stringify({ _status: { messages: [{ message: 'Not found' }] } }));

        const result = await debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams);

        expect(result).to.be.null;
      });

      // A disabled endpoint stays disabled until someone changes the mirror node config, so it is remembered.
      it('should stop requesting the endpoint after a 501', async function () {
        web3Mock.onGet(prestatePath).reply(501, JSON.stringify({ _status: { messages: [{ message: 'Disabled' }] } }));
        const disabledMessage = 'The mirror node prestate endpoint is disabled on this network';

        await expect(debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams)).to.be.rejectedWith(
          disabledMessage,
        );
        await expect(debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams)).to.be.rejectedWith(
          disabledMessage,
        );

        expect(web3Mock.history.get.filter((call) => call.url === prestatePath)).to.have.lengthOf(1);
      });

      // Anything else is transient - remembering it would hold the relay on the fallback after a recovery.
      [429, 503].forEach((statusCode) => {
        it(`should keep requesting the endpoint after a ${statusCode}`, async function () {
          web3Mock
            .onGet(prestatePath)
            .reply(statusCode, JSON.stringify({ _status: { messages: [{ message: 'Transient' }] } }));

          await expect(
            debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams),
          ).to.be.rejected.and.eventually.have.property('statusCode', statusCode);
          await expect(
            debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams),
          ).to.be.rejected.and.eventually.have.property('statusCode', statusCode);

          expect(web3Mock.history.get.filter((call) => call.url === prestatePath)).to.have.lengthOf(2);
        });
      });
    });

    describe('prestateTracer', async function () {
      it('should return the endpoint result without touching the fallback', async function () {
        web3Mock.onGet(prestatePath).reply(200, JSON.stringify(prestateResponse));
        const fallbackStub = sinon.stub(debugService, 'prestateFromContractState');

        const result = await debugService.prestateTracer(transactionHash, {}, requestDetails);

        expect(result).to.deep.equal(mappedPrestate);
        expect(fallbackStub.called).to.be.false;
      });

      describe('a balance above 2^53 tinybars', async function () {
        const tinybars = '4999999999999999999';
        const expectedBalance = numberTo0x(BigInt(tinybars) * BigInt(constants.TINYBAR_TO_WEIBAR_COEF));

        it('should convert it exactly', async function () {
          const body = JSON.stringify(prestateResponse).replace('"balance":100', `"balance":${tinybars}`);
          web3Mock.onGet(prestatePath).reply(200, body);

          const result = (await debugService.prestateTracer(
            transactionHash,
            {},
            requestDetails,
          )) as EntityTraceStateMap;

          expect(result[contractEvmAddress].balance).to.equal(expectedBalance);
        });

        it('should convert it exactly when read back from the cache as a string', async function () {
          const cached = { pre: [{ ...prestateResponse.pre[0], balance: tinybars }] };
          await cacheService.set(
            `${constants.CACHE_KEY.PRESTATE_ENDPOINT_RESPONSE}_${transactionHash}_true_true_false`,
            cached,
            'test',
          );

          const result = (await debugService.prestateTracer(
            transactionHash,
            {},
            requestDetails,
          )) as EntityTraceStateMap;

          expect(result[contractEvmAddress].balance).to.equal(expectedBalance);
          expect(web3Mock.history.get).to.be.empty;
        });
      });

      it('should return an empty endpoint result rather than falling back', async function () {
        web3Mock.onGet(prestatePath).reply(200, JSON.stringify({ pre: [] }));
        const fallbackStub = sinon.stub(debugService, 'prestateFromContractState');

        const result = await debugService.prestateTracer(transactionHash, {}, requestDetails);

        expect(result).to.deep.equal({});
        expect(fallbackStub.called).to.be.false;
      });

      [501, 404, 429, 503].forEach((statusCode) => {
        it(`should fall back to the contract state on a ${statusCode}`, async function () {
          web3Mock.onGet(prestatePath).reply(statusCode, JSON.stringify({ _status: { messages: [] } }));
          const fallbackStub = sinon.stub(debugService, 'prestateFromContractState').resolves(mappedPrestate);

          const result = await debugService.prestateTracer(transactionHash, {}, requestDetails);

          expect(result).to.deep.equal(mappedPrestate);
          expect(fallbackStub.calledOnceWithExactly(transactionHash, requestDetails)).to.be.true;
        });
      });

      it('should fall back to the contract state when the endpoint is remembered as disabled', async function () {
        await cacheService.set(constants.CACHE_KEY.PRESTATE_ENDPOINT_UNSUPPORTED, true, 'test');
        const fallbackStub = sinon.stub(debugService, 'prestateFromContractState').resolves(mappedPrestate);

        const result = await debugService.prestateTracer(transactionHash, {}, requestDetails);

        expect(result).to.deep.equal(mappedPrestate);
        expect(fallbackStub.calledOnce).to.be.true;
        expect(web3Mock.history.get).to.be.empty;
      });

      // The two sources return different storage, so neither may read what the other cached.
      it('should ignore a cached fallback result when reading the endpoint', async function () {
        const fallbackResult = { [contractEvmAddress]: { balance: '0x1', nonce: 1, code: '0x', storage: {} } };
        await cacheService.set(`${constants.CACHE_KEY.PRESTATE_TRACER}_${transactionHash}`, fallbackResult, 'test');
        web3Mock.onGet(prestatePath).reply(200, JSON.stringify(prestateResponse));

        const result = await debugService.prestateFromEndpoint(transactionHash, requestDetails, fullParams);

        expect(result).to.deep.equal(prestateResponse);
      });

      it('should ignore a cached endpoint result when reading the fallback', async function () {
        await cacheService.set(
          `${constants.CACHE_KEY.PRESTATE_ENDPOINT_RESPONSE}_${transactionHash}_true_true_false`,
          mappedPrestate,
          'test',
        );
        sinon.stub(mirrorNodeInstance, 'getContractsResultsActions').resolves([]);
        sinon.stub(mirrorNodeInstance, 'getContractResultWithRetry').resolves({ result: 'SUCCESS' });

        const result = await debugService.prestateFromContractState(transactionHash, requestDetails);

        expect(result).to.deep.equal({});
      });
    });

    describe('prestateTracer options', async function () {
      const emptyAddress = '0x00000000000000000000000000000000000004d2';
      const emptyAccount = { balance: '0x0', nonce: 0, code: '0x', storage: {} };
      const emptyTrace = { address: emptyAddress, balance: 0, code: null, nonce: 0, storage: {} };
      const responseWithEmpty = { pre: [...prestateResponse.pre, emptyTrace] };
      const prestateWithEmpty = { ...mappedPrestate, [emptyAddress]: emptyAccount };

      const prestatePathFor = (code: boolean, storage: boolean): string =>
        `contracts/results/${transactionHash}/prestate?code=${code}&storage=${storage}&diff=false`;

      const replyWithoutCode = (): [number, string] => {
        const pre = responseWithEmpty.pre.map((trace) => ({ ...trace, code: null }));

        return [200, JSON.stringify({ pre })];
      };

      const replyWithoutStorage = (): [number, string] => {
        const pre = responseWithEmpty.pre.map((trace) => ({ ...trace, storage: null }));

        return [200, JSON.stringify({ pre })];
      };

      const requestedUrls = (): (string | undefined)[] => web3Mock.history.get.map((call) => call.url);

      describe('from the endpoint', async function () {
        it('should keep empty accounts by default', async function () {
          web3Mock.onGet(prestatePathFor(true, true)).reply(200, JSON.stringify(responseWithEmpty));

          const result = await debugService.prestateTracer(transactionHash, {}, requestDetails);

          expect(result).to.deep.equal(prestateWithEmpty);
        });

        it('should drop empty accounts with includeEmpty false', async function () {
          web3Mock.onGet(prestatePathFor(true, true)).reply(200, JSON.stringify(responseWithEmpty));

          const result = await debugService.prestateTracer(transactionHash, { includeEmpty: false }, requestDetails);

          expect(result).to.deep.equal(mappedPrestate);
        });

        it('should not request the code with disableCode', async function () {
          web3Mock.onGet(prestatePathFor(false, true)).reply(replyWithoutCode);

          const result = await debugService.prestateTracer(transactionHash, { disableCode: true }, requestDetails);

          expect(requestedUrls()).to.deep.equal([prestatePathFor(false, true)]);
          expect(result).to.deep.equal({
            [contractEvmAddress]: { balance: '0xe8d4a51000', nonce: 3, storage: { [slot]: value } },
            [emptyAddress]: { balance: '0x0', nonce: 0, storage: {} },
          });
        });

        // The empty check needs the code, so it is still requested and stripped by the relay.
        it('should request the code but omit it with disableCode and includeEmpty false', async function () {
          web3Mock.onGet(prestatePathFor(true, true)).reply(200, JSON.stringify(responseWithEmpty));
          const tracerConfig = { disableCode: true, includeEmpty: false };

          const result = await debugService.prestateTracer(transactionHash, tracerConfig, requestDetails);

          expect(requestedUrls()).to.deep.equal([prestatePathFor(true, true)]);
          expect(result).to.deep.equal({
            [contractEvmAddress]: { balance: '0xe8d4a51000', nonce: 3, storage: { [slot]: value } },
          });
        });

        it('should not request the storage with disableStorage', async function () {
          web3Mock.onGet(prestatePathFor(true, false)).reply(replyWithoutStorage);

          const result = await debugService.prestateTracer(transactionHash, { disableStorage: true }, requestDetails);

          expect(requestedUrls()).to.deep.equal([prestatePathFor(true, false)]);
          expect(result).to.deep.equal({
            [contractEvmAddress]: { balance: '0xe8d4a51000', nonce: 3, code: '0x6080604052' },
            [emptyAddress]: { balance: '0x0', nonce: 0, code: '0x' },
          });
        });

        it('should cache each code and storage combination separately', async function () {
          web3Mock.onGet(prestatePathFor(true, true)).reply(200, JSON.stringify(responseWithEmpty));
          web3Mock.onGet(prestatePathFor(true, false)).reply(replyWithoutStorage);

          const full = await debugService.prestateTracer(transactionHash, {}, requestDetails);
          const withoutStorage = await debugService.prestateTracer(
            transactionHash,
            { disableStorage: true },
            requestDetails,
          );
          const fullAgain = await debugService.prestateTracer(transactionHash, {}, requestDetails);

          expect(requestedUrls()).to.deep.equal([prestatePathFor(true, true), prestatePathFor(true, false)]);
          expect(full).to.deep.equal(prestateWithEmpty);
          expect((withoutStorage as EntityTraceStateMap)[contractEvmAddress]).to.not.have.property('storage');
          expect(fullAgain).to.deep.equal(prestateWithEmpty);
        });

        it('should share the cached result between options that request the same data', async function () {
          web3Mock.onGet(prestatePathFor(true, true)).reply(200, JSON.stringify(responseWithEmpty));

          const full = await debugService.prestateTracer(transactionHash, {}, requestDetails);
          const withoutEmpty = await debugService.prestateTracer(
            transactionHash,
            { includeEmpty: false },
            requestDetails,
          );

          expect(requestedUrls()).to.deep.equal([prestatePathFor(true, true)]);
          expect(full).to.deep.equal(prestateWithEmpty);
          expect(withoutEmpty).to.deep.equal(mappedPrestate);
        });
      });

      describe('from the fallback', async function () {
        beforeEach(() => {
          web3Mock.onGet(new RegExp('/prestate')).reply(501, JSON.stringify({ _status: { messages: [] } }));
        });

        it('should keep empty accounts by default', async function () {
          sinon.stub(debugService, 'prestateFromContractState').resolves(prestateWithEmpty);

          const result = await debugService.prestateTracer(transactionHash, {}, requestDetails);

          expect(result).to.deep.equal(prestateWithEmpty);
        });

        it('should drop empty accounts with includeEmpty false', async function () {
          sinon.stub(debugService, 'prestateFromContractState').resolves(prestateWithEmpty);

          const result = await debugService.prestateTracer(transactionHash, { includeEmpty: false }, requestDetails);

          expect(result).to.deep.equal(mappedPrestate);
        });

        it('should omit the code with disableCode', async function () {
          sinon.stub(debugService, 'prestateFromContractState').resolves(prestateWithEmpty);

          const result = await debugService.prestateTracer(transactionHash, { disableCode: true }, requestDetails);

          expect(result).to.deep.equal({
            [contractEvmAddress]: { balance: '0xe8d4a51000', nonce: 3, storage: { [slot]: value } },
            [emptyAddress]: { balance: '0x0', nonce: 0, storage: {} },
          });
        });

        it('should omit the storage with disableStorage', async function () {
          sinon.stub(debugService, 'prestateFromContractState').resolves(prestateWithEmpty);

          const result = await debugService.prestateTracer(transactionHash, { disableStorage: true }, requestDetails);

          expect(result).to.deep.equal({
            [contractEvmAddress]: { balance: '0xe8d4a51000', nonce: 3, code: '0x6080604052' },
            [emptyAddress]: { balance: '0x0', nonce: 0, code: '0x' },
          });
        });

        it('should leave the cached fallback result untouched', async function () {
          const cached = structuredClone(prestateWithEmpty);
          sinon.stub(debugService, 'prestateFromContractState').resolves(cached);
          const tracerConfig = { disableCode: true, disableStorage: true, includeEmpty: false };

          await debugService.prestateTracer(transactionHash, tracerConfig, requestDetails);

          expect(cached).to.deep.equal(prestateWithEmpty);
        });
      });
    });

    describe('diff mode', async function () {
      const diffPath = `contracts/results/${transactionHash}/prestate?code=true&storage=true&diff=true`;
      const syntheticDiffPath = `contracts/results/${syntheticTxHash}/prestate?code=true&storage=true&diff=true`;
      const newValue = '0x0000000000000000000000000000000000000000000000000000000000000025';
      const unsupportedMessage =
        'diffMode requires the mirror node prestate endpoint, which is disabled on this network';

      const diffResponse = {
        pre: prestateResponse.pre,
        post: [{ address: contractEvmAddress, balance: null, code: null, nonce: null, storage: { [slot]: newValue } }],
      };

      const expectedDiff = {
        pre: mappedPrestate,
        post: { [contractEvmAddress]: { storage: { [slot]: newValue } } },
      };

      const diffRequests = (): (string | undefined)[] =>
        web3Mock.history.get.filter((call) => call.url?.includes('diff=true')).map((call) => call.url);

      afterEach(() => {
        sinon.restore();
      });

      afterEach(() => {
        sinon.restore();
      });

      it('should return the diff from the endpoint', async function () {
        web3Mock.onGet(diffPath).reply(200, JSON.stringify(diffResponse));

        const result = await debugService.prestateTracer(transactionHash, { diffMode: true }, requestDetails);

        expect(result).to.deep.equal(expectedDiff);
      });

      it('should apply the prestateTracer options to both sides', async function () {
        web3Mock
          .onGet(`contracts/results/${transactionHash}/prestate?code=false&storage=true&diff=true`)
          .reply(200, JSON.stringify(diffResponse));

        const result = await debugService.prestateTracer(
          transactionHash,
          { diffMode: true, disableCode: true },
          requestDetails,
        );

        expect(result).to.deep.equal({
          pre: { [contractEvmAddress]: { balance: '0xe8d4a51000', nonce: 3, storage: { [slot]: value } } },
          post: { [contractEvmAddress]: { storage: { [slot]: newValue } } },
        });
      });

      it('should cache the diff apart from the prestate', async function () {
        web3Mock.onGet(prestatePath).reply(200, JSON.stringify(prestateResponse));
        web3Mock.onGet(diffPath).reply(200, JSON.stringify(diffResponse));

        const prestate = await debugService.prestateTracer(transactionHash, {}, requestDetails);
        const diff = await debugService.prestateTracer(transactionHash, { diffMode: true }, requestDetails);
        const diffAgain = await debugService.prestateTracer(transactionHash, { diffMode: true }, requestDetails);

        expect(prestate).to.deep.equal(mappedPrestate);
        expect(diff).to.deep.equal(expectedDiff);
        expect(diffAgain).to.deep.equal(expectedDiff);
        expect(diffRequests()).to.have.lengthOf(1);
      });

      it('should report a disabled endpoint as unsupported and remember it', async function () {
        web3Mock.onGet(diffPath).reply(501, JSON.stringify({ _status: { messages: [{ message: 'Disabled' }] } }));

        await expect(
          debugService.prestateTracer(transactionHash, { diffMode: true }, requestDetails),
        ).to.be.rejectedWith(unsupportedMessage);
        await expect(
          debugService.prestateTracer(transactionHash, { diffMode: true }, requestDetails),
        ).to.be.rejectedWith(unsupportedMessage);

        expect(diffRequests()).to.have.lengthOf(1);
      });

      it('should report the endpoint as unsupported when prestate mode found it disabled', async function () {
        await cacheService.set(constants.CACHE_KEY.PRESTATE_ENDPOINT_UNSUPPORTED, true, 'test');

        await expect(
          debugService.prestateTracer(transactionHash, { diffMode: true }, requestDetails),
        ).to.be.rejectedWith(unsupportedMessage);

        expect(web3Mock.history.get).to.be.empty;
      });

      // A transient failure is not the network turning the feature off, so it is neither remembered nor renamed.
      [429, 503].forEach((statusCode) => {
        it(`should pass a ${statusCode} on without remembering it`, async function () {
          web3Mock
            .onGet(diffPath)
            .reply(statusCode, JSON.stringify({ _status: { messages: [{ message: 'Transient' }] } }));

          await expect(
            debugService.prestateTracer(transactionHash, { diffMode: true }, requestDetails),
          ).to.be.rejected.and.eventually.have.property('statusCode', statusCode);

          const remembered = await cacheService.getAsync(constants.CACHE_KEY.PRESTATE_ENDPOINT_UNSUPPORTED, 'test');
          expect(remembered).to.not.be.ok;
        });
      });

      it('should never fall back to the contract state', async function () {
        web3Mock.onGet(diffPath).reply(501, JSON.stringify({ _status: { messages: [] } }));
        const fallbackStub = sinon.stub(debugService, 'prestateFromContractState');

        await expect(debugService.prestateTracer(transactionHash, { diffMode: true }, requestDetails)).to.be.rejected;

        expect(fallbackStub.called).to.be.false;
      });

      it('should return an empty diff for a synthetic transaction', async function () {
        web3Mock.onGet(syntheticDiffPath).reply(404, JSON.stringify({ _status: { messages: [] } }));
        restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [syntheticLog] }));

        const result = await debugService.prestateTracer(syntheticTxHash, { diffMode: true }, requestDetails);

        expect(result).to.deep.equal({ pre: {}, post: {} });
      });

      it('should throw RESOURCE_NOT_FOUND for a transaction the mirror node does not know', async function () {
        web3Mock.onGet(syntheticDiffPath).reply(404, JSON.stringify({ _status: { messages: [] } }));
        restMock.onGet(CONTRACT_RESULTS_LOGS_SYNTHETIC).reply(200, JSON.stringify({ logs: [] }));

        await expect(
          debugService.prestateTracer(syntheticTxHash, { diffMode: true }, requestDetails),
        ).to.be.rejectedWith('Failed to retrieve transaction information');
      });

      it('should reject diffMode on the block tracers without calling the mirror node', async function () {
        const blockStub = sinon.stub(CommonService.prototype, 'getHistoricalBlockResponse');
        const tracerObject = { tracer: TracerType.PrestateTracer, tracerConfig: { diffMode: true } };
        const blockOnlyMessage = 'diffMode is only supported by debug_traceTransaction';

        await expect(debugService.traceBlockByNumber('0x1', tracerObject, requestDetails)).to.be.rejectedWith(
          blockOnlyMessage,
        );
        await expect(
          debugService.traceBlockByHash(`0x${'a'.repeat(64)}`, tracerObject, requestDetails),
        ).to.be.rejectedWith(blockOnlyMessage);

        expect(blockStub.called).to.be.false;
      });
    });
  });
});
