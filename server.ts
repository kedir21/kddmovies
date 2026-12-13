import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { appConfig } from './config/app.config';
import { createApiRouter } from './server/createApiRouter';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || appConfig.port;

async function startServer() {
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter());

  // Vite dev middleware or static dist serving
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KD Movies server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
