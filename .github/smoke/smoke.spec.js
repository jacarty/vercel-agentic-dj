// Smoke tests: does each page load, render, and run without errors?
//
// Environment:
//   SITE           only test this site (name from ../sites.json); default: all
//   BASE_URL       test this URL instead of the site's live url (a Vercel preview)
//   BYPASS_SECRET  Vercel Protection Bypass for Automation token for BASE_URL.
//                  Sent only to that origin, never to third-party hosts.
//   PREVIEW=true   BASE_URL is a Vercel preview: failures matching the site's
//                  previewIgnore patterns are tolerated. Never set for production.
//
// The tests only load pages. They never submit forms or call paid APIs.

const { test, expect } = require('@playwright/test');
const { sites } = require('../sites.json');

const only = process.env.SITE || '';
const baseOverride = process.env.BASE_URL || '';
const bypass = process.env.BYPASS_SECRET || '';
const isPreview = process.env.PREVIEW === 'true';

const selected = sites.filter((s) => !only || s.name === only);
if (only && selected.length === 0) {
  throw new Error(`SITE=${only} is not in sites.json`);
}

for (const site of selected) {
  const base = (baseOverride || site.url).replace(/\/$/, '');
  const origin = new URL(base).origin;
  const ignore = isPreview ? (site.previewIgnore || []).map((p) => new RegExp(p)) : [];
  const unexpected = (errors) => errors.filter((e) => !ignore.some((re) => re.test(e)));

  test.describe(site.name, () => {
    test.beforeEach(async ({ page }) => {
      if (!bypass) return;
      await page.route('**/*', (route) => {
        const req = route.request();
        if (new URL(req.url()).origin !== origin) return route.continue();
        return route.continue({
          headers: { ...req.headers(), 'x-vercel-protection-bypass': bypass },
        });
      });
    });

    for (const check of site.checks) {
      test(`${check.path}`, async ({ page, request }) => {
        if (check.raw) {
          const res = await request.get(base + check.path, {
            headers: bypass ? { 'x-vercel-protection-bypass': bypass } : {},
          });
          expect(res.status(), `${check.path} status`).toBeLessThan(400);
          expect((await res.text()).length, `${check.path} body`).toBeGreaterThan(0);
          return;
        }

        const pageErrors = [];
        const badResponses = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));
        page.on('response', (res) => {
          if (new URL(res.url()).origin === origin && res.status() >= 400) {
            badResponses.push(`${res.status()} ${res.url()}`);
          }
        });
        // Network-level failures (connection reset, DNS, TLS) have no response.
        // ERR_ABORTED is skipped: browsers abort media/prefetch loads routinely.
        page.on('requestfailed', (req) => {
          const reason = req.failure()?.errorText || 'unknown error';
          if (new URL(req.url()).origin === origin && !reason.includes('ERR_ABORTED')) {
            badResponses.push(`${reason} ${req.url()}`);
          }
        });

        const res = await page.goto(base + check.path, { waitUntil: 'load' });
        expect(res, 'navigation response').not.toBeNull();
        expect(res.status(), `${check.path} status`).toBeLessThan(400);

        if (check.title) {
          await expect(page).toHaveTitle(new RegExp(check.title));
        } else {
          expect((await page.title()).trim(), 'page title').not.toBe('');
        }
        if (check.selector) {
          await expect(page.locator(check.selector).first()).toBeVisible();
        }

        if (check.followLink) {
          const link = page.locator(check.followLink).first();
          await expect(link, `a link matching ${check.followLink}`).toBeVisible();
          const href = await link.getAttribute('href');
          const next = await page.goto(new URL(href, page.url()).toString(), { waitUntil: 'load' });
          expect(next.status(), `${href} status`).toBeLessThan(400);
        }

        await page.waitForTimeout(1_000); // let late scripts throw
        expect(unexpected(pageErrors), 'uncaught JavaScript errors').toEqual([]);
        expect(unexpected(badResponses), 'same-origin requests that failed').toEqual([]);
      });
    }
  });
}
