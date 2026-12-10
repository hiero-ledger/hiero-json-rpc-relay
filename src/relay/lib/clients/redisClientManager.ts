// SPDX-License-Identifier: Apache-2.0

import { subscribe } from 'node:diagnostics_channel';

import { type Logger } from 'pino';
import { type Counter } from 'prom-client';
import { CHANNELS, createClient, type RedisClientType, TimeoutError } from 'redis';

import { ConfigService } from '../../../config-service/services';
import { METRICS, MetricsFactory } from '../../../metrics';
import { redactUrlCredentials, RedisCacheError } from '../errors/RedisCacheError';
import { RegistryFactory } from '../factories/registryFactory';

export class RedisClientManager {
  private static client: RedisClientType;
  private static connected: boolean = false;
  private static commandTimeoutCounter?: Counter;

  public static isRedisEnabled(): boolean {
    return ConfigService.get('REDIS_ENABLED') && !!ConfigService.get('REDIS_URL');
  }

  public static async connect(): Promise<void> {
    await this.client.connect();
    this.connected = true;
  }

  public static async disconnect(): Promise<void> {
    await this.client.quit();
    this.connected = false;
  }

  public static isConnected(): boolean {
    return this.connected;
  }

  public static async getNumberOfConnections(): Promise<number> {
    const list = await this.client.clientList();

    return list.length;
  }

  public static async getClient(logger: Logger, doConnect: boolean = true): Promise<RedisClientType> {
    if (!this.client) {
      const url = ConfigService.get('REDIS_URL');

      this.client = createClient({
        url,
        socket: { reconnectStrategy: (retries) => retries * ConfigService.get('REDIS_RECONNECT_DELAY_MS') },
        commandOptions: { timeout: ConfigService.get('REDIS_COMMAND_TIMEOUT_MS') },
      });

      if (!this.commandTimeoutCounter) {
        subscribe(`tracing:${CHANNELS.TRACE_COMMAND}:error`, (context) => {
          if ((context as { error?: unknown }).error instanceof TimeoutError) {
            this.commandTimeoutCounter?.inc();
          }
        });
      }
      this.commandTimeoutCounter = new MetricsFactory(RegistryFactory.getInstance()).counter(
        METRICS.redis.commandTimeouts,
      );

      this.client.on('ready', () => {
        logger.info(`Redis client connected to ${redactUrlCredentials(url)}`);
      });

      this.client.on('end', () => {
        logger.info('Disconnected from Redis server!');
      });

      this.client.on('error', (error) => {
        const redisError = new RedisCacheError(error);
        if (redisError.isSocketClosed()) {
          logger.error(`Error occurred with Redis Connection when closing socket: ${redisError.message}`);
        } else {
          logger.error(`Error occurred with Redis Connection: ${redisError.message}`);
        }
      });

      if (doConnect) {
        await this.connect();
      }
    }

    return this.client;
  }

  public static async isClientHealthy(logger: Logger): Promise<boolean> {
    try {
      if (RedisClientManager.isRedisEnabled()) {
        const client = await RedisClientManager.getClient(logger);
        await client.ping();
      }
      return true;
    } catch {
      return false;
    }
  }
}
