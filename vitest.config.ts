import { fileURLToPath } from 'node:url'
import { mergeConfig, defineConfig, configDefaults } from 'vite-plus'
import viteConfig from './vite.config'

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      // Made-up names: tests must not depend on anyone's `.env`.
      env: { OUTPAINT_MODEL: 'test-paint-model', CUTOUT_MODEL: 'test-cutout-model' },
      exclude: [...configDefaults.exclude, 'e2e/**', '.claude/**'],
      root: fileURLToPath(new URL('./', import.meta.url)),
    },
  }),
)