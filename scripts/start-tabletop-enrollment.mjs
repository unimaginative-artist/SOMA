import express from 'express';
import path from 'node:path';
import createTabletopRoutes from '../server/routes/tabletopRoutes.js';
import TabletopObserver from '../core/TabletopObserver.js';
import createCampaignRoutes from '../server/routes/campaignRoutes.js';

// A small loopback host allows enrollment testing without restarting the full SOMA server.
const port = Number(process.env.SOMA_TABLETOP_PORT || 3017);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SOMA_TABLETOP_PORT');
const app = express();
app.use(express.json({ limit: '2mb' }));
const observer = new TabletopObserver();
const system = {};
app.use('/api/tabletop', createTabletopRoutes(system, { observer }));
app.use('/api/campaigns', createCampaignRoutes(system));
app.get('/campaign-master.html', (_req, res) => res.sendFile(path.resolve('frontend/public/campaign-master.html')));
app.get('/campaign-master.js', (_req, res) => res.sendFile(path.resolve('frontend/public/campaign-master.js')));
app.get(['/', '/tabletop-enrollment.html'], (_req, res) => res.sendFile(path.resolve('frontend/public/tabletop-enrollment.html')));
app.get('/tabletop-enrollment.js', (_req, res) => res.sendFile(path.resolve('frontend/public/tabletop-enrollment.js')));
const server = app.listen(port, '127.0.0.1', () => {
    console.log(`SOMA table enrollment: http://127.0.0.1:${port}/tabletop-enrollment.html`);
    console.log('Local prototype. Devices remain off until enabled in the page.');
    console.log(`Playable investigation: http://127.0.0.1:${port}/campaign-master.html`);
});
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    observer.stop(); server.close(() => process.exit(0));
});
