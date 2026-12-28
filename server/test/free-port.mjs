// A port nothing is listening on right now, picked by the OS.
// Test files run in parallel, so a random number from a fixed range can clash.
import { createServer } from 'node:net';

export const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
