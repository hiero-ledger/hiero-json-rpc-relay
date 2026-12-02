// SPDX-License-Identifier: Apache-2.0

import dotenv from 'dotenv';
import findConfig from 'find-config';
import { isMainThread } from 'worker_threads';

import { createLogger } from '../../logger';
import type { ConfigKey, ConfigValue, GetTypeOfConfigKey } from './globalConfig';
import { GlobalConfig } from './globalConfig';
import { LoggerService } from './loggerService';
import { logsRequestLimitPerThread } from './logsRequestLimit';
import { ValidationService } from './validationService';

// Bootstrap dotenv early so LOG_LEVEL and PRETTY_LOGS_ENABLED are available before logger construction.
// ConfigService loads .env lazily in its constructor, but the logger is created at module
// load time — before the singleton is ever instantiated. A second dotenv.config() call
// in the constructor is safe because dotenv does not override variables already in process.env.
const _bootstrapEnvPath = findConfig('.env');
if (_bootstrapEnvPath) {
  dotenv.config({ path: _bootstrapEnvPath });
}

// ConfigService can't be used to configure its own logger, so read the raw variables and mirror
// the GlobalConfig defaults. PRETTY_LOGS_ENABLED is only false when explicitly set to 'false'.
const mainLogger = createLogger({
  level: process.env.LOG_LEVEL || (GlobalConfig.ENTRIES.LOG_LEVEL.defaultValue as string),
  prettyLogsEnabled: process.env.PRETTY_LOGS_ENABLED?.toLowerCase() !== 'false',
});
const logger = mainLogger.child({ module: 'config-service' });

export class ConfigService {
  /**
   * @private
   */
  private static readonly envFileName: string = '.env';

  /**
   * Share of a thread's Mirror Node sockets above which the log request limit draws a startup warning.
   */
  private static readonly LOGS_REQUEST_LIMIT_SOCKETS_WARN_RATIO = 0.7;

  /**
   * The singleton instance
   * @public
   */
  private static instance: ConfigService;

  /**
   * Copied envs from process.env
   * @private
   */
  private readonly envs: NodeJS.ReadOnlyDict<ConfigValue>;

  /**
   * Fetches all envs from process.env and pushes them into the envs property
   * @private
   */
  private constructor() {
    const configPath = findConfig(ConfigService.envFileName);

    if (configPath) {
      dotenv.config({ path: configPath });
    } else {
      logger.warn('No .env file is found. The relay cannot operate without valid .env.');
    }

    // validate mandatory fields
    ValidationService.startUp(process.env);

    // transform string representations of env vars into proper types
    this.envs = ValidationService.typeCasting(process.env);

    if (isMainThread) {
      // printing current env variables, masking up sensitive information
      for (const name in this.envs) {
        logger.info(LoggerService.maskUpEnv(name, this.envs[name]));
      }

      this.warnDisabledMnPrechecks();
    }

    this.validateReadOnlyMode();

    this.validatePaymasterAccounts();

    // apply the per-entry validation rules declared in GlobalConfig.ENTRIES
    ValidationService.validate(this.envs);

    this.validateLogsRequestLimit();
  }

  /**
   * Get the singleton instance of the current service
   * @public
   */
  private static getInstance(): ConfigService {
    if (this.instance == null) {
      this.instance = new ConfigService();
    }

    return this.instance;
  }

  /**
   * Retrieves the value of a specified configuration property using its key name.
   *
   * The method incorporates validation to ensure required configuration values are provided.
   *
   * **Note:** The validations in this method, in addition to the `ValidationService.startUp(process.env)` in the constructor, are crucial
   * as this method is frequently invoked in testing environments where configuration values might be dynamically
   * overridden. Additionally, since this method is the most exposed method across different packages, serving as the
   * main gateway for accessing configurations, these validations help strengthen security and prevent undefined
   * behavior in both production and testing scenarios.
   *
   * For the CHAIN_ID key, the value is converted to a hexadecimal format prefixed with '0x'.
   *
   * @param name - The configuration key to retrieve.
   * @typeParam K - The specific type parameter representing the ConfigKey.
   * @returns The value associated with the specified key, or the default value from its GlobalConfig entry, properly typed based on the key's configuration.
   * @throws Error if a required configuration value is missing.
   */
  public static get<K extends ConfigKey>(name: K): GetTypeOfConfigKey<K> {
    return this.getInstance().get(name);
  }

