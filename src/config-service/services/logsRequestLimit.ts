// SPDX-License-Identifier: Apache-2.0

/**
 * Returns one thread's share of `MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS`. With the worker pool enabled, the main
 * thread and each worker thread hold their own Mirror Node client and HTTP agents, so the limit is split evenly
 * between them to keep the process total within it.
 *
 * @param limit - The configured `MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS`; 0 disables the limit.
 * @param workersPoolEnabled - The configured `WORKERS_POOL_ENABLED`.
 * @param workersPoolMaxThreads - The configured `WORKERS_POOL_MAX_THREADS`.
 * @returns The maximum number of log requests one thread may have in flight, at least 1, or 0 when the limit is
 *   disabled.
 */
export function logsRequestLimitPerThread(
  limit: number,
  workersPoolEnabled: boolean,
  workersPoolMaxThreads: number,
): number {
  if (limit === 0 || !workersPoolEnabled) {
    return limit;
  }

  return Math.max(1, Math.floor(limit / (workersPoolMaxThreads + 1)));
}
