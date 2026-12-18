'use client';

import { useEffect } from 'react';
import { captureException } from '@sentry/nextjs';

interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export default function GlobalError({ error, reset }: GlobalErrorProps) {
  useEffect(() => {
    if (!error.digest && process.env.NEXT_PUBLIC_SENTRY_DSN) captureException(error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        <h1>CGS Games couldn’t load this page.</h1>
        <button onClick={reset}>Try again</button>
      </body>
    </html>
  );
}
