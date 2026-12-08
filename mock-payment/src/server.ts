import { z } from 'zod';
import { createApp } from './app.ts';

const port = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? '3001');
const host = '127.0.0.1';
const server = createApp().listen(port, host, () => {
  console.log(`Mock payment provider listening on http://${host}:${port}`);
});

const close = () => server.close();
process.once('SIGINT', close);
process.once('SIGTERM', close);
