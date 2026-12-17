// SPDX-License-Identifier: Apache-2.0

// External resources
import { type NestedUint8Array, RLP } from '@ethereumjs/rlp';
import { hexToBytes } from '@ethereumjs/util';
import { type TokenId, type TransactionResponse, TransferTransaction } from '@hiero-ledger/sdk';
import chai, { expect } from 'chai';
import chaiExclude from 'chai-exclude';
import { ethers } from 'ethers';

import { ConfigService } from '../../../src/config-service/services';
import { predefined } from '../../../src/relay';
import { isEmptyAccount, numberTo0x, prepend0x, strip0x, toHexString } from '../../../src/relay/formatters';
import constants, { TracerType } from '../../../src/relay/lib/constants';
import {
  type CallTracerResult,
  type EntityTraceStateMap,
  type ITransactionReceipt,
  type TraceBlockTxResult,
} from '../../../src/relay/lib/types';
import { BLOCK_NUMBER_ERROR, HASH_ERROR } from '../../../src/relay/lib/validators/constants';
import { ConfigServiceTestHelper } from '../../config-service/configServiceTestHelper';
import type MirrorClient from '../clients/mirrorClient';
import type RelayClient from '../clients/relayClient';
import type ServicesClient from '../clients/servicesClient';
import basicContractJson from '../contracts/Basic.json';
import deployerContractJson from '../contracts/Deployer.json';
import EquivalenceContractJson from '../contracts/EquivalenceContract.json';
import IHederaTokenServiceJson from '../contracts/IHederaTokenService.json';
import mockContractJson from '../contracts/MockContract.json';
import parentContractJson from '../contracts/Parent.json';
import reverterContractJson from '../contracts/Reverter.json';
import Assertions from '../helpers/assertions';
import RelayCall from '../helpers/constants';
import { Utils } from '../helpers/utils';
import { type AliasAccount } from '../types/AliasAccount';

chai.use(chaiExclude);

type BlockTrace = Omit<TraceBlockTxResult, 'result'> & { result: CallTracerResult };

interface RawBlockInfo {
  parentHash: string;
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
  logsBloom: string;
  difficulty: string;
  number: string;
  gasLimit: string;
  gasUsed: string;
  timestamp: string;
  extraData: string;
  mixHash: string;
  nonce: string;
  baseFeePerGas: string;
  withdrawalsRoot: string;
  transactions: RawBlockTransaction[];
}

/** The transaction fields compared against their RLP-decoded counterparts. */
interface RawBlockTransaction {
  to: string;
  input: string;
  nonce: string;
  value: string;
  gas: string;
  gasPrice: string;
  maxPriorityFeePerGas: string;
  maxFeePerGas: string;
  chainId: string;
  r: string;
  s: string;
  v: string;
}

