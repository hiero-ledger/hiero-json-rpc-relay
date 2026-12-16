// SPDX-License-Identifier: Apache-2.0

import { assert, assertArgument, getBigInt, getBytes, hexlify, recoverAddress, toBeArray } from 'ethers';
import { keccak256, Signature } from 'ethers/crypto';
import { Transaction } from 'ethers/transaction';

/**
 * A value that can be RLP-encoded: a byte string or a (nested) list of them.
 */
export type RlpItem = Uint8Array | RlpItem[];

const EMPTY_BYTES = new Uint8Array(0);
const ZERO = BigInt(0);

/** Transaction types this module encodes; others fall back to ethers. */
const LINEAR_TYPES: ReadonlySet<number> = new Set([0, 1, 2, 4]);

/**
 * Builds an RLP length prefix.
 *
 * @param length - Length of the payload being prefixed.
 * @param shortOffset - 0x80 for byte strings, 0xc0 for lists.
 */
function encodeLengthPrefix(length: number, shortOffset: number): Uint8Array {
  if (length <= 55) {
    return Uint8Array.of(shortOffset + length);
  }
  const lengthBytes = toBeArray(length);
  return Uint8Array.of(shortOffset + 55 + lengthBytes.length, ...lengthBytes);
}

/**
 * Appends the RLP encoding of `item` to `chunks` and returns its encoded length.
 * Every byte is pushed exactly once, so the total work is linear in the output size.
 */
function appendRlp(item: RlpItem, chunks: Uint8Array[]): number {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0] <= 0x7f) {
      chunks.push(item);
      return 1;
    }
    const prefix = encodeLengthPrefix(item.length, 0x80);
    chunks.push(prefix, item);
    return prefix.length + item.length;
  }

  // The list prefix depends on the payload length, so reserve its slot and fill it in afterwards.
  const prefixIndex = chunks.push(EMPTY_BYTES) - 1;
  let payloadLength = 0;
  for (const child of item) {
    payloadLength += appendRlp(child, chunks);
  }
  const prefix = encodeLengthPrefix(payloadLength, 0xc0);
  chunks[prefixIndex] = prefix;
  return prefix.length + payloadLength;
}

/**
 * RLP-encodes `item` in time linear in the size of the output.
 *
 * ethers' `encodeRlp` concatenates every child into a growing array, which is O(n²) in the number
 * of list items: a 130 KB transaction with ~5k access-list entries takes ~1.5 s to encode and a
 * ~500 KB one ~20 s, all of it synchronous on the event loop.
 */
export function encodeRlpLinear(item: RlpItem): Uint8Array {
  const chunks: Uint8Array[] = [];
  appendRlp(item, chunks);
  return Buffer.concat(chunks);
}

function quantity(value: bigint | number, name: string): Uint8Array {
  const result = toBeArray(getBigInt(value, 'value'));
  assertArgument(result.length <= 32, 'value too large', `tx.${name}`, value);
  return result;
}

function address(value: string | null): Uint8Array {
  return value ? getBytes(value) : EMPTY_BYTES;
}

function accessListItems(tx: Transaction): RlpItem[] {
  return (tx.accessList ?? []).map(({ address: entryAddress, storageKeys }) => [
    getBytes(entryAddress),
    storageKeys.map((key) => getBytes(key)),
  ]);
}

function authorizationListItems(tx: Transaction): RlpItem[] {
  return (tx.authorizationList ?? []).map((authorization) => [
    quantity(authorization.chainId, 'chainId'),
    getBytes(authorization.address),
    quantity(authorization.nonce, 'nonce'),
    quantity(authorization.signature.yParity, 'yParity'),
    toBeArray(authorization.signature.r),
    toBeArray(authorization.signature._s),
  ]);
}

/**
 * The fields both encodings share: without the signature, and for a legacy transaction without the
 * EIP-155 chain id suffix. `null` for a type this module does not encode.
 */
function payloadFields(tx: Transaction, type: number): RlpItem[] | null {
  switch (type) {
    case 0:
      return [
        quantity(tx.nonce, 'nonce'),
        quantity(tx.gasPrice ?? 0, 'gasPrice'),
        quantity(tx.gasLimit, 'gasLimit'),
        address(tx.to),
        quantity(tx.value, 'value'),
        getBytes(tx.data),
      ];
    case 1:
      return [
        quantity(tx.chainId, 'chainId'),
        quantity(tx.nonce, 'nonce'),
        quantity(tx.gasPrice ?? 0, 'gasPrice'),
        quantity(tx.gasLimit, 'gasLimit'),
        address(tx.to),
        quantity(tx.value, 'value'),
        getBytes(tx.data),
        accessListItems(tx),
      ];
    case 2:
    case 4: {
      const fields: RlpItem[] = [
        quantity(tx.chainId, 'chainId'),
        quantity(tx.nonce, 'nonce'),
        quantity(tx.maxPriorityFeePerGas ?? 0, 'maxPriorityFeePerGas'),
        quantity(tx.maxFeePerGas ?? 0, 'maxFeePerGas'),
        quantity(tx.gasLimit, 'gasLimit'),
        address(tx.to),
        quantity(tx.value, 'value'),
        getBytes(tx.data),
        accessListItems(tx),
      ];
      if (type === 4) {
        fields.push(authorizationListItems(tx));
      }
      return fields;
    }
    default:
      return null;
  }
}

/**
 * The chain id a legacy transaction is encoded with (0 for a pre-EIP-155 transaction).
 */
