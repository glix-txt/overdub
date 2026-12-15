import basicSsl from '@vitejs/plugin-basic-ssl';
import { defineConfig } from 'vite';
import { attachRelay } from './server/relay.mjs';

const relay = {
  name: 'overdub-relay',
  configureServer(server) {
    if (server.httpServer) attachRelay(server.httpServer);
  },
  configurePreviewServer(server) {
    if (server.httpServer) attachRelay(server.httpServer);
  },
};

// `npm run dev:lan` serves over HTTPS on the network: browsers only allow the
// microphone and crypto on localhost or HTTPS.
export default defineConfig(({ mode }) => ({
  // GitHub Pages serves the site at /<repo>/; the deploy workflow sets BASE_PATH.
  base: process.env.BASE_PATH || '/',
  plugins: [relay, ...(mode === 'lan' ? [basicSsl()] : [])],
  // ffmpeg.wasm starts its own worker by relative URL, which pre-bundling breaks.
  optimizeDeps: { exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'] },
  server: {
    ...(mode === 'lan' ? { host: true } : {}),
  },
}));
