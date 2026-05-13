/**
 * One-time Ring authentication.
 *
 * Usage: `npm run auth`
 *
 * Ring requires email + password + a 2FA code (SMS or email). This script
 * walks you through the flow, then writes the resulting refresh token to .env.
 * After this runs once, the dashboard reads RING_REFRESH_TOKEN from .env and
 * never needs your password again.
 */
const readline = require('readline');
const fs = require('fs');
const path = require('path');

const ENV_PATH = path.join(__dirname, '..', '.env');
const ENV_EXAMPLE_PATH = path.join(__dirname, '..', '.env.example');

// Allow ring-client-api to be imported either as `RingRestClient` directly
// (older versions) or via the rest-client sub-path (newer versions).
let RingRestClient;
try {
  // newer versions
  RingRestClient = require('ring-client-api').RingRestClient;
  if (!RingRestClient) throw new Error('not exported');
} catch {
  try {
    RingRestClient = require('ring-client-api/lib/rest-client').RingRestClient;
  } catch {
    RingRestClient = require('ring-client-api/rest-client').RingRestClient;
  }
}

function prompt(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (hidden) {
      // Best-effort: mute stdout while user types the password.
      const writeOriginal = rl._writeToOutput?.bind(rl);
      rl._writeToOutput = function (chunk) {
        if (chunk && chunk.includes(question)) return writeOriginal(chunk);
        // suppress
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

function ensureEnvFile() {
  if (!fs.existsSync(ENV_PATH) && fs.existsSync(ENV_EXAMPLE_PATH)) {
    fs.copyFileSync(ENV_EXAMPLE_PATH, ENV_PATH);
    fs.chmodSync(ENV_PATH, 0o600);
    console.log('Created .env from .env.example');
  } else if (!fs.existsSync(ENV_PATH)) {
    fs.writeFileSync(ENV_PATH, '', { mode: 0o600 });
  }
}

function writeRefreshToken(token) {
  ensureEnvFile();
  let body = fs.readFileSync(ENV_PATH, 'utf8');
  const line = `RING_REFRESH_TOKEN=${token}`;
  if (/^RING_REFRESH_TOKEN=.*$/m.test(body)) {
    body = body.replace(/^RING_REFRESH_TOKEN=.*$/m, line);
  } else {
    if (!body.endsWith('\n')) body += '\n';
    body += line + '\n';
  }
  fs.writeFileSync(ENV_PATH, body, { mode: 0o600 });
}

async function main() {
  console.log('');
  console.log('================================================');
  console.log('  Ring Authentication Setup');
  console.log('================================================');
  console.log('');
  console.log('You will be asked for your Ring email, password, and a 2FA code.');
  console.log('None of these are stored — only a refresh token is saved to .env.');
  console.log('');

  const email = await prompt('Ring email: ');
  if (!email) { console.error('No email provided.'); process.exit(1); }
  const password = await prompt('Ring password: ', { hidden: true });
  if (!password) { console.error('No password provided.'); process.exit(1); }

  const restClient = new RingRestClient({ email, password });

  // First attempt: request auth. If Ring needs 2FA, it will throw and a code
  // will be sent to the user via SMS/email. The exact error name varies a bit
  // across ring-client-api versions, so we match on multiple signals.
  let need2fa = false;
  try {
    if (typeof restClient.getCurrentAuth === 'function') {
      await restClient.getCurrentAuth();
    } else if (typeof restClient.getAuth === 'function') {
      await restClient.getAuth();
    } else {
      throw new Error('ring-client-api: no getCurrentAuth/getAuth method found.');
    }
  } catch (err) {
    const msg = (err && (err.message || err.toString())) || '';
    const name = (err && err.name) || '';
    if (
      /2fa|second.?factor|verification.code|tfa/i.test(msg) ||
      /2fa|Auth2fa/i.test(name) ||
      err.code === 'NEEDS_2FA'
    ) {
      need2fa = true;
    } else {
      console.error('\nAuthentication failed:', msg);
      console.error('\nIf this looks like a library issue, try the fallback path:');
      console.error('  npx -p ring-client-api ring-auth-cli');
      console.error('Then copy the printed refresh token into .env as RING_REFRESH_TOKEN=…');
      process.exit(1);
    }
  }

  if (need2fa) {
    console.log('\nA 2-factor code was just sent to you (SMS or email).');
    const code = await prompt('Enter the 2FA code: ');
    try {
      await restClient.getAuth(code);
    } catch (err) {
      console.error('\n2FA verification failed:', err.message || err);
      process.exit(1);
    }
  }

  const refreshToken = restClient.refreshToken;
  if (!refreshToken) {
    console.error('\nNo refresh token returned by Ring. Try the fallback CLI:');
    console.error('  npx -p ring-client-api ring-auth-cli');
    process.exit(1);
  }

  writeRefreshToken(refreshToken);
  console.log('');
  console.log('Success. Refresh token saved to .env.');
  console.log('You can now start the dashboard with `npm start`.');
}

main().catch((err) => {
  console.error('\nUnexpected error:', err && err.stack ? err.stack : err);
  process.exit(1);
});
