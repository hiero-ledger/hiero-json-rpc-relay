// SPDX-License-Identifier: Apache-2.0

import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import { RequestDetails } from '../../../../src/relay/lib/types';
import { EMPTY_LOGS_RESPONSE } from './eth-config';
import { generateEthTestEnv } from './eth-helpers';

chai.use(chaiAsPromised);

const HASH = '0x84e39cf62adce43ce6b733d5c28ae3637c17bc1a2c57f25ba20c612e767bc316';
const OTHER_HASH = '0x' + 'c'.repeat(64);
const TS = '1708746262.540032003';
const CONTRACT_ID = '0.0.2663890';
const BLOCK_NUMBER = 846994;
const BLOCK_HASH = '0x5c38aa77b67fa873a5bfafdf488aaffc06d91c9ede6b495ba54cab391aa5ac8b';
const MIRROR_NODE_BLOCK_HASH = `${BLOCK_HASH}f4a0b012043b8e29de072dbe0a11f052`;
const FROM = '0x000000000000000000000000000000000028c53c';
const TO = '0x000000000000000000000000000000000028a5d2';

const BY_HASH_PATH = `contracts/results/${HASH}?hbar=false`;
const LOGS_BY_HASH_PATH = new RegExp(`^contracts/results/logs\\?transaction\\.hash=${HASH}&`);
const BY_TIMESTAMP_PATH = new RegExp(`^contracts/results\\?timestamp=${TS}&`);
const DETAILS_PATH = `contracts/${CONTRACT_ID}/results/${TS}?hbar=false`;

/** A synthetic contract result as the testnet Mirror Node returns it for block 846994. */
const listedResult = (hash: string): Record<string, unknown> => ({
  address: TO,
  amount: null,
  bloom: '0x',
  call_result: '0x',
  contract_id: CONTRACT_ID,
  created_contract_ids: [],
  error_message: null,
  from: FROM,
  function_parameters: '0x',
  gas_consumed: null,
  gas_limit: 0,
  gas_used: null,
  timestamp: TS,
  to: TO,
  hash,
  block_hash: MIRROR_NODE_BLOCK_HASH,
  block_number: BLOCK_NUMBER,
  result: 'SUCCESS',
  transaction_index: 0,
  status: '0x1',
  failed_initcode: null,
  access_list: [],
  block_gas_used: 0,
  chain_id: '0x128',
  gas_price: '0x4f',
  max_fee_per_gas: null,
  max_priority_fee_per_gas: null,
  r: null,
  s: null,
  type: 0,
  v: null,
  nonce: null,
});

/** The same result with its logs, as `/contracts/{id}/results/{timestamp}` returns it. */
const detailedResult = (hash: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...listedResult(hash),
  child: false,
  logs: [
    {
      address: TO,
      bloom: '0x00',
      contract_id: CONTRACT_ID,
      data: '0x0000000000000000000000000000000000000000000000000000000000000001',
      index: 0,
      topics: [
        '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31',
        '0x000000000000000000000000000000000000000000000000000000000028c53c',
        '0x000000000000000000000000000000000000000000000000000000000028a3b9',
      ],
    },
  ],
  state_changes: [],
  ...overrides,
});

