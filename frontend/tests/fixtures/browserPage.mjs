/** Retire the fixture document while its routes still exist, then close the page.
 * Playwright removes page routes during close; visibility/focus polling from the old app can otherwise escape to Vite.
 * Navigation failures remain test failures; no API response or network error is swallowed here.
 */
export async function closeFixturePage(page) {
  if (page.isClosed()) return;
  await page.goto('about:blank');
  await page.close();
}
