import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { VitePWA } from 'vite-plugin-pwa'
import { viteStaticCopy } from 'vite-plugin-static-copy'
import { resolve } from 'path'
import { execSync } from 'child_process'

// Short git SHA of the commit being built — ties the running build to a commit.
// Falls back to 'unknown' when git isn't available (e.g. building from a tarball).
function gitShortSha(): string {
  try {
    return execSync('git rev-parse --short HEAD').toString().trim()
  } catch {
    return 'unknown'
  }
}

export default defineConfig({
  plugins: [
    vue(),
    viteStaticCopy({
      targets: [
        {
          src: 'public/icons/*',
          dest: 'icons'
        },
        {
          src: 'public/favicon.ico',
          dest: ''
        },
        {
          src: 'public/apple-touch-icon.png',
          dest: ''
        },
        {
          src: 'public/poster-default.svg',
          dest: ''
        }
      ]
    }),
    VitePWA({
      registerType: 'autoUpdate',
      // main.ts registers a versioned worker URL; avoid a second, unversioned registration.
      injectRegister: false,
      includeAssets: ['favicon.ico', 'apple-touch-icon.png', 'icons/*.png', 'icons/*.svg'],
      manifest: {
        name: "Mic的音乐播放器",
        short_name: 'Mic音乐',
        description: '现代音乐播放器，支持离线播放',
        theme_color: '#1DB954',
        background_color: '#121212',
        display: 'standalone',
        start_url: '/',
        lang: 'zh',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png'
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png'
          }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
        navigateFallbackDenylist: [/^\/api\//, /^\/internal\//],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.origin === self.location.origin &&
              (/^\/api\/(?:ktv|karaoke-guide|cast)(?:\/|$)/.test(url.pathname) || url.searchParams.has('ktvAsset')),
            handler: 'NetworkOnly'
          },
          {
            // Live room authority and karaoke guide timelines must never be
            // served from an offline API response.
            urlPattern: /^\/api\/(?!(?:ktv|karaoke-guide|cast)(?:\/|$)).*/,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api-cache',
              expiration: {
                maxEntries: 100,
                maxAgeSeconds: 60 * 60 * 24 // 24 hours
              }
            }
          },
          {
            urlPattern: /\.mp3$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'audio-cache',
              expiration: {
                maxEntries: 50,
                maxAgeSeconds: 60 * 60 * 24 * 30 // 30 days
              }
            }
          }
        ]
      }
    })
  ],
  define: {
    __APP_BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __APP_BUILD_SHA__: JSON.stringify(gitShortSha())
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src')
    }
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      // Auth/admin backend (karaoke-auth) — lets dev exercise guest identities/profiles
      '/api': { target: 'http://127.0.0.1:3101', ws: true }
    }
  },
  publicDir: false,
  build: {
    // Render worklets and RTP workers need hashed URLs and PWA cache entries.
    assetsInlineLimit: file => file.endsWith('.worklet.js') || file.endsWith('.worker.js') ? false : undefined,
    rollupOptions: {
      input: {
        // Manually include icon files
        main: 'index.html'
      }
    }
  }
})
