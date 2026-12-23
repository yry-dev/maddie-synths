import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  // Relative URLs, so the built page works from any folder: a file server, a
  // preview, or a subfolder of the blog site.
  base: './',
  // An AudioWorklet loads one script and cannot resolve bare imports, so the
  // worklet is bundled as a worker chunk. The iife format puts the worklet and
  // everything it imports from src/lib/ into that one file.
  worker: { format: 'iife' },
  test: {
    include: ['tests/unit/**/*.test.js'],
    environment: 'node',
  },
})
