// SPDX-License-Identifier: Apache-2.0

/**
 * Blocks until the Solo network is usable by the acceptance tests, or exits non-zero saying what was not ready.
 *
 * `solo one-shot falcon deploy` returns once the pods are up, not once the mirror node has imported what the tests
 * need. A job that starts in that window fails in its setup hooks ("Operator account has no balance", estimateGas
 * without revert data, block lookups that miss), and one failed hook fails every test in the job.
 *
 * All checks must pass in the same poll, so a check that passed earlier cannot mask one that has regressed.
 *
 * Environment:
 *   OPERATOR_ID_MAIN            required, account whose balance the relay checks on startup
 *   MIRROR_NODE_URL             default http://127.0.0.1:5551
 *   READY_TIMEOUT_MS            default 300000, give up after this long
 *   READY_POLL_INTERVAL_MS      default 3000
 *   READY_MAX_INGEST_LAG_MS     default 30000, newest mirror transaction may be at most this old
 */
'use strict';

const fs = require('fs');

const REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_MIRROR_NODE_URL = 'http://127.0.0.1:5551';
const DEFAULT_TIMEOUT_MS = 300000;
const DEFAULT_POLL_INTERVAL_MS = 3000;
const DEFAULT_MAX_INGEST_LAG_MS = 30000;

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  return response.json();
}

/** The relay refuses to start while the mirror node reports a zero balance for the operator (relay.ts). */
async function checkOperatorBalance({ mirrorNodeUrl, operatorId }) {
  const account = await getJson(`${mirrorNodeUrl}/api/v1/accounts/${operatorId}`);
  const balance = BigInt(account.balance.balance);
  return {
    ok: balance > 0n,
    detail: balance > 0n ? `operator ${operatorId} has balance ${balance}` : `operator ${operatorId} balance is 0`,
  };
}

/** The mirror node is importing: its newest transaction is recent. The network's pinger keeps new ones coming. */
async function checkIngestionFresh({ mirrorNodeUrl, maxIngestLagMs }, nowMs) {
  const { transactions } = await getJson(`${mirrorNodeUrl}/api/v1/transactions?limit=1&order=desc`);
  if (transactions.length === 0) {
    return { ok: false, detail: 'mirror node has no transactions yet' };
  }
  // consensus_timestamp is "<seconds>.<nanoseconds>"
  const lagMs = nowMs - Number(transactions[0].consensus_timestamp.split('.')[0]) * 1000;
  return {
    ok: lagMs <= maxIngestLagMs,
    detail: `newest transaction is ${Math.round(lagMs / 1000)}s old (max ${Math.round(maxIngestLagMs / 1000)}s)`,
  };
}

const CHECKS = [
  ['operator balance', checkOperatorBalance],
  ['mirror node ingestion', checkIngestionFresh],
];

const realClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Polls until every check passes. Resolves with how long it took, rejects with the last result of each check.
 * An unreachable endpoint counts as "not ready", not as an error: the mirror node REST API is not up for the
 * first part of the deploy.
 */
async function waitForNetworkReady(config, { clock = realClock, log = console.log } = {}) {
  const startedAt = clock.now();
  let polls = 0;
  let lastReport = '';

  for (;;) {
    polls++;
    const results = [];
    for (const [name, check] of CHECKS) {
      try {
        results.push({ name, ...(await check(config, clock.now())) });
      } catch (error) {
        results.push({ name, ok: false, detail: error.message });
      }
    }

    const elapsedMs = clock.now() - startedAt;
    const report = results.map((r) => `${r.name}: ${r.ok ? 'ok' : 'WAITING'} (${r.detail})`).join('; ');
    if (results.every((r) => r.ok)) {
      return { elapsedMs, polls, report };
    }
    if (elapsedMs >= config.timeoutMs) {
      throw new Error(`Network not ready after ${Math.round(elapsedMs / 1000)}s and ${polls} polls. ${report}`);
    }
    if (report !== lastReport) {
      log(`[ready-gate] +${Math.round(elapsedMs / 1000)}s ${report}`);
      lastReport = report;
    }
    await clock.sleep(config.pollIntervalMs);
  }
}

function configFromEnv(env) {
  if (!env.OPERATOR_ID_MAIN) {
    throw new Error('OPERATOR_ID_MAIN is required');
  }
  return {
    operatorId: env.OPERATOR_ID_MAIN,
    mirrorNodeUrl: env.MIRROR_NODE_URL || DEFAULT_MIRROR_NODE_URL,
    timeoutMs: Number(env.READY_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
    pollIntervalMs: Number(env.READY_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS),
    maxIngestLagMs: Number(env.READY_MAX_INGEST_LAG_MS || DEFAULT_MAX_INGEST_LAG_MS),
  };
}

/**
 * Adds a line to the job summary shown on the workflow run page, so the readiness time of every job is visible
 * without opening logs. A failure to write it must not fail (or hide the result of) the gate itself.
 */
function appendStepSummary(markdown, env = process.env) {
  if (!env.GITHUB_STEP_SUMMARY) {
    return;
  }
  try {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  } catch (error) {
    console.warn(`[ready-gate] could not write the job summary: ${error.message}`);
  }
}

if (require.main === module) {
  waitForNetworkReady(configFromEnv(process.env))
    .then(({ elapsedMs, polls, report }) => {
      const timing = `ready after ${Math.round(elapsedMs / 1000)}s (${polls} polls)`;
      console.log(`[ready-gate] network ${timing}. ${report}`);
      appendStepSummary(`**Network readiness:** ${timing}.`);
    })
    .catch((error) => {
      console.error(`[ready-gate] ${error.message}`);
      appendStepSummary(`**Network readiness: FAILED.** ${error.message}`);
      process.exit(1);
    });
}

module.exports = { checkOperatorBalance, checkIngestionFresh, waitForNetworkReady, configFromEnv, appendStepSummary };
