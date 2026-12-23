import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    // listen on IPv4 + IPv6 interfaces (default 'localhost' binds only one
    // family on Node, so ::1 vs 127.0.0.1 can get ECONNREFUSED)
    host: true,
    port: 5173,
    strictPort: true,
    // dev: the browser speaks BWP over WebSocket straight to `bell serve --ws-port`
    // (same origin via the dev proxy). Override the target with BELLOW_WS_TARGET.
    proxy: {
      '/bwp': {
        target: process.env.BELLOW_WS_TARGET ?? 'ws://127.0.0.1:4225',
        ws: true,
      },
    },
  },
});
