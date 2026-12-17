// SPDX-License-Identifier: Apache-2.0

import { type Transaction } from 'ethers/transaction';

import { ConfigService } from '../../config-service/services';
import { prepend0x } from '../formatters';
import { type MirrorNodeClient } from './clients';
import constants from './constants';
import { predefined } from './errors/JsonRpcError';
import { CommonService, type TransactionPoolService } from './services';
import { type RequestDetails } from './types';
import { type IAccountBalance, type IAccountInfo } from './types/mirrorNode';
import { decodeRawTransaction } from './utils/rawTransaction';
import { validateAuthorizationList } from './validators/authorizationList';

/**
 * Precheck class for handling various prechecks before sending a raw transaction.
 */
export class Precheck {
  private readonly mirrorNodeClient: MirrorNodeClient;
  private readonly chain: string;
  private readonly transactionPoolService: TransactionPoolService;

  /**
   * Creates an instance of Precheck.
   * @param mirrorNodeClient - The MirrorNodeClient instance.
   * @param chainId - The chain ID.
   * @param transactionPoolService
   */
  constructor(mirrorNodeClient: MirrorNodeClient, chainId: string, transactionPoolService: TransactionPoolService) {
    this.mirrorNodeClient = mirrorNodeClient;
    this.chain = chainId;
    this.transactionPoolService = transactionPoolService;
  }

  /**
   * Parses the transaction if needed.
   *
   * A raw transaction is decoded with {@link decodeRawTransaction}: its `serialized` and `hash` are the
   * caller's raw bytes and their keccak256, and `from` is computed once, so reading them never re-runs
   * ethers' O(n²) RLP encoder. Run {@link validateRawTransactionStateless} on the raw bytes first.
   *
   * @param transaction - The transaction to parse.
   * @returns {Transaction} The parsed transaction.
   */
  public static parseRawTransaction(transaction: string | Transaction): Transaction {
    try {
      return typeof transaction === 'string' ? decodeRawTransaction(transaction) : transaction;
    } catch (e) {
      throw predefined.INVALID_ARGUMENTS((e as Error).message.toString());
    }
  }

  /**
   * Returns the transaction type a raw transaction declares in its first byte, without decoding it:
   * an EIP-2718 type byte, or 0 for a legacy transaction (an RLP list, whose first byte is >= 0xc0).
   * Uses the same rule as ethers' `Transaction.from`.
   *
   * @param transaction - The raw transaction bytes.
   * @returns The declared type, or `null` for empty input.
   */
  public static rawTransactionType(transaction: Uint8Array): number | null {
    if (transaction.length === 0) {
      return null;
    }
    return transaction[0] >= 0x7f ? 0 : transaction[0];
  }

  /**
   * Prechecks that only need the raw transaction bytes. Run them before decoding: decoding and
   * re-encoding cost grows with the number of list items in the input, so a transaction that is too
   * large, or of a type that is always rejected, must not pay for it.
   *
   * @param transaction - The raw transaction bytes, as received.
   * @throws {JsonRpcError} If the transaction is too large or of an unsupported type.
   */
  validateRawTransactionStateless(transaction: Uint8Array): void {
    this.transactionSize(transaction);
    this.transactionType({ type: Precheck.rawTransactionType(transaction) });
  }

  /**
   * Checks if the value of the transaction is valid.
   * @param tx - The transaction.
   */
  value(tx: Transaction): void {
    if ((tx.value > 0 && tx.value < constants.TINYBAR_TO_WEIBAR_COEF) || tx.value < 0) {
      throw predefined.VALUE_TOO_LOW;
    }
  }

