import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { Database } from './db.ts';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const secret = (name: string): string => process.env[name] ?? randomBytes(32).toString('hex');
const port = Number(process.env['PORT'] ?? 8787);
const dataDir = process.env['METERLY_DATA'] ?? here('../.data/pg');
await mkdir(dataDir, { recursive: true });

const db = await Database.open(dataDir);
const app = createApp({
  db,
  sessionSecret: secret('METERLY_SESSION_SECRET'),
  secrets: { processor: secret('METERLY_PROCESSOR_SECRET'), webhook: secret('METERLY_WEBHOOK_SECRET') },
  staticDir: here('../web/dist-server'),
  ...(process.env['METERLY_WEBHOOK_URL'] ? { webhookUrl: process.env['METERLY_WEBHOOK_URL'] } : {}),
});
app.server.listen(port, '127.0.0.1', () => console.log(`Meterly is listening on http://127.0.0.1:${port}`));

let closing = false;
const stop = async (): Promise<void> => {
  if (closing) return;
  closing = true;
  await app.stop();
  await db.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
