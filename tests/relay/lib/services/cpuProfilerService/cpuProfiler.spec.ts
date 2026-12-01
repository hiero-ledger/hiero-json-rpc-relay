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

  const waitForLoggedProfile = async (): Promise<LoggedProfile> => {
    const deadline = Date.now() + 5000;

    while (loggedProfiles().length === 0) {
      if (Date.now() > deadline) {
        throw new Error('No CPU profile was logged');
      }

      await sleep(10);
    }

    return loggedProfiles()[0];
  };

  const busiestFunctionOf = (entries: CpuProfileEntry[]): CpuProfileEntry =>
    entries.filter((entry) => entry.fn !== '(idle)')[0];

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

    // V8 may inline blockEventLoopFor into the test that calls it, so the file is checked and not the name.
    const busiestFunction = busiestFunctionOf(logged.topSelf);
    expect(busiestFunction.file).to.equal(THIS_FILE);
    expect(busiestFunction.ms).to.be.at.least(MIN_MEASURED_STALL_MS);
    expect(busiestFunctionOf(logged.topTotal).file).to.equal(THIS_FILE);
  });

  it('logs a stall that crosses the end of a window together with the profile that holds it', async () => {
    await profiler.start();
    // The stall starts shortly before the window is due to end and lasts past it.
    await sleep(WINDOW_MS - 50);
    blockEventLoopFor(STALL_MS);

    const logged = await waitForLoggedProfile();

    expect(logged.lagMaxMs).to.be.at.least(MIN_MEASURED_STALL_MS);
    expect(logged.windowMs).to.be.at.least(WINDOW_MS - 50 + STALL_MS);
    expect(busiestFunctionOf(logged.topSelf).file).to.equal(THIS_FILE);
    expect(busiestFunctionOf(logged.topSelf).ms).to.be.at.least(MIN_MEASURED_STALL_MS);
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
