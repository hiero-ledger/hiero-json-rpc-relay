// SPDX-License-Identifier: Apache-2.0

import type CacheableLookup from 'cacheable-lookup';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import dgram from 'dgram';
import http from 'http';
import { type AddressInfo } from 'net';
import pino from 'pino';
import { Registry } from 'prom-client';
import sinon from 'sinon';

import { MirrorNodeClientError } from '../../../../src/relay';
import { MirrorNodeClient } from '../../../../src/relay/lib/clients';
import * as mirrorNodeDnsLookup from '../../../../src/relay/lib/clients/mirrorNodeDnsLookup';
import { CacheClientFactory } from '../../../../src/relay/lib/factories/cacheClientFactory';
import { RequestDetails } from '../../../../src/relay/lib/types';
import { withOverriddenEnvsInMochaTest } from '../../helpers';

chai.use(chaiAsPromised);

type Reply = 'address' | 'noData' | 'nxDomain' | 'servFail' | 'none';

const RCODES: Partial<Record<Reply, number>> = { servFail: 2, nxDomain: 3 };

/** A local DNS server that answers every name with `address`, or misbehaves as told, separately for A and AAAA. */
class FakeDnsServer {
  readonly replies: { A: Reply; AAAA: Reply } = { A: 'address', AAAA: 'noData' };
  readonly queries = { A: 0, AAAA: 0 };
  readonly address = '127.0.0.1';
  delayMs = 0;
  ttlSeconds = 60;
  private readonly socket = dgram.createSocket('udp4');
  private readonly timers = new Set<NodeJS.Timeout>();

  async start(): Promise<void> {
    this.socket.on('message', (query, client) => {
      let nameEnd = 12;
      while (query[nameEnd] !== 0) nameEnd += query[nameEnd] + 1;
      const type = query.readUInt16BE(nameEnd + 1) === 28 ? 'AAAA' : 'A';
      this.queries[type]++;
      const reply = this.replies[type];
      if (reply === 'none') return;

      const header = Buffer.alloc(12);
      query.copy(header, 0, 0, 2);
      header.writeUInt16BE(0x8180 | (RCODES[reply] ?? 0), 2);
      header.writeUInt16BE(1, 4);
      const parts = [header, query.subarray(12, nameEnd + 5)];
      if (reply === 'address') {
        header.writeUInt16BE(1, 6);
        const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, ...this.address.split('.').map(Number)]);
        record.writeUInt32BE(this.ttlSeconds, 6);
        parts.push(record);
      }
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.socket.send(Buffer.concat(parts), client.port, client.address);
      }, this.delayMs);
      this.timers.add(timer);
    });
    await new Promise<void>((resolve) => this.socket.bind(0, '127.0.0.1', resolve));
  }

  get server(): string {
    return `127.0.0.1:${this.socket.address().port}`;
  }

  stall(): void {
    this.replies.A = this.replies.AAAA = 'none';
  }

  recover(): void {
    this.replies.A = 'address';
    this.replies.AAAA = 'noData';
  }

  stop(): void {
    this.timers.forEach(clearTimeout);
    this.socket.close();
  }
}

