import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    // listen on IPv4 + IPv6 interfaces (default 'localhost' binds only one
    // family on Node, so ::1 vs 127.0.0.1 can get ECONNREFUSED)
    host: true,
    port: 5173,
    // fail fast rather than silently moving to 5174 while an old tab on 5173
    // keeps talking to a stale dev server
    strictPort: true,
    // dev: the web app and the relay are separate processes; the dev server
    // proxies /ws (HTTP→WS upgrade) to the relay so both share one origin.
    proxy: {
      '/ws': { target: 'ws://127.0.0.1:8080', ws: true },
    },
  },
});