  /**
   * Retrieves all environment variables and masks the sensitive ones.
   *
   * @returns Dict<string>
   */
  public static getAllMasked(): NodeJS.Dict<string> {
    const maskedEnvs: NodeJS.Dict<string> = {};
    for (const name in this.getInstance().envs) {
      const maskedAsText = LoggerService.maskUpEnv(name, this.getInstance().envs[name]);
      const parsedEnv = maskedAsText.split(' = ');
      maskedEnvs[parsedEnv[0]] = parsedEnv[1];
    }

    return maskedEnvs;
  }

  /**
   * Emits a detailed startup warning when `DISABLE_MN_PRECHECKS_ON_TX_SENDING` is enabled.
   *
   * This is not a generic "the variable is set" notice — the masked env dump already prints
   * that. The point here is to spell out the behavioural trade-off so an operator who flipped
   * the flag understands exactly what protection they gave up and which features stop
   * reflecting in-flight transactions as a result.
   */
  private warnDisabledMnPrechecks(): void {
    if (!this.get('DISABLE_MN_PRECHECKS_ON_TX_SENDING')) {
      return;
    }

    logger.warn(
      'DISABLE_MN_PRECHECKS_ON_TX_SENDING is enabled. eth_sendRawTransaction will skip the ' +
        'ingress-admission phase entirely and submit signed transactions straight to the consensus node. ' +
        'Local validation reduces to the Mirror Node-free stateless prechecks only (RLP, chain id, ' +
        'signature, tx type/size, gas limit, call-data size, value, access-list rejection). ' +
        'Direct effects on eth_sendRawTransaction:\n' +
        '  - account existence, balance and receiver_sig_required are no longer verified locally — ' +
        'underfunded transactions and transactions to receivers that require a signature reach the ' +
        'consensus node and come back as a generic TRANSACTION_REJECTED instead of a descriptive JSON-RPC error;\n' +
        '  - the network gas-price anchor is not fetched — the signed transaction gas price is used ' +
        'directly as the Hedera maxTransactionFee basis, so underpriced transactions are no longer ' +
        'rejected locally;\n' +
        '  - the post-rejection Mirror Node nonce lookup is skipped, so WRONG_NONCE errors come back ' +
        'as a generic TRANSACTION_REJECTED instead of NONCE_TOO_LOW / NONCE_TOO_HIGH.\n' +
        'Side effects on other features (the transaction pool is bypassed even when ENABLE_TX_POOL=true):\n' +
        '  - txpool_content, txpool_content_from, txpool_status and txpool_inspect always return empty / zero, ' +
        'regardless of TXPOOL_API_ENABLED;\n' +
        '  - eth_getTransactionCount with the "pending" block tag returns the confirmed Mirror Node nonce only ' +
        '(it no longer reflects in-flight transactions and behaves the same as "latest").\n' +
        'Unaffected: per-sender FIFO ordering is still enforced by the execution lock, so ENABLE_NONCE_ORDERING ' +
        'continues to work; the consensus node remains the authoritative nonce checker; and the HBAR limiter ' +
        'still reconciles actual fees post-execution. Only keep this flag enabled if these trade-offs are acceptable.',
    );
  }

  /**
   * Checks the log request limit of a thread against the Mirror Node sockets of a thread. Log requests could take
   * every socket at or above them, leaving none to the other Mirror Node calls, so that fails startup; above
   * {@link ConfigService.LOGS_REQUEST_LIMIT_SOCKETS_WARN_RATIO} of them, a warning is logged. Nothing is checked
   * while the limit is disabled.
   *
   * @throws Error when a thread's share of `MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS` reaches its socket count.
   */
  private validateLogsRequestLimit(): void {
    const limitPerThread = logsRequestLimitPerThread(
      this.get('MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS'),
      this.get('WORKERS_POOL_ENABLED'),
      this.get('WORKERS_POOL_MAX_THREADS'),
    );
    if (limitPerThread === 0) {
      return;
    }

    const socketsPerThread = Math.min(
      this.get('MIRROR_NODE_HTTP_MAX_SOCKETS'),
      this.get('MIRROR_NODE_HTTP_MAX_TOTAL_SOCKETS'),
    );
    const limitDescription =
      `MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS allows ${limitPerThread} log requests per thread, ` +
      `against ${socketsPerThread} Mirror Node sockets per thread (MIRROR_NODE_HTTP_MAX_SOCKETS, ` +
      `MIRROR_NODE_HTTP_MAX_TOTAL_SOCKETS)`;

    if (limitPerThread >= socketsPerThread) {
      throw new Error(
        `Configuration error: ${limitDescription}. It must stay below the sockets, or log requests could take ` +
          'all of them and leave none to the other Mirror Node calls.',
      );
    }

    if (isMainThread && limitPerThread > socketsPerThread * ConfigService.LOGS_REQUEST_LIMIT_SOCKETS_WARN_RATIO) {
      logger.warn(
        `${limitDescription}, more than ${ConfigService.LOGS_REQUEST_LIMIT_SOCKETS_WARN_RATIO * 100}% of them. ` +
          'Other Mirror Node calls may wait for a free socket while log requests are at their limit.',
      );
    }
  }

