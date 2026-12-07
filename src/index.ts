import { createPool } from './db.js';
import { createServer } from './server.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('[nachos-server] DATABASE_URL is required');
  process.exit(1);
}

const port = Number(process.env.PORT ?? '8420');
const pool = createPool({ connectionString });
const server = createServer({ pool });

server.listen(port, () => {
  console.log(`[nachos-server] listening on :${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  });
}
