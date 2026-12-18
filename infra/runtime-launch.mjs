import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const service = process.env.SERVICE;
const target = service === 'migrate' ? process.env.MIGRATION_TARGET : service;
const database = target === 'worker' ? 'execution' : target;
const host = process.env.DATABASE_HOST;
const sslMode = host === '127.0.0.1' ? 'disable' : 'verify-full';
const connection = (user, password, name) => {
  if (!password || !host) throw new Error('Database host and secret password are required');
  return `postgresql://${user}:${encodeURIComponent(password)}@${host}:5432/${name}?sslmode=${sslMode}`;
};

async function launch() {
if (process.env.BOOTSTRAP_DATABASES === 'true') {
  const { createRequire } = await import('node:module');
  const { Client } = createRequire(resolve('package.json'))('pg');
  const ca = process.env.DATABASE_SSL_CA_PEM
    || (process.env.DATABASE_SSL_CA_FILE ? readFileSync(process.env.DATABASE_SSL_CA_FILE, 'utf8') : undefined);
  if (host !== '127.0.0.1' && !ca) throw new Error('Verified database CA is required');
  const clientFor = (name) => new Client({
    host, port: 5432, database: name,
    user: process.env.DATABASE_ADMIN_USER || 'octopiadmin',
    password: process.env.DATABASE_ADMIN_PASSWORD,
    ssl: host === '127.0.0.1' ? false : { ca, rejectUnauthorized: true },
  });
  const quote = (value) => `'${value.replaceAll("'", "''")}'`;
  const admin = clientFor('postgres');
  await admin.connect();
  try {
    for (const name of ['workspace', 'execution']) {
      const password = process.env[`${name.toUpperCase()}_PASSWORD`];
      if (!password) throw new Error(`Missing ${name} password secret`);
      const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [name]);
      if (!exists.rowCount) await admin.query(`CREATE ROLE ${name} LOGIN`);
      await admin.query(`ALTER ROLE ${name} PASSWORD ${quote(password)}`);
      const adminUser = process.env.DATABASE_ADMIN_USER || 'octopiadmin';
      if (!/^[a-z][a-z0-9_]*$/.test(adminUser)) throw new Error('Invalid bootstrap administrator name');
      await admin.query(`GRANT ${name} TO ${adminUser}`);
      const db = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [name]);
      if (!db.rowCount) await admin.query(`CREATE DATABASE ${name} OWNER ${name}`);
      await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
      await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${name}`);
      const owner = clientFor(name);
      await owner.connect();
      try {
        await owner.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
        await owner.query(`GRANT ALL ON SCHEMA public TO ${name}`);
      } finally { await owner.end(); }
    }
    console.log('Database ownership initialized; run both migrations before releasing services.');
  } finally { await admin.end(); }
} else {
  if (['workspace', 'execution'].includes(database)) {
    process.env[`${database.toUpperCase()}_DATABASE_URL`] = connection(database, process.env.DATABASE_PASSWORD, database);
  }
  await import(pathToFileURL(resolve('dist', 'telemetry.js')).href);
  const { startService } = await import(pathToFileURL(resolve('dist', 'platform', 'index.js')).href);
  await startService();
}
}
try { await launch(); }
finally {
  if (process.env.SHUTDOWN_CLOUD_SQL_PROXY === 'true') {
    await fetch('http://127.0.0.1:9091/quitquitquit', { method: 'POST', signal: AbortSignal.timeout(5000) });
  }
}
