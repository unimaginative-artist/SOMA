import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react()
  ],
  css: {
    postcss: {
      plugins: [
        tailwindcss(),
        autoprefixer(),
      ],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './apps/command-bridge')
    }
  },
  server: {
    port: 5173,
    proxy: {
      '/ws': {
        target: 'ws://localhost:3001',
        ws: true,
        changeOrigin: true,
        secure: false
      },
      '/socket.io': {
        target: 'http://localhost:3001',
        ws: true,
        changeOrigin: true,
        secure: false
      },
      '/health': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        secure: false
      },
      '/api/terminal': {
        target: 'http://localhost:4200',
        changeOrigin: true,
        secure: false
      },
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        secure: false
      }
    }
  },
  base: './',
  build: {
    outDir: 'dist',
    // Keep hashed assets used by Command Bridge tabs that remain open during a rebuild.
    emptyOutDir: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      input: {
        main:  path.resolve(__dirname, 'index.html'),
        nexus: path.resolve(__dirname, 'nexus.html'),
        tie:   path.resolve(__dirname, 'tie.html'),
      },
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('react/') || id.includes('react-dom/') || id.includes('scheduler')) return 'vendor-react';
          if (id.includes('@reduxjs/toolkit') || id.includes('react-redux')) return 'vendor-state';
          if (
            id.includes('recharts') ||
            id.includes('victory-vendor') ||
            id.includes('d3') ||
            id.includes('internmap') ||
            id.includes('decimal.js-light') ||
            id.includes('reselect') ||
            id.includes('es-toolkit')
          ) return 'vendor-charts';
          if (id.includes('reactflow') || id.includes('@reactflow/')) return 'vendor-flow';
          if (id.includes('lucide-react') || id.includes('react-toastify')) return 'vendor-ui';
          if (id.includes('socket.io-client') || id.includes('engine.io-client')) return 'vendor-io';
          return undefined;
        }
      }
    }
  }
})
