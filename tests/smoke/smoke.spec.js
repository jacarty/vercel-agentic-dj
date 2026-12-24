// Smoke tests: does each page load, render, and run without errors?
//
// Environment:
//   SITE           only test this site (name from .github/sites.json); default: all
//   BASE_URL       test this URL instead of the site's live url (a Vercel preview)
//   BYPASS_SECRET  Vercel Protection Bypass for Automation token for BASE_URL.
//                  Sent only to that origin, with redirects off. Pages are
//                  let in by the cookie the host sets in return.
//   PREVIEW=true   BASE_URL is a Vercel preview: failures matching the site's
//                  previewIgnore patterns are tolerated. Never set for production.
//
// The tests load pages and read endpoints, and never submit forms. Two kinds
// of check do more, and only when the policy asks for them. A "signedIn"
// check signs a throwaway test user in and makes one request that the site
// must refuse for a reason other than who is asking, so nothing is written.
// A raw check with a "body" sends that body, and does whatever the endpoint
// does with it. If that is real work (a write, or a call to a paid
// service), every run does it again.
//
//   SMOKE_USER_EMAIL, SMOKE_USER_PASSWORD  the test user, for a site with "signIn".
//                  The workflow fills them from the GitHub secrets the site's
//                  signIn.emailSecret and signIn.passwordSecret name.
//
// A site's "signIn" is { provider, mode, emailSecret, passwordSecret }. The
// provider is a file in ./providers. What a failure does depends on the mode and on what failed:
//   - the site did not answer as it should (it refused the session, or the
//     page to sign in on did not load): as above.
//   - no session could be had (credentials missing, or the provider would not
//     sign in): on a preview the check fails; on production it is reported
//     and does not fail, because reverting an update would not mend it. In
//     "advisory" mode it is only reported, on both.
// What is reported is written to advisories.txt for the workflow to pass on.
//
// A check in sites.json is a page (loaded in a browser) or, with "raw": true,
// a plain request. Fields:
//   path            what to request
//   title           page: regex the title must match (default: any non-empty)
//   selector(s)     page: element(s) that must be visible
//   followLink      page: selector of a link to follow; that page must load too
//   followSelector  page: element that must be visible after following it
//   status          raw: exact status expected (default: any 2xx)
//   contains        raw: text the body must include
//   body            raw: a JSON value to send as the request's body
//   timeoutSeconds  raw: how long the answer may take (default: Playwright's 30),
//                   for an endpoint that does real work before it answers
//   jsonKeys        raw: keys the JSON body must have
//   productionOnly  skip on previews (needs something only production has)
//   signedIn        sign the test user in first and send their session
//                   token, with an empty JSON body. Needs status and contains.

const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { sites } = require('../../.github/sites.json');

