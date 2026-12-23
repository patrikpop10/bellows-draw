import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    // dev: the web app and the relay are separate processes; the dev server
    // proxies /ws (HTTP→WS upgrade) to the relay so both share one origin.
    proxy: {
      '/ws': { target: 'ws://localhost:8080', ws: true },
    },
  },
});
