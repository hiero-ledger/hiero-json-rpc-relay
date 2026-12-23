// SPDX-License-Identifier: Apache-2.0

import { expect } from 'chai';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import sinon from 'sinon';

// plain CommonJS CI helper, not part of the TypeScript build
// eslint-disable-next-line @typescript-eslint/no-require-imports
const gate = require('../../.github/scripts/wait-for-network-ready.js');

const MIRROR = 'http://mirror.test';
const OPERATOR = '0.0.1002';
const config = {
  mirrorNodeUrl: MIRROR,
  operatorId: OPERATOR,
  timeoutMs: 60_000,
  pollIntervalMs: 3_000,
  maxIngestLagMs: 30_000,
};

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const account = (balance: string): Response => json({ balance: { balance } });
const secondsAgo = (clockMs: number, s: number): string => `${Math.floor(clockMs / 1000) - s}.000000000`;
const transactions = (clockMs: number, ageS: number): Response =>
  json({ transactions: [{ consensus_timestamp: secondsAgo(clockMs, ageS) }] });

/** Deterministic clock: sleeping advances time instead of waiting. */
function fakeClock(startMs = 1_700_000_000_000): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = startMs;
  return { now: (): number => t, sleep: async (ms: number): Promise<void> => void (t += ms) };
}