  /**
   * Performs basic, stateless prechecks (for example, to determine whether
   * a transaction is eligible to be stored in the transaction pool).
   *
   * This method validates transaction properties that can be checked
   * without fetching additional data asynchronously.
   *
   * It throws if any of the checks fail.
   *
   * @param parsedTx - The parsed transaction.
   * @throws If the transaction does not meet tx-pool eligibility requirements.
   */
  validateBasicPropertiesStateless(parsedTx: Transaction): void {
    this.callDataSize(parsedTx);
    this.initcodeSize(parsedTx);
    this.transactionType(parsedTx);
    this.gasLimit(parsedTx);
    this.chainId(parsedTx);
    this.value(parsedTx);
    this.accessList(parsedTx);
    this.authorizationList(parsedTx);
  }

  /**
   * Network-state stateful prechecks: gas price, access list, receiver.
   * Runs inside Lock 2 (execution), after pool save and before CN submission.
   */
  async validateReceiverAndGasStateful(
    parsedTx: Transaction,
    networkGasPriceInWeiBars: number,
    requestDetails: RequestDetails,
  ): Promise<void> {
    this.gasPrice(parsedTx, networkGasPriceInWeiBars);
    await this.receiverAccount(parsedTx, requestDetails);
  }

  /**
   * Verifies the account.
   * @param tx - The transaction.
   * @param requestDetails - The request details for logging and tracking.
   */
  async verifyAccount(tx: Transaction, requestDetails: RequestDetails): Promise<IAccountInfo> {
    const accountInfo = await this.mirrorNodeClient.getAccount(tx.from!, requestDetails);
    if (accountInfo == null) {
      throw predefined.RESOURCE_NOT_FOUND(`address '${tx.from}'.`).asClientError();
    }

    return accountInfo;
  }

  /**
   * Checks the nonce of the transaction.
   * @param tx - The transaction.
   * @param accountNonce - The nonce of the account.
   */
  nonce(tx: Transaction, accountNonce: number | undefined): void {
    // eslint-disable-next-line eqeqeq
    if (accountNonce == undefined) {
      throw predefined.RESOURCE_NOT_FOUND(`Account nonce unavailable for address: ${tx.from}.`);
    }

    if (accountNonce > tx.nonce) {
      throw predefined.NONCE_TOO_LOW(tx.nonce, accountNonce);
    }
  }

  /**
   * Validates that the transaction's chain ID matches the network's chain ID.
   * Legacy unprotected transactions (pre-EIP155) are exempt from this check.
   *
   * @param tx - The transaction to validate.
   * @throws {JsonRpcError} If the transaction's chain ID doesn't match the network's chain ID.
   */
  chainId(tx: Transaction): void {
    const txChainId = prepend0x(Number(tx.chainId).toString(16));
    const passes = this.isLegacyUnprotectedEtx(tx) || txChainId === this.chain;
    if (!passes) {
      throw predefined.UNSUPPORTED_CHAIN_ID(txChainId, this.chain);
    }
  }

  /**
   * Checks if the transaction is an (unprotected) pre-EIP155 transaction.
   * Conditions include chainId being 0x0 and the signature's v value being either 27 or 28.
   * @param tx the Ethereum transaction
   */
  isLegacyUnprotectedEtx(tx: Transaction): boolean {
    const chainId = tx.chainId;
    const vValue = tx.signature?.v;
    return chainId === BigInt(0) && (vValue === 27 || vValue === 28);
  }