describe('Mirror Node DNS lookup', function () {
  this.timeout(15000);

  const host = 'mirror-node.test';
  /** The query limit is about 3 s; without it, a query that gets no reply takes from 14 to 25 s. */
  const maxQueryMs = 5000;

  let dnsServer: FakeDnsServer;

  beforeEach(async () => {
    dnsServer = new FakeDnsServer();
    await dnsServer.start();
  });

  afterEach(() => {
    dnsServer.stop();
    sinon.restore();
  });

  const newLookup = (): CacheableLookup => {
    const lookup = mirrorNodeDnsLookup.createMirrorNodeDnsLookup();
    lookup.servers = [dnsServer.server];
    return lookup;
  };

  const expectTimeout = async (lookup: CacheableLookup): Promise<void> => {
    const start = Date.now();
    await expect(lookup.lookupAsync(host)).to.be.rejected.and.eventually.have.property('code', 'ETIMEOUT');
    expect(Date.now() - start).to.be.below(maxQueryMs);
  };

  describe('createMirrorNodeDnsLookup', () => {
    it('shares one query between concurrent lookups, and caches the address', async () => {
      const lookup = newLookup();
      dnsServer.delayMs = 50;

      const results = await Promise.all(Array.from({ length: 20 }, () => lookup.lookupAsync(host)));
      await lookup.lookupAsync(host);

      expect(new Set(results.map(({ address }) => address))).to.deep.equal(new Set([dnsServer.address]));
      expect(dnsServer.queries).to.deep.equal({ A: 1, AAAA: 1 });
    });

    it('queries again once the TTL of the record has passed', async () => {
      const lookup = newLookup();
      dnsServer.ttlSeconds = 1;

      await lookup.lookupAsync(host);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await lookup.lookupAsync(host);

      expect(dnsServer.queries.A).to.equal(2);
    });

    it('fails soon when the resolver stalls, and works as soon as it recovers', async () => {
      const lookup = newLookup();
      dnsServer.stall();
      await expectTimeout(lookup);

      dnsServer.recover();

      expect((await lookup.lookupAsync(host)).address).to.equal(dnsServer.address);
    });

    it('fails soon when the resolver stalls after a period of slow replies', async () => {
      const lookup = newLookup();
      dnsServer.ttlSeconds = 0; // not cached, so every lookup is a query c-ares measures
      dnsServer.delayMs = 500;
      for (let i = 0; i < 4; i++) {
        await lookup.lookupAsync(host);
      }

      dnsServer.stall();

      await expectTimeout(lookup);
    });

    withOverriddenEnvsInMochaTest({ MIRROR_NODE_DNS_QUERY_TIMEOUT_MS: 200, MIRROR_NODE_DNS_QUERY_TRIES: 3 }, () => {
      it('uses the configured timeout and tries', async () => {
        dnsServer.stall();
        const start = Date.now();

        await expect(newLookup().lookupAsync(host)).to.be.rejected;

        // 3 tries with the default timeout take at least 3 s
        expect(Date.now() - start).to.be.below(2000);
        expect(dnsServer.queries.A).to.equal(3);
      });
    });

    for (const reply of ['none', 'servFail'] as const) {
      it(`uses the IPv4 address when the AAAA query fails (${reply})`, async () => {
        dnsServer.replies.AAAA = reply;

        const addresses = await newLookup().lookupAsync(host, { all: true });

        expect(addresses.map(({ address }) => address)).to.deep.equal([dnsServer.address]);
      });
    }

    it('falls back to dns.lookup for a host the DNS server does not know, only while it does not know it', async () => {
      const lookup = newLookup();
      dnsServer.replies.A = dnsServer.replies.AAAA = 'nxDomain';
      expect((await lookup.lookupAsync('localhost', { family: 4 })).address).to.equal('127.0.0.1');

      dnsServer.recover();
      await lookup.lookupAsync('localhost');
      await lookup.lookupAsync('localhost');

      // the second query was answered and cached
      expect(dnsServer.queries.A).to.equal(2);
    });
  });

  describe('in MirrorNodeClient', () => {
    const requestDetails = new RequestDetails({ requestId: 'dnsLookupTest', ipAddress: '0.0.0.0' });
    const pathLabel = 'network/fees';

    let mirrorNode: http.Server;
    let warnings: string[];
    let registry: Registry;
    let createLookup: sinon.SinonStub;

    beforeEach(async () => {
      warnings = [];
      registry = new Registry();
      createLookup = sinon.stub(mirrorNodeDnsLookup, 'createMirrorNodeDnsLookup');
      createLookup.callsFake(() => {
        const lookup = createLookup.wrappedMethod() as CacheableLookup;
        lookup.servers = [dnsServer.server];
        return lookup;
      });
      mirrorNode = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ fees: [], timestamp: '1.2' }));
      });
      await new Promise<void>((resolve) => mirrorNode.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
      mirrorNode.closeAllConnections();
      await new Promise((resolve) => mirrorNode.close(resolve));
    });

    const newClient = (): MirrorNodeClient => {
      const logger = pino({ level: 'warn' }, { write: (line: string): void => void warnings.push(line) });
      const baseUrl = `http://${host}:${(mirrorNode.address() as AddressInfo).port}`;
      return new MirrorNodeClient(baseUrl, logger, registry, CacheClientFactory.create(logger, registry));
    };

    const phasesSeen = async (): Promise<Set<unknown>> => {
      const { values } = await registry.getSingleMetric('rpc_relay_mirror_node_phase_duration')!.get();
      return new Set(values.map(({ labels }) => (labels as { phase: string }).phase));
    };

    withOverriddenEnvsInMochaTest({ MIRROR_NODE_AGENT_CACHEABLE_DNS: true, MIRROR_NODE_RETRIES: 0 }, () => {
      it('resolves the host with it, and reports the lookup as the dns phase', async () => {
        await newClient().get('network/fees', pathLabel, requestDetails);

        expect(dnsServer.queries.A).to.equal(1);
        expect(await phasesSeen()).to.include.keys('dns', 'connect');
      });

      it('fails a burst soon when the resolver stalls, as timeouts stuck in dns', async () => {
        const client = newClient();
        dnsServer.stall();
        const start = Date.now();

        const results = await Promise.allSettled(
          Array.from({ length: 5 }, () => client.get('network/fees', pathLabel, requestDetails)),
        );

        expect(Date.now() - start).to.be.below(maxQueryMs);
        for (const result of results) {
          const error = (result as PromiseRejectedResult).reason;
          expect(error).to.be.instanceOf(MirrorNodeClientError);
          expect(error.statusCode).to.equal(504);
        }
        expect(warnings).to.have.length(5);
        expect(warnings.every((warning) => warning.includes('stuckIn=dns'))).to.be.true;
        expect(await phasesSeen()).to.not.include('connect');

        dnsServer.recover();
        await client.get('network/fees', pathLabel, requestDetails);
      });
    });

    withOverriddenEnvsInMochaTest({ MIRROR_NODE_AGENT_CACHEABLE_DNS: false }, () => {
      it('is not used when MIRROR_NODE_AGENT_CACHEABLE_DNS is false', () => {
        newClient();

        expect(createLookup.called).to.be.false;
      });
    });
  });
});
