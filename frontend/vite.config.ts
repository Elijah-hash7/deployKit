import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/deployments': 'http://backend:3001',
      '/health': 'http://backend:3001',
    },
  },
})
