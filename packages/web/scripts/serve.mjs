#!/usr/bin/env node
/**
 * Static preview server for the built inbox.
 *
 * Binds to loopback by default. The node's own API is expected to be elsewhere
 * and is selected in the page (`?api=…`), so this server never proxies and
 * never has to be trusted with anything: it only reads files from dist/.
 *
 * Usage: node scripts/serve.mjs [--port 4173] [--host 127.0.0.1]
 */

import { createInboxServer } from './inbox-server.mjs';

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const port = Number(flag('port', '4173'));
const host = flag('host', '127.0.0.1');

const server = createInboxServer();

server.listen(port, host, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`Linko inbox preview: http://${host}:${actualPort}/`);
  console.log(`Point it at a node with    http://${host}:${actualPort}/?api=http://127.0.0.1:8787`);
});
