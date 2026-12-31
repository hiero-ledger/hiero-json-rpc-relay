#!/usr/bin/env bash
# Decides which test suites a pull request has to run. Reads the changed file paths (one per line) from stdin
# and prints `unit=<bool>`, `acceptance=<bool>` and `conformity=<bool>` lines, ready to append to $GITHUB_OUTPUT.
#
# A suite is skipped only when EVERY changed file is on the non-code allowlist below. Anything else, an empty
# file list, or any event other than `pull_request` runs everything (fail open).
#
# The three outputs are deliberately identical for now. They give a later, finer-grained impact analysis a
# place to differ without touching the workflows.

# Paths that no test suite reads, imports or executes. Keep this list short and add to it only with proof.
is_non_code() {
  case "$1" in
    docs/openrpc.json) return 1 ;; # loaded at runtime by src/server/server.ts and imported by tests
    docs/*|charts/*) return 0 ;;
    *.md|LICENSE) return 0 ;;
    .github/CODEOWNERS|.github/pull_request_template.md|.github/release-notes.yml) return 0 ;;
    .github/dependabot.yml|.github/ct.yaml|.github/snyk_pull_request_template.yaml) return 0 ;;
    .snyk|codecov.yml|.husky/*|.prettierrc|.gitignore|.npmignore) return 0 ;;
  esac
  return 1
}

run=true
if [ "${GITHUB_EVENT_NAME:-pull_request}" = "pull_request" ]; then
  files=0
  code=false
  while IFS= read -r path; do
    [ -z "${path}" ] && continue
    files=$((files + 1))
    is_non_code "${path}" || code=true
  done
  if [ "${files}" -gt 0 ] && [ "${code}" = false ]; then
    run=false
  fi
fi

echo "unit=${run}"
echo "acceptance=${run}"
echo "conformity=${run}"
