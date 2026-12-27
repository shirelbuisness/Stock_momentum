// Runs after `wrangler deploy` in Cloudflare Workers Builds. Creates the INTEGRATION_KEY secret
// (32 random bytes, base64) only if the Worker does not have one yet, so a redeploy never replaces it
// (replacing it would make every saved Moodle password and calendar link unreadable).
// The key is generated here and piped straight to wrangler; it is never printed.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const wrangler = ['wrangler'];
const out = execFileSync('npx', [...wrangler, 'secret', 'list', '--format', 'json'], { encoding: 'utf8' });
const list = JSON.parse(out.slice(out.indexOf('[')));  // skip any banner line before the JSON
if (list.some((s) => s.name === 'INTEGRATION_KEY')) {
  console.log('INTEGRATION_KEY already set; leaving it unchanged.');
} else {
  execFileSync('npx', [...wrangler, 'secret', 'put', 'INTEGRATION_KEY'], {
    input: randomBytes(32).toString('base64'),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  console.log('INTEGRATION_KEY created.');
}
