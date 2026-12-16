// SPDX-License-Identifier: Apache-2.0

import { RLP } from '@ethereumjs/rlp';
import { Signature } from 'ethers/crypto';
import type { AuthorizationLike } from 'ethers/transaction';
import { Transaction as EthersTransaction } from 'ethers/transaction';

import { numberTo0x, prepend0x, strip0x, toHash32 } from '../../formatters';
import { obtainBlockGasLimit } from '../config/blockGasLimit';
import constants from '../constants';
import {
  type AuthorizationListEntry,
  Block,
  type Transaction,
  type Transaction1559,
  type Transaction2930,
  type Transaction7702,
} from '../model';
import { type MirrorNodeBlock } from '../types/mirrorNode';
import { serializedTransactionHex, unsignedSerializedTransactionHex } from '../utils/rawTransaction';

interface BlockFactoryParams {
  blockResponse: MirrorNodeBlock;
  txArray: Transaction[] | string[];
  gasPrice: string;
  receiptsRoot: string;
}

export class BlockFactory {
  static async createBlock(params: BlockFactoryParams): Promise<Block> {
    const { blockResponse, txArray, gasPrice, receiptsRoot } = params;

    const blockHash = toHash32(blockResponse.hash);
    const timestampRange = blockResponse.timestamp;
    const timestamp = timestampRange.from.substring(0, timestampRange.from.indexOf('.'));

    return new Block({
      baseFeePerGas: gasPrice,
      difficulty: constants.ZERO_HEX,
      extraData: constants.EMPTY_HEX,
      gasLimit: numberTo0x(obtainBlockGasLimit(blockResponse.hapi_version)),
      gasUsed: numberTo0x(blockResponse.gas_used ?? 0),
      hash: blockHash,
      logsBloom: blockResponse.logs_bloom === constants.EMPTY_HEX ? constants.EMPTY_BLOOM : blockResponse.logs_bloom,
      miner: constants.ZERO_ADDRESS_HEX,
      mixHash: constants.ZERO_HEX_32_BYTE,
      nonce: constants.ZERO_HEX_8_BYTE,
      number: numberTo0x(blockResponse.number),
      parentHash: blockResponse.previous_hash.substring(0, 66),
      receiptsRoot,
      timestamp: numberTo0x(Number(timestamp)),
      sha3Uncles: constants.EMPTY_ARRAY_HEX,
      size: numberTo0x(blockResponse.size | 0),
      stateRoot: constants.DEFAULT_ROOT_HASH,
      totalDifficulty: constants.ZERO_HEX,
      transactions: txArray,
      transactionsRoot: txArray.length === 0 ? constants.DEFAULT_ROOT_HASH : blockHash,
      uncles: [],
    });
  }

  /**
   * Reconstructs the RLP-encoded raw transaction from a Transaction model object.
   * Builds an ethers.Transaction for field validation and the EIP-2718 envelope, but encodes it with the
   * linear RLP encoder: ethers' own encoder is O(n²) in the number of access/authorization list items.
   *
   * @param {Transaction} tx - The transaction model object from eth_getTransactionByHash.
   * @returns {string} The RLP-encoded raw transaction as a hex string.
   */
  static rlpEncodeTx(tx: Transaction): string {
    const txType = Number(tx.type);

    // Set signature - pad empty/zero values for synthetic transactions
    const r = tx.r === '0x' || tx.r === '0x0' ? constants.ZERO_HEX_32_BYTE : prepend0x(strip0x(tx.r).padStart(64, '0'));
    const s = tx.s === '0x' || tx.s === '0x0' ? constants.ZERO_HEX_32_BYTE : prepend0x(strip0x(tx.s).padStart(64, '0'));

    const ethersTx = new EthersTransaction();

    // Common fields
    ethersTx.type = txType;
    ethersTx.to = tx.to;
    ethersTx.nonce = Number(tx.nonce);
    ethersTx.gasLimit = BigInt(tx.gas);
    ethersTx.data = tx.input;
    ethersTx.value = BigInt(tx.value);
    ethersTx.chainId = tx.chainId ? BigInt(tx.chainId) : BigInt(0);

    // Type-specific handling
    switch (txType) {
      case 4: {
        // EIP-7702
        const t = tx as Transaction7702;
        ethersTx.maxFeePerGas = BigInt(t.maxFeePerGas);
        ethersTx.maxPriorityFeePerGas = BigInt(t.maxPriorityFeePerGas);
        ethersTx.accessList = t.accessList ?? [];
        ethersTx.authorizationList = t.authorizationList
          ? t.authorizationList.map((entry: AuthorizationListEntry) => {
              return {
                chainId: entry.chainId,
                nonce: entry.nonce,
                address: entry.address,
                signature: Signature.from({
                  r: entry.r,
                  s: entry.s,
                  yParity: Number(entry.yParity) as 0 | 1,
                }),
              } as AuthorizationLike;
            })
          : [];
        break;
      }
      case 2: {
        // EIP-1559
        const t = tx as Transaction1559;
        ethersTx.maxFeePerGas = BigInt(t.maxFeePerGas);
        ethersTx.maxPriorityFeePerGas = BigInt(t.maxPriorityFeePerGas);
        ethersTx.accessList = (tx as Transaction2930).accessList ?? [];
        break;
      }
      case 1: {
        // EIP-2930
        ethersTx.gasPrice = BigInt(tx.gasPrice);
        ethersTx.accessList = (tx as Transaction2930).accessList ?? [];
        break;
      }
      default: {
        // Legacy (type 0)
        ethersTx.gasPrice = BigInt(tx.gasPrice);
      }
    }

    // Custom handling for synthetic legacy transactions to avoid EIP-155 encoding of chainId
    if (ethersTx.isLegacy() && tx.r === constants.EMPTY_HEX && tx.s === constants.EMPTY_HEX) {
      return unsignedSerializedTransactionHex(ethersTx);
    }

    ethersTx.signature = Signature.from({
      r,
      s,
      v: Number(tx.v ?? '0x0'),
    });

    return serializedTransactionHex(ethersTx);
  }

