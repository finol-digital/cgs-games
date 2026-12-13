/** @jest-environment node */
import { POST as publish } from '@/app/api/games/route';
import { POST as upload } from '@/app/api/games/upload/route';
import { DELETE as remove, PATCH as updateGame } from '@/app/api/games/[id]/route';
import { GET as listMine } from '@/app/api/games/mine/route';
import { adminAuth, adminDb, adminGetGamesFor, adminStorage } from '@/lib/firebase/admin';
import { fetchGameSpecification } from '@/lib/fetchGameSpecification';
import JSZip from 'jszip';

jest.mock('@/lib/firebase/admin', () => ({
  adminAuth: { verifyIdToken: jest.fn() },
  adminDb: { collection: jest.fn() },
  adminStorage: { bucket: jest.fn() },
  adminGetGamesFor: jest.fn(),
}));
jest.mock('@/lib/fetchGameSpecification', () => ({
  fetchGameSpecification: jest.fn(),
  UnsafeGameUrlError: class extends Error {},
}));
const erase = jest.fn();
const update = jest.fn();
const add = jest.fn();
const fileDelete = jest.fn();
const listFiles = jest.fn();
const query = { where: jest.fn(), get: jest.fn(), count: jest.fn() };

/** Builds a staged-upload bucket fixture holding the given archive. */
function stagedBucket(buffer: Buffer, stored: { metadata: { size: string } }[] = []) {
  const save = jest.fn().mockResolvedValue(undefined);
  const publishedDelete = jest.fn().mockResolvedValue(undefined);
  const stagedDelete = jest.fn().mockResolvedValue(undefined);
  const file = jest.fn((path: string) =>
    path.startsWith('staged-uploads/')
      ? {
          getMetadata: async () => [{ size: buffer.length }],
          download: async () => [buffer],
          delete: stagedDelete,
        }
      : { save, delete: publishedDelete },
  );
  const getFiles = jest.fn().mockResolvedValue([stored]);
  jest
    .mocked(adminStorage.bucket)
    .mockReturnValue({ name: 'fixture-bucket', file, getFiles } as never);
  return { save, file, getFiles, publishedDelete, stagedDelete };
}
const stagedRequest = () =>
  request({ stagedPath: 'staged-uploads/alice-uid/x.cgs.zip', originalFilename: 'game.cgs.zip' });
