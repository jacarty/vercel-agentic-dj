// Maps a Vercel deployment_status event to a site in sites.json.
// Vercel names GitHub environments "Preview – <project>" / "Production – <project>".
// Writes name, base_url, secret and production to $GITHUB_OUTPUT; writes
// nothing (name='') when the deployment is not for a site we test.
const fs = require('fs');
const { sites } = require('../sites.json');

const envName = process.env.DEPLOY_ENVIRONMENT || '';
const deployUrl = process.env.DEPLOY_URL || '';
const [kind = '', project = ''] = envName.split(/\s+[–-]\s+/);
const production = kind.trim().toLowerCase() === 'production';
const site = sites.find(
  (s) => s.vercelProject === project.trim() && s.repo === process.env.GITHUB_REPOSITORY,
);

const out = [];
if (site && (production || (site.bypassSecret && deployUrl))) {
  out.push(`name=${site.name}`);
  // Production is tested on the public domain, which needs no bypass token.
  out.push(`base_url=${production ? site.url : deployUrl}`);
  out.push(`secret=${production ? '' : site.bypassSecret}`);
  out.push(`production=${production}`);
  console.log(`Deployment "${envName}" -> site ${site.name} (${production ? 'production' : 'preview'})`);
} else {
  out.push('name=');
  console.log(`Deployment "${envName}" is not a site tested from this repo; skipping.`);
}
fs.appendFileSync(process.env.GITHUB_OUTPUT, out.join('\n') + '\n');
