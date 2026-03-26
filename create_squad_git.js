#!/usr/bin/env node
'use strict';

/**
 * create_squad_git.js
 *
 * Modes:
 *   node create_squad_git.js <squad-name> [user1 user2 ...]
 *       Create a new squad: GitHub team, folder, CI/CD workflow, CODEOWNERS entry, git commit.
 *
 *   node create_squad_git.js --sync
 *       Backfill: scan squads/ and create any missing workflow files + CODEOWNERS entries,
 *       then commit. Safe to run on repos that already have squads without CI/CD files.
 *
 * NPM usage:
 *   npm run create-squad -- <squad-name> [user1 user2 ...]
 *   npm run create-squad:sync
 *
 * Required env vars (only for GitHub team/member operations):
 *   GITHUB_TOKEN  – personal access token with org:write + repo scopes
 *   GITHUB_ORG    – GitHub organisation name
 *
 * Required GitHub repository secrets (for the deploy job):
 *   SERVER_HOST       – hostname or IP of your server
 *   SERVER_USER       – SSH user on that server
 *   SSH_PRIVATE_KEY   – private key whose public key is authorised on the server
 *   SERVER_PATH       – absolute path of the repo clone on the server
 */

const https = require('https');
const fs    = require('fs');
const path  = require('path');
const { execSync } = require('child_process');

// ─── CLI args ────────────────────────────────────────────────────────────────
const [, , firstArg, ...rest] = process.argv;

if (!firstArg) {
  console.error(
    'Usage:\n' +
    '  node create_squad_git.js <squad-name> [user1 user2 ...]\n' +
    '  node create_squad_git.js --sync\n' +
    '  npm run create-squad -- <squad-name> [user1 user2 ...]\n' +
    '  npm run create-squad:sync'
  );
  process.exit(1);
}

const IS_SYNC   = firstArg === '--sync';
const squadName = IS_SYNC ? null : firstArg;
const members   = IS_SYNC ? [] : rest;

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_ORG   = process.env.GITHUB_ORG;
const ROOT         = __dirname;

// ─── Workflow template ───────────────────────────────────────────────────────
function buildWorkflow(name) {
  return (
    `name: ${name} CI/CD\n` +
    `\n` +
    `on:\n` +
    `  push:\n` +
    `    branches: [main, master]\n` +
    `    paths:\n` +
    `      - 'squads/${name}/**'\n` +
    `  pull_request:\n` +
    `    paths:\n` +
    `      - 'squads/${name}/**'\n` +
    `\n` +
    `jobs:\n` +
    `  build:\n` +
    `    runs-on: ubuntu-latest\n` +
    `    steps:\n` +
    `      - uses: actions/checkout@v4\n` +
    `      - uses: actions/setup-node@v4\n` +
    `        with:\n` +
    `          node-version: '20'\n` +
    `      - name: Install\n` +
    `        run: npm install\n` +
    `        working-directory: squads/${name}\n` +
    `      - name: Test\n` +
    `        run: npm test\n` +
    `        working-directory: squads/${name}\n` +
    `\n` +
    `  deploy:\n` +
    `    runs-on: ubuntu-latest\n` +
    `    needs: build\n` +
    `    # Only deploy on push to main/master (not on PRs)\n` +
    `    if: github.event_name == 'push'\n` +
    `    steps:\n` +
    `      - uses: actions/checkout@v4\n` +
    `      - name: Deploy ${name} to server\n` +
    `        uses: appleboy/ssh-action@v1.0.3\n` +
    `        with:\n` +
    `          host: \${{ secrets.SERVER_HOST }}\n` +
    `          username: \${{ secrets.SERVER_USER }}\n` +
    `          key: \${{ secrets.SSH_PRIVATE_KEY }}\n` +
    `          script: |\n` +
    `            cd \${{ secrets.SERVER_PATH }}/squads/${name}\n` +
    `            git pull origin main\n` +
    `            npm install --production\n` +
    `            pm2 restart ${name} || pm2 start index.js --name ${name}\n`
  );
}

