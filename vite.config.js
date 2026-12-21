import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { env } from 'node:process'

function computeBuildId() {
  const date = new Date().toISOString().slice(0, 10)
  const vercelSha = env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7)
  if (vercelSha) return `${date}-${vercelSha}`
  try {
    const sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    if (sha) return `${date}-${sha}`
  } catch { /* fallback below */ }
  return `${date}-${Date.now().toString(36)}`
}

const buildId = computeBuildId()

// Stamp dist/sw.js with the current build ID on every production build so the
// browser always detects a new service worker and evicts stale asset caches.
function stampServiceWorker() {
  return {
    name: 'stamp-service-worker',
    closeBundle() {
      const swPath = resolve('dist/sw.js')
      if (!existsSync(swPath)) return
      const content = readFileSync(swPath, 'utf8').replaceAll('__BUILD_ID__', buildId)
      writeFileSync(swPath, content, 'utf8')
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  define: {
    __APP_BUILD__: JSON.stringify(buildId),
  },
  plugins: [react(), stampServiceWorker()],
})