  /**
   * Constructs the canonical block header field array in the order expected by
   * EVM-compatible RLP encoding, adapted for Hedera-specific semantics.
   *
   * The returned array maps directly to the Ethereum block header structure,
   * with certain fields overridden to reflect Hedera network behavior
   * (e.g., fixed beneficiary and empty ommers list).
   *
   * Field mapping (Ethereum notation → value source):
   * - Hp (parentHash)         - block.parentHash
   * - Ho (ommersHash)         - constants.EMPTY_ARRAY_HEX
   * - Hc (beneficiary)        - constants.HEDERA_NODE_REWARD_ACCOUNT_ADDRESS
   * - Hr (stateRoot)          - block.stateRoot
   * - Ht (transactionsRoot)   - block.transactionsRoot
   * - He (receiptsRoot)       - block.receiptsRoot
   * - Hb (logsBloom)          - block.logsBloom
   * - Hd (difficulty)         - block.difficulty
   * - Hi (number)             - block.number
   * - Hl (gasLimit)           - block.gasLimit
   * - Hg (gasUsed)            - block.gasUsed
   * - Hs (timestamp)          - block.timestamp
   * - Hx (extraData)          - block.extraData
   * - Ha (prevRandao/mixHash) - block.mixHash
   * - Hn (nonce)              - block.nonce
   * - Hf (baseFeePerGas)      - block.baseFeePerGas
   * - Hw (withdrawalsRoot)    - block.withdrawalsRoot
   *
   * @param block - The block object containing all header-relevant fields.
   * @returns An ordered array of hex-encoded header fields suitable for RLP encoding.
   */
  private static getBlockHeader(block: Block): Array<string> {
    return [
      // Hp - parentHash
      block.parentHash,
      // Ho - ommersHash
      constants.EMPTY_ARRAY_HEX, // keccak256(rlp(()))
      // Hc - beneficiary
      constants.HEDERA_NODE_REWARD_ACCOUNT_ADDRESS, // in Hedera, the rewards are not collected by validators but by a specific account
      // Hr - stateRoot
      block.stateRoot,
      // Ht - transactionsRoot
      block.transactionsRoot,
      // He - receiptsRoot
      block.receiptsRoot,
      // Hb - logsBloom
      block.logsBloom,
      // Hd - difficulty
      block.difficulty,
      // Hi - number
      block.number,
      // Hl - gasLimit
      block.gasLimit,
      // Hg - gasUsed
      block.gasUsed,
      // Hs - timestamp
      block.timestamp,
      // Hx - extraData
      block.extraData,
      // Ha - prevRandao
      block.mixHash,
      // Hn - nonce
      block.nonce,
      // Hf - baseFeePerGas
      block.baseFeePerGas,
      // Hw - withdrawalsRoot
      block.withdrawalsRoot,
    ];
  }

  /**
   * RLP encode a block based on Ethereum Yellow Paper.
   *
   * @param { Block } block - The block object from eth_getBlockByNumber/Hash
   *
   * @returns {Uint8Array} - RLP encoded block as Uint8 array
   */
  static rlpEncodeBlock(block: Block): Uint8Array {
    if (typeof block.transactions[0] === 'string') {
      throw new Error('Block transactions must include full transaction objects for RLP encoding');
    }

    // B=(BH,BT,BU,BW) regarding the yellow paper https://ethereum.github.io/yellowpaper/paper.pdf, Section 4.4.3 on Serialisation.
    // -- BH - block header (Hp, Ho, Hc, Hr, Ht, He, Hb, Hd, Hi, Hl, Hg, Hs, Hx, Ha, Hn, Hf, Hw)
    // -- BT - block transactions (RLP encoded transactions array)
    // -- BU - ommers (empty array)
    // -- BW - withdrawals (empty array)
    return RLP.encode([
      ...BlockFactory.getBlockHeader(block),
      // BT - block transactions (RLP encoded transactions array)
      [...block.transactions.map((tx) => BlockFactory.rlpEncodeTx(tx as Transaction))],
      // BU - ommers (empty array)
      [],
      // BW - withdrawals (empty array)
      [],
    ]);
  }

  /**
   * RLP encode a block header based on Ethereum Yellow Paper.
   *
   * @param { Block } block - The block object from eth_getBlockByNumber/Hash
   *
   * @returns {Uint8Array} - RLP encoded block header as Uint8 array
   */
  static rlpEncodeBlockHeader(block: Block): Uint8Array {
    // Regarding the yellow paper https://ethereum.github.io/yellowpaper/paper.pdf, Section 4.4.3 on Serialisation.
    // -- BH - block header (Hp, Ho, Hc, Hr, Ht, He, Hb, Hd, Hi, Hl, Hg, Hs, Hx, Ha, Hn, Hf, Hw)
    return RLP.encode(BlockFactory.getBlockHeader(block));
  }
}
