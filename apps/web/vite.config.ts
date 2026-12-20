import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * `TWIGPAGE_SERVER_URL` is the address of the API server during development. The dev server forwards `/api`, the live
 * editing socket `/collab` and `/mcp` there, so the browser sees one origin and cookies work as in production.
 */
const server = process.env.TWIGPAGE_SERVER_URL ?? 'http://localhost:3000'
const proxy = { target: server, changeOrigin: false, xfwd: true }

export default defineConfig({
  plugins: [react()],
  server: {
    host: process.env.TWIGPAGE_WEB_HOST ?? 'localhost',
    port: Number(process.env.TWIGPAGE_WEB_PORT ?? 5173),
    strictPort: false,
    proxy: {
      '/api': proxy,
      '/mcp': proxy,
      '/collab': { ...proxy, ws: true },
    },
  },
  preview: { proxy: { '/api': proxy, '/mcp': proxy, '/collab': { ...proxy, ws: true } } },
  build: {
    target: 'es2022',
    sourcemap: true,
    chunkSizeWarningLimit: 1500,
    rolldownOptions: {
      output: {
        // Stable vendor chunks cache well across releases. Mermaid, KaTeX and the Shiki grammars are left out on
        // purpose: they are only reached through dynamic imports and must stay separate, lazily loaded chunks.
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler|react-router)[\\/]/, priority: 30 },
            { name: 'mantine', test: /node_modules[\\/]@mantine[\\/]/, priority: 20 },
            // `zod-setup.ts` belongs with zod: every chunk that makes a schema loads this one first, so the setting is in
            // place before the first schema exists. In the chunk of `main.tsx` it would come after those chunks.
            {
              name: 'query',
              test: /node_modules[\\/](@tanstack[\\/]react-query|@tanstack[\\/]query-core|zod)[\\/]|[\\/]src[\\/]lib[\\/]zod-setup\.ts$/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
})