const ADVISORIES = path.join(__dirname, 'advisories.txt');
const signInWaitMs = Number(process.env.SMOKE_SIGN_IN_WAIT_MS) || 20_000;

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

  // Lets the page into a protected preview. The bypass token is sent once,
  // from outside the page and with redirects off, asking the host for its
  // bypass cookie. The browser then carries that cookie itself, and a browser
  // sends a cookie only to the host that set it, wherever a page redirects.
  // Adding the token as a header to the page's own requests would carry it
  // along a redirect to another host.
  async function enter(page) {
    if (!bypass) return;
    let status = 0;
    try {
      const res = await page.request.get(`${base}/`, {
        headers: { 'x-vercel-protection-bypass': bypass, 'x-vercel-set-bypass-cookie': 'true' },
        maxRedirects: 0,
      });
      status = res.status();
    } catch {
      // Playwright's own error lists the request's headers, so it is not passed on.
    }
    if (status === 0) throw new Error('The preview did not answer the request for its bypass cookie.');
    if (status === 401 || status === 403) throw new Error(`The preview refused the bypass token (${status}).`);
    if (status >= 400) throw new Error(`The preview answered ${status} to the request for its bypass cookie.`);
  }

  // Signs the test user in and makes the check's request as them. Returns
  // { passed: true } or { kind, detail }:
  //   configuration, session  no session could be had
  //   refused                 the site did not answer as it should: the page
  //                           to sign in on, or the signed-in request
  // Nothing thrown inside is passed on, and no detail holds a credential:
  // Playwright's errors list request headers, and the tail of the output is
  // copied into issues.
  async function signedIn(page, request, check) {
    const email = process.env.SMOKE_USER_EMAIL || '';
    const password = process.env.SMOKE_USER_PASSWORD || '';
    const provider = site.signIn && site.signIn.provider;
    const wanted = [].concat(check.contains || []);
    if (!/^[a-z0-9-]+$/.test(provider || '') || !fs.existsSync(path.join(__dirname, 'providers', `${provider}.js`))) {
      return { kind: 'configuration', detail: 'the site names no sign-in provider that ./providers has' };
    }
    if (!Number.isInteger(check.status) || wanted.length === 0 || wanted.some((text) => typeof text !== 'string' || !text)) {
      return { kind: 'configuration', detail: 'a signedIn check needs "status" and a "contains" that is not empty' };
    }
    if (!email || !password) {
      return { kind: 'configuration', detail: 'SMOKE_USER_EMAIL and SMOKE_USER_PASSWORD are not both set' };
    }
    let signIn = null;
    let signOut = null;
    try {
      ({ signIn, signOut } = require(`./providers/${provider}.js`));
    } catch {
      // Reported below.
    }
    if (typeof signIn !== 'function' || typeof signOut !== 'function') {
      return { kind: 'configuration', detail: 'the sign-in provider file does not give signIn and signOut' };
    }
    // Outside the try: a preview that will not let the tests in is not a sign-in failure.
    await enter(page);
    const onSite = () => new URL(page.url()).origin === origin;
    let stage = 'page';
    try {
      // Not "load": that waits for the sign-in provider's own script, and a
      // provider that is slow or down is not the site failing. signIn waits
      // for the provider itself, within its own limit.
      const loaded = await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
      if (!loaded || loaded.status() >= 400) return { kind: 'refused', detail: 'the page to sign in on did not load' };
      // The test user's email and password go to this page. It must be the site's own.
      if (!onSite()) return { kind: 'refused', detail: 'the page to sign in on led to another host' };
      stage = 'session';
      // The provider checks the page's host again at the moment it hands them over.
      const session = await signIn(page, { email, password }, { waitMs: signInWaitMs, origin });
      if (!session || !session.token) {
        if (!onSite()) return { kind: 'refused', detail: 'the page to sign in on led to another host' };
        return { kind: 'session', detail: (session && session.failed) || 'the sign-in did not finish' };
      }
      stage = 'request';
      const res = await request.fetch(base + check.path, {
        method: check.method || 'POST',
        headers: {
          Authorization: `Bearer ${session.token}`,
          'Content-Type': 'application/json',
          ...(bypass ? { 'x-vercel-protection-bypass': bypass } : {}),
        },
        data: '{}',
        maxRedirects: 0, // neither the session nor the bypass token follows a redirect
      });
      const body = await res.text();
      if (res.status() !== check.status) {
        return { kind: 'refused', detail: `${check.path} answered ${res.status()} to a signed-in request, not ${check.status}` };
      }
      for (const text of wanted) {
        if (!body.includes(text)) {
          return { kind: 'refused', detail: `${check.path} answered ${res.status()} without "${text}"` };
        }
      }
      return { passed: true };
    } catch {
      if (stage === 'session') return { kind: 'session', detail: 'the sign-in did not finish' };
      if (stage === 'request') return { kind: 'refused', detail: `${check.path} gave no answer to a signed-in request` };
      return { kind: 'refused', detail: 'the page to sign in on did not load' };
    } finally {
      // Only where a sign-in was tried, and never on another host's page.
      if (stage !== 'page' && onSite()) await signOut(page);
    }
  }

  test.describe(site.name, () => {
    for (const check of site.checks) {
      test(`${check.name || check.path}`, async ({ page, request }) => {
        test.skip(isPreview && check.productionOnly === true, 'production only');

        if (check.signedIn) {
          test.setTimeout(180_000); // a page load, a sign-in and a request, each with its own limit
          const mode = site.signIn && site.signIn.mode;
          // A mode this does not know is not read as "advisory": that would switch the check off.
          if (mode !== 'required' && mode !== 'advisory') {
            throw new Error('Signed-in check, configuration: signIn.mode must be "required" or "advisory"');
          }
          // A refusal on the first try stands unless a later try passes: a
          // retry that cannot get a session has not shown the site accepts one.
          const refusedBefore = path.join(
            __dirname, `.refused-${String(site.name).replace(/[^a-z0-9]/gi, '_')}-${site.checks.indexOf(check)}`);
          if (test.info().retry === 0) fs.rmSync(refusedBefore, { force: true });
          let outcome = await signedIn(page, request, check);
          if (outcome.passed) {
            fs.rmSync(refusedBefore, { force: true });
            return;
          }
          if (outcome.kind === 'refused') {
            fs.writeFileSync(refusedBefore, '');
          } else if (fs.existsSync(refusedBefore)) {
            outcome = { kind: 'refused', detail: `the site refused a signed-in request, and on the next try ${outcome.detail}` };
          }
          const blocks = mode === 'required' && (isPreview || outcome.kind === 'refused');
          // The one retry Playwright gives every test is used before anything is concluded.
          if (blocks || test.info().retry < test.info().project.retries) {
            throw new Error(`Signed-in check, ${outcome.kind}: ${outcome.detail}`);
          }
          fs.appendFileSync(ADVISORIES, `${site.name}: ${outcome.kind}: ${outcome.detail}\n`);
          test.info().annotations.push({ type: 'advisory', description: `${outcome.kind}: ${outcome.detail}` });
          return;
        }

        if (check.raw) {
          // "method" and "headers" are optional, for an endpoint that must refuse a request.
          const hasBody = check.body !== undefined;
          const wait = Number(check.timeoutSeconds) > 0 ? Number(check.timeoutSeconds) * 1000 : 0;
          // The test's own limit must outlast the request it is waiting for.
          if (wait) test.setTimeout(wait + 15_000);
          let res = null;
          try {
            res = await request.fetch(base + check.path, {
              method: check.method || 'GET',
              headers: {
                ...(check.headers || {}),
                ...(hasBody ? { 'content-type': 'application/json' } : {}),
                ...(bypass ? { 'x-vercel-protection-bypass': bypass } : {}),
              },
              ...(hasBody ? { data: JSON.stringify(check.body) } : {}),
              ...(wait ? { timeout: wait } : {}),
              maxRedirects: 0, // the bypass header must never follow a redirect elsewhere
            });
          } catch {
            // Playwright's own error lists the request's headers, so it is not passed on.
          }
          expect(res, `${check.path} gave no answer`).not.toBeNull();
          if (check.status) {
            expect(res.status(), `${check.path} status`).toBe(check.status);
          } else {
            // Redirects aren't followed, so a 3xx would mean nothing was read.
            expect(res.status(), `${check.path} status`).toBeLessThan(300);
          }
          const body = await res.text();
          expect(body.length, `${check.path} body`).toBeGreaterThan(0);
          // The answer itself is kept out of a failure's message: a site that
          // echoed its request would put the bypass token there.
          for (const text of [].concat(check.contains || [])) {
            expect(body.includes(text), `${check.path} body has "${text}"`).toBe(true);
          }
          if (check.jsonKeys) {
            let keys = null;
            try {
              keys = Object.keys(JSON.parse(body));
            } catch {
              // Reported below.
            }
            expect(keys, `${check.path} body is JSON`).not.toBeNull();
            for (const key of check.jsonKeys) {
              expect(keys.includes(key), `${check.path} JSON has the key "${key}"`).toBe(true);
            }
          }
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

        await enter(page);
        const res = await page.goto(base + check.path, { waitUntil: 'load' });
        expect(res, 'navigation response').not.toBeNull();
        expect(res.status(), `${check.path} status`).toBeLessThan(400);

        if (check.title) {
          await expect(page).toHaveTitle(new RegExp(check.title));
        } else {
          expect((await page.title()).trim(), 'page title').not.toBe('');
        }
        for (const selector of [].concat(check.selector || [], check.selectors || [])) {
          await expect(page.locator(selector).first(), selector).toBeVisible();
        }

        if (check.followLink) {
          const link = page.locator(check.followLink).first();
          await expect(link, `a link matching ${check.followLink}`).toBeVisible();
          const href = await link.getAttribute('href');
          const next = await page.goto(new URL(href, page.url()).toString(), { waitUntil: 'load' });
          expect(next.status(), `${href} status`).toBeLessThan(400);
          expect((await page.title()).trim(), `${href} title`).not.toBe('');
          if (check.followSelector) {
            await expect(page.locator(check.followSelector).first(), check.followSelector).toBeVisible();
          }
        }

        await page.waitForTimeout(1_000); // let late scripts throw
        expect(unexpected(pageErrors), 'uncaught JavaScript errors').toEqual([]);
        expect(unexpected(badResponses), 'same-origin requests that failed').toEqual([]);
      });
    }
  });
}
