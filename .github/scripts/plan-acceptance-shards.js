// SPDX-License-Identifier: Apache-2.0

// Splits the suites of .github/acceptance-suites.json over its shards, longest suite first, each onto the
// shard with the least estimated time so far. The same input always gives the same plan.
//
//   node plan-acceptance-shards.js            prints the whole plan as JSON
//   node plan-acceptance-shards.js <shard>    prints the suites of shard <shard> (1-based), one tab-separated line
//                                             each: name, testfilter, test_ws_server, test_rate_limits, status code

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_STATUS_CODE = 400;

function plan({ shards: shardCount, suites }) {
  const names = new Set();
  for (const suite of suites) {
    if (names.has(suite.name)) throw new Error(`Duplicate suite name: ${suite.name}`);
    names.add(suite.name);
    if (!(suite.minutes > 0)) throw new Error(`Suite "${suite.name}" needs a positive "minutes" estimate`);
  }

  const shards = Array.from({ length: shardCount }, (_, i) => ({ name: `Shard ${i + 1}`, minutes: 0, suites: [] }));
  const longestFirst = [...suites].sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name));
  for (const suite of longestFirst) {
    const lightest = shards.reduce((min, shard) => (shard.minutes < min.minutes ? shard : min));
    lightest.suites.push(suite);
    lightest.minutes = Math.round((lightest.minutes + suite.minutes) * 10) / 10;
  }
  return shards;
}

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'acceptance-suites.json'), 'utf8'));
const shards = plan(config);
const requested = process.argv[2];

if (requested === undefined) {
  console.log(JSON.stringify({ shards }, null, 2));
} else {
  const shard = shards[Number(requested) - 1];
  if (!shard) {
    console.error(`No shard ${requested}, there are ${shards.length}`);
    process.exit(1);
  }
  for (const s of shard.suites) {
    console.log(
      [
        s.name,
        s.testfilter,
        s.test_ws_server || false,
        s.test_rate_limits || false,
        s.on_valid_json_rpc_http_response_status_code || DEFAULT_STATUS_CODE,
      ].join('\t'),
    );
  }
}
