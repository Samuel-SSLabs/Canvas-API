import express from 'express';
import fs from 'fs';
import path from 'path';
import canvasRoutes from './routes/canvasRoutes.js';
import dotenv from 'dotenv';
import { checkAuthStatus, invalidateTokenCache } from './services/spotifyAuthService.js';
import { getQueueState, startQueueObserver, stopQueueObserver } from './services/spotifyQueueService.js';

dotenv.config();
const app = express();
const PORT = process.env.PORT || 3000;

function atualizarEnvPreservandoChaves(chave, valor) {
  const envPath = path.resolve(process.cwd(), '.env');
  const linhas = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
    : [];

  let encontrou = false;
  const novas = linhas
    .filter((l) => l !== '')
    .map((l) => {
      if (l.trim().startsWith(`${chave}=`)) {
        encontrou = true;
        return `${chave}=${valor}`;
      }
      return l;
    });

  if (!encontrou) {
    if (!novas.some((l) => l.trim().startsWith('PORT='))) {
      novas.unshift(`PORT=${PORT}`);
    }
    novas.push(`${chave}=${valor}`);
  }

  fs.writeFileSync(envPath, novas.join('\n') + '\n', 'utf8');
}

app.use(express.json());

// Permite requisições de qualquer origem (CORS)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use('/api/canvas', canvasRoutes);

app.get('/', (req, res) => {
  const endpoints = {
    health: '/health',
    canvas: '/api/canvas?trackId={id}&title={titulo}&artist={artista}'
  };
  if (!process.env.VERCEL) {
    endpoints.authStatus = '/api/auth/status';
    endpoints.queue = '/api/player/queue';
  }
  res.json({
    status: 'online',
    service: 'Spotify-Canvas-API',
    endpoints
  });
});

app.get('/health', (req, res) => {
  if (process.env.VERCEL) {
    return res.json({
      status: 'ok',
      service: 'Spotify-Canvas-API',
      env: 'vercel'
    });
  }
  const queue = getQueueState();
  res.json({
    status: 'ok',
    service: 'Spotify-Canvas-API',
    port: PORT,
    env: 'local',
    authConfigured: Boolean((process.env.SP_DC || '').trim()),
    queueObserver: queue.observerConnected,
    queueActive: queue.active
  });
});

// Rotas pessoais/sensíveis ficam disponíveis apenas no motor local (nunca na nuvem pública Vercel)
if (!process.env.VERCEL) {
  app.get('/api/auth/status', async (req, res) => {
    const status = await checkAuthStatus();
    res.json(status);
  });

  app.get('/api/player/queue', (req, res) => {
    res.json(getQueueState());
  });

  app.post('/api/config/sp_dc', async (req, res) => {
    const spDc = typeof req.body?.sp_dc === 'string' ? req.body.sp_dc.trim() : '';
    if (!spDc) return res.status(400).json({ error: 'sp_dc é obrigatório' });
    try {
      process.env.SP_DC = spDc;
      invalidateTokenCache();
      atualizarEnvPreservandoChaves('SP_DC', spDc);
      await stopQueueObserver();
      startQueueObserver().catch(() => {});
      console.log('[CANVAS-API] SP_DC atualizado via API com sucesso (cache renovado).');
      res.json({ status: 'ok', message: 'SP_DC atualizado' });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

if (!process.env.VERCEL) {
  app.listen(PORT, function () {
    console.log(`[CANVAS-API] Rodando localmente em http://localhost:${PORT}`);
    if ((process.env.SP_DC || '').trim()) {
      startQueueObserver().catch(() => {});
    }
  });

  const encerrar = async () => {
    await stopQueueObserver();
    process.exit(0);
  };
  process.on('SIGINT', encerrar);
  process.on('SIGTERM', encerrar);
}

export default app;