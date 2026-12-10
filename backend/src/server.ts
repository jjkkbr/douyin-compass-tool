import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { closeDatabaseConnection, getDbStatus, initDatabaseConnection, startAutoReconnectWatcher } from './db/database.js';
import { ensureSchemaAndSeed } from './db/schema.js';
import { finishWpcReconnect, prepareWpcReconnect } from './db/wpcProvisionService.js';
import { reloadSchedulerJobs, stopSchedulerJobs } from './services/schedulerService.js';
import { startBackupScheduler, stopBackupScheduler } from './services/backupService.js';
import { closeCompassCollector } from './collector/compassCollector.js';
import { apiRouter } from './routes/api.js';

const frontendDist = fileURLToPath(new URL('../../frontend/dist/', import.meta.url));

export async function startServer(options: { desktopKey?: string } = {}) {
  const desktopKey = options.desktopKey;
  const indexFile = path.join(frontendDist, 'index.html');
  if (desktopKey && !fs.existsSync(indexFile)) throw new Error('Desktop frontend not found');

  await initDatabaseConnection(config.dbMode === 'auto' ? { prepare: async (query) => { await prepareWpcReconnect(query); } } : {});
  await ensureSchemaAndSeed();
  if (config.dbMode === 'auto' && getDbStatus().activeMode === 'remote_ssh_pg') await finishWpcReconnect();
  else await reloadSchedulerJobs();
  startAutoReconnectWatcher(finishWpcReconnect, async (query) => { await prepareWpcReconnect(query); },
    (query) => ensureSchemaAndSeed(query, 'SSH 隧道意外断开'), reloadSchedulerJobs);

  const app = express();
  const server = createServer(app);
  let port = config.port;
  if (desktopKey) {
    const expected = Buffer.from(desktopKey);
    app.use((req, res, next) => {
      const supplied = Buffer.from(req.get('x-compass-desktop') ?? '');
      const origin = req.get('origin');
      const host = `127.0.0.1:${port}`;
      if (req.get('host') !== host || (origin && origin !== `http://${host}`)
          || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        res.sendStatus(403);
        return;
      }
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      res.setHeader('Referrer-Policy', 'no-referrer');
      next();
    });
  } else {
    app.use(cors());
  }
  app.use(express.json({ limit: '25mb' }));
  app.use('/uploads/images', express.static(config.paths.imagesDir));
  app.use('/luopan/uploads/images', express.static(config.paths.imagesDir));
  app.use('/api', apiRouter);
  app.use('/luopan/api', apiRouter);
  if (fs.existsSync(indexFile)) {
    app.use('/luopan', express.static(frontendDist));
    app.use(express.static(frontendDist));
    app.get('/luopan/*', (req, res, next) => {
      if (req.path === '/luopan/api' || req.path.startsWith('/luopan/api/')
          || req.path === '/luopan/uploads' || req.path.startsWith('/luopan/uploads/')) return next();
      res.sendFile(indexFile);
    });
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
      res.sendFile(indexFile);
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(desktopKey ? 0 : config.port, desktopKey ? '127.0.0.1' : config.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP listener has no port');
  port = address.port;
  startBackupScheduler();

  return {
    port,
    async close() {
      stopSchedulerJobs();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      try {
        await Promise.all([closed, stopBackupScheduler()]);
        await closeCompassCollector();
      } finally {
        await closeDatabaseConnection();
      }
    },
  };
}