  /**
   * Checks the gas price of the transaction.
   * @param tx - The transaction.
   * @param networkGasPriceInWeiBars - The predefined gas price of the network in weibar.
   */
  gasPrice(tx: Transaction, networkGasPriceInWeiBars: number): void {
    const networkGasPrice = BigInt(networkGasPriceInWeiBars);

    const txGasPrice = BigInt(tx.gasPrice || tx.maxFeePerGas! + tx.maxPriorityFeePerGas!);

    // **notice: Pass gasPrice precheck if txGasPrice is greater than the minimum network's gas price value,
    //          OR if the transaction is the deterministic deployment transaction (a special case),
    //          OR paymaster is used for fully subsidized transactions where gasPrice was set 0 by the user and the provider set a gas allowance
    // **explanation: The deterministic deployment transaction is pre-signed with a gasPrice value of only 10 hbars,
    //                which is lower than the minimum gas price value in all Hedera network environments. Therefore,
    //                this special case is exempt from the precheck in the Relay, and the gas price logic will be resolved at the Services level.
    //                The same is true for fully subsidized transactions, where the precheck about the gasPrice is not needed anymore.
    const passes =
      txGasPrice >= networkGasPrice ||
      Precheck.isDeterministicDeploymentTransaction(tx) ||
      CommonService.getPaymasterIfTxCanBeSubsidized(tx.to);

    if (!passes) {
      if (ConfigService.get('GAS_PRICE_TINY_BAR_BUFFER')) {
        // Check if failure is within buffer range (Often it's by 1 tinybar) as network gasprice calculation can change slightly.
        // e.g gasPrice=1450000000000, requiredGasPrice=1460000000000, in which case we should allow users to go through and let the network check
        const txGasPriceWithBuffer = txGasPrice + BigInt(ConfigService.get('GAS_PRICE_TINY_BAR_BUFFER'));
        if (txGasPriceWithBuffer >= networkGasPrice) {
          return;
        }
      }

      throw predefined.GAS_PRICE_TOO_LOW(txGasPrice, networkGasPrice);
    }
  }

  /**
   * Checks if a transaction is the deterministic deployment transaction.
   * @param tx - The transaction to check.
   * @returns Returns true if the transaction is the deterministic deployment transaction, otherwise false.
   */
  static isDeterministicDeploymentTransaction(tx: Transaction): boolean {
    return tx.serialized === constants.DETERMINISTIC_DEPLOYER_TRANSACTION;
  }

  /**
   * Checks the balance of the sender account.
   * @param tx - The transaction.
   * @param accountBalance - The account balance information.
   */
  balance(tx: Transaction, accountBalance: IAccountBalance | undefined): void {
    // eslint-disable-next-line eqeqeq
    if (accountBalance?.balance == undefined) {
      throw predefined.RESOURCE_NOT_FOUND(`Account balance unavailable for address: ${tx.from}.`);
    }

    const txGasPrice = BigInt(tx.gasPrice || tx.maxFeePerGas! + tx.maxPriorityFeePerGas!);
    const txTotalValue = tx.value + txGasPrice * tx.gasLimit;
    const accountBalanceInWeiBars = BigInt(accountBalance.balance) * BigInt(constants.TINYBAR_TO_WEIBAR_COEF);

    if (accountBalanceInWeiBars < txTotalValue) {
      throw predefined.INSUFFICIENT_ACCOUNT_BALANCE;
    }
  }

  /**
   * Checks the gas limit of the transaction.
   * @param tx - The transaction.
   */
  gasLimit(tx: Transaction): void {
    const gasLimit = Number(tx.gasLimit);
    const intrinsicGasCost = Precheck.transactionIntrinsicGasCost(tx);
    const maxTransactionGasLimit = ConfigService.get('MAX_TRANSACTION_GAS_LIMIT');

    if (gasLimit > maxTransactionGasLimit) {
      throw predefined.GAS_LIMIT_TOO_HIGH(gasLimit, maxTransactionGasLimit);
    } else if (gasLimit < intrinsicGasCost) {
      throw predefined.GAS_LIMIT_TOO_LOW(gasLimit, intrinsicGasCost);
    }
  }

  /**
   * Checks if the value of the access was not set for legacy transactions.
   *
   * @param tx - The transaction to validate.
   */
  accessList(tx: Transaction): void {
    if (Number(tx.type) === 0 && (tx.accessList ?? []).length > 0) {
      throw predefined.INVALID_PARAMETER('accessList', 'not supported for legacy transactions');
    }
  }

