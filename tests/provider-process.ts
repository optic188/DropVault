import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApp } from '../mock-payment/src/app.ts';

const server = createApp().listen(0, '127.0.0.1');

process.once('disconnect', () => {
  server.close();
  server.closeAllConnections();
});

await once(server, 'listening');
const { port } = server.address() as AddressInfo;
process.send?.(`http://127.0.0.1:${port}`);
