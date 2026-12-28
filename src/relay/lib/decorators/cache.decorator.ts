// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';

import { keccak256 } from 'ethers/crypto';

import { ConfigService } from '../../../config-service/services';
import type { ICacheClient } from '../clients/cache/ICacheClient';
import { RequestDetails } from '../types';

/** Longest serialized argument written into a cache key as is; a longer one is replaced by its digest. */
const MAX_KEY_SEGMENT_LENGTH = 1024;

interface CacheSingleParam {
  index: string;
  value: string;
}

interface CacheNamedParam {
  name: string;
  value: string;
}

interface CacheNamedParams {
  index: string;
  fields: CacheNamedParam[];
  // a missing field does not skip caching when this field is set (e.g. `blockHash` on a logs filter)
  allowMissingFieldsWhenSet?: string;
}

interface CacheOptions {
  skipParams?: CacheSingleParam[];
  skipNamedParams?: CacheNamedParams[];
  hashParams?: string[];
  ttl?: number;
}

/**
 * Uses a `ICacheClient` to attempt to retrieve a cached result before executing the original method. If
 * no cached response exists, the method is executed and its result may be stored in the cache depending on configurable
 * options. Caching can be conditionally skipped based on runtime arguments via `skipParams` (for positional args)
 * and `skipNamedParams` (for object args).
 *
 * @param options - Optional configuration for caching behavior.
 *   @property skipParams - An array of rules for skipping caching based on specific argument values.
 *   @property skipNamedParams - An array of rules for skipping caching based on fields within argument objects.
 *   @property hashParams - Indexes of object arguments to hash into the key instead of serializing in full.
 *   @property ttl - Optional time-to-live for the cache entry; falls back to global config if not provided.
 * @param cacheServiceProp - Name of the property on the decorated class holding the `ICacheClient`.
 *
 * @returns A method decorator function that wraps the original method with caching logic.
 *
 * @example
 *   @cache(ICacheClient, { skipParams: [...], skipNamesParams: [...], ttl: 300 })
 */
export function cache<T>(options: CacheOptions = {}, cacheServiceProp: keyof T = 'cacheService' as keyof T) {
  return function <A extends unknown[], R>(
    target: (this: T, ...args: A) => Promise<R>,
    context: ClassMethodDecoratorContext<T>,
  ) {
    const methodName = String(context.name);

    return async function (this: T, ...args: A): Promise<R> {
      const cacheKey = generateCacheKey(methodName, args, options.hashParams);
      const cacheService = this[cacheServiceProp] as ICacheClient;

      const cachedResponse = await cacheService.getAsync<R>(cacheKey, methodName);
      if (cachedResponse) return cachedResponse;

      const result = await target.apply(this, args);
      if (
        result &&
        !shouldSkipCachingForSingleParams(args, options.skipParams) &&
        !shouldSkipCachingForNamedParams(args, options.skipNamedParams)
      ) {
        await cacheService.set(cacheKey, result, methodName, options.ttl ?? ConfigService.get('CACHE_TTL'));
      }
      return result;
    };
  };
}

/**
 * This is a predicate function that takes a list of arguments and parameters,
 * and it checks whether the given function should skip caching based on specific positional argument values.
 *
 * @param args - The arguments passed to the method in an array
 * @param params - An array of CacheSingleParam caching rules
 * @returns 'true' if any argument matches a rule and caching should be skipped; otherwise, 'false'.
 *
 * @example
 *   [{
 *     index: '0',
 *     value: 'pending|safe'
 *   }]
 */
const shouldSkipCachingForSingleParams = (args: unknown[], params: CacheSingleParam[] = []): boolean => {
  for (const item of params) {
    const values = item.value.split('|');
    if (values.some((value) => value === args[Number(item.index)])) {
      return true;
    }

    // do not cache when a parameter is missing or undefined
    // this handles cases where optional parameters are not provided
    if (!Object.prototype.hasOwnProperty.call(args, item.index) || args[Number(item.index)] === undefined) {
      return true;
    }
  }

  return false;
};

