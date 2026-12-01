// SPDX-License-Identifier: Apache-2.0

import { type InspectorNotification, type Profiler, Session } from 'node:inspector';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { type Logger } from 'pino';

import { ConfigService } from '../../../../config-service/services';
import { summarizeCpuProfile } from './cpuProfilerUtils';

/** How often the event loop lag is measured. A window ends on the first tick after its length has passed. */
const TICK_INTERVAL_MS = 50;

/** The folder that holds `src` or `dist`; file paths in a logged profile are relative to it. */
const APP_ROOT = path.resolve(__dirname, '../../../../..');

/** Start of the title of each window's profile, to tell the profiler's own profiles from any other. */
const PROFILE_TITLE_PREFIX = 'relay-cpu-profiler-';

/**
 * The inspector session of this thread. It is never disconnected: a disconnect turns off V8's profiler for the whole
 * thread, and with it the code coverage collection of a process that runs under a coverage tool.
 */
let inspectorSession: Session | undefined;

function getInspectorSession(): Session {
  if (!inspectorSession) {
    const session = new Session();
    session.connect();
    inspectorSession = session;
  }

  return inspectorSession;
}

/** What is known about a window when it ends, before its profile arrives. */
interface StalledWindow {
  lagMaxMs: number;
  windowMs: number;
}

/**
 * Records CPU profiles of the current thread in windows, one after another, and logs a summary of a window only
 * when the event loop stalled in it. Every other profile is discarded.
 *
 * One timer does both jobs: each tick measures how late it is (the event loop lag), and ends the window when its
 * time is up. A stall delays the tick, so the stall is always measured before the window that holds it ends.
 *
 * The windows are profiles started with `console.profile`, because those can overlap: the next one starts before
 * the current one ends. Starting a profile while none is running blocks the thread for tens of milliseconds.
 */
export class CpuProfiler {
  private readonly lagThresholdMs = ConfigService.get('CPU_PROFILER_LAG_THRESHOLD_MS');
  private readonly windowMs = ConfigService.get('CPU_PROFILER_WINDOW_MS');
  private readonly samplingIntervalUs = ConfigService.get('CPU_PROFILER_SAMPLING_INTERVAL_US');
  private readonly topN = ConfigService.get('CPU_PROFILER_TOP_N');
  private readonly cooldownMs = ConfigService.get('CPU_PROFILER_COOLDOWN_MS');
  private readonly cooldownBypassFactor = ConfigService.get('CPU_PROFILER_COOLDOWN_BYPASS_FACTOR');

  private session?: Session;
  private isStarted = false;
  private tickTimer?: NodeJS.Timeout;
  private lastTickAt = 0;

  private windowNumber = 0;
  private windowStartedAt = 0;
  private windowLagMaxMs = 0;

  /** When the last window that was logged ended, and its lag max. Undefined until a window is logged. */
  private lastLogged?: { at: number; lagMaxMs: number };

  /** Windows that ended with a stall that is to be logged and wait for their profile, by profile title. */
  private readonly stalledWindows = new Map<string, StalledWindow>();

  constructor(private readonly logger: Logger) {}

  /**
   * Starts a profiler of the current thread when `CPU_PROFILER_ENABLED` is on.
   *
   * @param logger - Logger for the profile lines.
   * @returns The running profiler, or undefined when the setting is off.
   */
  public static async startIfEnabled(logger: Logger): Promise<CpuProfiler | undefined> {
    if (!ConfigService.get('CPU_PROFILER_ENABLED')) {
      return undefined;
    }

    const profiler = new CpuProfiler(logger);
    await profiler.start();

    return profiler;
  }

  /** Starts profiling. Does nothing when already started. Never throws: a failure is logged and nothing runs. */
  public async start(): Promise<void> {
    if (this.isStarted) {
      return;
    }

    this.isStarted = true;

    try {
      this.session = getInspectorSession();
      await this.post(this.session, 'Profiler.enable');
      await this.post(this.session, 'Profiler.setSamplingInterval', { interval: this.samplingIntervalUs });
    } catch (error) {
      this.logger.warn('CPU profiler turned off: %s', (error as Error).message);
      this.isStarted = false;

      return;
    }

    this.session.on('Profiler.consoleProfileFinished', this.onProfileFinished);
    this.openWindow();

    this.lastTickAt = performance.now();
    this.tickTimer = setInterval(() => this.onTick(), TICK_INTERVAL_MS);
    this.tickTimer.unref();
  }

