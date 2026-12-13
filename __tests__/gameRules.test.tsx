import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import Page from '@/app/[username]/[slug]/page';
import { adminGetGame } from '@/lib/firebase/admin';
import { gameRules } from '@/lib/gameMetadata';

jest.mock('@/lib/firebase/admin', () => ({ adminGetGame: jest.fn() }));
jest.mock('@/components/banner', () => () => null);
jest.mock('@/components/gameShareActions', () => () => null);
jest.mock('@/components/alternativeAccordion', () => () => null);

const rulesUrl = 'https://example.com/guide?source=cgs#start';

async function renderGame(metadata: Record<string, unknown>) {
  const params = { username: 'creator', slug: 'game' };
  jest.mocked(adminGetGame).mockResolvedValue({
    ...params,
    id: 'game-id',
    name: 'Game',
    bannerImageUrl: '/banner.png',
    autoUpdateUrl: 'https://example.com/cgs.json',
    copyright: 'creator',
    uploadedAt: new Date(),
    visibility: 'public',
    ...gameRules(metadata),
  });
  render(await Page({ params: Promise.resolve(params) }));
}

describe('game rules link', () => {
  it('renders the validated external destination for a URL without slashes', async () => {
    await renderGame({ rulesUrl: 'https:example.com/rules' });
    expect(screen.getByRole('link', { name: 'Official Rules' })).toHaveAttribute(
      'href',
      'https://example.com/rules',
    );
  });

  it('keeps legacy HTTP links but ignores malformed labels', () => {
    const rulesUrl = 'http://example.com/rules';
    expect(gameRules({ rulesUrl, rulesLabel: {} })).toEqual({ rulesUrl });
  });

  it.each([
    [undefined, 'Official Rules'],
    ['   ', 'Official Rules'],
    [' Official mobile starter guide ', 'Official mobile starter guide'],
  ])('opens the rules in a new tab for label %s', async (rulesLabel, name) => {
    await renderGame({ rulesUrl, rulesLabel });
    const link = screen.getByRole('link', { name });
    expect(link).toHaveAttribute('href', rulesUrl);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each([undefined, 'javascript:alert(1)', '/rules'])('omits invalid URL %s', async (url) => {
    await renderGame({ rulesUrl: url, rulesLabel: 'Guide' });
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByRole('link')).toHaveTextContent('Play Game Now');
  });
});
