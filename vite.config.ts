import { defineConfig } from 'vite';

export default defineConfig({
  clearScreen: false,
  resolve: {
    dedupe: ['preact', '@codemirror/state', '@codemirror/view'],
  },
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/@codemirror/') || id.includes('node_modules/@lezer/')) {
            return 'codemirror';
          }
          if (id.includes('node_modules/preact/')) {
            return 'preact';
          }
        },
      },
    },
  },
});