  /** Stops profiling and discards the profile of the current window. */
  public stop(): void {
    if (!this.isStarted) {
      return;
    }

    this.isStarted = false;
    clearInterval(this.tickTimer);
    this.stalledWindows.clear();
    this.session?.off('Profiler.consoleProfileFinished', this.onProfileFinished);

    // eslint-disable-next-line no-console -- console.profile controls the CPU profile, it does not log
    console.profileEnd(this.getWindowTitle());
  }

  private onTick(): void {
    const now = performance.now();
    const lagMs = now - this.lastTickAt - TICK_INTERVAL_MS;
    this.lastTickAt = now;
    this.windowLagMaxMs = Math.max(this.windowLagMaxMs, lagMs);

    const isWindowOver = now - this.windowStartedAt >= this.windowMs;
    if (isWindowOver) {
      this.closeWindow(now);
    }
  }

  private openWindow(): void {
    this.windowNumber++;
    // The first profile takes long to start; the window begins after that, so it is not counted as lag.
    // eslint-disable-next-line no-console -- console.profile controls the CPU profile, it does not log
    console.profile(this.getWindowTitle());

    this.windowStartedAt = performance.now();
    this.windowLagMaxMs = 0;
  }

  /** Ends the current window and opens the next one. The ended window's profile arrives in `onProfileFinished`. */
  private closeWindow(now: number): void {
    const endedWindowTitle = this.getWindowTitle();
    const lagMaxMs = Math.round(this.windowLagMaxMs);
    const windowMs = Math.round(now - this.windowStartedAt);

    if (this.isWindowLogged(lagMaxMs, now)) {
      this.stalledWindows.set(endedWindowTitle, { lagMaxMs, windowMs });
      this.lastLogged = { at: now, lagMaxMs };
    }

    // The next profile starts before this one ends, so that a profile is always running.
    this.openWindow();
    // eslint-disable-next-line no-console -- console.profile controls the CPU profile, it does not log
    console.profileEnd(endedWindowTitle);
  }

  /**
   * Decides whether a window that just ended is logged: its lag max is above the threshold, and either the cooldown
   * since the last logged window has passed or this stall is much larger than that one.
   */
  private isWindowLogged(lagMaxMs: number, now: number): boolean {
    if (lagMaxMs <= this.lagThresholdMs) {
      return false;
    }

    const isInCooldown = this.lastLogged !== undefined && now - this.lastLogged.at < this.cooldownMs;
    if (!this.lastLogged || !isInCooldown) {
      return true;
    }

    const isBypassOn = this.cooldownBypassFactor > 0;
    const isMuchLargerStall = lagMaxMs >= this.cooldownBypassFactor * this.lastLogged.lagMaxMs;

    return isBypassOn && isMuchLargerStall;
  }

  /** Logs the profile of a window that was chosen for logging when it ended. Any other profile is discarded. */
  private readonly onProfileFinished = (
    message: InspectorNotification<Profiler.ConsoleProfileFinishedEventDataType>,
  ): void => {
    const { title, profile } = message.params;
    const stalledWindow = title === undefined ? undefined : this.stalledWindows.get(title);

    if (title === undefined || stalledWindow === undefined) {
      return;
    }

    this.stalledWindows.delete(title);

    const summary = summarizeCpuProfile(profile, this.topN, APP_ROOT);
    this.logger.warn({ ...stalledWindow, ...summary }, 'CPU profile captured');
  };

  private getWindowTitle(): string {
    return `${PROFILE_TITLE_PREFIX}${this.windowNumber}`;
  }

  /** Sends a command to the inspector of the current thread. */
  private post(session: Session, method: string, params?: object): Promise<void> {
    return new Promise((resolve, reject) => {
      session.post(method, params, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }
}
