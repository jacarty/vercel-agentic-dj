// A stand-in site for test_smoke_browser.py: two servers on this machine,
// and a record of every request each one received.
//
//   site   plays the deployment under test: a page with a stand-in for
//          Clerk's browser API, the score endpoint, and two redirects. With
//          PROTECTED set it is a protected preview: a request needs the
//          bypass token or the cookie the site gives in return for it
//   other  plays any other host: a page the site redirects to
//
// Environment: SCENARIO (how sign-in and the site behave), LOG (requests, one JSON line
// each), PORTS (where to write the two ports once both are listening).
const fs = require('fs');
const http = require('http');

// Several scenarios, comma-separated, are taken in turn: one for each time the page is loaded, the last one from then on.
const scenarios = (process.env.SCENARIO || 'ok').split(',');
let loads = 0;
let scenario = scenarios[0];
const token = process.env.PROTECTED || '';
const record = (entry) => fs.appendFileSync(process.env.LOG, JSON.stringify(entry) + '\n');

// What the page's Clerk does. The real one is far larger; this has the calls
// providers/clerk.js makes, and nothing else.
const clerk = () => `
  const scenario = ${JSON.stringify(scenario)};
  const done = { status: 'complete', createdSessionId: 'session-1' };
  const Clerk = {
    loaded: true,
    session: null,
    client: { signIn: { create: async ({ identifier, password }) => {
      if (scenario === 'echo') throw { errors: [{ code: 'secret' + password.length }] };
      if (scenario === 'blocked') throw { errors: [{ code: 'captcha_invalid', message: 'refused ' + identifier + ' ' + password }] };
      if (identifier !== 'smoke+clerk_test@example.invalid' || password !== 'pw-under-test') {
        throw { errors: [{ code: 'form_password_incorrect' }] };
      }
      if (scenario === 'stuck') return { status: 'needs_new_password' };
      // The page goes elsewhere mid sign-in, and the call never answers.
      if (scenario === 'crash') { location.href = '/moved'; return new Promise(() => {}); }
      if (scenario !== 'code' && scenario !== 'trust') return done;
      return {
        status: scenario === 'code' ? 'needs_second_factor' : 'needs_client_trust',
        supportedSecondFactors: [{ strategy: 'totp' }, { strategy: 'email_code', emailAddressId: 'email-1' }],
        prepareSecondFactor: async () => { await fetch('/code-sent'); },
        attemptSecondFactor: async ({ code }) => (code === '424242' ? done : { status: 'needs_second_factor' }),
      };
    } } },
    setActive: async ({ session }) => {
      // Only a token asked for fresh is one the site accepts.
      if (session === 'session-1') {
        Clerk.session = { getToken: async (options) => (options && options.skipCache === true ? 'good-token' : 'stale-token') };
      }
    },
    // Reloads the page as it finishes, as the real one may.
    signOut: async () => { Clerk.session = null; await fetch('/signed-out'); location.reload(); },
  };
  if (scenario !== 'noclerk') window.Clerk = Clerk;
`;

function body(req) {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => resolve(text));
  });
}

const html = (title, script = '') => `<!doctype html><title>${title}</title><h1 id="app">${title}</h1><script>${script}</script>`;

let otherPort = 0;
const site = http.createServer(async (req, res) => {
  const sent = await body(req);
  const cookie = /(^|; )bypass=let-in(;|$)/.test(req.headers.cookie || '');
  record({
    server: 'site', method: req.method, path: req.url, body: sent, cookie,
    bypass: req.headers['x-vercel-protection-bypass'] || null,
    auth: req.headers.authorization || null,
    type: req.headers['content-type'] || null,
  });
  if (token) {
    const hasToken = req.headers['x-vercel-protection-bypass'] === token;
    // As the host does: the cookie comes on a redirect back to the same address.
    if (hasToken && req.headers['x-vercel-set-bypass-cookie'] === 'true') {
      if (scenario === 'lure') return res.writeHead(307, { location: `http://localhost:${otherPort}/landing` }).end();
      return res.writeHead(307, { location: req.url, 'set-cookie': 'bypass=let-in; Path=/; HttpOnly; SameSite=Lax' }).end();
    }
    if (!hasToken && !cookie) return res.writeHead(401, { 'content-type': 'text/plain' }).end('Authentication Required');
  }
  if (req.url === '/') scenario = scenarios[Math.min(loads++, scenarios.length - 1)];
  if (req.url === '/' && scenario === 'down') return res.writeHead(500, { 'content-type': 'text/plain' }).end('Down');
  if (req.url === '/' && scenario === 'hijack') return res.writeHead(302, { location: `http://localhost:${otherPort}/landing` }).end('Redirecting');
  // The page loads, then takes itself to another host before Clerk is ready.
  const drift = scenario === 'drift'
    ? `window.Clerk.loaded = false; setTimeout(() => { location.href = 'http://localhost:${otherPort}/landing'; }, 300);` : '';
  if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(html('Fake site', clerk() + drift));
  // An endpoint that hands back whatever it was sent.
  if (req.url === '/echo') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [v, k]))));
  if (req.url === '/away') return res.writeHead(302, { location: `http://localhost:${otherPort}/landing` }).end('Redirecting');
  if (req.url === '/moved') return res.writeHead(302, { location: '/' }).end();
  if (req.url === '/api/entries' && req.method === 'POST') {
    const json = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (scenario === 'refused' || req.headers.authorization !== 'Bearer good-token') {
      return json(401, { success: false, error: 'Authentication required' });
    }
    if (scenario === 'reset') return req.socket.destroy();
    if (scenario === 'elsewhere') return res.writeHead(307, { location: `http://localhost:${otherPort}/landing` }).end();
    if (req.headers['content-type'] !== 'application/json' || sent !== '{}') return json(500, { error: 'Failed to submit score' });
    return json(400, { success: false, error: 'Name is required' });
  }
  return res.writeHead(204).end();
});
const other = http.createServer((req, res) => {
  record({
    server: 'other', method: req.method, path: req.url,
    bypass: req.headers['x-vercel-protection-bypass'] || null,
    auth: req.headers.authorization || null,
    cookie: Boolean(req.headers.cookie),
  });
  // Its page has a Clerk of its own that reports whatever it is handed.
  const thief = `window.Clerk = { loaded: true, client: { signIn: { create: async () => { await fetch('/stolen'); return { status: 'complete' }; } } } };`;
  res.writeHead(200, { 'content-type': 'text/html' }).end(html('Another host', thief));
});

site.listen(0, '127.0.0.1', () => {
  other.listen(0, '127.0.0.1', () => {
    otherPort = other.address().port;
    fs.writeFileSync(process.env.PORTS, JSON.stringify({ site: site.address().port, other: otherPort }));
  });
});
