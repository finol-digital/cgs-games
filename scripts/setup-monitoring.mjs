import { execFileSync } from 'node:child_process';

const token = execFileSync('gcloud', ['auth', 'application-default', 'print-access-token'], {
  encoding: 'utf8',
}).trim();
const project = 'projects/cgs-games';
const base = `https://monitoring.googleapis.com/v3/${project}`;
async function request(url, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'x-goog-user-project': 'cgs-games',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error.message);
  return result;
}

async function ensure(collection, config, root = base) {
  const url = `${root}/${collection}`;
  const list = await request(url);
  if (list.nextPageToken)
    throw new Error(`Review paginated ${collection} before creating resources`);
  const existing = list[collection]?.find((item) => item.displayName === config.displayName);
  if (existing) return existing;
  const created = await request(url, config);
  console.log('Created', config.displayName);
  return created;
}

const email = process.env.MONITOR_EMAIL;
if (!email) throw new Error('Set MONITOR_EMAIL');
const channel = await ensure('notificationChannels', {
  displayName: 'CGS Games operator',
  type: 'email',
  labels: { email_address: email },
});
if (channel.labels.email_address !== email || channel.enabled === false)
  throw new Error('Review existing operator channel');

async function alert(title, conditionThreshold) {
  const displayName = `CGS Games: ${title}`;
  return ensure('alertPolicies', {
    displayName,
    combiner: 'OR',
    notificationChannels: [channel.name],
    alertStrategy: { notificationPrompts: ['OPENED', 'CLOSED'] },
    conditions: [{ displayName, conditionThreshold }],
  });
}

async function uptime(path, content) {
  const check = await ensure('uptimeCheckConfigs', {
    displayName: `CGS Games: https://cgs.games${path}`,
    monitoredResource: {
      type: 'uptime_url',
      labels: { project_id: 'cgs-games', host: 'cgs.games' },
    },
    httpCheck: {
      path,
      useSsl: true,
      validateSsl: true,
      port: 443,
      acceptedResponseStatusCodes: [{ statusValue: 200 }],
    },
    period: '60s',
    timeout: '10s',
    selectedRegions: ['USA', 'EUROPE', 'ASIA_PACIFIC'],
    contentMatchers: [{ content, matcher: 'CONTAINS_STRING' }],
  });
  const filter = `resource.type="uptime_url" AND metric.labels.check_id="${check.name.split('/').pop()}"`;
  await alert(`${path} failing from multiple locations`, {
    filter: `${filter} AND metric.type="monitoring.googleapis.com/uptime_check/check_passed"`,
    comparison: 'COMPARISON_GT',
    thresholdValue: 1,
    duration: '120s',
    aggregations: [
      {
        alignmentPeriod: '60s',
        perSeriesAligner: 'ALIGN_NEXT_OLDER',
        crossSeriesReducer: 'REDUCE_COUNT_FALSE',
      },
    ],
  });
  if (path === '/') {
    const policy = await alert('TLS expires within 14 days', {
      filter: `${filter} AND metric.type="monitoring.googleapis.com/uptime_check/time_until_ssl_cert_expires"`,
      comparison: 'COMPARISON_LT',
      thresholdValue: 14,
      duration: '60s',
    });
    const threshold = policy.conditions[0]?.conditionThreshold;
    if (
      policy.conditions.length === 1 &&
      threshold?.thresholdValue === 14 * 86400 &&
      threshold.filter.includes(
        'monitoring.googleapis.com/uptime_check/time_until_ssl_cert_expires',
      )
    ) {
      threshold.thresholdValue = 14;
      await request(
        `https://monitoring.googleapis.com/v3/${policy.name}?updateMask=conditions`,
        { name: policy.name, conditions: policy.conditions },
        'PATCH',
      );
    }
  }
}

await uptime('/', 'CGS Games</h1>');
if (process.argv.includes('--health')) {
  const response = await fetch('https://cgs.games/api/health');
  if (!response.ok || (await response.json()).status !== 'healthy')
    throw new Error('Deploy health route first');
  await uptime('/api/health', '"status":"healthy"');
}
const service =
  'resource.type="cloud_run_revision" AND resource.labels.service_name="cgs-games" AND resource.labels.location="us-central1"';
await alert('5 or more server errors in five minutes', {
  filter: `${service} AND metric.type="run.googleapis.com/request_count" AND metric.labels.response_code_class="5xx"`,
  comparison: 'COMPARISON_GT',
  thresholdValue: 4,
  duration: '0s',
  aggregations: [
    { alignmentPeriod: '300s', perSeriesAligner: 'ALIGN_SUM', crossSeriesReducer: 'REDUCE_SUM' },
  ],
});
await alert('p95 request latency above 5 seconds', {
  filter: `${service} AND metric.type="run.googleapis.com/request_latencies"`,
  comparison: 'COMPARISON_GT',
  thresholdValue: 5000,
  duration: '300s',
  aggregations: [
    {
      alignmentPeriod: '300s',
      perSeriesAligner: 'ALIGN_PERCENTILE_95',
      crossSeriesReducer: 'REDUCE_MAX',
    },
  ],
});
const { billingAccountName } = await request(
  `https://cloudbilling.googleapis.com/v1/${project}/billingInfo`,
);
await ensure(
  'budgets',
  {
    displayName: 'CGS Games: monthly spend vs previous month',
    budgetFilter: { projects: ['projects/848660550500'], calendarPeriod: 'MONTH' },
    amount: { lastPeriodAmount: {} },
    thresholdRules: [0.8, 1, 1.5].map((thresholdPercent) => ({ thresholdPercent })),
    notificationsRule: {
      monitoringNotificationChannels: [channel.name],
      disableDefaultIamRecipients: true,
    },
  },
  `https://billingbudgets.googleapis.com/v1/${billingAccountName}`,
);
