import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // In development the API runs separately. Set API_URL if it is not on port 3000.
    proxy: { '/api': process.env.API_URL ?? 'http://localhost:3000' },
  },
});