  private validateReadOnlyMode(): void {
    const vars = ['OPERATOR_ID_MAIN', 'OPERATOR_KEY_MAIN'] as const;
    if (this.get('READ_ONLY')) {
      logger.info('Relay is in READ_ONLY mode. It will not send transactions.');
      vars.forEach((varName) => {
        if (this.get(varName)) {
          logger.warn(
            `Relay is in READ_ONLY mode, but ${varName} is set. The Relay will not be able to send transactions.`,
          );
        }
      });
    } else {
      vars.forEach((varName) => {
        if (!this.get(varName)) {
          throw new Error(`Configuration error: ${varName} is mandatory for Relay operations in Read-Write mode.`);
        }
      });
    }
  }

  private validatePaymasterAccounts(): void {
    const paymasterAccounts = this.get('PAYMASTER_ACCOUNTS');
    if (!paymasterAccounts.length) {
      return;
    }

    // regex for realm.shard.num
    const accountIdRegex: RegExp = /^\d+\.\d+\.\d+$/;
    // regex for 32 bytes 0x prefixed private key
    const hexKeyRegex: RegExp = /^0x[a-fA-F0-9]{64}$/;
    // regex for DER encoded private keys handling both:
    // - ECDSA (50 bytes) - curve OID + ec private key structure + optional public key
    // - Ed25519 (48 bytes) - simpler ASN.1, no curve parameters
    const derKeyRegex = /^(?:[a-fA-F0-9]{96}|[a-fA-F0-9]{100})$/;
    paymasterAccounts.forEach((entry, i) => {
      if (!Array.isArray(entry) || entry.length !== 4) {
        throw new Error(`PAYMASTER_ACCOUNTS: Entry ${i} must be an array of 4 elements`);
      }
      const [accountId, keyType, privateKey, allowanceInHBAR] = entry;

      // account id in format realm.shard.num
      if (!accountIdRegex.test(accountId)) {
        throw new Error(
          `PAYMASTER_ACCOUNTS: Entry ${i}: invalid account id format, required format is realm.shard.num`,
        );
      }

      // key type
      if (!['HEX_ECDSA', 'HEX_ED25519'].includes(keyType)) {
        throw new Error(`PAYMASTER_ACCOUNTS: Entry ${i}: key type must be HEX_ECDSA or HEX_ED25519`);
      }

      // 0x prefixed hex or der private key
      if (!hexKeyRegex.test(privateKey) && !derKeyRegex.test(privateKey)) {
        throw new Error(
          `PAYMASTER_ACCOUNTS: Entry ${i}: invalid private key format, it must be 0x prefixed hex or der encoded (48 or 50 bytes)`,
        );
      }

      // allowanceInHBAR as integer
      const w = Number(allowanceInHBAR);
      if (!Number.isInteger(w) || w < 1) {
        throw new Error(`PAYMASTER_ACCOUNTS: Entry ${i}: allowanceInHBAR must be an integer >= 1`);
      }
    });
  }

  private get<K extends ConfigKey>(name: K): GetTypeOfConfigKey<K> {
    const configEntry = GlobalConfig.ENTRIES[name];
    let value = this.envs[name] ?? configEntry?.defaultValue;

    if (value == null && configEntry?.required) {
      throw new Error(`Configuration error: ${name} is a mandatory configuration for relay operation.`);
    }

    if (name === 'CHAIN_ID' && value !== undefined) {
      value = `0x${Number(value).toString(16)}`;
    }

    return value as GetTypeOfConfigKey<K>;
  }
}
