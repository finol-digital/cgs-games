import { monitoring } from '@/lib/monitoring';
import type { Instrumentation } from 'next';

export async function register() {
  if (monitoring.dsn && process.env.NEXT_RUNTIME === 'nodejs') {
    const Sentry = await import('@sentry/nextjs');
    Sentry.init(monitoring);
  }
}

export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  if (monitoring.dsn && process.env.NEXT_RUNTIME === 'nodejs') {
    const Sentry = await import('@sentry/nextjs');
    await Sentry.captureRequestError(...args);
  }
};
