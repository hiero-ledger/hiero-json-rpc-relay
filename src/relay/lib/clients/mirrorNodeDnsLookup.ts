// SPDX-License-Identifier: Apache-2.0

import CacheableLookup from 'cacheable-lookup';
import { promises as dnsPromises } from 'dns';

/** How long one try of a DNS query waits for the reply. */
const DNS_QUERY_TIMEOUT_MS = 1000;
const DNS_QUERY_TRIES = 2;

/**
 * Creates the caching DNS lookup of the Mirror Node agents. Concurrent lookups of a host share one query, so that query
 * must end quickly: while it runs, no new connection to the host can open. It ends after about 2 seconds, or about 3
 * for the first queries of a process.
 *
 * - Records are cached for their TTL. A failed query is not cached, so the next lookup queries again.
 * - A host the DNS server has no records for is looked up with `dns.lookup`, which also reads `/etc/hosts` and applies
 *   the search domains of `/etc/resolv.conf`.
 *
 * @returns The lookup, to be installed on an HTTP or HTTPS agent.
 */
export function createMirrorNodeDnsLookup(): CacheableLookup {
  const resolver = new dnsPromises.Resolver({
    timeout: DNS_QUERY_TIMEOUT_MS,
    tries: DNS_QUERY_TRIES,
    // c-ares replaces `timeout` with a multiple of the latency it measured, so after slow replies a query could wait
    // more than 10 seconds without this limit
    maxTimeout: DNS_QUERY_TIMEOUT_MS,
  });

  // cacheable-lookup fails the whole lookup when either query fails; IPv4 addresses are usable without the AAAA reply
  const resolve6 = resolver.resolve6.bind(resolver) as (...args: unknown[]) => Promise<unknown[]>;
  resolver.resolve6 = ((...args: unknown[]) => resolve6(...args).catch(() => [])) as typeof resolver.resolve6;

  return new CacheableLookup({
    resolver,
    // by default one "no records" reply sends all lookups of the host to the uncached `dns.lookup` for an hour
    fallbackDuration: 0,
  });
}
