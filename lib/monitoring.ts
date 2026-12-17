import type { ErrorEvent } from '@sentry/nextjs';

export function sanitizeEvent(event: ErrorEvent): ErrorEvent {
  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    environment: event.environment,
    release: event.release,
    level: event.level,
    exception: {
      values: event.exception?.values?.map(({ type, stacktrace, mechanism }) => ({
        mechanism: mechanism && { type: mechanism.type, handled: mechanism.handled },
        type: type && /^\w{1,64}$/.test(type) ? type : 'Error',
        value: 'Application error',
        stacktrace: {
          frames: stacktrace?.frames?.map(
            ({ filename, function: name, lineno, colno, in_app }) => ({
              filename: filename?.split(/[?#]/)[0].split('/').pop(),
              function: name,
              lineno,
              colno,
              in_app,
            }),
          ),
        },
      })),
    },
  };
}

export const monitoring = {
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  sendDefaultPii: false,
  maxBreadcrumbs: 0,
  beforeSend: sanitizeEvent,
};
