// SPDX-License-Identifier: Apache-2.0

import { expect } from 'chai';
import {
  concat,
  decodeRlp,
  encodeRlp,
  getBytes,
  hexlify,
  keccak256,
  Signature,
  Transaction,
  type TransactionLike,
  type TransactionRequest,
  Wallet,
} from 'ethers';

import {
  decodeRawTransaction,
  encodeRlpLinear,
  type RlpItem,
  serializedTransactionHex,
  serializeSignedTransaction,
  serializeUnsignedTransaction,
  unsignedSerializedTransactionHex,
} from '../../../../src/relay/lib/utils/rawTransaction';
import { growthRatioFor4xInput } from '../../helpers';

const wallet = new Wallet('0x' + '11'.repeat(32));
const chainId = 298;
const to = '0x' + '22'.repeat(20);

const accessList = [
  { address: '0x' + '33'.repeat(20), storageKeys: [] },
  { address: '0x' + '44'.repeat(20), storageKeys: ['0x' + '00'.repeat(32), '0x' + 'ab'.repeat(32)] },
];

const bigAccessList = (entries: number): { address: string; storageKeys: string[] }[] =>
  Array.from({ length: entries }, (_, i) => ({
    address: '0x' + i.toString(16).padStart(40, '0'),
    storageKeys: [],
  }));

const sign = (tx: TransactionRequest): Promise<string> => wallet.signTransaction(tx);

/**
 * A signed EIP-1559 transaction with `entries` access-list entries, built without ethers' O(n²) encoder
 * (`wallet.signTransaction` would serialize it with ethers, which takes seconds for large lists).
 */
const signedTransactionWithAccessList = (entries: number): Transaction => {
  const tx = Transaction.from({
    type: 2,
    chainId,
    nonce: 0,
    maxFeePerGas: 1,
    maxPriorityFeePerGas: 1,
    gasLimit: 15_000_000,
    to,
    accessList: bigAccessList(entries),
  });
  tx.signature = wallet.signingKey.sign(keccak256(unsignedSerializedTransactionHex(tx)));
  return tx;
};

const toHexItem = (item: RlpItem): unknown => (item instanceof Uint8Array ? hexlify(item) : item.map(toHexItem));

