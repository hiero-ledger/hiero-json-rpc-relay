// SPDX-License-Identifier: Apache-2.0

import { Session } from 'node:inspector';

import { expect } from 'chai';
import { type Logger } from 'pino';
import sinon from 'sinon';

import { CpuProfiler } from '../../../../../src/relay/lib/services/cpuProfilerService/cpuProfiler';
import {
  type CpuProfileEntry,
  type CpuProfileSummary,
} from '../../../../../src/relay/lib/services/cpuProfilerService/cpuProfilerUtils';
import { overrideEnvsInMochaDescribe, withOverriddenEnvsInMochaTest } from '../../../helpers';

type LoggedProfile = CpuProfileSummary & { lagMaxMs: number; windowMs: number };

describe('CpuProfiler', function () {
  this.timeout(10_000);

  const WINDOW_MS = 200;
  const LAG_THRESHOLD_MS = 100;
  const STALL_MS = 300;
  // A stall is measured on the next tick of the profiler, so up to one tick (50 ms) of it can be missed.
  const MIN_MEASURED_STALL_MS = STALL_MS - 50;
  const THIS_FILE = 'tests/relay/lib/services/cpuProfilerService/cpuProfiler.spec.ts';

  overrideEnvsInMochaDescribe({
    CPU_PROFILER_WINDOW_MS: WINDOW_MS,
    CPU_PROFILER_LAG_THRESHOLD_MS: LAG_THRESHOLD_MS,
    CPU_PROFILER_SAMPLING_INTERVAL_US: 1000,
  });

  let warn: sinon.SinonStub;
  let profiler: CpuProfiler;

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  function blockEventLoopFor(ms: number): void {
    const end = Date.now() + ms;

    while (Date.now() < end) {
      // Busy on purpose.
    }
  }

  const loggedProfiles = (): LoggedProfile[] =>
    warn
      .getCalls()
      .filter((call) => call.args[1] === 'CPU profile captured')
      .map((call) => call.args[0] as LoggedProfile);

  const waitForLoggedProfiles = async (count: number): Promise<LoggedProfile[]> => {
    const deadline = Date.now() + 5000;

    while (loggedProfiles().length < count) {
      if (Date.now() > deadline) {
        throw new Error(`Expected ${count} logged CPU profiles, got ${loggedProfiles().length}`);
      }

      await sleep(10);
    }

    return loggedProfiles();
  };

  const waitForLoggedProfile = async (): Promise<LoggedProfile> => {
    const [logged] = await waitForLoggedProfiles(1);

    return logged;
  };

  // V8 may inline blockEventLoopFor into the test that calls it, at any point of the loop. So the busy code is found
  // by file and not by name, and its self time is the sum over every function of this file.
  const busyCodeOf = (entries: CpuProfileEntry[]): CpuProfileEntry | undefined =>
    entries.find((entry) => entry.file === THIS_FILE);

  const busySelfMsOf = (entries: CpuProfileEntry[]): number =>
    entries.filter((entry) => entry.file === THIS_FILE).reduce((sum, entry) => sum + entry.ms, 0);

  beforeEach(() => {
    warn = sinon.stub();
    profiler = new CpuProfiler({ warn } as unknown as Logger);
  });

  afterEach(() => {
    profiler.stop();
    sinon.restore();
  });

  it('logs the profile of a window in which the event loop stalled, with the busy function at the top', async () => {
    await profiler.start();
    await sleep(30);
    blockEventLoopFor(STALL_MS);

    const logged = await waitForLoggedProfile();

    expect(logged.lagMaxMs).to.be.at.least(MIN_MEASURED_STALL_MS);
    expect(logged.windowMs).to.be.at.least(WINDOW_MS);
    expect(logged.samples).to.be.above(0);
    expect(logged.cpuMs).to.be.at.least(MIN_MEASURED_STALL_MS);

    expect(busySelfMsOf(logged.topSelf)).to.be.at.least(MIN_MEASURED_STALL_MS);
    expect(busyCodeOf(logged.topTotal)?.ms).to.be.at.least(MIN_MEASURED_STALL_MS);
  });

  it('logs a stall that crosses the end of a window together with the profile that holds it', async () => {
    await profiler.start();
    // The stall starts shortly before the window is due to end and lasts past it.
    await sleep(WINDOW_MS - 50);
    blockEventLoopFor(STALL_MS);

    const logged = await waitForLoggedProfile();

    expect(logged.lagMaxMs).to.be.at.least(MIN_MEASURED_STALL_MS);
    // The window ended late, after the stall, and not when its 200 ms were up.
    expect(logged.windowMs).to.be.above(WINDOW_MS + 100);
    expect(busySelfMsOf(logged.topSelf)).to.be.at.least(MIN_MEASURED_STALL_MS);
  });

  withOverriddenEnvsInMochaTest({ CPU_PROFILER_LAG_THRESHOLD_MS: 5000 }, () => {
    it('logs nothing for a window whose lag stayed at or below the threshold', async () => {
      await profiler.start();
      await sleep(30);
      blockEventLoopFor(STALL_MS);
      await sleep(3 * WINDOW_MS);

      expect(warn.called).to.equal(false);
    });
  });

  it('logs nothing after it is stopped', async () => {
    await profiler.start();
    await sleep(30);
    blockEventLoopFor(STALL_MS);

    profiler.stop();
    const startProfile = sinon.spy(console, 'profile');
    await sleep(3 * WINDOW_MS);

    expect(warn.called).to.equal(false);
    expect(startProfile.called).to.equal(false);
  });

  withOverriddenEnvsInMochaTest({ CPU_PROFILER_LAG_THRESHOLD_MS: 200 }, () => {
    it('does not count the time it takes to start the first profile as lag', async () => {
      const startProfile = console.profile;

      // Starting the first profile blocks the thread; here for longer than the threshold.
      sinon.stub(console, 'profile').callsFake((title?: string) => {
        if (title?.endsWith('-1')) {
          blockEventLoopFor(STALL_MS);
        }

        startProfile(title);
      });

      await profiler.start();
      await sleep(2 * WINDOW_MS);

      expect(loggedProfiles()).to.deep.equal([]);
    });
  });

  it('does not disconnect the inspector session, as that would turn off code coverage collection', async () => {
    const disconnect = sinon.spy(Session.prototype, 'disconnect');

    await profiler.start();
    profiler.stop();

    expect(disconnect.called).to.equal(false);
  });

  it('does nothing when it is started a second time', async () => {
    await profiler.start();
    await profiler.start();
    await sleep(30);
    blockEventLoopFor(STALL_MS);

    await waitForLoggedProfile();

    expect(warn.calledWith('CPU profiler turned off: %s')).to.equal(false);
  });

  it('starts the profile of the next window before it ends the profile of the current one', async () => {
    const startProfile = sinon.spy(console, 'profile');
    const endProfile = sinon.spy(console, 'profileEnd');

    await profiler.start();
    await sleep(WINDOW_MS + 100);

    const [firstWindowTitle] = startProfile.firstCall.args;
    const [secondWindowTitle] = startProfile.secondCall.args;

    expect(secondWindowTitle).to.not.equal(firstWindowTitle);
    expect(endProfile.firstCall.args).to.deep.equal([firstWindowTitle]);
    expect(startProfile.secondCall.calledBefore(endProfile.firstCall)).to.equal(true);
  });

  describe('cooldown', () => {
    const SMALL_STALL_MS = 200;
    // More than twice the lag that the small stall can be measured as.
    const LARGE_STALL_MS = 600;

    const stallAndLetTheWindowEnd = async (stallMs: number): Promise<void> => {
      blockEventLoopFor(stallMs);
      await sleep(2 * WINDOW_MS);
    };

    withOverriddenEnvsInMochaTest({ CPU_PROFILER_COOLDOWN_MS: 60_000 }, () => {
      it('does not log a second stall of the same size inside the cooldown', async () => {
        await profiler.start();
        await stallAndLetTheWindowEnd(SMALL_STALL_MS);
        await stallAndLetTheWindowEnd(SMALL_STALL_MS);

        expect(loggedProfiles()).to.have.lengthOf(1);
      });

      it('logs a stall inside the cooldown when it is at least the bypass factor times the last logged one', async () => {
        await profiler.start();
        await stallAndLetTheWindowEnd(SMALL_STALL_MS);
        await stallAndLetTheWindowEnd(LARGE_STALL_MS);

        const [firstLogged, secondLogged] = await waitForLoggedProfiles(2);
        expect(secondLogged.lagMaxMs).to.be.at.least(2 * firstLogged.lagMaxMs);
      });

      it('compares the next stall with the last logged one, not with the first', async () => {
        await profiler.start();
        await stallAndLetTheWindowEnd(SMALL_STALL_MS);
        await stallAndLetTheWindowEnd(LARGE_STALL_MS);
        await stallAndLetTheWindowEnd(LARGE_STALL_MS);

        expect(loggedProfiles()).to.have.lengthOf(2);
      });
    });

    withOverriddenEnvsInMochaTest({ CPU_PROFILER_COOLDOWN_MS: 60_000, CPU_PROFILER_COOLDOWN_BYPASS_FACTOR: 0 }, () => {
      it('logs no stall inside the cooldown when the bypass factor is 0', async () => {
        await profiler.start();
        await stallAndLetTheWindowEnd(SMALL_STALL_MS);
        await stallAndLetTheWindowEnd(LARGE_STALL_MS);

        expect(loggedProfiles()).to.have.lengthOf(1);
      });
    });

    withOverriddenEnvsInMochaTest({ CPU_PROFILER_COOLDOWN_MS: 500 }, () => {
      it('logs a stall of the same size after the cooldown has passed', async () => {
        await profiler.start();
        await stallAndLetTheWindowEnd(SMALL_STALL_MS);
        await sleep(500);
        await stallAndLetTheWindowEnd(SMALL_STALL_MS);

        expect(loggedProfiles()).to.have.lengthOf(2);
      });
    });
  });

  describe('startIfEnabled', () => {
    const logger = { warn: sinon.stub() } as unknown as Logger;

    withOverriddenEnvsInMochaTest({ CPU_PROFILER_ENABLED: false }, () => {
      it('creates no profiler when the setting is off', async () => {
        const post = sinon.spy(Session.prototype, 'post');
        const startProfile = sinon.spy(console, 'profile');

        const started = await CpuProfiler.startIfEnabled(logger);

        expect(started).to.equal(undefined);
        expect(post.called).to.equal(false);
        expect(startProfile.called).to.equal(false);
      });
    });

    withOverriddenEnvsInMochaTest({ CPU_PROFILER_ENABLED: true }, () => {
      it('returns a running profiler when the setting is on', async () => {
        const startProfile = sinon.spy(console, 'profile');

        const started = await CpuProfiler.startIfEnabled(logger);
        // Stopped by afterEach.
        profiler = started as CpuProfiler;

        expect(started).to.be.instanceOf(CpuProfiler);
        expect(startProfile.calledOnce).to.equal(true);
      });
    });
  });

  it('turns itself off with one log line when the inspector fails', async () => {
    sinon.stub(Session.prototype, 'post').callsFake((...args: unknown[]) => {
      const callback = args[args.length - 1] as (error: Error | null) => void;

      callback(new Error('inspector unavailable'));
    });

    await profiler.start();
    blockEventLoopFor(STALL_MS);
    await sleep(3 * WINDOW_MS);

    expect(warn.calledOnceWithExactly('CPU profiler turned off: %s', 'inspector unavailable')).to.equal(true);
  });
});
