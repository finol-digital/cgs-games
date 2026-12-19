import type { ErrorEvent } from '@sentry/nextjs';

function bundleName(filename: string) {
  return filename.split(/[?#]/)[0].split('/').pop();
}

export function sanitizeEvent(event: ErrorEvent): ErrorEvent {
  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    environment: event.environment,
    release: event.release,
    level: event.level,
    debug_meta: {
      images: event.debug_meta?.images?.flatMap((image) => {
        if (image.type !== 'sourcemap') return [];
        const filename = bundleName(image.code_file);
        if (!filename || !/^[\w.-]+\.m?js$/.test(filename)) return [];
        return [{ type: image.type, code_file: filename, debug_id: image.debug_id }];
      }),
    },
    exception: {
      values: event.exception?.values?.map(({ type, stacktrace, mechanism }) => ({
        mechanism: mechanism && { type: mechanism.type, handled: mechanism.handled },
        type: type && /^\w{1,64}$/.test(type) ? type : 'Error',
        value: 'Application error',
        stacktrace: {
          frames: stacktrace?.frames?.map(
            ({ filename, function: name, lineno, colno, in_app }) => ({
              filename: filename && bundleName(filename),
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
  environment: process.env.NODE_ENV,
  tracesSampleRate: 0,
  sendDefaultPii: false,
  maxBreadcrumbs: 0,
  beforeSend: sanitizeEvent,
};
