import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDashboard } from './app.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const port = Number(process.env.PORT || 4177);

const dashboard = createDashboard({ dataDir, publicDir: path.join(root, 'public') });

const server = dashboard.app.listen(port, '0.0.0.0', () => {
  console.log(`GitHub Dashboard listening on http://0.0.0.0:${port}`);
  dashboard.poller.start();
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    dashboard.poller.stop();
    dashboard.disconnectClients();
    server.closeIdleConnections?.();
    server.close(() => {
      dashboard.db.close();
      process.exit(0);
    });
  });
}