let profile: Record<string, unknown>;
let registration: Record<string, unknown>;
let game: Record<string, unknown>;
let logs: jest.SpyInstance[];
const request = (body?: unknown) =>
  new Request('https://cgs.games/api/games', {
    method: 'POST',
    headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const context = { params: Promise.resolve({ id: 'game-id' }) };
beforeEach(() => {
  jest.resetAllMocks();
  logs = [
    jest.spyOn(console, 'log').mockImplementation(() => {}),
    jest.spyOn(console, 'error').mockImplementation(() => {}),
  ];
  profile = { username: 'alice' };
  registration = { uid: 'alice-uid' };
  game = { username: 'alice', slug: 'original', storageBasePath: 'games/alice-uid/original' };
  jest.mocked(adminAuth.verifyIdToken).mockResolvedValue({ uid: 'alice-uid' } as never);
  jest.mocked(adminDb.collection).mockImplementation(((name: string) => ({
    doc: () => ({
      get: async () => ({
        exists: true,
        data: () => (name === 'users' ? profile : name === 'usernames' ? registration : game),
      }),
      delete: erase,
      update,
    }),
    add,
    where: query.where,
  })) as never);
  query.where.mockReturnValue(query);
  query.get.mockResolvedValue({ empty: true });
  query.count.mockReturnValue({ get: async () => ({ data: () => ({ count: 0 }) }) });
  listFiles.mockResolvedValue([[{ delete: fileDelete }]]);
  jest.mocked(adminStorage.bucket).mockReturnValue({ getFiles: listFiles } as never);
  jest.mocked(fetchGameSpecification).mockResolvedValue(Response.json({ name: 'New Game' }));
});
afterEach(() => logs.forEach((log) => log.mockRestore()));

describe('privileged Firebase write APIs', () => {
  it.each([publish, upload])(
    'rejects a forged profile before publishing or touching Storage',
    async (handler) => {
      registration = { uid: 'victim' };
      const response = await handler(
        request({
          autoUpdateUrl: 'https://example.test/cgs.json',
          stagedPath: 'staged-uploads/alice-uid/x.cgs.zip',
          originalFilename: 'game.cgs.zip',
        }),
      );
      expect(response.status).toBe(403);
      expect(add).not.toHaveBeenCalled();
      expect(adminStorage.bucket).not.toHaveBeenCalled();
      expect(fetchGameSpecification).not.toHaveBeenCalled();
    },
  );
  it.each([publish, upload])(
    'rejects revoked tokens before any database access',
    async (handler) => {
      jest.mocked(adminAuth.verifyIdToken).mockRejectedValue(new Error('revoked'));
      expect(
        (await handler(request({ autoUpdateUrl: 'https://example.test/cgs.json' }))).status,
      ).toBe(401);
      expect(adminAuth.verifyIdToken).toHaveBeenCalledWith('fixture-token', true);
      expect(adminDb.collection).not.toHaveBeenCalled();
    },
  );
  it('binds new listings to the verified UID, ignoring ownership input', async () => {
    expect(
      (
        await publish(
          request({
            autoUpdateUrl: 'https://example.test/cgs.json',
            ownerUid: 'victim',
            username: 'victim',
          }),
        )
      ).status,
    ).toBe(200);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ ownerUid: 'alice-uid', username: 'alice' }),
    );
  });
  it.each([
    'games/victim/original',
    'games/alice-uid',
    'games/alice-uid/another',
    'games/alice-uid/original/..',
    'games',
    '',
  ])('refuses an unowned or ambiguous deletion prefix %s', async (prefix) => {
    game.storageBasePath = prefix;
    if (!prefix) game.slug = '';
    const result = await remove(request(), context);
    // A missing/empty path has no Storage assets to delete; every nonempty invalid path fails closed.
    expect(result.status).toBe(prefix ? 403 : 200);
    expect(listFiles).not.toHaveBeenCalled();
    if (prefix) expect(erase).not.toHaveBeenCalled();
  });
  it.each([
    { username: 'bob' },
    { ownerUid: 'bob-uid' },
    { ownerUid: null },
    { slug: '../victim' },
  ])('rejects mismatched game ownership %j', async (change) => {
    game = { ...game, ...change };
    expect((await remove(request(), context)).status).toBe(403);
    expect(erase).not.toHaveBeenCalled();
    expect(listFiles).not.toHaveBeenCalled();
  });
  it('does not accept a forged profile as evidence of deletion ownership', async () => {
    registration = { uid: 'victim' };
    expect((await remove(request(), context)).status).toBe(403);
    expect(erase).not.toHaveBeenCalled();
  });
  it.each([undefined, 'alice-uid'])(
    'deletes only the verified creator prefix for legacy/new listings (%s)',
    async (ownerUid) => {
      if (ownerUid) game.ownerUid = ownerUid;
      expect((await remove(request(), context)).status).toBe(200);
      expect(listFiles).toHaveBeenCalledWith({ prefix: 'games/alice-uid/original/' });
      expect(fileDelete).toHaveBeenCalledTimes(1);
      expect(erase).toHaveBeenCalledTimes(1);
      expect(adminAuth.verifyIdToken).toHaveBeenCalledWith('fixture-token', true);
    },
  );
  it('rejects revocation and nested document IDs before deletion', async () => {
    expect(
      (await remove(request(), { params: Promise.resolve({ id: 'nested/other/id' }) })).status,
    ).toBe(400);
    expect(adminDb.collection).not.toHaveBeenCalled();
    jest.mocked(adminAuth.verifyIdToken).mockRejectedValue(new Error('revoked'));
    expect((await remove(request(), context)).status).toBe(401);
    expect(erase).not.toHaveBeenCalled();
  });
  it('rejects another user staging path without downloading or deleting it', async () => {
    expect(
      (
        await upload(
          request({
            stagedPath: 'staged-uploads/victim/x.cgs.zip',
            originalFilename: 'game.cgs.zip',
          }),
        )
      ).status,
    ).toBe(400);
    expect(adminStorage.bucket).not.toHaveBeenCalled();
  });

  it('publishes an owned staged archive only beneath the verified UID and records its owner', async () => {
    const zip = new JSZip();
    zip.file('cgs.json', JSON.stringify({ name: 'My Game' }));
    zip.file('Banner.png', new Uint8Array([1, 2, 3]));
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const { file, stagedDelete } = stagedBucket(buffer);
    const response = await upload(
      request({
        stagedPath: 'staged-uploads/alice-uid/x.cgs.zip',
        originalFilename: 'game.cgs.zip',
        ownerUid: 'victim',
        username: 'victim',
      }),
    );
    expect(response.status).toBe(200);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerUid: 'alice-uid',
        username: 'alice',
        storageBasePath: 'games/alice-uid/my_game',
      }),
    );
    expect(file.mock.calls.map(([path]) => path)).toEqual(
      expect.arrayContaining([
        'staged-uploads/alice-uid/x.cgs.zip',
        'games/alice-uid/my_game/Banner.png',
        'games/alice-uid/my_game/cgs.json',
      ]),
    );
    expect(
      file.mock.calls.every(
        ([path]) =>
          path.startsWith('games/alice-uid/') || path === 'staged-uploads/alice-uid/x.cgs.zip',
      ),
    ).toBe(true);
    expect(stagedDelete).toHaveBeenCalledTimes(1);
  });

  it('refuses an archive that would exceed the creator storage quota before writing', async () => {
    const zip = new JSZip();
    zip.file('cgs.json', JSON.stringify({ name: 'My Game' }));
    zip.file('AllCards.json', 'x'.repeat(4096));
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const { save, getFiles, stagedDelete } = stagedBucket(buffer, [
      { metadata: { size: String(1024 * 1024 * 1024 - 1024) } },
    ]);
    const response = await upload(stagedRequest());
    expect(response.status).toBe(413);
    expect((await response.json()).code).toBe('STORAGE_QUOTA_EXCEEDED');
    expect(getFiles).toHaveBeenCalledWith({ prefix: 'games/alice-uid/' });
    expect(save).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(stagedDelete).toHaveBeenCalledTimes(1);
  });

  it('enforces the per-creator game quota for archive uploads', async () => {
    const zip = new JSZip();
    zip.file('cgs.json', JSON.stringify({ name: 'My Game' }));
    const { save } = stagedBucket(await zip.generateAsync({ type: 'nodebuffer' }));
    query.count.mockReturnValue({ get: async () => ({ data: () => ({ count: 50 }) }) });
    const response = await upload(stagedRequest());
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('GAME_QUOTA_EXCEEDED');
    expect(save).not.toHaveBeenCalled();
  });

  it('removes already published files when a later step fails', async () => {
    const zip = new JSZip();
    zip.file('cgs.json', JSON.stringify({ name: 'My Game' }));
    zip.file('Banner.png', new Uint8Array([1, 2, 3]));
    const { save, publishedDelete } = stagedBucket(await zip.generateAsync({ type: 'nodebuffer' }));
    add.mockRejectedValue(new Error('database unavailable'));
    const response = await upload(stagedRequest());
    expect(response.status).toBe(500);
    expect(save).toHaveBeenCalledTimes(2);
    expect(publishedDelete).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ name: 'My Game', copyright: { owner: 'x' } }, 400],
    [{ name: 'x'.repeat(201) }, 400],
  ])('rejects cgs.json metadata that shared pages cannot render: %j', async (cgsJson, status) => {
    const zip = new JSZip();
    zip.file('cgs.json', JSON.stringify(cgsJson));
    const { save } = stagedBucket(await zip.generateAsync({ type: 'nodebuffer' }));
    expect((await upload(stagedRequest())).status).toBe(status);
    expect(save).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('falls back to the default banner instead of storing a non-HTTPS card back URL', async () => {
    const zip = new JSZip();
    zip.file(
      'cgs.json',
      JSON.stringify({ name: 'My Game', cardBackImageUrl: 'javascript:alert(1)' }),
    );
    stagedBucket(await zip.generateAsync({ type: 'nodebuffer' }));
    expect((await upload(stagedRequest())).status).toBe(200);
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ bannerImageUrl: '/CardBack.png' }));
  });
});