describe('@debug API Acceptance Tests', function () {
  this.timeout(240 * 1000); // 240 seconds

  const accounts: AliasAccount[] = [];

  // @ts-ignore
  const {
    mirrorNode,
    relay,
    servicesNode,
  }: { mirrorNode: MirrorClient; relay: RelayClient; servicesNode: ServicesClient } = global;

  let basicContract: ethers.Contract;
  let basicContractAddress: string;
  let reverterContract: ethers.Contract;
  let reverterContractAddress: string;
  let deploymentBlockNumber: number;
  let parentContract: ethers.Contract;
  let parentContractAddress: string;
  let deployerContract: ethers.Contract;
  let deployerContractAddress: string;
  let createChildTx: ethers.ContractTransactionResponse;
  let mirrorContractDetails: { from: string };

  // Shared HTS (synthetic transaction) variables
  let htsTokenId: TokenId;
  let htsTransferTxHash: string;
  let htsTransferBlockNumber: number;
  let htsTransferBlockHash: string;
  let evmTxHash: string;

  const PURE_METHOD_CALL_DATA = '0xb2e0100c';
  const BASIC_CONTRACT_PING_CALL_DATA = '0x5c36b186';

  const DEBUG_TRACE_BLOCK_BY_NUMBER = 'debug_traceBlockByNumber';
  const DEBUG_TRACE_BLOCK_BY_HASH = 'debug_traceBlockByHash';
  const DEBUG_TRACE_TRANSACTION = 'debug_traceTransaction';
  const DEBUG_GET_RAW_BLOCK = 'debug_getRawBlock';
  const DEBUG_GET_RAW_HEADER = 'debug_getRawHeader';
  const DEBUG_GET_RAW_RECEIPTS = 'debug_getRawReceipts';

  const TRACER_CONFIGS = {
    CALL_TRACER_TOP_ONLY_FALSE: { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } },
    CALL_TRACER_TOP_ONLY: { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: true } },
    PRESTATE_TRACER: { tracer: TracerType.PrestateTracer },
    PRESTATE_TRACER_TOP_ONLY: { tracer: TracerType.PrestateTracer, tracerConfig: { onlyTopCall: true } },
    PRESTATE_TRACER_TOP_ONLY_FALSE: { tracer: TracerType.PrestateTracer, tracerConfig: { onlyTopCall: false } },
    OPCODE_LOGGER: { tracer: TracerType.OpcodeLogger },
    OPCODE_WITH_MEMORY: { tracer: TracerType.OpcodeLogger, tracerConfig: { enableMemory: true } },
    OPCODE_WITH_MEMORY_AND_STACK: {
      tracer: TracerType.OpcodeLogger,
      tracerConfig: { enableMemory: true, enableStack: true },
    },
    OPCODE_WITH_STACK: { tracer: TracerType.OpcodeLogger, tracerConfig: { disableStack: true } },
    OPCODE_WITH_STORAGE: { tracer: TracerType.OpcodeLogger, tracerConfig: { disableStorage: true } },
    OPCODE_WITH_MEMORY_AND_STORAGE: {
      tracer: TracerType.OpcodeLogger,
      tracerConfig: { enableMemory: true, disableStorage: true },
    },
  };

  before(async () => {
    const initialAccount: AliasAccount = global.accounts[0];

    const initialBalance = '10000000000';
    const neededAccounts: number = 2;
    accounts.push(
      ...(await Utils.createMultipleAliasAccounts(mirrorNode, initialAccount, neededAccounts, initialBalance)),
    );
    global.accounts.push(...accounts);

    // Deploy the Basic contract
    basicContract = await Utils.deployContract(basicContractJson.abi, basicContractJson.bytecode, accounts[0].wallet);
    basicContractAddress = basicContract.target as string;

    const basicContractTxHash = basicContract.deploymentTransaction()?.hash;
    expect(basicContractTxHash).to.not.be.null;

    const transactionReceipt = await accounts[0].wallet.provider?.getTransactionReceipt(basicContractTxHash!);
    expect(transactionReceipt).to.not.be.null;

    if (transactionReceipt) {
      deploymentBlockNumber = transactionReceipt.blockNumber;
    }

    // Deploy the Reverter contract
    reverterContract = await Utils.deployContract(
      reverterContractJson.abi,
      reverterContractJson.bytecode,
      accounts[0].wallet,
    );
    reverterContractAddress = reverterContract.target as string;

    deployerContract = await Utils.deployContract(
      deployerContractJson.abi,
      deployerContractJson.bytecode,
      accounts[0].wallet,
    );
    deployerContractAddress = deployerContract.target as string;

    // Setup HTS token for synthetic transaction tests (shared by multiple test suites)
    const tokenName = 'TestToken_Shared';
    const tokenSymbol = 'TTS';
    const initialSupply = 10000;

    const htsResult = await servicesNode.createHTS({
      tokenName,
      symbol: tokenSymbol,
      treasuryAccountId: accounts[0].accountId.toString(),
      initialSupply,
      adminPrivateKey: accounts[0].privateKey,
    });

    htsTokenId = htsResult.receipt.tokenId!;
    const htsClient = htsResult.client;

    // Associate the token with accounts[1] so it can receive transfers
    await servicesNode.associateHTSToken(accounts[1].accountId, htsTokenId, accounts[1].privateKey, htsClient);

    // Create an EVM transaction to establish block context for block-level tests
    const evmTransaction = await Utils.buildTransaction(
      relay,
      basicContractAddress,
      accounts[0].address,
      BASIC_CONTRACT_PING_CALL_DATA,
    );
    const evmReceipt = await Utils.getReceipt(relay, evmTransaction, accounts[0].wallet);
    evmTxHash = evmReceipt.transactionHash;
    htsTransferBlockNumber = parseInt(evmReceipt.blockNumber.toString());
    htsTransferBlockHash = evmReceipt.blockHash;

    // Perform a native HTS transfer (synthetic transaction)
    const transferAmount = 100;
    const transferResponse = await new TransferTransaction()
      .addTokenTransfer(htsTokenId, accounts[0].accountId, -transferAmount)
      .addTokenTransfer(htsTokenId, accounts[1].accountId, transferAmount)
      .execute(htsClient);

    // Get the consensus timestamp from the transfer
    const { executedTimestamp } = await servicesNode.getRecordResponseDetails(transferResponse);

    // Wait for mirror node to index the transaction
    await new Promise((resolve) => setTimeout(resolve, 3000));

    // Query Mirror Node to find the transaction hash for this synthetic transfer
    const logsResponse = await mirrorNode.get(`/contracts/results/logs?timestamp=${executedTimestamp}`);
    expect(logsResponse.logs).to.be.an('array').with.lengthOf.at.least(1);
    htsTransferTxHash = logsResponse.logs[0].transaction_hash;
    expect(htsTransferTxHash).to.be.a('string');
  });

  describe('debug_traceBlockByNumber', () => {
    it('should trace a block containing a contract call tx that executes CREATE2 opcode using CallTracer', async () => {
      const transaction = await Utils.buildTransaction(
        relay,
        deployerContractAddress,
        accounts[0].address,
        '0xdbb6f04a', // deployViaCreate2() selector
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
        receipt.blockNumber,
        TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
      ]);

      expect(result).to.not.be.empty;
      expect(result[0].result.calls).to.not.be.empty;
      expect(result[0].result.calls[0].type).to.equal('CREATE2');
      expect(result[0].result.calls[0].input).to.equal(mockContractJson.bytecode);
      expect(result[0].result.calls[0].output).to.equal(mockContractJson.deployedBytecode);
    });

    it('@release should trace a block containing successful transactions using CallTracer', async function () {
      // Create a transaction that will be included in the next block
      const transaction = await Utils.buildTransaction(
        relay,
        basicContractAddress,
        accounts[0].address,
        BASIC_CONTRACT_PING_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      // Get the block number from the receipt
      const blockNumber = receipt.blockNumber;

      // Call debug_traceBlockByNumber with CallTracer
      const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
        blockNumber,
        TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
      ]);

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(1);

      // Find our transaction in the result
      const txTrace = result.find((trace: BlockTrace) => trace.txHash === receipt.transactionHash);
      expect(txTrace).to.exist;
      expect(txTrace.result).to.exist;
      Assertions.validateCallTracerResult(
        txTrace.result,
        BASIC_CONTRACT_PING_CALL_DATA,
        accounts[0].address,
        basicContractAddress,
      );
    });

    it('@release should trace a block containing a failing transaction using CallTracer', async function () {
      // Create a transaction that will revert
      const transaction = await Utils.buildTransaction(
        relay,
        reverterContractAddress,
        accounts[0].address,
        PURE_METHOD_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      // Get the block number from the receipt
      const blockNumber = receipt.blockNumber;

      // Call debug_traceBlockByNumber with CallTracer
      const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
        blockNumber,
        TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
      ]);

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(1);

      // Find our transaction in the result
      const txTrace = result.find((trace: BlockTrace) => trace.txHash === receipt.transactionHash);
      Assertions.validateCallTracerResult(
        txTrace.result,
        PURE_METHOD_CALL_DATA,
        accounts[0].address,
        reverterContractAddress,
      );
      expect(txTrace.result.error).to.exist; // There should be an error field for the reverted transaction
      expect(txTrace.result.revertReason).to.exist; // There should be a revert reason
    });

    it('@release should trace a block using PrestateTracer', async function () {
      // Create a transaction that will be included in the next block
      const transaction = await Utils.buildTransaction(
        relay,
        basicContractAddress,
        accounts[0].address,
        BASIC_CONTRACT_PING_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      // Get the block number from the receipt
      const blockNumber = receipt.blockNumber;

      // Call debug_traceBlockByNumber with PrestateTracer
      const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [blockNumber, TRACER_CONFIGS.PRESTATE_TRACER]);

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(1);

      // Find our transaction in the result
      const txTrace = result.find((trace: BlockTrace) => trace.txHash === receipt.transactionHash);
      expect(txTrace).to.exist;
      expect(txTrace.result).to.exist;

      // Check that the result contains prestate information for at least the contract and sender
      const keys = Object.keys(txTrace.result);
      expect(keys.length).to.be.at.least(2);

      // For each address in the result, check it has the expected fields
      for (const address of keys) {
        const state = txTrace.result[address];
        Assertions.validatePrestateTracerResult(state);
      }
    });

    it('should ignore onlyTopCall when tracing a block with PrestateTracer', async function () {
      const transaction = await Utils.buildTransaction(
        relay,
        basicContractAddress,
        accounts[0].address,
        BASIC_CONTRACT_PING_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      const blockNumber = receipt.blockNumber;

      const topCallOnly = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
        blockNumber,
        TRACER_CONFIGS.PRESTATE_TRACER_TOP_ONLY,
      ]);
      const allCalls = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
        blockNumber,
        TRACER_CONFIGS.PRESTATE_TRACER_TOP_ONLY_FALSE,
      ]);

      expect(topCallOnly).to.deep.equal(allCalls);

      const txTrace = topCallOnly.find((trace: BlockTrace) => trace.txHash === receipt.transactionHash);

      expect(txTrace).to.exist;
      expect(Object.keys(txTrace.result).length).to.be.at.least(2);

      for (const address of Object.keys(txTrace.result)) {
        Assertions.validatePrestateTracerResult(txTrace.result[address]);
      }
    });

    it('should return an empty array for a block with no transactions', async function () {
      // Find a block with no transactions
      let currentBlockNumber = await relay.call(RelayCall.ETH_ENDPOINTS.ETH_BLOCK_NUMBER, []);

      // Convert from hex
      currentBlockNumber = parseInt(currentBlockNumber, 16);

      // Go back several blocks to find one without transactions
      let blockNumberToTest = Math.max(1, currentBlockNumber - 10);
      let block;
      let hasTransactions = true;

      while (hasTransactions && blockNumberToTest < currentBlockNumber) {
        block = await relay.call(RelayCall.ETH_ENDPOINTS.ETH_GET_BLOCK_BY_NUMBER, [
          numberTo0x(blockNumberToTest),
          false,
        ]);

        hasTransactions = block.transactions.length > 0;

        if (hasTransactions) {
          blockNumberToTest++;
        }
      }

      if (!hasTransactions) {
        // Found a block without transactions
        const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
          numberTo0x(blockNumberToTest),
          TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
        ]);

        expect(result).to.be.an('array');
        expect(result.length).to.equal(0);
      } else {
        // Skip this test if we can't find a block without transactions
        this.skip();
      }
    });

    it('should fail with INVALID_PARAMETER when given an invalid block number', async function () {
      // Invalid block number format
      await relay.callFailing(
        DEBUG_TRACE_BLOCK_BY_NUMBER,
        ['invalidBlockNumber', TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE],
        predefined.INVALID_PARAMETER(
          '0',
          'Expected 0x prefixed hexadecimal block number, or the string "latest", "earliest" or "pending"',
        ),
      );
    });

    it('should fail with INVALID_PARAMETER when given an invalid tracer configuration', async function () {
      const invalidTracerConfig = { tracer: 'InvalidTracer', tracerConfig: { onlyTopCall: false } };
      await relay.callFailing(
        DEBUG_TRACE_BLOCK_BY_NUMBER,
        [numberTo0x(deploymentBlockNumber), invalidTracerConfig],
        predefined.INVALID_PARAMETER("'tracer' for TracerConfigWrapper", 'Expected TracerType, value: InvalidTracer'),
      );
    });

    it('@release should handle CREATE transactions with to=null in trace results', async function () {
      // Just use the existing basic contract deployment to test CREATE transactions
      // The deployment block should contain a CREATE transaction
      const deploymentBlockHex = numberTo0x(deploymentBlockNumber);

      // Call debug_traceBlockByNumber for the deployment block
      const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
        deploymentBlockHex,
        TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
      ]);

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(1);

      // Find a CREATE transaction in the result (from contract deployment)
      const createTxTrace = result.find((trace: BlockTrace) => trace.result && trace.result.type === 'CREATE');
      expect(createTxTrace).to.exist;
      expect(createTxTrace.result).to.exist;

      // Verify it's a CREATE transaction with proper structure
      expect(createTxTrace.result.type).to.equal('CREATE');
      expect(createTxTrace.result.from).to.exist;
      expect(createTxTrace.result.to).to.exist;
      expect(createTxTrace.result.gas).to.exist;
      expect(createTxTrace.result.gasUsed).to.exist;
      expect(createTxTrace.result.input).to.exist;
      expect(createTxTrace.result.output).to.exist;

      // This test verifies that CREATE actions with to=null don't cause Mirror Node lookup errors
      // The main goal is that the debug_traceBlockByNumber call succeeds without throwing
      // "Invalid parameter: contractid" errors when processing CREATE transactions
    });
  });

  describe('debug_traceBlockByHash', () => {
    it('@release should trace a block by hash containing successful transactions using CallTracer', async function () {
      // Create a transaction that will be included in the next block
      const transaction = await Utils.buildTransaction(
        relay,
        basicContractAddress,
        accounts[0].address,
        BASIC_CONTRACT_PING_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      // Get the block hash from the receipt
      const blockHash = receipt.blockHash;

      // Call debug_traceBlockByHash with CallTracer
      const result = await relay.call(DEBUG_TRACE_BLOCK_BY_HASH, [
        blockHash,
        TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
      ]);

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(1);

      // Find our transaction in the result
      const txTrace = result.find((trace: BlockTrace) => trace.txHash === receipt.transactionHash);
      expect(txTrace).to.exist;
      expect(txTrace.result).to.exist;
      Assertions.validateCallTracerResult(
        txTrace.result,
        BASIC_CONTRACT_PING_CALL_DATA,
        accounts[0].address,
        basicContractAddress,
      );
    });

    it('@release should trace a block by hash containing a failing transaction using CallTracer', async function () {
      // Create a transaction that will revert
      const transaction = await Utils.buildTransaction(
        relay,
        reverterContractAddress,
        accounts[0].address,
        PURE_METHOD_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      // Get the block hash from the receipt
      const blockHash = receipt.blockHash;

      // Call debug_traceBlockByHash with CallTracer
      const result = await relay.call(DEBUG_TRACE_BLOCK_BY_HASH, [
        blockHash,
        TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
      ]);

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(1);

      // Find our transaction in the result
      const txTrace = result.find((trace: BlockTrace) => trace.txHash === receipt.transactionHash);
      Assertions.validateCallTracerResult(
        txTrace.result,
        PURE_METHOD_CALL_DATA,
        accounts[0].address,
        reverterContractAddress,
      );
      expect(txTrace.result.error).to.exist; // There should be an error field for the reverted transaction
      expect(txTrace.result.revertReason).to.exist; // There should be a revert reason
    });

    it('@release should trace a block by hash using PrestateTracer', async function () {
      // Create a transaction that will be included in the next block
      const transaction = await Utils.buildTransaction(
        relay,
        basicContractAddress,
        accounts[0].address,
        BASIC_CONTRACT_PING_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      // Get the block hash from the receipt
      const blockHash = receipt.blockHash;

      // Call debug_traceBlockByHash with PrestateTracer
      const result = await relay.call(DEBUG_TRACE_BLOCK_BY_HASH, [blockHash, TRACER_CONFIGS.PRESTATE_TRACER]);

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(1);

      // Find our transaction in the result
      const txTrace = result.find((trace: BlockTrace) => trace.txHash === receipt.transactionHash);
      expect(txTrace).to.exist;
      expect(txTrace.result).to.exist;

      // Check that the result contains prestate information for at least the contract and sender
      const keys = Object.keys(txTrace.result);
      expect(keys.length).to.be.at.least(2);

      // For each address in the result, check it has the expected fields
      for (const address of keys) {
        const state = txTrace.result[address];
        Assertions.validatePrestateTracerResult(state);
      }
    });

    it('should return same results as debug_traceBlockByNumber for the same block', async function () {
      // Create a transaction that will be included in the next block
      const transaction = await Utils.buildTransaction(
        relay,
        basicContractAddress,
        accounts[0].address,
        BASIC_CONTRACT_PING_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      const blockNumber = receipt.blockNumber;
      const blockHash = receipt.blockHash;

      // Call both methods with the same tracer config
      const resultByNumber = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
        blockNumber,
        TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
      ]);
      const resultByHash = await relay.call(DEBUG_TRACE_BLOCK_BY_HASH, [
        blockHash,
        TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
      ]);

      // Both results should have the same structure and content
      expect(resultByNumber).to.be.an('array');
      expect(resultByHash).to.be.an('array');
      expect(resultByNumber.length).to.equal(resultByHash.length);

      // Compare the transaction hashes
      const txHashesByNumber = resultByNumber.map((r: BlockTrace) => r.txHash).sort();
      const txHashesByHash = resultByHash.map((r: BlockTrace) => r.txHash).sort();
      expect(txHashesByNumber).to.deep.equal(txHashesByHash);
    });

    it('should return RESOURCE_NOT_FOUND for non-existent block hash', async function () {
      const nonExistentBlockHash = '0x0000000000000000000000000000000000000000000000000000000000000000';

      await relay.callFailing(
        DEBUG_TRACE_BLOCK_BY_HASH,
        [nonExistentBlockHash, TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE],
        predefined.RESOURCE_NOT_FOUND(`Block ${nonExistentBlockHash} not found`),
      );
    });
  });

  describe('debug_traceTransaction', () => {
    const PARENT_CONTRACT_CREATE_CHILD_CALL_DATA =
      '0x0419eca50000000000000000000000000000000000000000000000000000000000000001';
    let noOpcodesTxHash: string;
    before(async () => {
      // Deploy the Parent contract for testing transactions with internal calls
      parentContract = await Utils.deployContract(
        parentContractJson.abi,
        parentContractJson.bytecode,
        accounts[0].wallet,
      );
      parentContractAddress = parentContract.target as string;

      // Send some ether to the parent contract
      const response = await accounts[0].wallet.sendTransaction({
        to: parentContractAddress,
        value: ethers.parseEther('1'),
      });
      await relay.pollForValidTransactionReceipt(response.hash);

      // Call createChild to create a transaction with internal calls
      // @ts-ignore
      createChildTx = await parentContract.createChild(1);

      await relay.pollForValidTransactionReceipt(createChildTx.hash);

      // Get contract result details from mirror node
      mirrorContractDetails = await mirrorNode.get(`/contracts/results/${createChildTx.hash}`);
      mirrorContractDetails.from = accounts[0].address;

      // Remember the transaction hash of the transaction with no opcodes
      noOpcodesTxHash = response.hash;
    });

    describe('Call Tracer', () => {
      it('should return type=CALL for direct precompile call', async () => {
        const contract = new ethers.Contract(constants.HTS_ADDRESS, IHederaTokenServiceJson.abi, accounts[0].wallet);
        const tx = await contract.createFungibleToken(
          {
            name: 'name',
            symbol: 'SYMBOL',
            treasury: accounts[0].wallet.address,
            memo: 'memo',
            tokenSupplyType: true,
            maxSupply: 1000000,
            freezeDefault: false,
            tokenKeys: [],
            expiry: {
              second: 0,
              autoRenewAccount: accounts[0].wallet.address,
              autoRenewPeriod: 8000000,
            },
          },
          100,
          18,
          {
            value: '35000000000000000000', // 35 hbars
            gasLimit: 10_000_000,
          },
        );
        await tx.wait();

        const res = await relay.call(DEBUG_TRACE_TRANSACTION, [tx.hash, TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE]);

        expect(res.type).to.equal('CALL');
      });

      it('should return a hex-encoded top-level output for reverted direct call with hedera specific reason', async () => {
        const sendHbarTx = {
          value: constants.TINYBAR_TO_WEIBAR_COEF, // 1 tinybar
          gasLimit: 30_000,
          to: '0x0000000000000000000000000000000000000002',
          nonce: await relay.getAccountNonce(accounts[0].address),
          gasPrice: await relay.gasPrice(),
        };

        const signedSendHbarTx = await accounts[0].wallet.signTransaction(sendHbarTx);
        const txHash = await relay.sendRawTransaction(signedSendHbarTx);
        await relay.pollForValidTransactionReceipt(txHash);

        const res = await relay.call(DEBUG_TRACE_TRANSACTION, [txHash, TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE]);

        expect(res.error).to.equal('INVALID_CONTRACT_ID');
        expect(res.output).to.equal('0x494e56414c49445f434f4e54524143545f4944'); // INVALID_CONTRACT_ID in hex
      });

      it('should return a hex-encoded output for reverted internal call with hedera specific reason', async () => {
        const contract = await Utils.deployContract(
          EquivalenceContractJson.abi,
          EquivalenceContractJson.bytecode,
          accounts[0].wallet,
        );
        const tx = await contract.makeCallWithAmount('0x0000000000000000000000000000000000000002', '0x', {
          value: constants.TINYBAR_TO_WEIBAR_COEF, // 1 tinybar
          gasLimit: 100_000,
        });
        await relay.pollForValidTransactionReceipt(tx.hash);

        const res = await relay.call(DEBUG_TRACE_TRANSACTION, [tx.hash, TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE]);

        expect(res.error).to.equal('INVALID_CONTRACT_ID');
        expect(res.output).to.equal('0x494e56414c49445f434f4e54524143545f4944'); // INVALID_CONTRACT_ID in hex
      });

      it('@release should trace a transaction using CallTracer with onlyTopCall=false', async function () {
        // Call debug_traceTransaction with CallTracer (default config)
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
        ]);

        Assertions.validateCallTracerResult(
          result,
          PARENT_CONTRACT_CREATE_CHILD_CALL_DATA,
          accounts[0].address,
          parentContractAddress,
        );
        expect(result).to.have.property('calls');
      });

      it('@release should trace a transaction using CallTracer with onlyTopCall=true', async function () {
        // Call debug_traceTransaction with CallTracer (default config)
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          TRACER_CONFIGS.CALL_TRACER_TOP_ONLY,
        ]);

        Assertions.validateCallTracerResult(
          result,
          PARENT_CONTRACT_CREATE_CHILD_CALL_DATA,
          accounts[0].address,
          parentContractAddress,
        );
        expect(result).to.have.property('calls');
        expect(result.calls).to.be.an('array').that.is.empty;
      });

      it('@release should return empty trace for tx with a single top-level call action', async () => {
        // Has actions.
        const actionResults = await mirrorNode.get(`/contracts/results/${noOpcodesTxHash}/actions`);
        expect(actionResults).to.have.property('actions').that.is.an('array').and.is.not.empty;

        // Returns empty trace - callTracer returns calls:[] when there is only one (top-level) action.
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
          noOpcodesTxHash,
          TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
        ]);
        expect(result).to.have.property('calls').that.is.an('array').and.is.empty;
      });
    });

    describe('PrestateTracer', () => {
      it('@release should trace a transaction using PrestateTracer', async function () {
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [createChildTx.hash, TRACER_CONFIGS.PRESTATE_TRACER]);

        expect(result).to.be.an('object');
        expect(Object.keys(result).length).to.be.at.least(1);

        // Check that the result contains prestate information for at least the contract and sender
        const keys = Object.keys(result);
        expect(keys.length).to.be.at.least(2);

        // For each address in the result, check it has the expected fields
        for (const address of keys) {
          const state = result[address];
          Assertions.validatePrestateTracerResult(state);
        }
      });

      it('@release should ignore onlyTopCall when tracing with PrestateTracer', async function () {
        const topCallOnly = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          TRACER_CONFIGS.PRESTATE_TRACER_TOP_ONLY,
        ]);
        const allCalls = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          TRACER_CONFIGS.PRESTATE_TRACER_TOP_ONLY_FALSE,
        ]);

        expect(topCallOnly).to.deep.equal(allCalls);
      });

      describe('options', () => {
        let pingReceipt: ITransactionReceipt;
        let updateCounterTxHash: string;

        const traceWith = async (txHash: string, tracerConfig?: object): Promise<EntityTraceStateMap> => {
          return relay.call(DEBUG_TRACE_TRANSACTION, [txHash, { tracer: TracerType.PrestateTracer, tracerConfig }]);
        };

        const omitFields = (prestate: EntityTraceStateMap, fields: string[]): EntityTraceStateMap => {
          const result: EntityTraceStateMap = {};

          for (const [address, state] of Object.entries(prestate)) {
            result[address] = Object.fromEntries(
              Object.entries(state).filter(([field]) => !fields.includes(field)),
            ) as EntityTraceStateMap[string];
          }

          return result;
        };

        before(async function () {
          // Basic was deployed without a nonce and holds no balance, so it only stays non-empty through its code.
          const transaction = await Utils.buildTransaction(
            relay,
            basicContractAddress,
            accounts[0].address,
            BASIC_CONTRACT_PING_CALL_DATA,
          );
          pingReceipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

          const updateCounter = deployerContract.getFunction('updateCounter');
          const updateCounterTx = await updateCounter(11);

          await relay.pollForValidTransactionReceipt(updateCounterTx.hash);
          updateCounterTxHash = updateCounterTx.hash;
        });

        it('@release should omit the code with disableCode and keep the rest', async function () {
          const full = await traceWith(pingReceipt.transactionHash);
          const withoutCode = await traceWith(pingReceipt.transactionHash, { disableCode: true });

          expect(withoutCode).to.deep.equal(omitFields(full, ['code']));
        });

        it('should keep a contract with no nonce and no balance when dropping empty accounts', async function () {
          const tracerConfig = { disableCode: true, includeEmpty: false };

          const withoutCode = await traceWith(pingReceipt.transactionHash, tracerConfig);

          expect(withoutCode).to.have.property(basicContractAddress.toLowerCase());
        });

        it('@release should omit the storage with disableStorage and keep the rest', async function () {
          const full = await traceWith(updateCounterTxHash);
          const withoutStorage = await traceWith(updateCounterTxHash, { disableStorage: true });

          expect(full[deployerContractAddress.toLowerCase()].storage).to.not.be.empty;
          expect(withoutStorage).to.deep.equal(omitFields(full, ['storage']));
        });

        it('should return only balance and nonce with disableCode and disableStorage', async function () {
          const full = await traceWith(updateCounterTxHash);
          const minimal = await traceWith(updateCounterTxHash, { disableCode: true, disableStorage: true });

          expect(minimal).to.deep.equal(omitFields(full, ['code', 'storage']));
        });

        it('should keep empty accounts by default and drop only them with includeEmpty false', async function () {
          const full = await traceWith(pingReceipt.transactionHash);
          const withEmpty = await traceWith(pingReceipt.transactionHash, { includeEmpty: true });
          const withoutEmpty = await traceWith(pingReceipt.transactionHash, { includeEmpty: false });

          const droppedAccounts = Object.keys(full).filter((address) => !(address in withoutEmpty));

          expect(full).to.deep.equal(withEmpty);
          expect(full).to.deep.include(withoutEmpty);

          for (const address of droppedAccounts) {
            expect(isEmptyAccount(full[address])).to.be.true;
          }
        });

        it('@release should apply the options when tracing a block', async function () {
          const blockNumber = pingReceipt.blockNumber;
          const tracerConfig = { disableCode: true, disableStorage: true };

          const fullBlock = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
            blockNumber,
            TRACER_CONFIGS.PRESTATE_TRACER,
          ]);
          const minimalBlock = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
            blockNumber,
            { tracer: TracerType.PrestateTracer, tracerConfig },
          ]);

          const fullTrace = fullBlock.find((trace: TraceBlockTxResult) => trace.txHash === pingReceipt.transactionHash);
          const minimalTrace = minimalBlock.find(
            (trace: TraceBlockTxResult) => trace.txHash === pingReceipt.transactionHash,
          );

          expect(minimalTrace.result).to.deep.equal(omitFields(fullTrace.result, ['code', 'storage']));
        });
      });

      // With the prestate endpoint off, the relay builds the storage from the transaction's state changes, so the
      // touched slots are returned either way.
      describe('touched storage slots', () => {
        const COUNTER_SLOT = '0x0000000000000000000000000000000000000000000000000000000000000000';
        const SALT_SLOT = '0x0000000000000000000000000000000000000000000000000000000000000001';

        let updateCounterTxHash: string;
        let updateCounterBlockNumber: string;
        let updateCounterBlockHash: string;
        let counterBefore: string;

        const expectOnlyTheCounterSlot = (prestate: EntityTraceStateMap): void => {
          const deployerState = prestate[deployerContractAddress.toLowerCase()];

          expect(deployerState).to.exist;
          expect(deployerState.storage).to.deep.equal({ [COUNTER_SLOT]: counterBefore });
          expect(deployerState.storage).to.not.have.property(SALT_SLOT);
        };

        before(async function () {
          counterBefore = await relay.call('eth_getStorageAt', [deployerContractAddress, COUNTER_SLOT, 'latest']);

          // `counter` lives in slot 0, while `salt` and `salt2` stay untouched.
          const updateCounter = deployerContract.getFunction('updateCounter');
          const updateCounterTx = await updateCounter(7);
          const receipt = await relay.pollForValidTransactionReceipt(updateCounterTx.hash);

          updateCounterTxHash = updateCounterTx.hash;
          updateCounterBlockNumber = receipt.blockNumber;
          updateCounterBlockHash = receipt.blockHash;
        });

        it('@release should return only the slots the transaction touched', async function () {
          const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
            updateCounterTxHash,
            TRACER_CONFIGS.PRESTATE_TRACER,
          ]);

          expectOnlyTheCounterSlot(result);
        });

        it('@release should return only the touched slots when tracing a block by number', async function () {
          const blockTraces = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
            updateCounterBlockNumber,
            TRACER_CONFIGS.PRESTATE_TRACER,
          ]);

          const txTrace = blockTraces.find((trace: TraceBlockTxResult) => trace.txHash === updateCounterTxHash);

          expect(txTrace).to.exist;
          expectOnlyTheCounterSlot(txTrace.result);
        });

        it('@release should return only the touched slots when tracing a block by hash', async function () {
          const blockTraces = await relay.call(DEBUG_TRACE_BLOCK_BY_HASH, [
            updateCounterBlockHash,
            TRACER_CONFIGS.PRESTATE_TRACER,
          ]);

          const txTrace = blockTraces.find((trace: TraceBlockTxResult) => trace.txHash === updateCounterTxHash);

          expect(txTrace).to.exist;
          expectOnlyTheCounterSlot(txTrace.result);
        });
      });

      // Diff mode has no fallback, so the endpoint is probed and each test checks the behaviour that applies.
      describe('diff mode', () => {
        const COUNTER_SLOT = '0x0000000000000000000000000000000000000000000000000000000000000000';
        const DIFF_MODE = { tracer: TracerType.PrestateTracer, tracerConfig: { diffMode: true } };

        let diffTxHash: string;
        let diffBlockNumber: string;
        let counterBefore: string;
        let endpointStatus: 'enabled' | 'disabled' | 'missing' = 'enabled';

        before(async function () {
          counterBefore = await relay.call('eth_getStorageAt', [deployerContractAddress, COUNTER_SLOT, 'latest']);

          const updateCounter = deployerContract.getFunction('updateCounter');
          const updateCounterTx = await updateCounter(13);
          const receipt = await relay.pollForValidTransactionReceipt(updateCounterTx.hash);

          diffTxHash = updateCounterTx.hash;
          diffBlockNumber = receipt.blockNumber;

          try {
            await mirrorNode.get(`/contracts/results/${diffTxHash}/prestate?code=true&storage=true&diff=true`);
          } catch (error) {
            const status = (error as { response?: { status?: number } }).response?.status;

            if (status === 404) {
              endpointStatus = 'missing';
            } else if (status === 501) {
              endpointStatus = 'disabled';
            } else {
              throw error;
            }
          }
        });

        it('@release should show a written slot with its old value in pre and its new value in post', async function () {
          if (endpointStatus !== 'enabled') {
            this.skip();
          }

          const result = await relay.call(DEBUG_TRACE_TRANSACTION, [diffTxHash, DIFF_MODE]);
          const deployer = deployerContractAddress.toLowerCase();

          expect(result.pre[deployer].storage[COUNTER_SLOT]).to.equal(counterBefore);
          expect(result.post[deployer].storage[COUNTER_SLOT]).to.equal(ethers.zeroPadValue(ethers.toBeHex(13), 32));
        });

        it('should show a slot written for the first time in post only', async function () {
          if (endpointStatus !== 'enabled') {
            this.skip(); // #6067: needs the mirror node prestate endpoint
          }

          // The runtime code `600160005500` writes 1 to slot 0, which the deployment leaves unset.
          const firstWriteContract = await Utils.deployContract(
            [],
            '0x6006600c60003960066000f3600160005500',
            accounts[0].wallet,
          );
          const firstWriteAddress = firstWriteContract.target as string;

          const transaction = await Utils.buildTransaction(relay, firstWriteAddress, accounts[0].address, '0x');
          const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

          const result = await relay.call(DEBUG_TRACE_TRANSACTION, [receipt.transactionHash, DIFF_MODE]);
          const contract = firstWriteAddress.toLowerCase();

          expect(result.pre[contract].storage).to.not.have.property(COUNTER_SLOT);
          expect(result.post[contract].storage[COUNTER_SLOT]).to.equal(ethers.zeroPadValue(ethers.toBeHex(1), 32));
        });

        it("should show the sender's nonce going up by one", async function () {
          if (endpointStatus !== 'enabled') {
            this.skip();
          }

          const result = await relay.call(DEBUG_TRACE_TRANSACTION, [diffTxHash, DIFF_MODE]);
          const sender = accounts[0].address.toLowerCase();

          expect(result.post[sender].nonce).to.equal(result.pre[sender].nonce + 1);
        });

        it('should list in pre only the accounts the transaction changed', async function () {
          if (endpointStatus !== 'enabled') {
            this.skip();
          }

          const result = await relay.call(DEBUG_TRACE_TRANSACTION, [diffTxHash, DIFF_MODE]);

          expect(Object.keys(result.post)).to.include.members(Object.keys(result.pre));
        });

        it('should fail with UNSUPPORTED_OPERATION where the prestate endpoint is disabled', async function () {
          if (endpointStatus !== 'disabled') {
            this.skip();
          }

          await relay.callFailing(
            DEBUG_TRACE_TRANSACTION,
            [diffTxHash, DIFF_MODE],
            predefined.UNSUPPORTED_OPERATION(
              'diffMode requires the mirror node prestate endpoint, which is disabled on this network',
            ),
          );
        });

        it('should reject diffMode on the block tracers', async function () {
          const blockOnlyError = predefined.UNSUPPORTED_OPERATION(
            'diffMode is only supported by debug_traceTransaction',
          );

          await relay.callFailing(DEBUG_TRACE_BLOCK_BY_NUMBER, [diffBlockNumber, DIFF_MODE], blockOnlyError);
        });
      });
    });

    describe('OpcodeLogger', () => {
      it('should trace a successful transaction using OpcodeLogger (default when no tracer specified)', async function () {
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [createChildTx.hash]);

        // Validate response structure for OpcodeLogger
        Assertions.validateOpcodeLoggerResult(result);

        // Check that structLogs contains opcode information
        if (result.structLogs.length > 0) {
          const firstLog = result.structLogs[0];
          expect(firstLog).to.have.property('pc');
          expect(firstLog).to.have.property('op');
          expect(firstLog).to.have.property('gas');
          expect(firstLog).to.have.property('gasCost');
          expect(firstLog).to.have.property('depth');
        }
      });

      it('should trace a successful transaction using OpcodeLogger explicitly', async function () {
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [createChildTx.hash, TRACER_CONFIGS.OPCODE_LOGGER]);

        Assertions.validateOpcodeLoggerResult(result);
      });

      it('should trace using OpcodeLogger with custom config (enableMemory=true)', async function () {
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          TRACER_CONFIGS.OPCODE_WITH_MEMORY,
        ]);

        expect(result).to.be.an('object');
        expect(result).to.have.property('structLogs');

        // With enableMemory=true, memory field should be present in struct logs
        if (result.structLogs.length > 0) {
          const logsWithMemory = result.structLogs.filter((log: { memory?: unknown }) => log.memory);
          expect(logsWithMemory.length).to.be.greaterThan(0);
        }
      });

      it('should trace using OpcodeLogger with custom config (disableStack=true)', async function () {
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          TRACER_CONFIGS.OPCODE_WITH_STACK,
        ]);

        expect(result).to.be.an('object');
        expect(result).to.have.property('structLogs');

        // With disableStack=true, stack field should not be present in struct logs
        if (result.structLogs.length > 0) {
          const logsWithStack = result.structLogs.filter((log: { stack?: unknown }) => log.stack);
          expect(logsWithStack.length).to.equal(0);
        }
      });

      it('should trace using OpcodeLogger with custom config (disableStorage=true)', async function () {
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          TRACER_CONFIGS.OPCODE_WITH_STORAGE,
        ]);

        expect(result).to.be.an('object');
        expect(result).to.have.property('structLogs');

        // With disableStorage=true, storage field should not be present in struct logs
        if (result.structLogs.length > 0) {
          const logsWithStorage = result.structLogs.filter((log: { storage?: unknown }) => log.storage);
          expect(logsWithStorage.length).to.equal(0);
        }
      });

      it('should trace using OpcodeLogger with custom config (enableMemory=true, disableStorage=true)', async function () {
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          TRACER_CONFIGS.OPCODE_WITH_MEMORY_AND_STORAGE,
        ]);

        expect(result).to.be.an('object');
        expect(result).to.have.property('structLogs');
      });
    });

    describe('Edge Cases - Parameter Validation', () => {
      it('should fail with MISSING_REQUIRED_PARAMETER when transaction hash is missing', async function () {
        await relay.callFailing(DEBUG_TRACE_TRANSACTION, [], predefined.MISSING_REQUIRED_PARAMETER(0));
      });

      it('should fail with INVALID_PARAMETER when given an invalid transaction hash format', async function () {
        const invalidHash = '0xinvalidhash';
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [invalidHash],
          predefined.INVALID_PARAMETER(
            0,
            'Expected 0x prefixed string representing the hash (32 bytes) of a transaction, value: 0xinvalidhash',
          ),
        );
      });

      it('should fail with RESOURCE_NOT_FOUND for non-existent transaction hash and no tracer', async function () {
        const nonExistentHash = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [nonExistentHash],
          predefined.RESOURCE_NOT_FOUND(`Failed to retrieve transaction information for ${nonExistentHash}`),
        );
      });

      it('should fail with RESOURCE_NOT_FOUND for non-existent transaction hash with tracer', async function () {
        const nonExistentHash = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdee';
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [nonExistentHash, TRACER_CONFIGS.CALL_TRACER_TOP_ONLY],
          predefined.RESOURCE_NOT_FOUND(`Failed to retrieve transaction information for ${nonExistentHash}`),
        );
      });

      it('should fail with INVALID_PARAMETER when given an invalid tracer type', async function () {
        const invalidTracerConfig = { tracer: 'InvalidTracer' };
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, invalidTracerConfig],
          predefined.INVALID_PARAMETER("'tracer' for TracerConfigWrapper", 'Expected TracerType, value: InvalidTracer'),
        );
      });

      it('should fail with INVALID_PARAMETER when given invalid TracerConfig for CallTracer', async function () {
        const invalidTracerConfig = {
          tracer: TracerType.CallTracer,
          tracerConfig: { onlyTopCall: 'invalid' },
        };
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, invalidTracerConfig],
          predefined.INVALID_PARAMETER("'tracerConfig' for TracerConfigWrapper", 'Expected TracerConfig'),
        );
      });

      it('should fail with INVALID_PARAMETER when given invalid TracerConfig for OpcodeLogger', async function () {
        const invalidTracerConfig = {
          tracer: TracerType.OpcodeLogger,
          tracerConfig: { enableMemory: 'invalid' },
        };
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, invalidTracerConfig],
          predefined.INVALID_PARAMETER("'tracerConfig' for TracerConfigWrapper", 'Expected TracerConfig'),
        );
      });

      it('should fail with INVALID_PARAMETER when using CallTracer config with OpcodeLogger tracer', async function () {
        const invalidTracerConfig = {
          tracer: TracerType.OpcodeLogger,
          tracerConfig: { onlyTopCall: true }, // CallTracer config with OpcodeLogger tracer
        };
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, invalidTracerConfig],
          predefined.INVALID_PARAMETER(
            1,
            'callTracer config properties for TracerConfigWrapper are only valid when tracer=callTracer',
          ),
        );
      });

      it('should fail with INVALID_PARAMETER when using OpcodeLogger config with CallTracer tracer', async function () {
        const invalidTracerConfig = {
          tracer: TracerType.CallTracer,
          tracerConfig: { enableMemory: true }, // OpcodeLogger config with CallTracer tracer
        };
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, invalidTracerConfig],
          predefined.INVALID_PARAMETER(
            1,
            'opcodeLogger config properties for TracerConfigWrapper are only valid when tracer=opcodeLogger',
          ),
        );
      });

      it('should fail with INVALID_PARAMETER when using PrestateTracer config with CallTracer tracer', async function () {
        const invalidTracerConfig = {
          tracer: TracerType.CallTracer,
          tracerConfig: { disableCode: true },
        };
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, invalidTracerConfig],
          predefined.INVALID_PARAMETER(
            1,
            'prestateTracer config properties for TracerConfigWrapper are only valid when tracer=prestateTracer',
          ),
        );
      });

      it('should fail with INVALID_PARAMETER when using disableStorage with CallTracer tracer', async function () {
        const invalidTracerConfig = {
          tracer: TracerType.CallTracer,
          tracerConfig: { disableStorage: true },
        };
        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, invalidTracerConfig],
          predefined.INVALID_PARAMETER(
            1,
            'opcodeLogger/prestateTracer config properties for TracerConfigWrapper are only valid when tracer=opcodeLogger or tracer=prestateTracer',
          ),
        );
      });

      it('should support both nested and top-level tracer config parameter formats', async function () {
        // Test the nested format (original format)
        const nestedFormat = {
          tracer: TracerType.OpcodeLogger,
          tracerConfig: {
            enableMemory: true,
            disableStack: false,
            disableStorage: true,
          },
        };

        const nestedResult = await relay.call(DEBUG_TRACE_TRANSACTION, [createChildTx.hash, nestedFormat]);
        expect(nestedResult).to.exist;
        expect(nestedResult.structLogs).to.exist;

        // Test the top-level format (new format from our fix)
        const topLevelFormat = {
          enableMemory: true,
          disableStack: false,
          disableStorage: true,
        };

        // Test with fullStorage parameter (Remix compatibility)
        const topLevelWithFullStorage = {
          enableMemory: true,
          disableStack: false,
          disableStorage: true,
          fullStorage: false, // Non-standard parameter sent by Remix
        };

        const topLevelResult = await relay.call(DEBUG_TRACE_TRANSACTION, [createChildTx.hash, topLevelFormat]);
        expect(topLevelResult).to.exist;
        expect(topLevelResult.structLogs).to.exist;

        // Test that fullStorage parameter is accepted (Remix compatibility)
        const fullStorageResult = await relay.call(DEBUG_TRACE_TRANSACTION, [
          createChildTx.hash,
          topLevelWithFullStorage,
        ]);
        expect(fullStorageResult).to.exist;
        expect(fullStorageResult.structLogs).to.exist;

        // All formats should produce similar results
        expect(topLevelResult.structLogs).to.have.length.greaterThan(0);
        expect(nestedResult.structLogs).to.have.length.greaterThan(0);
        expect(fullStorageResult.structLogs).to.have.length.greaterThan(0);
      });

      it('should reject mixed format (top-level and nested config)', async function () {
        const mixedFormat = {
          enableMemory: true,
          tracerConfig: {
            disableStack: false,
          },
        };

        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, mixedFormat],
          predefined.INVALID_PARAMETER(
            1,
            "Cannot specify tracer config properties both at top level and in 'tracerConfig' for TracerConfigWrapper",
          ),
        );
      });

      it('should reject top-level config when tracer is explicitly set', async function () {
        const invalidFormat = {
          tracer: TracerType.OpcodeLogger,
          enableMemory: true, // Not allowed - tracer is explicitly set
        };

        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [createChildTx.hash, invalidFormat],
          predefined.INVALID_PARAMETER(
            1,
            "Cannot specify tracer config properties at top level when 'tracer' is explicitly set for TracerConfigWrapper",
          ),
        );
      });
    });

    const toHex = (n: number | bigint): string => '0x' + n.toString(16);
    const hexToData = (buf: Uint8Array): string => `0x${Buffer.from(buf).toString('hex')}`;
    const hexToQuantity = (buf: Uint8Array): string => {
      if (buf.length === 0) return '0x0';
      return `0x${Buffer.from(buf).toString('hex').replace(/^0+/, '') || '0'}`;
    };

    const assertBlockInfoMatchesGetRawBlockInfo = (
      blockInfo: RawBlockInfo,
      decodedRawBlock: Uint8Array[],
      headerOnly = false,
    ): void => {
      expect(hexToData(decodedRawBlock[0])).to.equal(blockInfo.parentHash);
      expect(hexToData(decodedRawBlock[1])).to.equal(constants.EMPTY_ARRAY_HEX);
      expect(hexToData(decodedRawBlock[2])).to.equal(constants.HEDERA_NODE_REWARD_ACCOUNT_ADDRESS);
      expect(hexToData(decodedRawBlock[3])).to.equal(blockInfo.stateRoot);
      expect(hexToData(decodedRawBlock[4])).to.equal(blockInfo.transactionsRoot);
      expect(hexToData(decodedRawBlock[5])).to.equal(blockInfo.receiptsRoot);
      expect(hexToData(decodedRawBlock[6])).to.equal(blockInfo.logsBloom);
      expect(hexToQuantity(decodedRawBlock[7])).to.equal(blockInfo.difficulty);
      expect(hexToQuantity(decodedRawBlock[8])).to.equal(blockInfo.number);
      expect(hexToQuantity(decodedRawBlock[9])).to.equal(blockInfo.gasLimit);
      expect(hexToQuantity(decodedRawBlock[10])).to.equal(blockInfo.gasUsed);
      expect(hexToData(decodedRawBlock[11])).to.equal(blockInfo.timestamp);
      expect(hexToData(decodedRawBlock[12])).to.equal(blockInfo.extraData);
      expect(hexToData(decodedRawBlock[13])).to.equal(blockInfo.mixHash);
      expect(hexToData(decodedRawBlock[14])).to.equal(blockInfo.nonce);
      expect(hexToData(decodedRawBlock[15])).to.equal(blockInfo.baseFeePerGas);
      expect(hexToData(decodedRawBlock[16])).to.equal(blockInfo.withdrawalsRoot);

      if (headerOnly) return;

      for (const [i, tx] of blockInfo.transactions.entries()) {
        const decodedTx = ethers.Transaction.from(hexToData((decodedRawBlock[17] as unknown as Uint8Array[])[i]));

        expect(decodedTx.to?.toLowerCase()).to.equal(tx.to);
        expect(decodedTx.data).to.equal(tx.input);
        expect(toHex(decodedTx.nonce)).to.equal(tx.nonce);
        expect(toHex(decodedTx.value)).to.equal(tx.value);

        if (decodedTx.signature) {
          // handle ethereum transaction
          expect(toHex(decodedTx.maxPriorityFeePerGas!)).to.equal(tx.maxPriorityFeePerGas);
          expect(toHex(decodedTx.maxFeePerGas!)).to.equal(tx.maxFeePerGas);
          expect(toHex(decodedTx.chainId)).to.equal(tx.chainId);
          expect(decodedTx.signature.r).to.equal(prepend0x(strip0x(tx.r).padStart(64, '0')));
          expect(decodedTx.signature.s).to.equal(prepend0x(strip0x(tx.s).padStart(64, '0')));
          expect(toHex(decodedTx.signature.v - 27)).to.equal(tx.v);
        } else {
          // handle synthetic transaction
          expect(toHex(decodedTx.gasLimit)).to.equal(tx.gas);
          expect(toHex(decodedTx.gasPrice!)).to.equal(tx.gasPrice);
        }
      }

      expect(hexToData(decodedRawBlock[18])).to.equal(constants.EMPTY_HEX);
      expect(hexToData(decodedRawBlock[19])).to.equal(constants.EMPTY_HEX);
    };

    describe('debug_getRawHeader', async () => {
      let blockInfo: RawBlockInfo;

      before(async () => {
        blockInfo = await relay.call('eth_getBlockByNumber', [numberTo0x(htsTransferBlockNumber), true]);
      });

      const assertBlockInfoMatchesGetRawBlockInfo = (
        blockInfo: RawBlockInfo,
        decodedRawBlock: Uint8Array[],
        headerOnly = false,
      ): void => {
        expect(hexToData(decodedRawBlock[0])).to.equal(blockInfo.parentHash);
        expect(hexToData(decodedRawBlock[1])).to.equal(constants.EMPTY_ARRAY_HEX);
        expect(hexToData(decodedRawBlock[2])).to.equal('0x0000000000000000000000000000000000000321');
        expect(hexToData(decodedRawBlock[3])).to.equal(blockInfo.stateRoot);
        expect(hexToData(decodedRawBlock[4])).to.equal(blockInfo.transactionsRoot);
        expect(hexToData(decodedRawBlock[5])).to.equal(blockInfo.receiptsRoot);
        expect(hexToData(decodedRawBlock[6])).to.equal(blockInfo.logsBloom);
        expect(hexToQuantity(decodedRawBlock[7])).to.equal(blockInfo.difficulty);
        expect(hexToQuantity(decodedRawBlock[8])).to.equal(blockInfo.number);
        expect(hexToQuantity(decodedRawBlock[9])).to.equal(blockInfo.gasLimit);
        expect(hexToQuantity(decodedRawBlock[10])).to.equal(blockInfo.gasUsed);
        expect(hexToData(decodedRawBlock[11])).to.equal(blockInfo.timestamp);
        expect(hexToData(decodedRawBlock[12])).to.equal(blockInfo.extraData);
        expect(hexToData(decodedRawBlock[13])).to.equal(blockInfo.mixHash);
        expect(hexToData(decodedRawBlock[14])).to.equal(blockInfo.nonce);
        expect(hexToData(decodedRawBlock[15])).to.equal(blockInfo.baseFeePerGas);
        expect(hexToData(decodedRawBlock[16])).to.equal(blockInfo.withdrawalsRoot);

        if (headerOnly) return;

        for (const [i, tx] of blockInfo.transactions.entries()) {
          const decodedTx = ethers.Transaction.from(hexToData((decodedRawBlock[17] as unknown as Uint8Array[])[i]));

          expect(decodedTx.to?.toLowerCase()).to.equal(tx.to);
          expect(decodedTx.data).to.equal(tx.input);
          expect(toHex(decodedTx.nonce)).to.equal(tx.nonce);
          expect(toHex(decodedTx.value)).to.equal(tx.value);

          if (decodedTx.signature) {
            // handle ethereum transaction
            expect(toHex(decodedTx.maxPriorityFeePerGas!)).to.equal(tx.maxPriorityFeePerGas);
            expect(toHex(decodedTx.maxFeePerGas!)).to.equal(tx.maxFeePerGas);
            expect(toHex(decodedTx.chainId)).to.equal(tx.chainId);
            expect(decodedTx.signature.r).to.equal(prepend0x(strip0x(tx.r).padStart(64, '0')));
            expect(decodedTx.signature.s).to.equal(prepend0x(strip0x(tx.s).padStart(64, '0')));
            expect(toHex(decodedTx.signature.v - 27)).to.equal(tx.v);
          } else {
            // handle synthetic transaction
            expect(toHex(decodedTx.gasLimit)).to.equal(tx.gas);
            expect(toHex(decodedTx.gasPrice!)).to.equal(tx.gasPrice);
          }
        }

        expect(hexToData(decodedRawBlock[18])).to.equal(constants.EMPTY_HEX);
        expect(hexToData(decodedRawBlock[19])).to.equal(constants.EMPTY_HEX);
      };

      it('should return 0x for non-existent block', async () => {
        const res = await relay.call(DEBUG_GET_RAW_HEADER, ['0xffffffffffff']);
        expect(res).to.equal('0x');
      });

      it('should be able to pass blockTags (earliest, latest, pending, finalized, safe)', async () => {
        const earliestRes = await relay.call(DEBUG_GET_RAW_HEADER, ['earliest']);
        const latestRes = await relay.call(DEBUG_GET_RAW_HEADER, ['latest']);
        const pendingRes = await relay.call(DEBUG_GET_RAW_HEADER, ['pending']);
        const finalizedRes = await relay.call(DEBUG_GET_RAW_HEADER, ['finalized']);
        const safeRes = await relay.call(DEBUG_GET_RAW_HEADER, ['safe']);
        expect(earliestRes).to.not.equal('0x');
        expect(latestRes).to.not.equal('0x');
        expect(pendingRes).to.not.equal('0x');
        expect(finalizedRes).to.not.equal('0x');
        expect(safeRes).to.not.equal('0x');
      });

      it('should check whether the RLP block header has correct info using block number for debug_getRawHeader parameter', async () => {
        const decodedRawBlock = RLP.decode(
          await relay.call(DEBUG_GET_RAW_HEADER, [numberTo0x(htsTransferBlockNumber)]),
        ) as Uint8Array[];

        assertBlockInfoMatchesGetRawBlockInfo(blockInfo, decodedRawBlock, true);
      });

      it('should check whether the RLP block header has correct info using block hash for debug_getRawHeader parameter ', async () => {
        const decodedRawBlock = RLP.decode(
          await relay.call(DEBUG_GET_RAW_HEADER, [htsTransferBlockHash]),
        ) as Uint8Array[];

        assertBlockInfoMatchesGetRawBlockInfo(blockInfo, decodedRawBlock, true);
      });
    });

    describe('debug_getRawBlock', async () => {
      let blockInfo: RawBlockInfo;

      before(async () => {
        blockInfo = await relay.call('eth_getBlockByNumber', [numberTo0x(htsTransferBlockNumber), true]);
      });

      it('should return 0x for non-existent block', async () => {
        const res = await relay.call(DEBUG_GET_RAW_BLOCK, ['0xffffffffffff']);
        expect(res).to.equal('0x');
      });

      it('should be able to pass blockTags (earliest, latest, pending, finalized, safe)', async () => {
        const earliestRes = await relay.call(DEBUG_GET_RAW_BLOCK, ['earliest']);
        const latestRes = await relay.call(DEBUG_GET_RAW_BLOCK, ['latest']);
        const pendingRes = await relay.call(DEBUG_GET_RAW_BLOCK, ['pending']);
        const finalizedRes = await relay.call(DEBUG_GET_RAW_BLOCK, ['finalized']);
        const safeRes = await relay.call(DEBUG_GET_RAW_BLOCK, ['safe']);
        expect(earliestRes).to.not.equal('0x');
        expect(latestRes).to.not.equal('0x');
        expect(pendingRes).to.not.equal('0x');
        expect(finalizedRes).to.not.equal('0x');
        expect(safeRes).to.not.equal('0x');
      });

      it('should check whether the RLP block has correct info using block number for debug_getRawBlock parameter', async () => {
        const decodedRawBlock = RLP.decode(
          await relay.call(DEBUG_GET_RAW_BLOCK, [numberTo0x(htsTransferBlockNumber)]),
        ) as Uint8Array[];

        assertBlockInfoMatchesGetRawBlockInfo(blockInfo, decodedRawBlock);
      });

      it('should check whether the RLP block has correct info using block hash for debug_getRawBlock parameter ', async () => {
        const decodedRawBlock = RLP.decode(
          await relay.call(DEBUG_GET_RAW_BLOCK, [htsTransferBlockHash]),
        ) as Uint8Array[];

        assertBlockInfoMatchesGetRawBlockInfo(blockInfo, decodedRawBlock);
      });
    });

    describe('debug_traceBlockByNumber with Synthetic HTS Transactions', () => {
      it('@release should trace block containing both EVM and synthetic transactions with CallTracer', async function () {
        // Trace the block that contains both EVM and potential synthetic transactions
        const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
          numberTo0x(htsTransferBlockNumber),
          TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
        ]);

        expect(result).to.be.an('array').with.lengthOf.at.least(1);

        // Verify the EVM transaction is traced
        const evmTrace = result.find((trace: BlockTrace) => trace.txHash === evmTxHash);
        expect(evmTrace).to.exist;
        expect(evmTrace.result).to.exist;
        expect(evmTrace.result.type).to.equal('CALL');

        // Check if synthetic transactions are also included
        // Synthetic transactions will have gas/gasUsed of 0x0
        const syntheticTraces = result.filter(
          (trace: BlockTrace) =>
            trace.result.gas === '0x0' && trace.result.gasUsed === '0x0' && trace.txHash !== evmTxHash,
        );

        // If synthetic transactions were in the same block, they should be traced
        if (syntheticTraces.length > 0) {
          syntheticTraces.forEach((trace: BlockTrace) => {
            expect(trace.result).to.have.property('type', 'CALL');
            expect(trace.result).to.have.property('input', '0x');
            expect(trace.result).to.have.property('output', '0x');
            expect(trace.result.calls).to.be.an('array').and.be.empty;
          });
        }
      });

      it('@release should trace block containing both EVM and synthetic transactions with PrestateTracer', async function () {
        const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
          numberTo0x(htsTransferBlockNumber),
          TRACER_CONFIGS.PRESTATE_TRACER,
        ]);

        expect(result).to.be.an('array').with.lengthOf.at.least(1);

        // Verify the EVM transaction is traced with prestate data
        const evmTrace = result.find((trace: BlockTrace) => trace.txHash === evmTxHash);
        expect(evmTrace).to.exist;
        expect(evmTrace.result).to.exist;
        expect(Object.keys(evmTrace.result).length).to.be.at.least(1);

        // Synthetic transactions should have empty prestate
        const syntheticTraces = result.filter((trace: BlockTrace) => trace.txHash !== evmTxHash);
        syntheticTraces.forEach((trace: BlockTrace) => {
          // Synthetic transactions return empty prestate
          expect(trace.result).to.be.an('object');
        });
      });

      it('@release should not include WRONG_NONCE transactions in block trace', async function () {
        // Create a valid transaction
        const validTransaction = await Utils.buildTransaction(
          relay,
          basicContractAddress,
          accounts[0].address,
          BASIC_CONTRACT_PING_CALL_DATA,
        );
        const validReceipt = await Utils.getReceipt(relay, validTransaction, accounts[0].wallet);

        // Trace the block
        const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
          validReceipt.blockNumber,
          TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
        ]);

        expect(result).to.be.an('array');

        // All traced transactions should be successful or reverted, not WRONG_NONCE
        // We verify this by checking that all have valid gas/gasUsed values
        result.forEach((trace: BlockTrace) => {
          expect(trace.txHash).to.be.a('string');
          expect(trace.result).to.exist;
          // WRONG_NONCE transactions wouldn't have execution data
          expect(trace.result.type).to.be.oneOf(['CALL', 'CREATE', 'CREATE2', 'DELEGATECALL', 'STATICCALL']);
        });
      });

      it('@release should handle blocks with only synthetic transactions', async function () {
        // Get the HTS client from the same result we used in before()
        const htsResult2 = await servicesNode.createHTS({
          tokenName: 'TestToken_Multi',
          symbol: 'TTM',
          treasuryAccountId: accounts[0].accountId.toString(),
          initialSupply: 1000,
          adminPrivateKey: accounts[0].privateKey,
        });
        const htsClient = htsResult2.client;
        const htsTokenId2 = htsResult2.receipt.tokenId!;

        // Associate with accounts[1]
        await servicesNode.associateHTSToken(accounts[1].accountId, htsTokenId2, accounts[1].privateKey, htsClient);

        // Perform multiple HTS transfers in quick succession to try to get a block with only synthetic txs
        const transferAmount = 10;

        // Execute multiple transfers
        const transfers: Promise<TransactionResponse>[] = [];
        for (let i = 0; i < 3; i++) {
          transfers.push(
            new TransferTransaction()
              .addTokenTransfer(htsTokenId2, accounts[0].accountId, -transferAmount)
              .addTokenTransfer(htsTokenId2, accounts[1].accountId, transferAmount)
              .execute(htsClient),
          );
        }

        const transferResponses = await Promise.all(transfers);
        const firstTransferTimestamp = (await servicesNode.getRecordResponseDetails(transferResponses[0]))
          .executedTimestamp;

        // Wait for mirror node
        await new Promise((resolve) => setTimeout(resolve, 3000));

        // Query logs to find synthetic transactions
        const logsResponse = await mirrorNode.get(`/contracts/results/logs?timestamp=gte:${firstTransferTimestamp}`);

        if (logsResponse.logs && logsResponse.logs.length > 0) {
          // Get block number from one of the logs
          const blockNumber = logsResponse.logs[0].block_number;

          // Trace the block
          const result = await relay.call(DEBUG_TRACE_BLOCK_BY_NUMBER, [
            numberTo0x(blockNumber),
            TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
          ]);

          expect(result).to.be.an('array');

          // The block may contain EVM transactions too, so let's verify synthetic transactions are properly traced
          // Synthetic transactions have gas='0x0' and gasUsed='0x0'
          const syntheticTraces = result.filter(
            (trace: BlockTrace) => trace.result.gas === '0x0' && trace.result.gasUsed === '0x0',
          );

          // If synthetic transactions are in this block, verify they're properly traced
          if (syntheticTraces.length > 0) {
            syntheticTraces.forEach((trace: BlockTrace) => {
              expect(trace.txHash).to.be.a('string');
              expect(trace.result).to.have.property('type', 'CALL');
              expect(trace.result).to.have.property('gas', '0x0');
              expect(trace.result).to.have.property('gasUsed', '0x0');
            });
          } else {
            // If no synthetic transactions in this block, at least verify all traces are valid
            expect(result.length).to.be.at.least(0);
            result.forEach((trace: BlockTrace) => {
              expect(trace.txHash).to.be.a('string');
              expect(trace.result).to.exist;
            });
          }
        }
      });
    });

    describe('Synthetic HTS Transactions', () => {
      it('@release should trace a synthetic HTS transfer with CallTracer', async function () {
        // Call debug_traceTransaction on the synthetic transaction
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [
          htsTransferTxHash,
          TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE,
        ]);

        // Verify minimal trace structure is returned (not an error)
        expect(result).to.be.an('object');
        expect(result).to.have.property('type', 'CALL');
        expect(result).to.have.property('from').that.is.a('string');
        expect(result).to.have.property('to').that.is.a('string');
        expect(result).to.have.property('gas');
        expect(result).to.have.property('gasUsed', '0x0');
        expect(result).to.have.property('value', '0x0');
        expect(result).to.have.property('input', '0x');
        expect(result).to.have.property('output', '0x');
        expect(result).to.have.property('calls').that.is.an('array').and.is.empty;
        const receipt = await relay.call(RelayCall.ETH_ENDPOINTS.ETH_GET_TRANSACTION_RECEIPT, [htsTransferTxHash]);
        expect(result.from.toLowerCase()).to.equal(receipt.from.toLowerCase());
        expect(result.to.toLowerCase()).to.equal(receipt.to.toLowerCase());
      });

      it('@release should trace a synthetic HTS transfer with PrestateTracer', async function () {
        // Call debug_traceTransaction with PrestateTracer
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [htsTransferTxHash, TRACER_CONFIGS.PRESTATE_TRACER]);

        // For synthetic transactions, prestate should be empty
        expect(result).to.be.an('object');
        expect(result).to.deep.equal({});
      });

      it('@release should trace a synthetic HTS transfer with OpcodeLogger', async function () {
        // Call debug_traceTransaction with OpcodeLogger
        const result = await relay.call(DEBUG_TRACE_TRANSACTION, [htsTransferTxHash, TRACER_CONFIGS.OPCODE_LOGGER]);

        // For synthetic transactions, opcode logger should return minimal result
        expect(result).to.be.an('object');
        expect(result).to.have.property('gas', 0);
        expect(result).to.have.property('failed', false);
        expect(result).to.have.property('returnValue', '');
        expect(result).to.have.property('structLogs').that.is.an('array').and.is.empty;
      });
    });

    describe('when DEBUG_API_ENABLED is false', () => {
      let originalDebugApiEnabled: boolean;
      let transactionHash: string;
      let deploymentBlockNumber: string;

      before(async () => {
        const transaction = await Utils.buildTransaction(
          relay,
          basicContractAddress,
          accounts[0].address,
          BASIC_CONTRACT_PING_CALL_DATA,
        );
        const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

        deploymentBlockNumber = receipt.blockNumber;
        transactionHash = receipt.transactionHash;
        originalDebugApiEnabled = ConfigService.get('DEBUG_API_ENABLED');
        ConfigServiceTestHelper.dynamicOverride('DEBUG_API_ENABLED', false);
      });

      after(() => {
        ConfigServiceTestHelper.dynamicOverride('DEBUG_API_ENABLED', originalDebugApiEnabled);
      });

      it('should fail debug_traceBlockByNumber with UNSUPPORTED_METHOD', async function () {
        await relay.callFailing(
          DEBUG_TRACE_BLOCK_BY_NUMBER,
          [deploymentBlockNumber, TRACER_CONFIGS.CALL_TRACER_TOP_ONLY_FALSE],
          predefined.UNSUPPORTED_METHOD,
        );
      });

      it('should fail debug_traceTransaction with UNSUPPORTED_METHOD', async function () {
        const tracerConfig = { tracer: TracerType.CallTracer, tracerConfig: { onlyTopCall: false } };

        await relay.callFailing(
          DEBUG_TRACE_TRANSACTION,
          [transactionHash, tracerConfig],
          predefined.UNSUPPORTED_METHOD,
        );
      });
    });
  });

  describe('debug_getRawReceipts', () => {
    it('should return EIP-2718 binary-encoded receipts for a block with a transaction', async function () {
      const transaction = await Utils.buildTransaction(
        relay,
        basicContractAddress,
        accounts[0].address,
        BASIC_CONTRACT_PING_CALL_DATA,
      );
      const receipt = await Utils.getReceipt(relay, transaction, accounts[0].wallet);

      const blockNumber = receipt.blockNumber;

      const result = await relay.call(DEBUG_GET_RAW_RECEIPTS, [blockNumber]);

      expect(result).to.be.an('array');
      expect(result.length).to.be.at.least(1);

      // Each element should be a hex-encoded receipt
      result.forEach((raw: unknown, index: number) => {
        expect(raw, `receipt at index ${index}`).to.be.a('string');
        expect(raw as string, `receipt at index ${index} should be 0x-prefixed hex`).to.match(/^0x[0-9a-f]+$/i);
      });

      // Find the receipt for the transaction and assert it decodes to match the expected receipt
      expect(result as string[]).to.satisfy(
        (arr: string[]) =>
          arr.some((raw) => {
            try {
              assertRawReceiptDecodesToMatchReceipt(raw, receipt);
              return true;
            } catch {
              return false;
            }
          }),
        'block should contain raw receipt for test tx',
      );
    });

    it('should fail with INVALID_PARAMETER when given an invalid block number', async function () {
      await relay.callFailing(
        DEBUG_GET_RAW_RECEIPTS,
        ['invalidBlockNumber'],
        predefined.INVALID_PARAMETER(
          '0',
          `The value passed is not valid: invalidBlockNumber. ${BLOCK_NUMBER_ERROR} OR ${HASH_ERROR} of a block`,
        ),
      );
    });

    /**
     * Asserts that a raw EIP-2718 receipt hex string decodes (RLP) to the 4-field receipt
     * and that the decoded fields match the expected receipt (Yellow Paper structure).
     */
    function assertRawReceiptDecodesToMatchReceipt(encodedHex: string, expectedReceipt: ITransactionReceipt): void {
      expect(encodedHex)
        .to.be.a('string')
        .that.matches(/^0x[0-9a-f]+$/i);

      const bytes = hexToBytes(encodedHex as `0x${string}`);
      const isTyped = bytes.length > 0 && (bytes[0] === 0x01 || bytes[0] === 0x02);
      const payload = isTyped ? bytes.slice(1) : bytes;

      const decoded = RLP.decode(payload);
      // 4-field receipt structure
      expect(decoded).to.be.an('array').with.lengthOf(4);

      // Field 0: root/status
      const decodedRootHex = prepend0x(toHexString(decoded[0] as Uint8Array));
      expect(decodedRootHex).to.equal(expectedReceipt.root);

      // Field 1: cumulativeGasUsed (compare numerically to handle any leading-zero differences)
      const decodedCumulativeGasUsedHex = prepend0x(toHexString(decoded[1] as Uint8Array));
      expect(BigInt(decodedCumulativeGasUsedHex)).to.equal(BigInt(expectedReceipt.cumulativeGasUsed));

      // Field 2: logsBloom
      const decodedLogsBloomHex = prepend0x(toHexString(decoded[2] as Uint8Array));
      expect(decodedLogsBloomHex).to.equal(expectedReceipt.logsBloom);

      // Field 3: logs
      expect(decoded[3]).to.be.an('array').with.lengthOf(expectedReceipt.logs.length);
      expectedReceipt.logs.forEach((log, i) => {
        const [addr, topics, data] = (decoded[3] as NestedUint8Array)[i] as NestedUint8Array;
        const decodedAddrHex = prepend0x(toHexString(addr as Uint8Array));
        expect(decodedAddrHex).to.equal(log.address);
        expect(topics).to.be.an('array').with.lengthOf(log.topics.length);
        log.topics.forEach((topic, j) => {
          const decodedTopicHex = prepend0x(toHexString(topics[j] as Uint8Array));
          expect(decodedTopicHex).to.equal(topic);
        });
        const decodedDataHex = prepend0x(toHexString(data as Uint8Array));
        expect(decodedDataHex).to.equal(log.data);
      });
    }
  });
});
