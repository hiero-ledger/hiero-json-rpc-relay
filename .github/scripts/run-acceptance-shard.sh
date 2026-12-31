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
# - DRY_RUN=1 prints what would run, without flushing Redis or running any test.

set -uo pipefail

shard="${1:?Usage: $0 <shard number>}"

# One tab-separated line per suite: name, testfilter, test_ws_server, test_rate_limits, status code.
suites="$(node "$(dirname "${BASH_SOURCE[0]}")/plan-acceptance-shards.js" "${shard}")" || exit 1

failed=()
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
    outcome="FAILED"
    failed+=("${name}")
    echo "::error::${name} failed (acceptancetest:${testfilter})"
  fi
  summary+="| ${name} | ${outcome} | ${duration}s |\n"
done <<< "${suites}"

echo -e "\n${summary}"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  echo -e "### Shard ${shard}\n\n${summary}" >> "${GITHUB_STEP_SUMMARY}"
fi

if [[ ${#failed[@]} -gt 0 ]]; then
  echo "Failed suites: ${failed[*]}"
  exit 1
fi
