import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const server = await createServer({ configFile: resolve(here, 'vite.config.mjs') });
await server.listen();
const url = server.resolvedUrls.local[0];
const app = spawn(require('electron'), ['.'], {
  cwd: resolve(here, '..'),
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RENDERER_URL: url },
});

const stop = async () => {
  if (!app.killed) app.kill();
  await server.close();
};
app.once('exit', () => { void stop(); });
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
