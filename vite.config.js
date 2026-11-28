import { defineConfig } from 'vite';

export default defineConfig({
  server: { port: 5173 },
  build: { target: 'es2022' },
  // rapier3d-compat ships its wasm inlined as base64, so no special plugin is needed,
  // but it must not be pre-bundled into a form that breaks its async init.
  optimizeDeps: { exclude: ['@dimforge/rapier3d-compat'] },
});
