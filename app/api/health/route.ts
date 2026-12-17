import { adminGetGames } from '@/lib/firebase/admin';

export const dynamic = 'force-dynamic';

export async function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    const games = await adminGetGames(1);
    if (games.length) return Response.json({ status: 'healthy' }, { headers });
    return Response.json({ status: 'empty_catalog' }, { status: 503, headers });
  } catch (error) {
    console.error('Catalog health query failed', error);
    return Response.json({ status: 'query_failed' }, { status: 503, headers });
  }
}
