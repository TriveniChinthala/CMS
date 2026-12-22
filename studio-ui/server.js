import express from 'express';
import { fileURLToPath, pathToFileURL } from 'node:url';

const publicDirectory = fileURLToPath(new URL('./public/', import.meta.url));
const json = express.raw({ type: 'application/json', limit: '1mb', inflate: false });
const workflowId = /^[a-z][a-z0-9_]{0,127}$/;
const jobId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const jobKey = /^[A-Za-z0-9_.:-]{1,128}$/;

export function createApp({ apiUrl, token, completionInbox }) {
  const upstream = new URL(apiUrl);
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password
      || upstream.pathname !== '/' || upstream.search || upstream.hash) {
    throw new Error('AGENT_STUDIO_API_URL must be an HTTP(S) origin');
  }
  if (typeof token !== 'string' || token.length < 32 || /[\r\n]/.test(token)) {
    throw new Error('Set AGENT_STUDIO_CMS_API_TOKEN to the token configured in Agent Studio');
  }

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const host = req.get('host') || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
      return res.status(403).json({ detail: 'Open Agent Studio on localhost' });
    }
    const origin = req.get('origin');
    if (req.path.startsWith('/api/') && (req.get('sec-fetch-site') === 'cross-site'
        || (origin && origin !== `http://${host}`))) {
      return res.status(403).json({ detail: 'Cross-origin requests are unavailable' });
    }
    res.set({
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  async function forward(req, res, path, idempotencyKey) {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (req.method === 'POST') {
      if (!Buffer.isBuffer(req.body)) {
        return res.status(415).json({ detail: 'Send a JSON request body' });
      }
      headers['Content-Type'] = 'application/json';
    }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    try {
      const result = await fetch(new URL(path, upstream), {
        method: req.method,
        headers,
        body: req.method === 'POST' ? req.body : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      return res.status(result.status).json(await result.json());
    } catch (error) {
      const status = error.name === 'TimeoutError' ? 504 : 502;
      return res.status(status).json({ detail: 'Agent Studio API is unavailable or returned an invalid response' });
    }
  }

  app.get('/api/tools', (req, res) => forward(req, res, '/v1/workflows/tools'));
  app.post('/api/workflows/validate', json, (req, res) => forward(req, res, '/v1/workflows/validate'));
  app.post('/api/workflows', json, (req, res) => forward(req, res, '/v1/workflows'));
  app.get('/api/workflows/:id/versions/:version', (req, res) => {
    const { id, version } = req.params;
    if (!workflowId.test(id) || !/^[1-9]\d{0,9}$/.test(version) || Number(version) > 2147483647) {
      return res.status(400).json({ detail: 'Invalid workflow ID or version' });
    }
    return forward(req, res, `/v1/workflows/${id}/versions/${version}`);
  });
  app.post('/api/jobs', json, (req, res) => {
    const key = req.get('idempotency-key') || '';
    if (!jobKey.test(key)) return res.status(400).json({ detail: 'A valid Idempotency-Key is required' });
    return forward(req, res, '/v1/jobs', key);
  });
  function readJob(suffix = '') {
    return (req, res) => {
      const { id } = req.params;
      if (!jobId.test(id)) return res.status(400).json({ detail: 'Invalid job ID' });
      return forward(req, res, `/v1/jobs/${id}${suffix}`);
    };
  }
  app.get('/api/jobs/:id', readJob());
  app.get('/api/jobs/:id/result', readJob('/result'));
  app.get('/api/jobs/:id/completion', (req, res) => {
    const { id } = req.params;
    if (!jobId.test(id)) return res.status(400).json({ detail: 'Invalid job ID' });
    if (!completionInbox) return res.status(503).json({ detail: 'Completion queue is not configured' });
    const completion = completionInbox.get(id);
    if (!completion) return res.status(404).json({ detail: 'Completion event has not arrived' });
    return res.json(completion);
  });
  app.use('/api', (_req, res) => res.status(404).json({ detail: 'Unknown Studio endpoint' }));
  app.use(express.static(publicDirectory));
  app.use((error, _req, res, _next) => {
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500
      ? error.status : 500;
    res.status(status).json({ detail: status === 413 ? 'The JSON request exceeds 1 MiB' : 'Unable to handle this request' });
  });
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let completionInbox;
  let startCompletions;
  let stopCompletions;
  try {
    const port = Number(process.env.STUDIO_UI_PORT ?? '3000');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid STUDIO_UI_PORT');
    const queueUrl = process.env.AGENT_STUDIO_SQS_RESPONSE_QUEUE_URL;
    if (queueUrl) {
      const { SQSClient } = await import('@aws-sdk/client-sqs');
      const { consumeCompletions, openCompletionInbox } = await import('./completions.js');
      const client = new SQSClient({
        requestHandler: { connectionTimeout: 5000, requestTimeout: 25000, throwOnRequestTimeout: true },
      });
      completionInbox = openCompletionInbox(
        process.env.STUDIO_COMPLETION_DB ?? 'local_data/studio-completions.sqlite',
      );
      const controller = new AbortController();
      let consumption;
      startCompletions = () => {
        consumption = consumeCompletions({
          client, queueUrl, inbox: completionInbox, signal: controller.signal,
        });
      };
      stopCompletions = async () => {
        if (controller.signal.aborted) return;
        controller.abort();
        try {
          await consumption;
        } finally {
          client.destroy();
          completionInbox.close();
        }
      };
    }
    const app = createApp({
      apiUrl: process.env.AGENT_STUDIO_API_URL ?? 'http://127.0.0.1:8000',
      token: process.env.AGENT_STUDIO_CMS_API_TOKEN,
      completionInbox,
    });
    const server = app.listen(port, '127.0.0.1', () => {
      console.log('Agent Studio UI http://127.0.0.1:' + port);
      startCompletions?.();
    });
    server.on('error', (error) => {
      console.error(`Unable to start Agent Studio UI (${error.code})`);
      process.exitCode = 1;
      void stopCompletions?.();
    });
    if (stopCompletions) {
      const stop = () => {
        server.close();
        void stopCompletions();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }
  } catch (error) {
    await stopCompletions?.();
    console.error(error.message);
    process.exitCode = 1;
  }
}
