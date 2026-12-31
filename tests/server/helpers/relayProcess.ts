// SPDX-License-Identifier: Apache-2.0

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import path from 'node:path';

import RelayClient from '../clients/relayClient';
import { Utils } from './utils';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const MAX_OUTPUT_LENGTH = 20_000;

const getFreePort = async (): Promise<number> => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
};

/**
 * A relay in a process of its own, so that nothing is shared with the relay the acceptance suite runs in-process.
 * It runs the compiled code: run `npm run build` first.
 */
export class RelayProcess {
  private constructor(
    private readonly child: ChildProcess,
    readonly url: string,
    readonly client: RelayClient,
  ) {}

  /**
   * Starts a relay and waits until it answers requests.
   *
   * @param env - Configuration on top of the one the acceptance suite runs with
   */
  static async start(env: Record<string, string>): Promise<RelayProcess> {
    const port = await getFreePort();
    const child = spawn(process.execPath, ['dist/index.js'], {
      cwd: REPOSITORY_ROOT,
      env: { ...process.env, ...env, SERVER_HOST: '127.0.0.1', SERVER_PORT: `${port}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (chunk: Buffer): void => {
      output = (output + chunk).slice(-MAX_OUTPUT_LENGTH);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    const url = `http://127.0.0.1:${port}`;
    try {
      await Utils.waitUntil(
        async () => {
          if (child.exitCode !== null) return true;
          return fetch(`${url}/health/liveness`).then(
            (response) => response.ok,
            () => false,
          );
        },
        { timeoutMs: 60_000, intervalMs: 250, description: `the relay on port ${port} to start` },
      );
      if (child.exitCode !== null) throw new Error(`The relay exited with code ${child.exitCode}`);
    } catch (error) {
      child.kill('SIGKILL');
      throw new Error(`${(error as Error).message}. Its output:\n${output}`, { cause: error });
    }

    return new RelayProcess(child, url, new RelayClient(url));
  }

  async stop(): Promise<void> {
    this.client.provider.destroy();
    if (this.child.exitCode !== null) return;
    // A graceful shutdown would wait for the keep-alive connections of the test client
    this.child.kill('SIGKILL');
    await once(this.child, 'exit');
  }
}
