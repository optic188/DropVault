import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { createApp } from './app.ts';

const port = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? '3001');
const host = '127.0.0.1';
const webhookSecret = process.env.WEBHOOK_SECRET ?? randomBytes(32).toString('base64url');
if (webhookSecret.length < 32) throw new Error('WEBHOOK_SECRET must contain at least 32 characters.');
const server = createApp(webhookSecret).listen(port, host, () => {
  console.log(`Mock payment provider listening on http://${host}:${port}`);
});

const close = () => server.close();
process.once('SIGINT', close);
process.once('SIGTERM', close);
