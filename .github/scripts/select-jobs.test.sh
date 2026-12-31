#!/usr/bin/env bash
# Golden cases for select-jobs.sh. Run: bash .github/scripts/select-jobs.test.sh
set -u
script="$(dirname "$0")/select-jobs.sh"
failures=0

expect() { # <expected run value> <event> <description> <paths...>
  local want="$1" event="$2" desc="$3"
  shift 3
  local got
  got="$(printf '%s\n' "$@" | GITHUB_EVENT_NAME="${event}" bash "${script}" | tr '\n' ' ')"
  local expected="unit=${want} acceptance=${want} conformity=${want} "
  if [ "${got}" != "${expected}" ]; then
    echo "FAIL: ${desc}: got '${got}', want '${expected}'"
    failures=$((failures + 1))
  else
    echo "ok:   ${desc}"
  fi
}

expect false pull_request "docs only" docs/design/x.md README.md
expect false pull_request "chart and dashboard only" charts/hedera-json-rpc/dashboards/a.json charts/hedera-json-rpc-relay/values.yaml
expect false pull_request "repo metadata only" .github/CODEOWNERS .github/dependabot.yml MAINTAINERS.md
expect true pull_request "openrpc.json is read at runtime" docs/openrpc.json
expect true pull_request "docs plus source" docs/design/x.md src/relay/lib/foo.ts
expect true pull_request "source" src/relay/lib/foo.ts
expect true pull_request "test" tests/relay/lib/eth/eth_call.spec.ts
expect true pull_request "package.json" package.json
expect true pull_request "lockfile" package-lock.json
expect true pull_request "tsconfig" tsconfig.json
expect true pull_request "workflow" .github/workflows/test.yml
expect true pull_request "network versions" .github/network-versions.env
expect true pull_request "this script" .github/scripts/select-jobs.sh
expect true pull_request "unknown path" newdir/foo.txt
expect true pull_request "empty file list (git diff failed)"
expect true push "push event never skips" docs/design/x.md
expect true workflow_dispatch "manual run never skips" docs/design/x.md

[ "${failures}" -eq 0 ] || { echo "${failures} failure(s)"; exit 1; }
echo "all passed"
