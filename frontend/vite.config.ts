import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    host: '0.0.0.0',
    allowedHosts: true,
  },
  // The photo encoders load their .wasm next to themselves, which pre-bundling breaks.
  optimizeDeps: {
    exclude: ['@jsquash/jpeg', '@jsquash/webp'],
  },
  worker: {
    format: 'es',
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});