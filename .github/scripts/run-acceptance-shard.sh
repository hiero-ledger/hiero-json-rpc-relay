#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Runs every suite of one shard planned by plan-acceptance-shards.js against the Solo network that is already up.
#
# Usage: run-acceptance-shard.sh <shard number, 1-based>
#
# - Suites run one after the other, each in its own mocha process: the relay binds fixed ports (7546, 8546) in-process.
# - The environment of a suite is set for that suite only, so the rate limit variables of one suite cannot leak into another.
# - Redis is flushed before every suite, so counters and cached state of one suite cannot leak into another.
# - A failing suite does not stop the shard. All suites run, and the script exits non-zero if any of them failed.
# - When a suite fails, the network is probed. If the mirror node, the consensus node or Redis does not answer, the failure
#   is reported as an infrastructure failure instead of a test failure, because the suite result says nothing about the code.
# - DRY_RUN=1 prints what would run, without flushing Redis or running any test.

set -uo pipefail

# Where the Solo network listens. The defaults are the ports the acceptance workflow deploys it on.
readonly MIRROR_NODE_URL="${MIRROR_NODE_URL:-http://127.0.0.1:5551}"
readonly CONSENSUS_NODE_ADDRESS="${CONSENSUS_NODE_ADDRESS:-127.0.0.1:50211}"
readonly PROBE_TIMEOUT_SECONDS=10

shard="${1:?Usage: $0 <shard number>}"

# Prints the name of every network component that does not answer, nothing when the network is healthy.
unreachable_components() {
  curl --fail --silent --show-error --output /dev/null --max-time "${PROBE_TIMEOUT_SECONDS}" \
    "${MIRROR_NODE_URL}/api/v1/blocks?limit=1" 2>/dev/null || echo "mirror node"
  timeout "${PROBE_TIMEOUT_SECONDS}" bash -c "exec 3<>/dev/tcp/${CONSENSUS_NODE_ADDRESS%:*}/${CONSENSUS_NODE_ADDRESS##*:}" \
    2>/dev/null || echo "consensus node"
  timeout "${PROBE_TIMEOUT_SECONDS}" docker exec redis redis-cli PING >/dev/null 2>&1 || echo "redis"
}

# One tab-separated line per suite: name, testfilter, test_ws_server, test_rate_limits, status code.
suites="$(node "$(dirname "${BASH_SOURCE[0]}")/plan-acceptance-shards.js" "${shard}")" || exit 1

failed=()
infrastructure_failed=()
summary="| Suite | Result | Duration |\n|---|---|---|\n"

while IFS=$'\t' read -r name testfilter ws rate_limits status_code; do
  echo "::group::${name} (acceptancetest:${testfilter})"
  start=${SECONDS}
  suite_env=(
    "TEST_WS_SERVER=${ws}"
    "SUBSCRIPTIONS_ENABLED=${ws}"
    "ON_VALID_JSON_RPC_HTTP_RESPONSE_STATUS_CODE=${status_code}"
  )
  if [[ "${rate_limits}" == "true" ]]; then
    suite_env+=(
      "RATE_LIMIT_DISABLED=false"
      "DEFAULT_RATE_LIMIT=200"
      "TIER_1_RATE_LIMIT=100"
      "TIER_2_RATE_LIMIT=800"
      "TIER_3_RATE_LIMIT=1600"
      "LIMIT_DURATION=60000"
    )
  fi

  if [[ "${DRY_RUN:-}" == "1" ]]; then
    echo "env ${suite_env[*]} npm run acceptancetest:${testfilter}"
    result=0
  else
    docker exec redis redis-cli FLUSHALL && env "${suite_env[@]}" npm run "acceptancetest:${testfilter}"
    result=$?
  fi
  echo "::endgroup::"

  duration=$((SECONDS - start))
  if [[ ${result} -eq 0 ]]; then
    outcome="passed"
  else
    unreachable="$(unreachable_components | paste -sd, - | sed 's/,/, /g')"
    if [[ -n "${unreachable}" ]]; then
      outcome="INFRASTRUCTURE FAILURE (${unreachable} not reachable)"
      infrastructure_failed+=("${name}")
      echo "::error::${name} failed because the network is unhealthy: ${unreachable} not reachable"
    else
      outcome="FAILED"
      echo "::error::${name} failed (acceptancetest:${testfilter})"
    fi
    failed+=("${name}")
  fi
  summary+="| ${name} | ${outcome} | ${duration}s |\n"
done <<< "${suites}"

echo -e "\n${summary}"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  echo -e "### Shard ${shard}\n\n${summary}" >> "${GITHUB_STEP_SUMMARY}"
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "infrastructure_failure=$([[ ${#infrastructure_failed[@]} -gt 0 ]] && echo true || echo false)" >> "${GITHUB_OUTPUT}"
fi

if [[ ${#failed[@]} -gt 0 ]]; then
  echo "Failed suites: ${failed[*]}"
  [[ ${#infrastructure_failed[@]} -gt 0 ]] && echo "Of which infrastructure failures: ${infrastructure_failed[*]}"
  exit 1
fi
