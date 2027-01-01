import { bindings, defineConfig, exports } from 'cf/config'
import { domain } from './src/domain.ts'
import * as entrypoint from './src/worker.ts' with { type: 'cf-worker' }

export default defineConfig(({ mode }) => ({
  worker: {
    name: 'swarmpeer',
    entrypoint,
    ...(mode === 'official' && { domains: [domain], workersDev: true }),
    compatibilityDate: '2026-12-01',
    exports: { Board: exports.durableObject({ storage: 'sqlite' }) },
    env: {
      CREATIONS: bindings.rateLimit({ namespace: '1', simple: { limit: 5, period: 60 } }),
      // Everybody can create boards on the official server. One of your own is only for those who know this.
      CREATE_TOKEN: mode !== 'official' && bindings.secret(),
    },
    observability: { enabled: true },
  },
}))
