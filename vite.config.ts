import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  root: '.',
  build: {
    // 线上体验版单独输出，避免覆盖本地服务使用的 dist/client。
    outDir: mode === 'standalone' ? 'dist/site' : 'dist/client',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (!normalized.includes('/node_modules/')) return undefined;
          // 知识网络图谱引擎体量较大，独立拆包，仅在访问 /graph 时按需加载
          if (
            normalized.includes('/cytoscape') ||
            normalized.includes('/cose-base/') ||
            normalized.includes('/layout-base/') ||
            normalized.includes('/heap/')
          ) {
            return 'vendor-graph';
          }
          // React 与路由框架稳定缓存块
          if (
            normalized.includes('/react/') ||
            normalized.includes('/react-dom/') ||
            normalized.includes('/react-router') ||
            normalized.includes('/scheduler/')
          ) {
            return 'vendor-react';
          }
          return 'vendor-misc';
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      // 并行开发时每个工作流用 VITE_API_TARGET 指向自己隔离的后端端口，
      // 避免多个 dev server 共用主库。
      '/api': {
        target: process.env.VITE_API_TARGET || 'http://127.0.0.1:3000',
        changeOrigin: false,
      },
    },
  },
}));