/**
 * Determines whether caching should be skipped based on field-level conditions within specific argument objects. For each
 * item in 'params', the function inspects a corresponding argument at the specified 'index' in 'args'. It builds
 * a list of field-based skip conditions and checks if any of the fields in the input argument match any of the provided
 * values (supports multiple values via pipe '|' separators). A missing field also skips caching, unless the input sets
 * the field named by `allowMissingFieldsWhenSet`.
 *
 * @param args - The function's arguments object, where values are accessed by index.
 * @param params - An array of `CacheNamedParams` defining which arguments and which fields to inspect.
 * @returns `true` if any field value matches a skip condition or is missing; otherwise, `false`.
 *
 * @example
 *   [{
 *     index: '0',
 *     fields: [{
 *       name: 'fromBlock', value: 'pending|safe'
 *     }, {
 *       name: 'toBlock', value: 'safe|finalized'
 *     }],
 *     allowMissingFieldsWhenSet: 'blockHash',
 *   }]
 */
const shouldSkipCachingForNamedParams = (args: unknown[], params: CacheNamedParams[] = []): boolean => {
  for (const { index, fields, allowMissingFieldsWhenSet } of params) {
    // the named-params variant only ever targets an object argument (e.g. the `eth_getLogs` filter)
    const input = args[Number(index)] as Record<string, unknown>;

    const areMissingFieldsAllowed =
      allowMissingFieldsWhenSet !== undefined && input[allowMissingFieldsWhenSet] !== undefined;

    // build a map from field names to their match values
    const skipList: Record<string, string> = Object.fromEntries(fields.map(({ name, value }) => [name, value]));

    // check each field in the skip list
    for (const [key, value] of Object.entries(skipList)) {
      // convert "latest|safe" to ["latest", "safe"]
      const allowedValues = value.split('|');
      // get the actual value from the input object
      const actualValue = input[key];

      // a missing field falls back to a default (e.g. `latest`), so the result can change
      if (actualValue === undefined && !areMissingFieldsAllowed) {
        return true;
      }

      // if the actual value is one of the values that should skip caching, return true
      if (allowedValues.some((allowedValue) => allowedValue === actualValue)) {
        return true;
      }
    }
  }

  return false;
};

/**
 * Bounds the length of a cache key segment. The caches limit how many entries they hold, not how long the
 * keys are, so an argument of arbitrary size must not reach the key verbatim.
 *
 * @param segment - The serialized argument.
 * @returns The segment itself, or its SHA-256 digest when it is longer than `MAX_KEY_SEGMENT_LENGTH`.
 */
const boundKeySegment = (segment: string): string =>
  segment.length > MAX_KEY_SEGMENT_LENGTH ? `sha256:${createHash('sha256').update(segment).digest('hex')}` : segment;

/**
 * Generates a unique cache key string based on the method name and argument values. It serializes each argument (excluding
 * instances of `RequestDetails`) into a string format and appends them to the method name to form the final key.
 *
 * - If an argument is an object, each of its key-value pairs is added to the key.
 * - If its index is listed in `hashParams`, an object argument is reduced to a keccak256 hash instead. The
 *   serialized form is lowercased first, so the same override written with checksummed and lowercase
 *   addresses shares one entry. Every field these arguments carry is hex, so case holds no meaning.
 * - Primitive values are directly appended to the key.
 * - Any other argument longer than `MAX_KEY_SEGMENT_LENGTH` once serialized is reduced to a SHA-256 digest.
 * - Arguments of type `RequestDetails` are ignored in the key generation.
 *
 * @param methodName - The name of the method being cached.
 * @param args - The arguments passed to the method.
 * @returns A string that uniquely identifies the method call for caching purposes.
 *
 * @example
 *   generateCacheKey('getBlockByNumber', arguments); // should return getBlockByNumber_0x160c_false
 */
const generateCacheKey = (methodName: string, args: unknown[], hashParams: string[] = []): string => {
  let cacheKey: string = methodName;
  for (const [index, value] of args.entries()) {
    if (!(value instanceof RequestDetails)) {
      if (value && typeof value === 'object') {
        const serialized = JSON.stringify(value);
        cacheKey += hashParams.includes(String(index))
          ? `_${keccak256(Buffer.from(serialized.toLowerCase(), 'utf8'))}`
          : `_${boundKeySegment(serialized)}`;
        continue;
      }

      cacheKey += `_${boundKeySegment(String(value))}`;
    }
  }

  return cacheKey;
};

// export private methods under __test__ "namespace" but using const
// due to `ES2015 module syntax is preferred over namespaces` eslint warning
export const __test__ = {
  __private: {
    shouldSkipCachingForSingleParams,
    shouldSkipCachingForNamedParams,
    generateCacheKey,
  },
};