// ─── GitHub REST helper (no external deps) ───────────────────────────────────
function ghRequest(method, endpoint, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        hostname: 'api.github.com',
        path: endpoint,
        method,
        headers: {
          Authorization: `Bearer ${GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'monorepo-squad-creator',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(payload && {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          }),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null })
        );
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ─── Git helper ──────────────────────────────────────────────────────────────
function git(cmd) {
  execSync(`git ${cmd}`, { cwd: ROOT, stdio: 'inherit' });
}

// ─── Shared: ensure workflow + CODEOWNERS entry exist for a squad ─────────────
function ensureWorkflow(name) {
  const workflowDir  = path.join(ROOT, '.github', 'workflows');
  const workflowPath = path.join(workflowDir, `${name}.yml`);
  fs.mkdirSync(workflowDir, { recursive: true });
  if (!fs.existsSync(workflowPath)) {
    fs.writeFileSync(workflowPath, buildWorkflow(name));
    console.log(`     Created workflow: .github/workflows/${name}.yml`);
    return true;
  }
  console.log(`     Workflow already exists: .github/workflows/${name}.yml`);
  return false;
}

function assertMandatoryFiles(name) {
  const requiredFiles = [
    path.join(ROOT, 'squads', name, 'package.json'),
    path.join(ROOT, 'squads', name, 'index.js'),
    path.join(ROOT, '.github', 'workflows', `${name}.yml`),
  ];

  const missingFiles = requiredFiles.filter((filePath) => !fs.existsSync(filePath));
  if (missingFiles.length > 0) {
    throw new Error(`Mandatory squad files are missing: ${missingFiles.join(', ')}`);
  }
}

function ensureCodeowners(name) {
  const codeownersPath = path.join(ROOT, '.github', 'CODEOWNERS');
  const entry    = `squads/${name}/ @${GITHUB_ORG || 'org'}/${name}\n`;
  const existing = fs.existsSync(codeownersPath) ? fs.readFileSync(codeownersPath, 'utf8') : '';
  if (!existing.includes(`squads/${name}/`)) {
    fs.appendFileSync(codeownersPath, entry);
    console.log(`     Appended CODEOWNERS entry for squads/${name}/`);
    return true;
  }
  console.log(`     CODEOWNERS entry already exists for squads/${name}/`);
  return false;
}

// ─── Mode: --sync (backfill existing squads) ─────────────────────────────────
async function sync() {
  console.log('\n→ Sync mode: backfilling missing CI/CD files for existing squads\n');
  const squadsDir = path.join(ROOT, 'squads');

  if (!fs.existsSync(squadsDir)) {
    console.log('  No squads/ directory found. Nothing to sync.');
    return;
  }

  const squads = fs.readdirSync(squadsDir).filter((d) =>
    fs.statSync(path.join(squadsDir, d)).isDirectory()
  );

  if (squads.length === 0) {
    console.log('  squads/ is empty. Nothing to sync.');
    return;
  }

  let changed = false;
  for (const name of squads) {
    console.log(`  [squad] ${name}`);
    const w = ensureWorkflow(name);
    const c = ensureCodeowners(name);
    if (w || c) changed = true;
  }

  if (changed) {
    git('add .');
    git('commit -m "ci: backfill missing CI/CD workflows and CODEOWNERS entries"');
    console.log('\n✓ Sync complete — changes committed.\n');
  } else {
    console.log('\n✓ Sync complete — everything was already up to date.\n');
  }
}

// ─── Mode: create new squad ───────────────────────────────────────────────────
async function main() {
  console.log(`\n→ Creating squad: ${squadName}\n`);

  // 1. Create GitHub team & add members
  if (GITHUB_TOKEN && GITHUB_ORG) {
    console.log('[1/5] Creating GitHub team…');
    const { status, body: team } = await ghRequest(
      'POST',
      `/orgs/${GITHUB_ORG}/teams`,
      { name: squadName, description: `${squadName} team`, privacy: 'closed' }
    );

    if (status === 422) {
      console.warn(`     Team "${squadName}" already exists, skipping creation.`);
    } else {
      console.log(`     Team created: ${team.name} (slug: ${team.slug})`);
    }

    const teamSlug = (team && team.slug) || squadName;

    console.log('[2/5] Adding members…');
    for (const user of members) {
      await ghRequest(
        'PUT',
        `/orgs/${GITHUB_ORG}/teams/${teamSlug}/memberships/${user}`,
        { role: 'member' }
      );
      console.log(`     Added: ${user}`);
    }
  } else {
    console.log('[1/5] GITHUB_TOKEN / GITHUB_ORG not set — skipping GitHub team creation.');
    console.log('[2/5] Skipping member assignment.');
  }

  // 3. Create squad folder
  console.log('[3/5] Creating squad folder…');
  const squadDir = path.join(ROOT, 'squads', squadName);
  fs.mkdirSync(squadDir, { recursive: true });

  const pkgPath = path.join(squadDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(
      pkgPath,
      JSON.stringify(
        {
          name: squadName,
          version: '1.0.0',
          main: 'index.js',
          scripts: { start: 'node index.js', test: 'echo "No tests yet" && exit 0' },
        },
        null,
        2
      ) + '\n'
    );
  }

  const idxPath = path.join(squadDir, 'index.js');
  if (!fs.existsSync(idxPath)) {
    fs.writeFileSync(idxPath, `console.log('${squadName} service running');\n`);
  }

  console.log(`     Created: squads/${squadName}/`);

  // 4. Create CI/CD workflow
  console.log('[4/5] Creating CI/CD workflow…');
  ensureWorkflow(squadName);

  // 5. Update CODEOWNERS
  console.log('[5/5] Updating CODEOWNERS…');
  ensureCodeowners(squadName);

  assertMandatoryFiles(squadName);

  // Git commit
  git('add .');
  git(`commit -m "feat: add ${squadName} squad"`);

  console.log(`\n✓ Squad "${squadName}" created and committed successfully!\n`);
}

// ─── Dispatch ────────────────────────────────────────────────────────────────
(IS_SYNC ? sync() : main()).catch((err) => {
  console.error('\n✗ Error:', err.message || err);
  process.exit(1);
});
