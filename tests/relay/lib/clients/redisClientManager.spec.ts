// SPDX-License-Identifier: Apache-2.0

import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { pino } from 'pino';
import { TimeoutError } from 'redis';

import { RedisClientManager } from '../../../../src/relay/lib/clients/redisClientManager';
import { RegistryFactory } from '../../../../src/relay/lib/factories/registryFactory';
import { useInMemoryRedisServer } from '../../helpers';

chai.use(chaiAsPromised);

describe('RedisClientManager Test Suite', async function () {
  this.timeout(10000);

  const logger = pino({ level: 'silent' });

  // Use a dedicated port to avoid conflicts with other suites
  useInMemoryRedisServer(logger, 6385);

  this.beforeAll(async () => {
    await RedisClientManager.getClient(logger);
  });

  this.afterAll(async () => {
    if (await RedisClientManager.isConnected()) {
      await RedisClientManager.disconnect();
    }
  });

  describe('Connect Test Suite', () => {
    it('should connect to the Redis server', async () => {
      await expect(RedisClientManager.isConnected()).to.be.true;
    });

    it('should apply REDIS_COMMAND_TIMEOUT_MS as the command timeout', async () => {
      const client = await RedisClientManager.getClient(logger);
      expect(client.options?.commandOptions?.timeout).to.equal(5000);
    });

    it('should throw an error when the client is already connected', async () => {
      await expect(RedisClientManager.connect()).to.eventually.be.rejectedWith('Socket already opened');
      await expect(RedisClientManager.isConnected()).to.be.true;
    });
  });

  describe('Command Timeout Metric Test Suite', () => {
    const timeoutsCount = async (): Promise<number> => {
      const metric = RegistryFactory.getInstance().getSingleMetric('rpc_relay_redis_command_timeouts_total');
      if (!metric) throw new Error('Expected metric to be registered');
      return (await metric.get()).values[0].value;
    };

    it('should count a command that times out before it is sent', async () => {
      const client = await RedisClientManager.getClient(logger);
      const before = await timeoutsCount();

      const pending = client.withCommandOptions({ timeout: 20 }).ping();
      const blockedUntil = Date.now() + 100;
      while (Date.now() < blockedUntil);

      await expect(pending).to.eventually.be.rejectedWith(TimeoutError);
      expect(await timeoutsCount()).to.equal(before + 1);
    });

    it('should not count commands that succeed', async () => {
      const client = await RedisClientManager.getClient(logger);
      const before = await timeoutsCount();

      await client.ping();

      expect(await timeoutsCount()).to.equal(before);
    });
  });

  describe('Is Connected Test Suite', () => {
    it('should return true when connected', async () => {
      await expect(RedisClientManager.isConnected()).to.be.true;
    });

    it('should return false when disconnected', async () => {
      await RedisClientManager.disconnect();
      await expect(RedisClientManager.isConnected()).to.be.false;
    });
  });

  describe('Number of Connections Test Suite', () => {
    it('should return 1 when connected', async () => {
      if (!(await RedisClientManager.isConnected())) {
        await RedisClientManager.connect();
      }
      await expect(RedisClientManager.getNumberOfConnections()).to.eventually.equal(1);
    });

    it('should throw an error when the client is closed', async () => {
      await RedisClientManager.disconnect();
      await expect(RedisClientManager.getNumberOfConnections()).to.eventually.be.rejectedWith('The client is closed');
    });
  });

  describe('Disconnect Test Suite', () => {
    it('should disconnect from Redis', async () => {
      await RedisClientManager.connect();
      await RedisClientManager.disconnect();
      await expect(RedisClientManager.isConnected()).to.be.false;
    });

    it('should throw when disconnecting an already disconnected client', async () => {
      await expect(RedisClientManager.disconnect()).to.eventually.be.rejectedWith('The client is closed');
      await expect(RedisClientManager.isConnected()).to.be.false;
    });
  });
});
