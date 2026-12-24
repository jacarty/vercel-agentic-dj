// Clerk: signs a test user in on the page under test and returns their
// session token, using Clerk's own browser API on that page. It does not
// click through Clerk's sign-in form, so it does not depend on its markup.
//
// It needs only the test user's email and password, never the instance's
// secret key. Both are handed to the page under test, so the user must be a
// throwaway: no admin rights, no organisation memberships, a password used
// nowhere else. With a "+clerk_test" email on an instance in Test mode,
// Clerk sends no mail and accepts the fixed code below.
//
// Nothing here puts the email, the password or the token into a message:
// the tail of the test output is copied into issues.
const TEST_CODE = '424242';

const plain = (text) => String(text).replace(/[^a-z0-9_ ]/gi, '').slice(0, 60);

// What Clerk may be quoted as saying. Its error codes and statuses come from
// the page, so anything not listed here is not repeated: a page could put the
// password there.
const KNOWN = new Set([
  'captcha_invalid', 'captcha_missing_token', 'form_identifier_not_found', 'form_password_incorrect',
  'form_code_incorrect', 'strategy_for_user_invalid', 'too_many_requests', 'user_locked', 'session_exists',
  'needs_identifier', 'needs_first_factor', 'needs_second_factor', 'needs_client_trust', 'needs_new_password',
]);
const known = (text) => (KNOWN.has(text) ? text : 'another reason');
const REASONS = {
  left: () => 'the page left the site',
  refused: (code) => `Clerk refused the sign-in: ${known(code)}`,
  no_factor: (code) => `stopped at ${known(code)} with no emailed code to answer`,
  stopped: (code) => `stopped at ${known(code)}`,
  no_token: () => 'no session token was issued',
};

// Resolves to `otherwise` if the promise takes longer than `ms`, or rejects.
const within = (ms, promise, otherwise) => {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(otherwise), ms); });
  return Promise.race([promise.catch(() => otherwise), late]).finally(() => clearTimeout(timer));
};

// Returns { token } or { failed: "<why>" }.
// `origin` is the site's own: the email and password go to no other page.
async function signIn(page, { email, password }, { waitMs, origin }) {
  try {
    await page.waitForFunction(() => window.Clerk && window.Clerk.loaded === true, null, { timeout: waitMs });
  } catch {
    return { failed: 'Clerk did not load on the page' };
  }
  // If the page reloads or closes under it, or it never answers, that is a
  // failed sign-in like any other.
  const result = await within(30_000, page.evaluate(
    async ({ email, password, code, origin }) => {
      // The page may have moved on while Clerk was awaited.
      if (window.location.origin !== origin) return { why: 'left' };
      try {
        const clerk = window.Clerk;
        let attempt = await clerk.client.signIn.create({ identifier: email, password });
        // A browser Clerk has not seen before may be asked for an emailed code.
        if (attempt.status === 'needs_second_factor' || attempt.status === 'needs_client_trust') {
          const factor = (attempt.supportedSecondFactors || []).find((f) => f.strategy === 'email_code');
          if (!factor) return { why: 'no_factor', code: attempt.status };
          attempt = (await attempt.prepareSecondFactor({ strategy: 'email_code', emailAddressId: factor.emailAddressId })) || attempt;
          attempt = await attempt.attemptSecondFactor({ strategy: 'email_code', code });
        }
        if (attempt.status !== 'complete') return { why: 'stopped', code: attempt.status };
        await clerk.setActive({ session: attempt.createdSessionId });
        // Fresh, not cached: a session token lasts a minute.
        const token = clerk.session ? await clerk.session.getToken({ skipCache: true }) : null;
        return token ? { token } : { why: 'no_token' };
      } catch (e) {
        return { why: 'refused', code: e && e.errors && e.errors[0] && e.errors[0].code };
      }
    },
    { email, password, code: TEST_CODE, origin },
  ), null);
  if (result && typeof result.token === 'string' && result.token) return { token: result.token };
  const reason = result && Object.hasOwn(REASONS, result.why) ? REASONS[result.why](result.code) : 'the sign-in did not finish';
  return { failed: plain(reason) };
}

async function signOut(page) {
  // Best effort, and not waited on for long: Clerk may reload the page as it
  // signs out. A session this does not end lasts until Clerk expires it.
  await within(5_000, page.evaluate(async () => {
    if (window.Clerk && window.Clerk.session) await window.Clerk.signOut();
  }), null);
}

module.exports = { signIn, signOut };
