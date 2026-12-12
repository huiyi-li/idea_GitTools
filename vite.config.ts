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
          const normalized = id.replace(/\\/g, '/');
          if (
            normalized.includes('node_modules/@codemirror/state/') ||
            normalized.includes('node_modules/@codemirror/view/') ||
            normalized.includes('node_modules/@codemirror/commands/') ||
            normalized.includes('node_modules/@codemirror/language/') ||
            normalized.includes('node_modules/@lezer/common/') ||
            normalized.includes('node_modules/@lezer/highlight/')
          ) {
            return 'codemirror';
          }
          if (normalized.includes('node_modules/preact/')) {
            return 'preact';
          }
        },
      },
    },
  },
});