  /**
   * Validates the authorization list entries for EIP-7702 (type 4) transactions.
   *
   * @param tx - The transaction to validate.
   * @throws {JsonRpcError} If any entry contains an invalid address.
   */
  authorizationList(tx: Transaction): void {
    validateAuthorizationList(Number(tx.type), tx.authorizationList);

    // EIP-7702 mandates that tx.to must not be null
    if (tx.type === 4 && tx.to == null) {
      throw predefined.INVALID_PARAMETER('to', 'type 4 transaction cannot be used to create contract');
    }
  }

  /**
   * Calculates the intrinsic gas cost based on EIP-7623 floor pricing rules.
   *
   * The intrinsic gas is calculated as:
   *   max(standardIntrinsicGas, floorPrice)
   *
   * Where:
   *   - standardIntrinsicGas = TX_BASE_COST + calldata cost + contract creation cost + auth list cost
   *   - floorPrice = TX_BASE_COST + TOTAL_COST_FLOOR_PER_TOKEN * tokens_in_calldata
   *   - tokens_in_calldata = zero_bytes + non_zero_bytes * 4
   *
   * @see https://eips.ethereum.org/EIPS/eip-7623
   * @see https://eips.ethereum.org/EIPS/eip-7702
   * @see https://eips.ethereum.org/EIPS/eip-3860
   *
   * @param tx - The transaction object
   * @returns The intrinsic gas cost (maximum of standard cost and floor price).
   */
  public static transactionIntrinsicGasCost(tx: Transaction): number {
    const calldata = tx.data?.replace('0x', '') || '';

    // Count zero and non-zero bytes in calldata
    let zeroBytes = 0;
    let nonZeroBytes = 0;
    for (let index = 0; index < calldata.length; index += 2) {
      const byte = calldata[index] + calldata[index + 1];
      if (byte === '00') {
        zeroBytes++;
      } else {
        nonZeroBytes++;
      }
    }

    // EIP-7623: tokens_in_calldata = zero_bytes + non_zero_bytes * 4
    const tokensInCalldata = zeroBytes + nonZeroBytes * 4;

    // Standard intrinsic gas cost (EIP-7623: STANDARD_TOKEN_COST * tokens)
    let standardIntrinsicGas = constants.TX_BASE_COST + constants.STANDARD_TOKEN_COST * tokensInCalldata;

    // EIP-3860: Add contract creation cost if tx.to is null (contract deployment)
    const isContractCreation = tx.to === null || tx.to === undefined;
    if (isContractCreation) {
      const calldataLengthInBytes = calldata.length / 2;
      const words = Math.ceil(calldataLengthInBytes / 32);
      standardIntrinsicGas += constants.TX_CREATE_EXTRA + constants.INITCODE_WORD_COST * words;
    }

    // EIP-7702: Add authorization list cost for type 4 transactions
    const authorizationList = tx.authorizationList;
    if (tx.type === 4 && authorizationList && Array.isArray(authorizationList)) {
      standardIntrinsicGas += constants.PER_EMPTY_ACCOUNT_COST * authorizationList.length;
    }

    // EIP-2930: Add access list cost
    const accessList = tx.accessList || [];
    standardIntrinsicGas +=
      constants.ACCESS_LIST_ADDRESS_COST * accessList.length +
      constants.ACCESS_LIST_STORAGE_KEY_COST * accessList.flatMap(({ storageKeys }) => storageKeys).length;

    // EIP-7623: Floor price for calldata-heavy transactions
    const floorPrice = constants.TX_BASE_COST + constants.TOTAL_COST_FLOOR_PER_TOKEN * tokensInCalldata;

    // Return the maximum of standard intrinsic gas and floor price
    return Math.max(standardIntrinsicGas, floorPrice);
  }

