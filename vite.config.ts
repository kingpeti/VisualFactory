import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const serverPort = Number(process.env.SWARM_PORT ?? 4317);
// strictPort: a second office must fail loudly, not quietly take the next port while proxying to this SWARM_PORT.
const clientPort = Number(process.env.SWARM_CLIENT_PORT || 5317);

export default defineConfig({
  root: 'client',
  plugins: [react()],
  server: {
    port: clientPort,
    strictPort: true,
    proxy: {
      // changeOrigin off keeps the browser's Host, which the office's request boundary compares with the Origin; the
      // string form would rewrite it to the office's port and every change would be refused.
      '/api': { target: `http://localhost:${serverPort}`, changeOrigin: false },
      '/ws': { target: `ws://localhost:${serverPort}`, ws: true },
      '/preview': { target: `http://localhost:${serverPort}`, ws: true },
    },
  },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
  },
});