describe('wait-for-network-ready', function () {
  let fetchStub: sinon.SinonStub;

  beforeEach(function () {
    fetchStub = sinon.stub(globalThis, 'fetch');
  });

  afterEach(function () {
    fetchStub.restore();
  });

  describe('checkOperatorBalance', function () {
    it('is ok when the operator has a balance', async function () {
      fetchStub.resolves(account('5000000000'));
      expect(await gate.checkOperatorBalance(config)).to.include({ ok: true });
      expect(fetchStub.firstCall.args[0]).to.equal(`${MIRROR}/api/v1/accounts/${OPERATOR}`);
    });

    it('is not ok when the balance is 0', async function () {
      fetchStub.resolves(account('0'));
      expect(await gate.checkOperatorBalance(config)).to.include({ ok: false });
    });

    it('rejects when the account is not on the mirror node yet', async function () {
      fetchStub.resolves(json({ _status: { messages: [{ message: 'Not found' }] } }, 404));
      let error: Error | undefined;
      try {
        await gate.checkOperatorBalance(config);
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).to.match(/HTTP 404/);
    });
  });

  describe('checkIngestionFresh', function () {
    const now = 1_700_000_000_000;

    it('is ok when the newest transaction is within the allowed lag', async function () {
      fetchStub.resolves(transactions(now, 5));
      expect(await gate.checkIngestionFresh(config, now)).to.include({ ok: true });
    });

    it('is not ok when the newest transaction is older than the allowed lag', async function () {
      fetchStub.resolves(transactions(now, 120));
      expect(await gate.checkIngestionFresh(config, now)).to.include({ ok: false });
    });

    it('is not ok when the mirror node has no transactions', async function () {
      fetchStub.resolves(json({ transactions: [] }));
      expect(await gate.checkIngestionFresh(config, now)).to.include({ ok: false });
    });
  });

  describe('waitForNetworkReady', function () {
    /** Routes by URL; `script` returns the response for the n-th poll (1-based). */
    function route(
      clock: { now(): number },
      script: { balance: (poll: number) => Response; txAgeS: (poll: number) => number },
    ): void {
      let poll = 0;
      fetchStub.callsFake(async (url: string) => {
        if (url.includes('/accounts/')) {
          poll++;
          return script.balance(poll);
        }
        return transactions(clock.now(), script.txAgeS(poll));
      });
    }

    it('resolves on the first poll when everything is ready', async function () {
      const clock = fakeClock();
      route(clock, { balance: () => account('1'), txAgeS: () => 1 });

      const result = await gate.waitForNetworkReady(config, { clock, log: () => {} });

      expect(result.polls).to.equal(1);
      expect(result.elapsedMs).to.equal(0);
    });

    it('keeps polling while the account is missing, then resolves once it is imported', async function () {
      const clock = fakeClock();
      route(clock, {
        balance: (poll) => (poll < 4 ? json({}, 404) : account('1')),
        txAgeS: () => 1,
      });

      const result = await gate.waitForNetworkReady(config, { clock, log: () => {} });

      expect(result.polls).to.equal(4);
      expect(result.elapsedMs).to.equal(3 * config.pollIntervalMs);
    });

    it('does not resolve while the balance is still 0', async function () {
      const clock = fakeClock();
      route(clock, { balance: (poll) => (poll < 3 ? account('0') : account('9')), txAgeS: () => 1 });

      const result = await gate.waitForNetworkReady(config, { clock, log: () => {} });

      expect(result.polls).to.equal(3);
    });

    it('requires every check to pass in the same poll', async function () {
      const clock = fakeClock();
      // balance is fine from poll 1; ingestion is stale until poll 3
      route(clock, { balance: () => account('1'), txAgeS: (poll) => (poll < 3 ? 300 : 1) });

      const result = await gate.waitForNetworkReady(config, { clock, log: () => {} });

      expect(result.polls).to.equal(3);
    });

    it('rejects at the timeout and names what was still not ready', async function () {
      const clock = fakeClock();
      route(clock, { balance: () => json({}, 404), txAgeS: () => 1 });

      let error: Error | undefined;
      try {
        await gate.waitForNetworkReady(config, { clock, log: () => {} });
      } catch (e) {
        error = e as Error;
      }

      expect(error?.message).to.match(/Network not ready after 60s/);
      expect(error?.message).to.match(/operator balance: WAITING \(HTTP 404/);
      expect(error?.message).to.match(/mirror node ingestion: ok/);
    });

    it('treats an unreachable mirror node as not ready, not as a crash', async function () {
      const clock = fakeClock();
      let calls = 0;
      fetchStub.callsFake(async (url: string) => {
        if (++calls <= 4) {
          throw new TypeError('fetch failed');
        }
        return url.includes('/accounts/') ? account('1') : transactions(clock.now(), 1);
      });

      const result = await gate.waitForNetworkReady(config, { clock, log: () => {} });

      expect(result.polls).to.be.greaterThan(1);
    });
  });

  describe('configFromEnv', function () {
    it('requires OPERATOR_ID_MAIN', function () {
      expect(() => gate.configFromEnv({})).to.throw(/OPERATOR_ID_MAIN is required/);
    });

    it('applies defaults and honours overrides', function () {
      expect(gate.configFromEnv({ OPERATOR_ID_MAIN: OPERATOR })).to.include({
        mirrorNodeUrl: 'http://127.0.0.1:5551',
        timeoutMs: 300000,
        pollIntervalMs: 3000,
        maxIngestLagMs: 30000,
      });
      expect(gate.configFromEnv({ OPERATOR_ID_MAIN: OPERATOR, READY_TIMEOUT_MS: '1000' }).timeoutMs).to.equal(1000);
    });
  });

  describe('appendStepSummary', function () {
    let dir: string;

    beforeEach(function () {
      dir = mkdtempSync(join(tmpdir(), 'ready-gate-'));
    });

    afterEach(function () {
      rmSync(dir, { recursive: true, force: true });
    });

    it('appends a line to the file named by GITHUB_STEP_SUMMARY', function () {
      const file = join(dir, 'summary.md');
      writeFileSync(file, 'existing\n');

      gate.appendStepSummary('**Network readiness:** ready after 4s (2 polls).', { GITHUB_STEP_SUMMARY: file });

      expect(readFileSync(file, 'utf8')).to.equal('existing\n**Network readiness:** ready after 4s (2 polls).\n');
    });

    it('does nothing outside GitHub Actions', function () {
      expect(() => gate.appendStepSummary('anything', {})).to.not.throw();
    });

    it('warns instead of throwing when the summary file cannot be written', function () {
      const warn = sinon.stub(console, 'warn');
      try {
        // a directory is not a writable file
        expect(() => gate.appendStepSummary('anything', { GITHUB_STEP_SUMMARY: dir })).to.not.throw();
        expect(warn.firstCall.args[0]).to.match(/could not write the job summary/);
      } finally {
        warn.restore();
      }
    });
  });
});
