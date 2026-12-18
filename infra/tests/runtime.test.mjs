import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';

const root = resolve(import.meta.dirname, '..', '.generated', `runtime-test-${process.pid}`);
mkdirSync(join(root, 'dist', 'platform'), { recursive: true });
mkdirSync(join(root, 'node_modules', 'pg'), { recursive: true });
writeFileSync(join(root, 'package.json'), '{"type":"module"}');
writeFileSync(join(root, 'dist', 'telemetry.js'), '');
writeFileSync(join(root, 'dist', 'platform', 'index.js'), `
import { writeFileSync } from 'node:fs';
export async function startService() {
writeFileSync(process.env.TEST_OUTPUT, JSON.stringify({
  workspace: process.env.WORKSPACE_DATABASE_URL, execution: process.env.EXECUTION_DATABASE_URL
})); }`);
writeFileSync(join(root, 'node_modules', 'pg', 'package.json'), '{"main":"index.cjs"}');
writeFileSync(join(root, 'node_modules', 'pg', 'index.cjs'), `
const fs = require('node:fs');
module.exports.Client = class {
  constructor(options) { this.options = options; }
  async connect() {
    fs.appendFileSync(process.env.TEST_OUTPUT, JSON.stringify({connection: this.options})+'\\n');
  }
  async query(sql) {
    fs.appendFileSync(process.env.TEST_OUTPUT, JSON.stringify({sql})+'\\n');
    return {rowCount: 0};
  }
  async end() {}
};`);
after(() => rmSync(root, { recursive: true, force: true }));
const source = readFileSync(resolve(import.meta.dirname, '..', 'runtime-launch.mjs'), 'utf8');

function run(environment, prefix = '') {
  const output = join(root, 'result.json');
  rmSync(output, { force: true });
  const env = { ...process.env };
  for (const name of ['WORKSPACE_DATABASE_URL', 'EXECUTION_DATABASE_URL', 'SHUTDOWN_CLOUD_SQL_PROXY',
    'BOOTSTRAP_DATABASES', 'DATABASE_SSL_CA_PEM', 'DATABASE_SSL_CA_FILE']) delete env[name];
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `${prefix};await import('data:text/javascript;base64,${Buffer.from(source).toString('base64')}')`], {
    cwd: root, env: { ...env, TEST_OUTPUT: output, ...environment }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes('not-a-real-password'), 'Never print credentials');
  return readFileSync(output, 'utf8');
}

test('only the owning database URL is injected, including worker and migration targets', () => {
  for (const [service, target, owner] of [
    ['workspace', '', 'workspace'], ['execution', '', 'execution'], ['worker', '', 'execution'],
    ['migrate', 'workspace', 'workspace'], ['migrate', 'execution', 'execution'],
  ]) {
    const result = JSON.parse(run({
      SERVICE: service, MIGRATION_TARGET: target, DATABASE_HOST: 'private.database.test',
      DATABASE_PASSWORD: 'not-a-real-password!@:/',
    }));
    const url = new URL(result[owner]);
    assert.equal(url.username, owner);
    assert.equal(decodeURIComponent(url.password), 'not-a-real-password!@:/');
    assert.equal(url.pathname, `/${owner}`);
    assert.equal(url.searchParams.get('sslmode'), 'verify-full');
    assert.equal(result[owner === 'workspace' ? 'execution' : 'workspace'], undefined);
  }
  for (const service of ['gateway', 'composition']) {
    assert.deepEqual(JSON.parse(run({ SERVICE: service })), {});
  }
});

test('Cloud SQL uses plaintext only on loopback and terminates its job sidecar', () => {
  const output = run({
    SERVICE: 'migrate', MIGRATION_TARGET: 'execution', DATABASE_HOST: '127.0.0.1',
    DATABASE_PASSWORD: 'not-a-real-password', SHUTDOWN_CLOUD_SQL_PROXY: 'true',
  }, `globalThis.fetch = async (url, init) => {
    if(url !== 'http://127.0.0.1:9091/quitquitquit' || init.method !== 'POST') throw Error('Wrong shutdown endpoint');
    const fs = await import('node:fs'); fs.appendFileSync(process.env.TEST_OUTPUT, '\\nproxy stopped'); return {};
  }`);
  assert.match(output, /sslmode=disable/);
  assert.match(output, /proxy stopped$/);
});

test('bootstrap isolates database ownership and safely quotes secret passwords with verified TLS', () => {
  const lines = run({
    SERVICE: 'migrate', BOOTSTRAP_DATABASES: 'true', DATABASE_HOST: 'private.database.test',
    DATABASE_ADMIN_PASSWORD: 'not-a-real-password', DATABASE_SSL_CA_PEM: 'test-ca',
    WORKSPACE_PASSWORD: "not-a-real-password'x", EXECUTION_PASSWORD: 'not-a-real-password',
  }).trim().split('\n').map(JSON.parse);
  const connections = lines.filter(value => value.connection).map(value => value.connection);
  assert.deepEqual(connections.map(value => value.database), ['postgres', 'workspace', 'execution']);
  assert.ok(connections.every(value => value.ssl.ca === 'test-ca' && value.ssl.rejectUnauthorized === true));
  const sql = lines.filter(value => value.sql).map(value => value.sql);
  assert.ok(sql.includes('CREATE DATABASE workspace OWNER workspace'));
  assert.ok(sql.includes('CREATE DATABASE execution OWNER execution'));
  assert.ok(sql.includes('REVOKE ALL ON DATABASE workspace FROM PUBLIC'));
  assert.ok(sql.includes('REVOKE ALL ON DATABASE execution FROM PUBLIC'));
  assert.ok(sql.includes("ALTER ROLE workspace PASSWORD 'not-a-real-password''x'"));
  assert.ok(sql.includes('GRANT workspace TO octopiadmin'));
});
