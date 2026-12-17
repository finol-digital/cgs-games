import * as Sentry from '@sentry/nextjs';
import { monitoring } from '@/lib/monitoring';

if (monitoring.dsn) Sentry.init(monitoring);
