import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs/config';

const nextConfig: NextConfig = {
  serverExternalPackages: ['tesseract.js', 'sharp'],
  images: {
    // App Hosting disables optimization unless this is explicitly false.
    // https://firebase.google.com/docs/app-hosting/optimize-image-loading
    unoptimized: false,
    localPatterns: [
      { pathname: '/**', search: '' },
      // Firebase image URLs include query parameters such as alt=media.
      { pathname: '/api/proxy/**' },
    ],
  },
};

export default process.env.SENTRY_AUTH_TOKEN
  ? withSentryConfig(nextConfig, {
      org: 'finol-digital',
      project: 'cgs-games',
      authToken: process.env.SENTRY_AUTH_TOKEN,
      telemetry: false,
      sourcemaps: { delete: true },
    })
  : nextConfig;
