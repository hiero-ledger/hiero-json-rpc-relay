#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Deploys the Solo network the acceptance tests run against.
#
# Usage: deploy-solo.sh <solo-version>
set -euo pipefail

SOLO_VERSION="${1:?usage: deploy-solo.sh <solo-version>}"

npx "@hiero-ledger/solo@${SOLO_VERSION}" one-shot falcon deploy \
  --values-file .github/falcon.yml \
  --external-address 0.0.0.0 \
  --dev \
  --deploy-explorer=false \
  --deploy-relay=false
