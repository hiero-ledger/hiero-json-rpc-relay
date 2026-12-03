// SPDX-License-Identifier: Apache-2.0

import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';

import { ConfigService } from '../../../../src/config-service/services';
import { type ConfigKey, GlobalConfig } from '../../../../src/config-service/services/globalConfig';
import { LoggerService } from '../../../../src/config-service/services/loggerService';

chai.use(chaiAsPromised);

describe('ConfigService tests', async function () {
  it('should log warning when .env is missing', async () => {
    // save current env
    const envBefore = process.env;
    process.env = {};

    // fake invalid env file
    // @ts-expect-error: The operand of a 'delete' operator must be optional
    delete ConfigService.instance;
    // @ts-expect-error: Property 'envFileName' is private and only accessible within class 'ConfigService'
    ConfigService.envFileName = 'invalid';

    // @ts-expect-error: Property 'getInstance' is private and only accessible within class 'ConfigService'
    expect(() => ConfigService.getInstance()).to.throw(
      /Configuration error: [A-Z_]+ is a mandatory configuration for relay operation./,
    );

    // reset normal behaviour
    // @ts-expect-error: The operand of a 'delete' operator must be optional
    delete ConfigService.instance;
    // @ts-expect-error: Property 'envFileName' is private and only accessible within class 'ConfigService'
    ConfigService.envFileName = '.env';

    process.env = envBefore;
  });

  [
    { OPERATOR_ID_MAIN: undefined, OPERATOR_KEY_MAIN: '0x1234567890' },
    { OPERATOR_ID_MAIN: '0.0.123', OPERATOR_KEY_MAIN: undefined },
  ].forEach((env) => {
    const key = env.OPERATOR_ID_MAIN === undefined ? 'OPERATOR_ID_MAIN' : 'OPERATOR_KEY_MAIN';
    it(`should prevent the Relay from starting when \`${key}\` is missing in Read-Write mode`, async () => {
      const envBefore = process.env;
      process.env = { ...process.env, READ_ONLY: 'false', ...env };

      // @ts-expect-error: The operand of a 'delete' operator must be optional
      delete ConfigService.instance;

      expect(() => ConfigService.get(undefined as unknown as ConfigKey)).to.throw(
        `Configuration error: ${key} is mandatory for Relay operations in Read-Write mode.`,
      );

      // @ts-expect-error: The operand of a 'delete' operator must be optional
      delete ConfigService.instance;
      process.env = envBefore;
    });

    it(`should start the Relay even when \`${key}\` is missing in Read-Only mode`, async () => {
      const envBefore = process.env;
      process.env = { ...process.env, READ_ONLY: 'true', ...env };

      // @ts-expect-error: The operand of a 'delete' operator must be optional
      delete ConfigService.instance;

      expect(ConfigService.get('READ_ONLY')).to.be.true;

      // @ts-expect-error: The operand of a 'delete' operator must be optional
      delete ConfigService.instance;
      process.env = envBefore;
    });
  });

  it('should apply GlobalConfig validation rules while the singleton is constructed', () => {
    // The rules themselves are covered per-entry in validationService.spec.ts. This test exists to
    // prove `ValidationService.validate` is actually reached during start-up, so deleting that call
    // from the constructor fails here instead of silently disabling every rule at once.
    const envBefore = process.env;
    process.env = { ...process.env, WS_INPUT_SIZE_LIMIT: '0' };

    try {
      // @ts-expect-error: The operand of a 'delete' operator must be optional
      delete ConfigService.instance;

      expect(() => ConfigService.get('WS_INPUT_SIZE_LIMIT')).to.throw(
        'Configuration error: WS_INPUT_SIZE_LIMIT must be -1 or a positive number.',
      );
    } finally {
      // @ts-expect-error: The operand of a 'delete' operator must be optional
      delete ConfigService.instance;
      process.env = envBefore;
    }
  });

  it('should be able to get existing env var', async () => {
    const res = ConfigService.get('CHAIN_ID');
    expect(res).to.equal('0x12a');
  });

  it('should return undefined for non-existing variable', async () => {
    const res = ConfigService.get('NON_EXISTING_VAR' as ConfigKey);
    expect(res).to.equal(undefined);
  });

  it('should return the default value for configurations not set in process.env', async () => {
    const targetKey = 'FILE_APPEND_MAX_CHUNKS';
    const envValue = process.env[targetKey];

    // ensure the key is not listed in env
    expect(envValue).to.be.undefined;

    const expectedDefaultValue = GlobalConfig.ENTRIES[targetKey].defaultValue;

    const res = ConfigService.get(targetKey);
    expect(res).to.equal(expectedDefaultValue);
  });

  it('should infer the explicit type for configuration which is either required or has a valid defaultValue', () => {
    const targetKeys = [
      'FILE_APPEND_MAX_CHUNKS',
      'GET_RECORD_DEFAULT_TO_CONSENSUS_NODE',
      'E2E_RELAY_HOST',
      'ETH_CALL_ACCEPTED_ERRORS',
    ] as const;

    targetKeys.forEach((targetKey) => {
      const result = ConfigService.get(targetKey);
      const expectedTypeString = GlobalConfig.ENTRIES[targetKey].type;

      switch (expectedTypeString) {
        case 'number':
          expect(typeof result === 'number').to.be.true;
          break;
        case 'boolean':
          expect(typeof result === 'boolean').to.be.true;
          break;
        case 'string':
          expect(typeof result === 'string').to.be.true;
          break;
      }
    });
  });

  it('Should always convert CHAIN_ID to a hexadecimal string, regardless of input value type.', async () => {
    const originalEnv = process.env;

    const testChainId = (input: string, expected: string): void => {
      process.env = { ...originalEnv, CHAIN_ID: input };
      // Reset the ConfigService singleton instance to force a new initialization
      // This is necessary because ConfigService caches the env values when first instantiated,
      // so we need to clear that cache to test with our new CHAIN_ID value
      // @ts-expect-error: The operand of a 'delete' operator must be optional
      delete ConfigService.instance;
      expect(ConfigService.get('CHAIN_ID')).to.equal(expected);
    };

    try {
      // Test cases
      testChainId('298', '0x12a'); // decimal number
      testChainId('0x12a', '0x12a'); // hexadecimal with prefix
      testChainId('1000000', '0xf4240'); // larger number
      testChainId('0xhedera', '0xNaN'); // invalid number
    } finally {
      process.env = originalEnv;
      // @ts-expect-error: The operand of a 'delete' operator must be optional
      delete ConfigService.instance;
    }
  });

  it('should be able to execute getAllMasked', async () => {
    const envs = ConfigService.getAllMasked();
    expect(envs).to.not.be.empty;

    LoggerService.SENSITIVE_FIELDS_MAP.forEach((value, key) => {
      if (envs[key]) {
        expect(envs[key]).to.contains(`**********`);
      }
    });
  });

  describe('validatePaymasterAccounts', () => {
    const mutableEnvs = (): Record<string, unknown> =>
      ConfigService['getInstance']()['envs'] as unknown as Record<string, unknown>;

    const setPaymasterAccounts = (value: unknown): void => {
      mutableEnvs()['PAYMASTER_ACCOUNTS'] = value;
    };

    let initialPaymasterAccounts: unknown;

    before(() => {
      initialPaymasterAccounts = mutableEnvs()['PAYMASTER_ACCOUNTS'];
    });

    after(() => {
      setPaymasterAccounts(initialPaymasterAccounts);
    });

    it('should validate a correct config', () => {
      setPaymasterAccounts([
        ['0.0.8031491', 'HEX_ECDSA', '0x0000000000000000000000000000000000000000000000000000000000000000', '80'],
      ]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.not.throw();
    });

    it('should throw on invalid account id format', () => {
      setPaymasterAccounts([
        ['0.8031491', 'HEX_ECDSA', '0x0000000000000000000000000000000000000000000000000000000000000000', '80'],
      ]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.throw(
        'PAYMASTER_ACCOUNTS: Entry 0: invalid account id format, required format is realm.shard.num',
      );
    });

    it('should throw on invalid key type', () => {
      setPaymasterAccounts([
        ['0.0.8031491', 'RSA', '0x0000000000000000000000000000000000000000000000000000000000000000', '80'],
      ]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.throw(
        'PAYMASTER_ACCOUNTS: Entry 0: key type must be HEX_ECDSA or HEX_ED25519',
      );
    });

    it('should throw on invalid hex private key', () => {
      setPaymasterAccounts([['0.0.8031491', 'HEX_ECDSA', '0x1234', '80']]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.throw(
        'PAYMASTER_ACCOUNTS: Entry 0: invalid private key format, it must be 0x prefixed hex or der encoded (48 or 50 bytes)',
      );
    });

    it('should throw on invalid der private key', () => {
      setPaymasterAccounts([['0.0.8031491', 'HEX_ECDSA', '30300201003', '80']]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.throw(
        'PAYMASTER_ACCOUNTS: Entry 0: invalid private key format, it must be 0x prefixed hex or der encoded (48 or 50 bytes)',
      );
    });

    it('should pass on valid hex private key', () => {
      setPaymasterAccounts([
        ['0.0.8031491', 'HEX_ECDSA', '0x0000000000000000000000000000000000000000000000000000000000000000', '80'],
      ]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.not.throw();
    });

    it('should pass on valid der ecdsa private key', () => {
      setPaymasterAccounts([
        [
          '0.0.8031491',
          'HEX_ECDSA',
          '3030020100300706052b8104000a0000000000000caeb6079ce700000a695000000e438f8e51a40000000000000000000000',
          '80',
        ],
      ]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.not.throw();
    });

    it('should pass on valid der ed25519 private key', () => {
      setPaymasterAccounts([
        [
          '0.0.8031491',
          'HEX_ECDSA',
          '303002010030072b8104000a0000000000000caeb6079ce700000a695000000e438f8e51a40000000000000000000000',
          '80',
        ],
      ]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.not.throw();
    });

    it('should throw on invalid allowanceInHBAR', () => {
      setPaymasterAccounts([
        ['0.0.8031491', 'HEX_ECDSA', '0x0000000000000000000000000000000000000000000000000000000000000000', '0'],
      ]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.throw(
        'PAYMASTER_ACCOUNTS: Entry 0: allowanceInHBAR must be an integer >= 1',
      );
    });

    it('should throw if payment account array length is incorrect', () => {
      setPaymasterAccounts([['0.0.8031491', 'HEX_ECDSA']]);

      expect(() => ConfigService['getInstance']()['validatePaymasterAccounts']()).to.throw(
        'PAYMASTER_ACCOUNTS: Entry 0 must be an array of 4 element',
      );
    });
  });

  describe('validateLogsRequestLimit', () => {
    const keys = [
      'MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS',
      'MIRROR_NODE_HTTP_MAX_SOCKETS',
      'MIRROR_NODE_HTTP_MAX_TOTAL_SOCKETS',
      'WORKERS_POOL_ENABLED',
      'WORKERS_POOL_MAX_THREADS',
    ] as const;
    const mutableEnvs = (): Record<string, unknown> =>
      ConfigService['getInstance']()['envs'] as unknown as Record<string, unknown>;
    const validate = (): void => ConfigService['getInstance']()['validateLogsRequestLimit']();

    let initialValues: Record<string, unknown>;

    before(() => {
      initialValues = Object.fromEntries(keys.map((key) => [key, mutableEnvs()[key]]));
    });

    beforeEach(() => {
      Object.assign(mutableEnvs(), {
        MIRROR_NODE_HTTP_MAX_SOCKETS: 300,
        MIRROR_NODE_HTTP_MAX_TOTAL_SOCKETS: 300,
        WORKERS_POOL_ENABLED: false,
        WORKERS_POOL_MAX_THREADS: 4,
      });
    });

    after(() => {
      Object.assign(mutableEnvs(), initialValues);
    });

    it('should not check a disabled limit', () => {
      mutableEnvs()['MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS'] = 0;
      mutableEnvs()['MIRROR_NODE_HTTP_MAX_SOCKETS'] = 1;

      expect(validate).to.not.throw();
    });

    it('should accept a limit below the sockets, warning or not', () => {
      for (const limit of [100, 210, 250, 299]) {
        mutableEnvs()['MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS'] = limit;
        expect(validate, `limit ${limit}`).to.not.throw();
      }
    });

    it('should fail when the limit reaches the sockets', () => {
      for (const limit of [300, 400]) {
        mutableEnvs()['MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS'] = limit;
        expect(validate, `limit ${limit}`).to.throw(
          `Configuration error: MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS allows ${limit} log requests per thread, ` +
            'against 300 Mirror Node sockets per thread',
        );
      }
    });

    it('should compare against the lower of the two socket caps', () => {
      mutableEnvs()['MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS'] = 100;
      mutableEnvs()['MIRROR_NODE_HTTP_MAX_TOTAL_SOCKETS'] = 100;

      expect(validate).to.throw('against 100 Mirror Node sockets per thread');
    });

    it("should check each thread's share when the worker pool is enabled", () => {
      Object.assign(mutableEnvs(), {
        WORKERS_POOL_ENABLED: true,
        WORKERS_POOL_MAX_THREADS: 4,
        MIRROR_NODE_HTTP_MAX_SOCKETS: 100,
        MIRROR_NODE_HTTP_MAX_TOTAL_SOCKETS: 100,
      });

      // 400 is split between the main thread and 4 workers: 80 per thread, below the 100 sockets of each
      mutableEnvs()['MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS'] = 400;
      expect(validate).to.not.throw();

      // 500 gives each thread 100, as many as its sockets
      mutableEnvs()['MIRROR_NODE_LOGS_MAX_CONCURRENT_REQUESTS'] = 500;
      expect(validate).to.throw('allows 100 log requests per thread, against 100 Mirror Node sockets per thread');
    });
  });
});