describe('@ethGetTransactionReceipt recorded consensus timestamp', function () {
  this.timeout(10000);

  const { ethImpl, mirrorNodeInstance, restMock, cacheService } = generateEthTestEnv();
  const requestDetails = new RequestDetails({ requestId: 'ts-index', ipAddress: '0.0.0.0' });

  /**
   * Stubs what the block path would have recorded. Stubbed rather than written, because a real entry
   * outlives `cacheService.clear()` - the index has its own store - and would leak into the next test.
   */
  const recordTimestamp = (consensusTimestamp: string | null): sinon.SinonStub =>
    sinon.stub(mirrorNodeInstance.transactionTimestampIndex, 'get').resolves(consensusTimestamp);

  /** The Mirror Node cannot find the hash, the way it answers for the testnet transactions of #6083. */
  const mockHashNotFound = (): void => {
    restMock.onGet(BY_HASH_PATH).reply(404, JSON.stringify({ _status: { messages: [{ message: 'Not found' }] } }));
    restMock.onGet(LOGS_BY_HASH_PATH).reply(200, JSON.stringify(EMPTY_LOGS_RESPONSE));
  };

  const mockReceiptLookups = (): void => {
    sinon.stub(ethImpl['common'], 'getCurrentGasPriceForBlock').resolves('0xb7f1bbc4c00');
    sinon.stub(ethImpl['common'], 'resolveEvmAddress').callsFake(async (address) => address);
  };

  const requestedPaths = (): string[] => restMock.history.get.map((request) => String(request.url));
  const wasRequested = (path: string | RegExp): boolean =>
    requestedPaths().some((requested) => (typeof path === 'string' ? requested === path : path.test(requested)));

  beforeEach(async () => {
    await cacheService.clear();
    restMock.reset();
    sinon.restore();
  });

  after(() => {
    sinon.restore();
  });

  it('returns the receipt found by the recorded timestamp when the hash is not found', async () => {
    recordTimestamp(TS);
    mockHashNotFound();
    mockReceiptLookups();
    restMock.onGet(BY_TIMESTAMP_PATH).reply(200, JSON.stringify({ results: [listedResult(HASH)], links: {} }));
    restMock.onGet(DETAILS_PATH).reply(200, JSON.stringify(detailedResult(HASH)));

    const receipt = await ethImpl.getTransactionReceipt(HASH, requestDetails);

    expect(receipt).to.not.be.null;
    expect(receipt!.transactionHash).to.equal(HASH);
    expect(receipt!.blockHash).to.equal(BLOCK_HASH);
    expect(receipt!.blockNumber).to.equal('0xcec92');
    expect(receipt!.transactionIndex).to.equal('0x0');
    expect(receipt!.from).to.equal(FROM);
    expect(receipt!.to).to.equal(TO);
    expect(receipt!.status).to.equal('0x1');
    expect(receipt!.logs).to.have.lengthOf(1);
    expect(receipt!.logs[0].transactionHash).to.equal(HASH);
    expect(receipt!.logs[0].topics[0]).to.equal('0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31');
  });

  it('reads the index with the lowercased hash', async () => {
    const indexGet = recordTimestamp(null);
    const upperCaseHash = '0x' + HASH.slice(2).toUpperCase();
    restMock
      .onGet(`contracts/results/${upperCaseHash}?hbar=false`)
      .reply(404, JSON.stringify({ _status: { messages: [{ message: 'Not found' }] } }));
    restMock
      .onGet(new RegExp(`^contracts/results/logs\\?transaction\\.hash=${upperCaseHash}&`))
      .reply(200, JSON.stringify(EMPTY_LOGS_RESPONSE));

    expect(await ethImpl.getTransactionReceipt(upperCaseHash, requestDetails)).to.be.null;
    expect(indexGet.calledOnceWithExactly(HASH)).to.be.true;
  });

  it('does not read the index when the hash is found', async () => {
    const indexGet = recordTimestamp(TS);
    mockReceiptLookups();
    restMock.onGet(BY_HASH_PATH).reply(200, JSON.stringify(detailedResult(HASH)));

    const receipt = await ethImpl.getTransactionReceipt(HASH, requestDetails);

    expect(receipt?.transactionHash).to.equal(HASH);
    expect(indexGet.called).to.be.false;
    expect(wasRequested(BY_TIMESTAMP_PATH)).to.be.false;
  });

  it('returns null without timestamp lookups when nothing is recorded', async () => {
    const indexGet = recordTimestamp(null);
    mockHashNotFound();

    expect(await ethImpl.getTransactionReceipt(HASH, requestDetails)).to.be.null;
    expect(indexGet.calledOnce).to.be.true;
    expect(requestedPaths()).to.have.lengthOf(2);
    expect(requestedPaths()[0]).to.equal(BY_HASH_PATH);
    expect(requestedPaths()[1]).to.match(LOGS_BY_HASH_PATH);
  });

  it('returns null without timestamp lookups when the index read fails', async () => {
    const indexGet = sinon
      .stub(mirrorNodeInstance.transactionTimestampIndex, 'get')
      .rejects(new Error('redis unavailable'));
    mockHashNotFound();

    expect(await ethImpl.getTransactionReceipt(HASH, requestDetails)).to.be.null;
    expect(indexGet.calledOnce).to.be.true;
    expect(requestedPaths()).to.have.lengthOf(2);
    expect(requestedPaths()[0]).to.equal(BY_HASH_PATH);
    expect(requestedPaths()[1]).to.match(LOGS_BY_HASH_PATH);
  });

  it('returns null without fetching details when no result at the timestamp has the hash', async () => {
    recordTimestamp(TS);
    mockHashNotFound();
    restMock.onGet(BY_TIMESTAMP_PATH).reply(200, JSON.stringify({ results: [listedResult(OTHER_HASH)], links: {} }));

    expect(await ethImpl.getTransactionReceipt(HASH, requestDetails)).to.be.null;
    expect(wasRequested(BY_TIMESTAMP_PATH)).to.be.true;
    expect(wasRequested(DETAILS_PATH)).to.be.false;
  });

  it('returns null when the details belong to another transaction', async () => {
    recordTimestamp(TS);
    mockHashNotFound();
    restMock.onGet(BY_TIMESTAMP_PATH).reply(200, JSON.stringify({ results: [listedResult(HASH)], links: {} }));
    restMock.onGet(DETAILS_PATH).reply(200, JSON.stringify(detailedResult(OTHER_HASH)));

    expect(await ethImpl.getTransactionReceipt(HASH, requestDetails)).to.be.null;
    expect(wasRequested(DETAILS_PATH)).to.be.true;
  });

  it('returns null when the details are not found', async () => {
    recordTimestamp(TS);
    mockHashNotFound();
    restMock.onGet(BY_TIMESTAMP_PATH).reply(200, JSON.stringify({ results: [listedResult(HASH)], links: {} }));
    restMock.onGet(DETAILS_PATH).reply(404, JSON.stringify({ _status: { messages: [{ message: 'Not found' }] } }));

    expect(await ethImpl.getTransactionReceipt(HASH, requestDetails)).to.be.null;
    expect(wasRequested(DETAILS_PATH)).to.be.true;
  });

  it('applies the existing checks to the result found by timestamp', async () => {
    recordTimestamp(TS);
    mockHashNotFound();
    restMock.onGet(BY_TIMESTAMP_PATH).reply(200, JSON.stringify({ results: [listedResult(HASH)], links: {} }));
    restMock.onGet(DETAILS_PATH).reply(200, JSON.stringify(detailedResult(HASH, { child: true })));

    expect(await ethImpl.getTransactionReceipt(HASH, requestDetails)).to.be.null;
    expect(wasRequested(DETAILS_PATH)).to.be.true;
  });

  it('propagates a Mirror Node failure of the timestamp lookup', async () => {
    recordTimestamp(TS);
    mockHashNotFound();
    restMock.onGet(BY_TIMESTAMP_PATH).reply(500, JSON.stringify({ _status: { messages: [{ message: 'error' }] } }));

    await expect(ethImpl.getTransactionReceipt(HASH, requestDetails)).to.be.rejected;
  });

  it('propagates a Mirror Node failure of the details lookup', async () => {
    recordTimestamp(TS);
    mockHashNotFound();
    restMock.onGet(BY_TIMESTAMP_PATH).reply(200, JSON.stringify({ results: [listedResult(HASH)], links: {} }));
    restMock.onGet(DETAILS_PATH).reply(500, JSON.stringify({ _status: { messages: [{ message: 'error' }] } }));

    await expect(ethImpl.getTransactionReceipt(HASH, requestDetails)).to.be.rejected;
  });
});
