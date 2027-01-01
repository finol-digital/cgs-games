import { ConversionError } from '@/lib/pack/error';
import { publicUrl } from '@/lib/pack/source';

/**
 * Turns what was entered on a 3DS into the URL of a cgs.json: an address without https://, or the
 * page of a game on this site, which has the URL. That also gives access to private games by link.
 */
export async function gameAddress(entered: string): Promise<string> {
  const trimmed = entered.trim();
  const withScheme = /^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = publicUrl(withScheme);
  if (!url) throw new ConversionError('This is not the address of a game.', 400);
  const { hostname, pathname } = new URL(url);
  const page = /^\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (!/^(www\.)?cgs\.games$/.test(hostname) || !page || page[1] === 'api') return url;

  let names: string[];
  try {
    names = page.slice(1).map(decodeURIComponent);
  } catch {
    throw new ConversionError('This is not the address of a game.', 400);
  }
  const { adminGetGame } = await import('@/lib/firebase/admin');
  const game = await adminGetGame(names[0], names[1]);
  const address = game && publicUrl(game.autoUpdateUrl);
  if (!address) throw new ConversionError('CGS Games has no such game.', 404);
  return address;
}
