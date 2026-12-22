// Maps a Vercel deployment_status event to a site in sites.json.
// Vercel names GitHub environments "Preview – <project>" / "Production – <project>"
// when one repo deploys several projects, and plain "Preview" / "Production"
// when it deploys one. Writes name, base_url, secret, email_secret,
// password_secret and production to $GITHUB_OUTPUT. The last two are the
// names of the secrets holding the site's test user (its signIn), empty when
// it has none; the workflow reads each by name, one at a time.
//
// Fails closed: a Preview or Production deployment of this repo that maps to
// no site (or to a preview with no bypass secret or URL) is an error, so the
// smoke job goes red instead of passing without testing anything. The
// workflow only runs this for environments starting Preview or Production,
// so one this script can't parse fails too.
const fs = require('fs');
const { sites } = require('../sites.json');

const repo = process.env.GITHUB_REPOSITORY;
const envName = process.env.DEPLOY_ENVIRONMENT || '';
const deployUrl = process.env.DEPLOY_URL || '';
const [kindRaw = '', projectRaw = ''] = envName.split(/\s+[–-]\s+/);
const kind = kindRaw.trim().toLowerCase();
const project = projectRaw.trim();
// Anything named like production counts as production, so a name this can't
// parse still opens a freeze-updates issue.
const production = /^production/i.test(envName.trim());

function write(lines) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
}
// Escaped as workflow commands require, so a name can't add commands of its own.
const escape = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
function fail(message) {
  console.log(`::error title=Smoke test site not resolved::${escape(message)}`);
  // Keep production set so a failed production deployment still opens an issue.
  write(['name=', `production=${production}`]);
  process.exit(1);
}

if (kind !== 'preview' && kind !== 'production') {
  fail(`Can't parse deployment environment "${envName}" (expected "Preview", "Production" or "<kind> – <project>").`);
}

// Only this repository's sites: a policy copied from another repository and
// not edited matches nothing, instead of testing that repository's site.
const mine = sites.filter((s) => s.repo === repo);
let site;
if (project) {
  site = mine.find((s) => s.project === project);
} else if (mine.length === 1) {
  site = mine[0];
}

if (!site) {
  fail(
    `Deployment "${envName}" matches no site for ${repo} in .github/sites.json ` +
      `(sites here: ${mine.map((s) => s.project).join(', ') || 'none'}). Add it, or fix its project.`,
  );
}
if (!production && !site.bypassSecret) fail(`Site ${site.name} has no bypassSecret, so its previews can't be tested.`);
if (!production && !deployUrl) fail(`Preview deployment "${envName}" has no URL.`);
let previewOrigin = '';
if (!production) {
  // The bypass token is sent here, so it must be a Vercel preview of this
  // site's project: https, a name under vercel.app that starts with the
  // project's name, no credentials or port. Only its origin is used.
  try {
    const u = new URL(deployUrl);
    const plain = u.protocol === 'https:' && !u.username && !u.password && !u.port && !/\s/.test(deployUrl);
    const ofProject = u.hostname.startsWith(`${String(site.project).toLowerCase()}-`);
    if (plain && ofProject && /^[a-z0-9][a-z0-9-]*\.vercel\.app$/.test(u.hostname)) previewOrigin = u.origin;
  } catch {
    // not a URL: previewOrigin stays empty
  }
  if (!previewOrigin) fail(`Preview deployment "${envName}" has a URL that isn't an https *.vercel.app address of the project ${site.project}.`);
}

write([
  `name=${site.name}`,
  // Production is tested on the public domain, which needs no bypass token.
  `base_url=${production ? site.url : previewOrigin}`,
  `secret=${production ? '' : site.bypassSecret}`,
  // The test user signs in on production too, so these do not depend on it.
  `email_secret=${(site.signIn && site.signIn.emailSecret) || ''}`,
  `password_secret=${(site.signIn && site.signIn.passwordSecret) || ''}`,
  `production=${production}`,
]);
console.log(escape(`Deployment "${envName}" -> site ${site.name} (${production ? 'production' : 'preview'})`));
