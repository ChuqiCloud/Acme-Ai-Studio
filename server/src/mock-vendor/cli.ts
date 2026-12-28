import { createMockVendorApp } from './server.js';

const port = Number.parseInt(process.env.MOCK_VENDOR_PORT ?? '8799', 10);
const host = process.env.MOCK_VENDOR_HOST ?? '127.0.0.1';
const { app, core } = createMockVendorApp();
core.publicBaseUrl = 'http://' + host + ':' + String(port);
app.listen({ port, host }).then(() => {
  console.log('mock vendor listening on http://' + host + ':' + String(port));
}).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
