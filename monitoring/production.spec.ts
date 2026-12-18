import { expect, test } from '@playwright/test';

test.use({ baseURL: 'https://cgs.games' });

test('public catalog, creator, launch link and sign-in entry point', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.name));
  const card = page.locator('main h2 a[href^="/"]').first();
  await page.goto('/');
  await expect(card).toBeVisible();
  await page.goto('/browse');
  await expect(card).toBeVisible();
  const path = await card.getAttribute('href');
  if (!path || !/^\/[^/]+\/[^/]+$/.test(path)) throw new Error('Invalid game link');
  await card.click();
  await expect(page).toHaveURL(new URL(path, 'https://cgs.games').href);
  const launch = page.locator('main a[href^="https://cgs.gg/main?"]').last();
  await expect(launch).toBeVisible();
  const target = new URL(
    await launch.evaluate((link: HTMLAnchorElement) => link.href),
  ).searchParams.get('url');
  if (!target) throw new Error('Missing game URL');
  expect(new URL(target).protocol).toBe('https:');
  await page.goto(path.slice(0, path.lastIndexOf('/')));
  await expect(card).toBeVisible();
  await page.goto('/upload');
  await expect(page.getByRole('button', { name: 'Sign in with Google' }).last()).toBeEnabled();
  expect(errors).toEqual([]);
});
