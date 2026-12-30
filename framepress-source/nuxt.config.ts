export default defineNuxtConfig({
  srcDir: '.',
  ssr: false,
  compatibilityDate: '2025-07-15',
  telemetry: false,
  devtools: { enabled: false },
  css: ['@fontsource-variable/inter', '~/assets/css/main.css', '~/assets/css/neoncompress.css'],
  app: {
    head: {
      title: 'NeonCompress',
      htmlAttrs: { lang: 'es', 'data-framepress-theme': 'dark' },
      meta: [
        { name: 'description', content: 'Compresor de video local para escritorio.' },
        { name: 'theme-color', content: '#151a22' },
      ],
      link: [{ rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }],
    },
  },
})
