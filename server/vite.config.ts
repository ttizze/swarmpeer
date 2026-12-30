import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite'

/** The official server also has the page and the programs that `just release` makes. */
export default defineConfig(({ mode }) => ({ plugins: [cloudflare()], publicDir: mode === 'official' && '../target/public' }))
