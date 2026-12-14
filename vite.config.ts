import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The data engine runs as a module worker (src/engine/engine.worker.ts).
  worker: { format: 'es' },
  server: {
    proxy: {
      // Kraken REST does not send CORS headers, so the browser calls it through this proxy.
      '/api/kraken': {
        target: 'https://api.kraken.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/kraken/, ''),
      },
    },
  },
})
