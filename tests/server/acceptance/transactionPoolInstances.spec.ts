// SPDX-License-Identifier: Apache-2.0

import { expect } from 'chai';

import { ConfigService } from '../../../src/config-service/services';
import constants from '../../../src/relay/lib/constants';
import type MirrorClient from '../clients/mirrorClient';
import RelayClient from '../clients/relayClient';
import { LaggingMirrorNode } from '../helpers/laggingMirrorNode';
import { RelayProcess } from '../helpers/relayProcess';
import { Utils } from '../helpers/utils';
import { type AliasAccount } from '../types/AliasAccount';

/**
 * Nonces of a sender behind one or several relay instances, each a process of its own.
 *
 * Every test has its own sender. Instance A reads through a Mirror Node that can be made to lag behind, instance B
 * reads from the Mirror Node directly. See https://github.com/hiero-ledger/hiero-json-rpc-relay/issues/6145.
 */
describe('@sendRawTransactionExtension @tx-pool-instances Transaction pool across relay instances', function () {
  this.timeout(240 * 1000);

  const { mirrorNode, relayIsLocal } = global as unknown as { mirrorNode: MirrorClient; relayIsLocal: boolean };

  const MIRROR_NODE_URL = ConfigService.get('MIRROR_NODE_URL');
  const POOL_CONFIG = {
    ENABLE_TX_POOL: 'true',
    ENABLE_NONCE_ORDERING: 'true',
    TXPOOL_API_ENABLED: 'true',
    USE_ASYNC_TX_PROCESSING: 'false',
    READ_ONLY: 'false',
    MIRROR_NODE_URL_WEB3: ConfigService.get('MIRROR_NODE_URL_WEB3') || MIRROR_NODE_URL,
    // The defaults: after about 20 seconds the relay gives up on a transaction that the Mirror Node does not have
    SEND_RAW_TRANSACTION_WAIT_TIME: '500',
    SEND_RAW_TRANSACTION_POLLING_INTERVAL_MS: '100',
    SEND_RAW_TRANSACTION_POLLING_MAX_ATTEMPTS: '200',
  };

  // Long enough for a transaction to stay pending until the test lets the Mirror Node catch up
  const KEEP_PENDING = { SEND_RAW_TRANSACTION_POLLING_MAX_ATTEMPTS: '1000' };

  const laggingMirrorNode = new LaggingMirrorNode(MIRROR_NODE_URL);
  let instances: RelayProcess[] = [];
  let sender: AliasAccount;
  let gasPrice: number;

  const startInstances = async (...configs: Record<string, string>[]): Promise<void> => {
    const results = await Promise.allSettled(
      configs.map((config) => RelayProcess.start({ ...POOL_CONFIG, ...config })),
    );
    instances = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  };

  const stopInstances = async (): Promise<void> => {
    await Promise.all(instances.map((instance) => instance.stop()));
    instances = [];
  };

  /** Resolves once the relay sees the transaction on the Mirror Node, or gives up on it. */
  const send = async (relay: RelayClient, nonce: number): Promise<string> =>
    relay.sendRawTransaction(
      await sender.wallet.signTransaction({
        type: 2,
        chainId: Number(ConfigService.get('CHAIN_ID')),
        nonce,
        to: global.accounts[0].address,
        value: constants.TINYBAR_TO_WEIBAR_COEF,
        gasLimit: 100_000,
        maxFeePerGas: gasPrice,
        maxPriorityFeePerGas: gasPrice,
      }),
    );

  const mirrorNodeNonce = async (): Promise<number> =>
    (await mirrorNode.get(`/accounts/${sender.address}?transactions=false`)).ethereum_nonce;

  const waitForMirrorNodeNonce = (nonce: number): Promise<void> =>
    Utils.waitUntil(async () => (await mirrorNodeNonce()) === nonce, {
      intervalMs: 250,
      description: `the Mirror Node nonce of the sender to be ${nonce}`,
    });

  const pendingInPool = async (relay: RelayClient): Promise<number> =>
    Object.keys((await relay.call('txpool_contentFrom', [sender.address])).pending).length;

  const waitForPendingInPool = (relay: RelayClient, count: number): Promise<void> =>
    Utils.waitUntil(async () => (await pendingInPool(relay)) === count, {
      intervalMs: 100,
      description: `${count} transactions of the sender to be pending`,
    });

  const waitForEmptyPool = (relay: RelayClient): Promise<void> =>
    Utils.waitUntil(async () => (await pendingInPool(relay)) === 0, {
      timeoutMs: 90_000,
      intervalMs: 250,
      description: 'the pending transactions of the sender to clear',
    });

  const expectNonce = async (relay: RelayClient, nonce: number): Promise<void> => {
    expect(await relay.getAccountNonce(sender.address, 'latest'), 'latest').to.equal(nonce);
    expect(await relay.getAccountNonce(sender.address, 'pending'), 'pending').to.equal(nonce);
  };

  /** Sends with the nonce the first relay returns through the second one, and waits until it is confirmed. */
  const sendWithNonceFrom = async (nonceSource: RelayClient, target: RelayClient): Promise<void> => {
    const nonce = await nonceSource.getAccountNonce(sender.address);
    await send(target, nonce);
    await waitForMirrorNodeNonce(nonce + 1);
    await waitForEmptyPool(target);
  };

  before(async function () {
    if (!relayIsLocal) this.skip();
    await laggingMirrorNode.start();
  });

  after(async () => {
    if (relayIsLocal) await laggingMirrorNode.stop();
  });

  beforeEach(async () => {
    sender = await Utils.createAliasAccount(mirrorNode, global.accounts[0], '10000000000');
    global.accounts.push(sender); // refunded at the end of the suite
    gasPrice = await (global.relay as RelayClient).gasPrice();
  });

  afterEach(() => laggingMirrorNode.release(sender));

  describe('one instance with local storage', () => {
    before(() => startInstances({ REDIS_ENABLED: 'false', MIRROR_NODE_URL: laggingMirrorNode.url }));
    after(stopInstances);

    it('should return the next nonce after single transactions and a burst', async () => {
      const [{ client: relay }] = instances;
      const start = await mirrorNodeNonce();

      await sendWithNonceFrom(relay, relay);
      await sendWithNonceFrom(relay, relay);
      await expectNonce(relay, start + 2);

      await Promise.all([2, 3, 4, 5, 6].map((i) => send(relay, start + i)));
      await waitForMirrorNodeNonce(start + 7);
      await waitForEmptyPool(relay);

      await expectNonce(relay, start + 7);
      await sendWithNonceFrom(relay, relay);
      await expectNonce(relay, start + 8);
    });

    it('should refresh the nonce when the Mirror Node has the transfers only after the relay gave up on them', async () => {
      const [{ client: relay, url }] = instances;
      // One client would batch the queries with the transfers, and get no answer until those are done
      const observer = new RelayClient(url);
      const start = await mirrorNodeNonce();
      laggingMirrorNode.hold(sender, start);

      const sends = Promise.all([0, 1, 2].map((i) => send(relay, start + i)));
      await waitForPendingInPool(observer, 3);
      expect(await observer.getAccountNonce(sender.address, 'pending')).to.equal(start + 3);
      await waitForMirrorNodeNonce(start + 3); // executed, but the relay does not see it

      await sends;
      await waitForEmptyPool(relay);
      await expectNonce(relay, start);

      laggingMirrorNode.release(sender);

      await expectNonce(relay, start + 3);
      await sendWithNonceFrom(relay, relay);
      await expectNonce(relay, start + 4);
    });
  });

  // Without Redis an instance knows only the pending transactions it received itself. Its nonces may lag behind while
  // it has some, and have to be right again once it has none.
  describe('two instances with local storage', () => {
    before(() =>
      startInstances(
        { REDIS_ENABLED: 'false', MIRROR_NODE_URL: laggingMirrorNode.url, ...KEEP_PENDING },
        { REDIS_ENABLED: 'false', MIRROR_NODE_URL },
      ),
    );
    after(stopInstances);

    it('should return the same nonce from both instances after transactions alternated between them', async () => {
      const [{ client: a }, { client: b }] = instances;
      const start = await mirrorNodeNonce();

      for (let i = 0; i < 6; i++) {
        await send(i % 2 ? b : a, start + i);
      }
      await waitForMirrorNodeNonce(start + 6);
      await Promise.all([waitForEmptyPool(a), waitForEmptyPool(b)]);

      await expectNonce(a, start + 6);
      await expectNonce(b, start + 6);
      await sendWithNonceFrom(a, b);
      await sendWithNonceFrom(b, a);
      await expectNonce(a, start + 8);
      await expectNonce(b, start + 8);
    });

    it('should include the transactions of the other instance once its own pending one clears', async () => {
      const [{ client: a }, { client: b }] = instances;
      const start = await mirrorNodeNonce();
      laggingMirrorNode.hold(sender, start);

      const pendingSend = send(a, start);
      await waitForMirrorNodeNonce(start + 1);
      await sendWithNonceFrom(b, b);
      await sendWithNonceFrom(b, b);
      expect(await pendingInPool(a)).to.equal(1);

      laggingMirrorNode.release(sender);
      await pendingSend;
      await waitForEmptyPool(a);

      await expectNonce(a, start + 3);
      await sendWithNonceFrom(a, b);
      await expectNonce(a, start + 4);
      await expectNonce(b, start + 4);
    });
  });

  describe('two instances with shared Redis', () => {
    before(async function () {
      if (!ConfigService.get('REDIS_ENABLED')) this.skip();
      await startInstances(
        { REDIS_ENABLED: 'true', MIRROR_NODE_URL: laggingMirrorNode.url, ...KEEP_PENDING },
        { REDIS_ENABLED: 'true', MIRROR_NODE_URL },
      );
    });
    after(stopInstances);

    it('should return the same nonce from both instances after transactions alternated between them', async () => {
      const [{ client: a }, { client: b }] = instances;
      const start = await mirrorNodeNonce();

      for (let i = 0; i < 6; i++) {
        await send(i % 2 ? b : a, start + i);
      }
      await waitForMirrorNodeNonce(start + 6);
      await waitForEmptyPool(a);

      await expectNonce(a, start + 6);
      await expectNonce(b, start + 6);
      await sendWithNonceFrom(a, b);
      await sendWithNonceFrom(b, a);
      await expectNonce(a, start + 8);
      await expectNonce(b, start + 8);
    });

    it('should count a transaction that is pending on one instance in the nonce of the other', async () => {
      const [{ client: a }, { client: b }] = instances;
      const start = await mirrorNodeNonce();
      laggingMirrorNode.hold(sender, start);

      const pendingSend = send(a, start);
      await waitForPendingInPool(b, 1);
      expect(await b.getAccountNonce(sender.address, 'latest')).to.equal(start);
      expect(await b.getAccountNonce(sender.address, 'pending')).to.equal(start + 1);

      laggingMirrorNode.release(sender);
      await pendingSend;
      await waitForMirrorNodeNonce(start + 1);
      await waitForEmptyPool(b);
      await expectNonce(a, start + 1);
      await expectNonce(b, start + 1);
    });
  });
});