describe('game visibility APIs', () => {
  const patchRequest = (body: unknown) =>
    new Request('https://cgs.games/api/games/game-id', {
      method: 'PATCH',
      headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const rules = { rulesUrl: 'https://example.test/rules#start', rulesLabel: 'Starter guide' };

  /** Stages a minimal valid archive and returns the matching JSON upload request body. */
  async function stagedGame(extra: Record<string, unknown> = {}) {
    const zip = new JSZip();
    zip.file('cgs.json', JSON.stringify({ name: 'My Game', ...rules }));
    stagedBucket(await zip.generateAsync({ type: 'nodebuffer' }));
    return {
      stagedPath: 'staged-uploads/alice-uid/x.cgs.zip',
      originalFilename: 'game.cgs.zip',
      ...extra,
    };
  }

  it.each([
    [undefined, 'public'],
    ['public', 'public'],
    ['private', 'private'],
  ])('publishes a URL listing with visibility %s as %s', async (visibility, stored) => {
    jest
      .mocked(fetchGameSpecification)
      .mockResolvedValueOnce(
        Response.json({ name: 'New Game', ...rules, rulesUrl: ` ${rules.rulesUrl} ` }),
      );
    const response = await publish(
      request({ autoUpdateUrl: 'https://example.test/cgs.json', visibility }),
    );
    expect(response.status).toBe(200);
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ visibility: stored, ...rules }));
  });

  it.each([
    [undefined, 'public'],
    ['private', 'private'],
  ])('publishes a staged archive with visibility %s as %s', async (visibility, stored) => {
    const response = await upload(request(await stagedGame({ visibility })));
    expect(response.status).toBe(200);
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ visibility: stored, ...rules }));
  });

  it('publishes a multipart archive privately', async () => {
    const zip = new JSZip();
    zip.file('cgs.json', JSON.stringify({ name: 'My Game' }));
    stagedBucket(Buffer.alloc(0));
    const form = new FormData();
    form.append(
      'file',
      new File([await zip.generateAsync({ type: 'arraybuffer' })], 'game.cgs.zip'),
    );
    form.append('visibility', 'private');
    const response = await upload(
      new Request('https://cgs.games/api/games/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer fixture-token' },
        body: form,
      }),
    );
    expect(response.status).toBe(200);
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'private' }));
  });

  it.each(['hidden', '', true])('refuses to publish with visibility %j', async (visibility) => {
    const url = await publish(
      request({ autoUpdateUrl: 'https://example.test/cgs.json', visibility }),
    );
    expect(url.status).toBe(400);
    expect((await upload(request(await stagedGame({ visibility })))).status).toBe(400);
    expect(add).not.toHaveBeenCalled();
  });

  it.each(['public', 'private'])('lets the verified owner make a game %s', async (visibility) => {
    const response = await updateGame(patchRequest({ visibility }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, visibility });
    expect(update).toHaveBeenCalledWith({ visibility });
    expect(adminAuth.verifyIdToken).toHaveBeenCalledWith('fixture-token', true);
  });

  it.each([{}, { visibility: 'hidden' }, { visibility: true }, 'not json'])(
    'rejects an invalid visibility request %j',
    async (body) => {
      expect((await updateGame(patchRequest(body), context)).status).toBe(400);
      expect(update).not.toHaveBeenCalled();
    },
  );

  it.each([{ username: 'bob' }, { ownerUid: 'bob-uid' }])(
    'refuses to change the visibility of another creator game %j',
    async (change) => {
      game = { ...game, ...change };
      const response = await updateGame(patchRequest({ visibility: 'private' }), context);
      expect(response.status).toBe(403);
      expect(update).not.toHaveBeenCalled();
    },
  );

  it('requires a valid token before changing visibility', async () => {
    jest.mocked(adminAuth.verifyIdToken).mockRejectedValue(new Error('revoked'));
    const response = await updateGame(patchRequest({ visibility: 'private' }), context);
    expect(response.status).toBe(401);
    expect(update).not.toHaveBeenCalled();
  });

  it('lists every game, private ones included, for the verified creator', async () => {
    jest.mocked(adminGetGamesFor).mockResolvedValue([]);
    const response = await listMine(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(adminGetGamesFor).toHaveBeenCalledWith('alice', { includePrivate: true });
  });

  it('does not list games for a forged profile or an anonymous request', async () => {
    registration = { uid: 'victim' };
    expect((await listMine(request())).status).toBe(403);
    expect((await listMine(new Request('https://cgs.games/api/games/mine'))).status).toBe(401);
    expect(adminGetGamesFor).not.toHaveBeenCalled();
  });
});