  /**
   * Validates that the transaction size is within the allowed limit.
   *
   * Measures the raw bytes the caller sent. It must not measure `tx.serialized` of a decoded transaction:
   * that re-encodes the whole transaction, at a cost quadratic in its number of list items, before the
   * size can be checked.
   *
   * @param transaction - The raw transaction bytes to validate.
   * @throws {JsonRpcError} If the transaction size exceeds the configured limit.
   */
  transactionSize(transaction: Uint8Array): void {
    const totalRawTransactionSizeInBytes = transaction.length;
    const transactionSizeLimit = constants.SEND_RAW_TRANSACTION_SIZE_LIMIT;
    if (totalRawTransactionSizeInBytes > transactionSizeLimit) {
      throw predefined.TRANSACTION_SIZE_LIMIT_EXCEEDED(totalRawTransactionSizeInBytes, transactionSizeLimit);
    }
  }

  /**
   * Validates that the call data size is within the allowed limit.
   * The data field length is converted from hex string length to byte count
   * by subtracting the '0x' prefix (2 characters) and dividing by 2 (since each byte is represented by 2 hex characters).
   *
   * @param tx - The transaction to validate.
   * @throws {JsonRpcError} If the call data size exceeds the configured limit.
   */
  callDataSize(tx: Transaction): void {
    const totalCallDataSizeInBytes = tx.data.replace('0x', '').length / 2;
    const callDataSizeLimit = constants.CALL_DATA_SIZE_LIMIT;
    if (totalCallDataSizeInBytes > callDataSizeLimit) {
      throw predefined.CALL_DATA_SIZE_LIMIT_EXCEEDED(totalCallDataSizeInBytes, callDataSizeLimit);
    }
  }

  /**
   * Validates that the initcode size does not exceed the EIP-3860 limit for contract creation transactions.
   * Only applies when `tx.to` is null (i.e. the transaction is a contract deployment).
   * The data field of a contract creation transaction IS the initcode.
   *
   * @param tx - The transaction to validate.
   * @throws {JsonRpcError} If the initcode size exceeds the EIP-3860 limit of 49152 bytes.
   * @see https://eips.ethereum.org/EIPS/eip-3860
   */
  initcodeSize(tx: Transaction): void {
    if (tx.to !== null) return;
    const initcodeSizeInBytes = tx.data.replace('0x', '').length / 2;
    if (initcodeSizeInBytes > constants.MAX_INITCODE_SIZE) {
      throw predefined.INITCODE_SIZE_LIMIT_EXCEEDED(initcodeSizeInBytes, constants.MAX_INITCODE_SIZE);
    }
  }

  /**
   * Validates the transaction type and throws an error if the transaction is unsupported.
   * Specifically, blob transactions (type 3) are not supported as per HIP 866, and
   * EIP-7702 transactions (type 4) are gated behind the `TX_TYPE_4_ENABLED` feature flag.
   * @param tx The transaction object to validate (only its type is read).
   * @throws {Error} Throws a predefined error if the transaction type is unsupported.
   */
  transactionType(tx: Pick<Transaction, 'type'>): void {
    // Blob transactions are not supported as per HIP 866
    if (tx.type === 3) {
      throw predefined.UNSUPPORTED_TRANSACTION_TYPE_3;
    }

    if (tx.type === 4 && !ConfigService.get('TX_TYPE_4_ENABLED')) {
      throw predefined.UNSUPPORTED_TRANSACTION_TYPE_4;
    }
  }

  /**
   * Checks if the receiver account exists and has receiver_sig_required set to true.
   * @param tx - The transaction.
   * @param requestDetails - The request details for logging and tracking.
   */
  async receiverAccount(tx: Transaction, requestDetails: RequestDetails): Promise<void> {
    if (tx.to) {
      const verifyAccount = await this.mirrorNodeClient.getAccount(tx.to, requestDetails);

      // When `receiver_sig_required` is set to true, the receiver's account must sign all incoming transactions.
      if (verifyAccount && verifyAccount.receiver_sig_required) {
        throw predefined.RECEIVER_SIGNATURE_ENABLED;
      }
    }
  }
}
