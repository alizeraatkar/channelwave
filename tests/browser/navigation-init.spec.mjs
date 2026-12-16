import { openRoot } from './fixtures/telegram.mjs';
import { test, expect } from './fixtures/test.mjs';
import { installTelegramFixture } from './fixtures/telegram.mjs';

test('the Blazor error banner stays hidden when the main stylesheet fails to load', async ({ page }) => {
    await installTelegramFixture(page);
    const stylesheet = '**/_content/ChannelWave.UI/channelwave.css';
    await page.route(stylesheet, route => route.abort('failed'), { times: 1 });
    const failed = page.waitForEvent('requestfailed', request =>
        request.resourceType() === 'stylesheet' && request.url().endsWith('/channelwave.css'));
    await Promise.all([failed, page.goto('/')]);
    await page.locator('.app-shell').waitFor({ timeout: 60000 });
    const banner = page.locator('#blazor-error-ui');
    await expect(banner).toBeHidden();

    // Blazor reveals the banner by setting its inline display on an unhandled error.
    await banner.evaluate(element => { element.style.display = 'block'; });
    await expect(banner).toBeVisible();
});

test('delayed navigation initialization preserves the first user destination', async ({ page }) => {
    await installTelegramFixture(page);
    let release, requested = false;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/navigation.js', async route => {
        requested = true;
        await gate;
        await route.continue();
    });
    try {
        await page.goto('/#view=home');
        await page.locator('.app-shell').waitFor({ timeout: 60000 });
        await expect.poll(() => requested).toBe(true);
        await openRoot(page, 'Profile');
        const heading = page.getByRole('heading', { name: 'Connect Telegram', exact: true });
        await expect(heading).toBeVisible();
        release();
        await expect(page).toHaveURL(/#view=account$/);
        await expect(heading).toBeVisible();
    } finally { release(); }
});
