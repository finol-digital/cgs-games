/** @jest-environment node */
import { GET } from '@/app/api/health/route';
import { adminGetGames } from '@/lib/firebase/admin';
import { sanitizeEvent } from '@/lib/monitoring';

jest.mock('@/lib/firebase/admin', () => ({ adminGetGames: jest.fn() }));

describe('production monitoring', () => {
  it('checks one public game without returning it or caching the result', async () => {
    (adminGetGames as jest.Mock).mockResolvedValueOnce([{ name: 'secret' }]);
    const response = await GET();
    expect(adminGetGames).toHaveBeenCalledWith(1);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'healthy' });
  });

  it('fails on an empty catalog or a database error', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      (adminGetGames as jest.Mock)
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('secret'));
      for (const status of ['empty_catalog', 'query_failed']) {
        const response = await GET();
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ status });
      }
    } finally {
      log.mockRestore();
    }
  });

  it('keeps stack locations but not request, user, breadcrumb or exception data', () => {
    const event = sanitizeEvent({
      type: undefined,
      user: { id: 'secret' },
      request: { data: 'secret' },
      debug_meta: {
        images: [
          { type: 'sourcemap', code_file: '/secret/bundle.js?secret', debug_id: 'build-id' },
          { type: 'wasm', code_file: 'secret', debug_id: 'secret' },
        ],
      },
      breadcrumbs: [{ message: 'secret' }],
      exception: {
        values: [
          {
            value: 'secret',
            mechanism: { type: 'generic', handled: false, data: { token: 'secret' } },
            stacktrace: { frames: [{ filename: 'bundle.js?secret', vars: { token: 'secret' } }] },
          },
        ],
      },
    });
    expect(JSON.stringify(event)).not.toContain('secret');
    expect(event.exception?.values?.[0].mechanism).toEqual({ type: 'generic', handled: false });
    expect(event.debug_meta?.images).toEqual([
      { type: 'sourcemap', code_file: 'bundle.js', debug_id: 'build-id' },
    ]);
    expect(event.exception?.values?.[0].stacktrace?.frames?.[0].filename).toBe('bundle.js');
  });
});