describe('rawTransaction', () => {
  describe('encodeRlpLinear', () => {
    const cases: Record<string, RlpItem> = {
      'empty string': new Uint8Array(0),
      'single byte below 0x80': Uint8Array.of(0x7f),
      'single byte 0x80': Uint8Array.of(0x80),
      'zero byte': Uint8Array.of(0x00),
      '55-byte string': new Uint8Array(55).fill(1),
      '56-byte string': new Uint8Array(56).fill(1),
      '64 KiB string': new Uint8Array(65536).fill(2),
      'empty list': [],
      'nested empty lists': [[], [[]], [[], [[]]]],
      'list with 55-byte payload': [new Uint8Array(54).fill(3)],
      'list with 56-byte payload': [new Uint8Array(55).fill(3)],
      'long list': Array.from({ length: 300 }, (_, i) => Uint8Array.of(i & 0xff, 0xaa)),
    };

    for (const [name, item] of Object.entries(cases)) {
      it(`should match ethers encodeRlp for ${name}`, () => {
        expect(hexlify(encodeRlpLinear(item))).to.equal(encodeRlp(toHexItem(item) as never));
      });
    }
  });

  describe('serializeUnsignedTransaction / serializeSignedTransaction', () => {
    const cases: Record<string, TransactionRequest> = {
      'legacy EIP-155': {
        type: 0,
        chainId,
        nonce: 7,
        gasPrice: BigInt('1000000000000'),
        gasLimit: 21000,
        to,
        value: 1,
      },
      'legacy contract creation': { type: 0, chainId, nonce: 0, gasPrice: 1, gasLimit: 100000, data: '0x6000' },
      'legacy pre-EIP-155': { type: 0, chainId: 0, nonce: 1, gasPrice: 1, gasLimit: 21000, to },
      'EIP-2930 with access list': { type: 1, chainId, nonce: 2, gasPrice: 5, gasLimit: 50000, to, accessList },
      'EIP-1559 with access list': {
        type: 2,
        chainId,
        nonce: 3,
        maxFeePerGas: 100,
        maxPriorityFeePerGas: 2,
        gasLimit: 50000,
        to,
        value: BigInt('1000000000000000000'),
        data: '0xdeadbeef',
        accessList,
      },
      'EIP-1559 with zero values': {
        type: 2,
        chainId,
        nonce: 0,
        maxFeePerGas: 0,
        maxPriorityFeePerGas: 0,
        gasLimit: 0,
        to,
      },
      'EIP-1559 with a large access list': {
        type: 2,
        chainId,
        nonce: 0,
        maxFeePerGas: 1,
        maxPriorityFeePerGas: 1,
        gasLimit: 15_000_000,
        to,
        accessList: bigAccessList(500),
      },
      'EIP-7702 with an authorization list': {
        type: 4,
        chainId,
        nonce: 5,
        maxFeePerGas: 100,
        maxPriorityFeePerGas: 2,
        gasLimit: 80000,
        to,
        accessList,
        authorizationList: [wallet.authorizeSync({ address: to, nonce: 4, chainId })],
      },
    };

    for (const [name, request] of Object.entries(cases)) {
      it(`should match ethers unsignedSerialized and serialized for ${name}`, async () => {
        const tx = Transaction.from(await sign(request));
        expect(hexlify(serializeUnsignedTransaction(tx)!)).to.equal(tx.unsignedSerialized);
        expect(hexlify(serializeSignedTransaction(tx)!)).to.equal(tx.serialized);
        expect(unsignedSerializedTransactionHex(tx)).to.equal(tx.unsignedSerialized);
        expect(serializedTransactionHex(tx)).to.equal(tx.serialized);
      });
    }

    it('should match ethers for a zero (synthetic) signature', () => {
      for (const type of [0, 1, 2]) {
        const tx = Transaction.from({
          type,
          chainId,
          nonce: 0,
          gasLimit: 21000,
          to,
          ...(type === 2 ? {} : { gasPrice: 1 }),
        });
        tx.signature = Signature.from({ r: '0x' + '00'.repeat(32), s: '0x' + '00'.repeat(32), v: 27 });
        expect(serializedTransactionHex(tx), `type ${type}`).to.equal(tx.serialized);
      }
    });

    it('should throw like ethers when serializing an unsigned transaction', () => {
      const tx = Transaction.from({ type: 2, chainId, nonce: 0, to });
      expect(() => tx.serialized).to.throw('cannot serialize unsigned transaction');
      expect(() => serializeSignedTransaction(tx)).to.throw('cannot serialize unsigned transaction');
    });

    it('should throw like ethers when a legacy chain id does not match the signature', async () => {
      const tx = Transaction.from(await sign({ type: 0, chainId, nonce: 0, gasPrice: 1, gasLimit: 21000, to }));
      tx.chainId = 1;
      expect(() => tx.serialized).to.throw('tx.chainId/sig.v mismatch');
      expect(() => serializeSignedTransaction(tx)).to.throw('tx.chainId/sig.v mismatch');
    });

    it('should throw like ethers for a non-canonical s in a typed transaction', async () => {
      const tx = Transaction.from(await sign({ type: 2, chainId, nonce: 0, gasLimit: 21000, to }));
      tx.signature = Signature.from({ r: tx.signature!.r, s: '0x' + 'ff'.repeat(32), v: 27 });
      expect(() => tx.serialized).to.throw('non-canonical s');
      expect(() => serializeSignedTransaction(tx)).to.throw('non-canonical s');
    });

    it('should fall back to ethers for a type it does not cover', () => {
      const tx = Transaction.from({ type: 3, chainId, nonce: 0, to, maxFeePerGas: 1, maxPriorityFeePerGas: 1 });
      expect(serializeUnsignedTransaction(tx)).to.be.null;
      expect(unsignedSerializedTransactionHex(tx)).to.equal(tx.unsignedSerialized);
    });

    it('should encode in time linear in the number of access-list entries', function () {
      this.timeout(60_000);
      const ratio = growthRatioFor4xInput(2_000, signedTransactionWithAccessList, (tx) => {
        serializedTransactionHex(tx);
        unsignedSerializedTransactionHex(tx);
      });

      // 4× the entries: ≈4× the time when linear, ≈16× with ethers' O(n²) encoder.
      expect(ratio).to.be.lessThan(8);
    });
  });

  describe('decodeRawTransaction', () => {
    const request: TransactionRequest = {
      type: 2,
      chainId,
      nonce: 1,
      maxFeePerGas: 100,
      maxPriorityFeePerGas: 2,
      gasLimit: 50000,
      to,
      accessList,
    };

    it('should expose the same values as ethers for a canonical transaction', async () => {
      const raw = await sign(request);
      const expected = Transaction.from(raw);
      const tx = decodeRawTransaction(raw);

      expect(tx.serialized).to.equal(expected.serialized);
      expect(tx.hash).to.equal(expected.hash);
      expect(tx.unsignedSerialized).to.equal(expected.unsignedSerialized);
      expect(tx.unsignedHash).to.equal(expected.unsignedHash);
      expect(tx.from).to.equal(wallet.address);
      expect(tx.nonce).to.equal(expected.nonce);
      expect(tx.accessList).to.deep.equal(expected.accessList);
      expect(JSON.stringify(tx)).to.equal(JSON.stringify(expected));
    });

    it('should recover the sender of a legacy EIP-155 and a pre-EIP-155 transaction', async () => {
      for (const legacy of [
        { type: 0, chainId, nonce: 0, gasPrice: 1, gasLimit: 21000, to },
        { type: 0, chainId: 0, nonce: 0, gasPrice: 1, gasLimit: 21000, to },
      ]) {
        const raw = await sign(legacy);
        expect(decodeRawTransaction(raw).from).to.equal(wallet.address);
        expect(decodeRawTransaction(raw).hash).to.equal(Transaction.from(raw).hash);
      }
    });

    it('should use the raw bytes the caller sent as serialized and hash them', async () => {
      // Re-encode the value field (0) as 0x00 instead of the canonical empty string: ethers still accepts it.
      const canonical = await sign(request);
      const fields = decodeRlp(getBytes(canonical).subarray(1)) as string[];
      fields[6] = '0x00';
      const nonCanonical = concat(['0x02', encodeRlp(fields)]);

      const tx = decodeRawTransaction(nonCanonical);

      expect(tx.serialized).to.equal(nonCanonical);
      expect(tx.hash).to.equal(keccak256(nonCanonical));
      expect(tx.hash).not.to.equal(Transaction.from(nonCanonical).hash);
      expect(tx.from).to.equal(wallet.address);
    });

    it('should normalize the hex case of serialized like ethers', async () => {
      const raw = await sign(request);
      expect(decodeRawTransaction('0x' + raw.slice(2).toUpperCase()).serialized).to.equal(raw);
    });

    it('should compute each derived value once', async () => {
      const tx = decodeRawTransaction(await sign(request));
      const properties = ['serialized', 'hash', 'unsignedSerialized', 'unsignedHash', 'from'] as const;
      const first = properties.map((property) => tx[property]);

      // After the first read each getter is replaced by a plain, read-only value on the instance.
      for (const property of properties) {
        expect(Object.getOwnPropertyDescriptor(tx, property)).to.include({ writable: false, enumerable: false });
      }
      expect(properties.map((property) => tx[property])).to.deep.equal(first);
    });

    it('should keep ethers semantics for an unsigned transaction', () => {
      const unsigned = Transaction.from(request as TransactionLike<string>).unsignedSerialized;
      const tx = decodeRawTransaction(unsigned);

      expect(tx.signature).to.be.null;
      expect(tx.hash).to.be.null;
      expect(tx.from).to.be.null;
      expect(tx.unsignedSerialized).to.equal(unsigned);
      expect(() => tx.serialized).to.throw('cannot serialize unsigned transaction');
    });

    it('should throw for malformed input', () => {
      expect(() => decodeRawTransaction('0x02c0')).to.throw();
      expect(() => decodeRawTransaction('0xzz')).to.throw();
    });

    it('should keep sender recovery and hashing linear in the number of access-list entries', function () {
      this.timeout(60_000);
      const ratio = growthRatioFor4xInput(
        2_000,
        (entries) => serializedTransactionHex(signedTransactionWithAccessList(entries)),
        (raw) => {
          const tx = decodeRawTransaction(raw);
          for (let i = 0; i < 10; i++) {
            void tx.serialized;
            void tx.hash;
            void tx.from;
          }
        },
      );

      // 4× the entries: ≈4× the time when linear, ≈16× with ethers' O(n²) encoder.
      expect(ratio).to.be.lessThan(8);
    });

    it('should recover the sender of a transaction with a large access list', () => {
      const tx = signedTransactionWithAccessList(5_200);
      expect(decodeRawTransaction(serializedTransactionHex(tx)).from).to.equal(wallet.address);
    });
  });
});
