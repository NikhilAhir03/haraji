import { localBackend } from './local.ts';
import { start } from './ui.ts';

// When this page is replaced by a newer copy while somebody is using it, the host hands the new
// copy whatever the old one saved. So a visitor keeps their paddle, their lots and their bids.
interface Hot { ready?(boot: (saved: unknown) => void): void; snapshot?(save: () => unknown): void; data?: unknown }
const hot = (window as { claude?: { hot?: Hot } }).claude?.hot;

function boot(saved: unknown) {
  const room = localBackend(Date.now, Math.random, saved);
  setInterval(room.step, 1000);
  start(room);
  hot?.snapshot?.(() => room.save());
}
if (hot?.ready) hot.ready(boot);
else boot(hot?.data);
