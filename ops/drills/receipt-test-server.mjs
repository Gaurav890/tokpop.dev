import { createServer } from 'node:http';
import next from 'next';
if (
  !process.send ||
  !process.env.DATABASE_URL ||
  !process.env.SESSION_SECRET ||
  process.env.TOKPOP_BROWSER_DRILL !== '1'
)
  throw Error('This server runs only inside the browser drill.');
const app = next({ dev: false, hostname: '127.0.0.1' });
await app.prepare();
const server = createServer(app.getRequestHandler());
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  process.env.PUBLIC_APP_URL = 'http://127.0.0.1:' + port;
  process.send({ port });
});
process.on('disconnect', () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
