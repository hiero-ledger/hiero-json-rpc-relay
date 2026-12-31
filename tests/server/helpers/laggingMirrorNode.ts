// SPDX-License-Identifier: Apache-2.0

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import type { AliasAccount } from '../types/AliasAccount';
import { Utils } from './utils';

/**
 * A proxy in front of a real Mirror Node that can make it lag behind for a single sender.
 *
 * Everything is forwarded unchanged until {@link hold} is called. From then on the sender's new transactions are
 * executed by the network as usual, but a relay that reads through the proxy does not see them until {@link release}.
 */
export class LaggingMirrorNode {
  private readonly server: http.Server;
  // Lowercase address of a sender => the nonce the sender is held at
  private readonly heldNonces = new Map<string, number>();

  constructor(private readonly mirrorNodeUrl: string) {
    this.server = http.createServer((req, res) => {
      this.forward(req.url!).then(
        ({ status, body }) => res.writeHead(status, { 'content-type': 'application/json' }).end(body),
        (error) =>
          res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `${error}` })),
      );
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Hides the transactions of the sender from the given nonce on. */
  hold(sender: AliasAccount, nonce: number): void {
    this.addressesOf(sender).forEach((address) => this.heldNonces.set(address, nonce));
  }

  /** Lets the Mirror Node catch up. */
  release(sender: AliasAccount): void {
    this.addressesOf(sender).forEach((address) => this.heldNonces.delete(address));
  }

  /** Accounts are returned with their EVM address, but contract results with the long-zero address of the sender. */
  private addressesOf(sender: AliasAccount): string[] {
    return [sender.address, Utils.idToEvmAddress(sender.accountId.toString())].map((address) => address.toLowerCase());
  }

  private async forward(path: string): Promise<{ status: number; body: string }> {
    const response = await fetch(`${this.mirrorNodeUrl}${path}`);
    const body = await response.text();

    if (response.ok && this.heldNonces.size > 0) {
      if (/\/accounts\/[^/?]+(\?|$)/.test(path)) {
        const heldNonce = this.heldNonces.get(JSON.parse(body).evm_address?.toLowerCase());
        if (heldNonce !== undefined) {
          // Replaced in the text, as parsing and serializing the body could change its large numbers
          return { status: 200, body: body.replace(/("ethereum_nonce":\s*)\d+/, `$1${heldNonce}`) };
        }
      }

      if (/\/contracts\/results\/0x[^/?]+(\?|$)/.test(path)) {
        const { from, nonce } = JSON.parse(body);
        const heldNonce = this.heldNonces.get(from?.toLowerCase());
        if (heldNonce !== undefined && nonce >= heldNonce) {
          return { status: 404, body: JSON.stringify({ _status: { messages: [{ message: 'Not found' }] } }) };
        }
      }
    }

    return { status: response.status, body };
  }
}