function legacyChainId(tx: Transaction, sig: Signature | null): bigint {
  if (tx.chainId !== ZERO) {
    const chainId = getBigInt(tx.chainId, 'tx.chainId');
    assertArgument(
      !sig || sig.networkV == null || sig.legacyChainId === chainId,
      'tx.chainId/sig.v mismatch',
      'sig',
      sig,
    );
    return chainId;
  }
  return tx.signature?.legacyChainId ?? ZERO;
}

/**
 * Encodes `tx` with the linear RLP encoder. Mirrors ethers 6 `_serializeLegacy` / `_serializeEip2930` /
 * `_serializeEip1559` / `_serializeEip7702`, including their validation, so the output and the errors
 * are the same as `tx.serialized` (`sig` set) or `tx.unsignedSerialized` (`sig` null).
 *
 * @returns The encoding, or `null` for a type this module does not encode (the caller falls back to ethers).
 */
function serialize(tx: Transaction, sig: Signature | null): Uint8Array | null {
  const type = tx.inferType();
  const fields = payloadFields(tx, type);
  if (fields == null) {
    return null;
  }

  if (type === 0) {
    const chainId = legacyChainId(tx, sig);
    if (sig == null) {
      if (chainId !== ZERO) {
        // EIP-155: the signed payload carries [chainId, 0, 0] in place of [v, r, s].
        fields.push(toBeArray(chainId), EMPTY_BYTES, EMPTY_BYTES);
      }
      return encodeRlpLinear(fields);
    }
    let v = BigInt(27 + sig.yParity);
    if (chainId !== ZERO) {
      v = Signature.getChainIdV(chainId, sig.v);
    } else {
      assertArgument(BigInt(sig.v) === v, 'tx.chainId/sig.v mismatch', 'sig', sig);
    }
    fields.push(toBeArray(v), toBeArray(sig.r), toBeArray(sig._s));
    return encodeRlpLinear(fields);
  }

  if (sig != null) {
    fields.push(quantity(sig.yParity, 'yParity'), toBeArray(sig.r), toBeArray(sig.s));
  }
  const payload = encodeRlpLinear(fields);
  const result = new Uint8Array(payload.length + 1);
  result[0] = type;
  result.set(payload, 1);
  return result;
}

/**
 * Computes the same bytes as ethers' `tx.unsignedSerialized` (the payload the sender signs) in linear time.
 *
 * @returns The unsigned payload, or `null` for a transaction type this does not cover (fall back to ethers).
 */
export function serializeUnsignedTransaction(tx: Transaction): Uint8Array | null {
  return serialize(tx, null);
}

/**
 * Computes the same bytes as ethers' `tx.serialized` in linear time.
 *
 * @returns The signed encoding, or `null` for a transaction type this does not cover (fall back to ethers).
 * @throws If `tx` is not signed, like ethers.
 */
export function serializeSignedTransaction(tx: Transaction): Uint8Array | null {
  assert(
    tx.signature != null,
    'cannot serialize unsigned transaction; maybe you meant .unsignedSerialized',
    'UNSUPPORTED_OPERATION',
    {
      operation: '.serialized',
    },
  );
  return serialize(tx, tx.signature);
}

/**
 * `tx.serialized` as hex, without ethers' O(n²) encoder for the types this module covers.
 */
export function serializedTransactionHex(tx: Transaction): string {
  const encoded = serializeSignedTransaction(tx);
  return encoded == null ? tx.serialized : hexlify(encoded);
}

/**
 * `tx.unsignedSerialized` as hex, without ethers' O(n²) encoder for the types this module covers.
 */
export function unsignedSerializedTransactionHex(tx: Transaction): string {
  const encoded = serializeUnsignedTransaction(tx);
  return encoded == null ? tx.unsignedSerialized : hexlify(encoded);
}

/**
 * Shadows a getter of the ethers `Transaction` prototype with a value computed on first access only.
 */
function memoize<T>(tx: Transaction, property: string, compute: () => T): void {
  Object.defineProperty(tx, property, {
    configurable: true,
    enumerable: false,
    get(): T {
      const value = compute();
      Object.defineProperty(tx, property, { value, configurable: false, enumerable: false, writable: false });
      return value;
    },
  });
}

/**
 * Decodes a raw signed transaction without ever running ethers' O(n²) RLP encoder on it.
 *
 * Every access to ethers' `serialized`, `hash`, `unsignedSerialized`, `unsignedHash` and `from` re-encodes
 * the whole transaction. On the returned instance those properties are computed at most once:
 * - `serialized` and `hash` come from the raw bytes the caller sent (the exact payload submitted to the
 *   network, so `hash` is the hash the network and the mirror node report for it);
 * - `unsignedSerialized`, `unsignedHash` and `from` use the linear encoder.
 *
 * The returned transaction must be treated as read-only: these values are not recomputed if a field changes.
 *
 * @param rawTransaction - 0x-prefixed hex of the signed transaction.
 * @throws Whatever `Transaction.from` throws for malformed input.
 */
export function decodeRawTransaction(rawTransaction: string): Transaction {
  const tx = Transaction.from(rawTransaction);

  // ethers returns null for the hash of, and refuses to serialize, an unsigned transaction: keep that.
  if (tx.signature != null) {
    const rawBytes = getBytes(rawTransaction);
    memoize(tx, 'serialized', () => hexlify(rawBytes));
    memoize(tx, 'hash', () => keccak256(rawBytes));
  }

  if (!LINEAR_TYPES.has(tx.type ?? -1)) {
    return tx;
  }
  memoize(tx, 'unsignedSerialized', () => unsignedSerializedTransactionHex(tx));
  memoize(tx, 'unsignedHash', () => keccak256(tx.unsignedSerialized));
  memoize(tx, 'from', () =>
    tx.signature == null ? null : recoverAddress(tx.unsignedHash, tx.signature.getCanonical()),
  );

  return tx;
}
