import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In dev (npm run dev -w web) API calls go to the gateway on localhost:8000.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api/gw': 'http://localhost:8000' } },
});
