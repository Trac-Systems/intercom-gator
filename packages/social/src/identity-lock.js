import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadOrCreateSwarmKeyPair, replaceSharedSwarmKeyPair } from '@gator/net/src/keys.js';

/** Per-user lock directory: $GATOR_IDENTITY_LOCKS or ~/.intercom-locks. */
export function identityLockDir(env = process.env) {
  return resolve(env.GATOR_IDENTITY_LOCKS || join(homedir(), '.intercom-locks'));
}

export function ensureIdentityLockDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.platform !== 'win32' &&
      ((stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())))) {
    throw new Error('Identity lock directory must be a private directory of this user (chmod 700): ' + dir);
  }
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  // Only ESRCH proves the process has exited. A denied or inconclusive
  // Windows process query must leave the recorded owner's lock in place.
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

const held = new Map();

function editLocks(dir, fn) {
  // OS-released lock around the read/reclaim/write sequence. Competing stale-lock takers cannot
  // remove a new owner's record, and nobody reads a record in the middle of its initial write.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(dir, 'swarm-locks.db'));
  try {
    db.exec('PRAGMA busy_timeout=2500; BEGIN EXCLUSIVE');
    return fn();
  } finally { db.close(); }
}

function ownerApp(owner) {
  const name = owner.app ?? owner.harness;
  if (name === 'gator' || name === 'Gator') return 'Gator';
  if (name === 'rocket' || name === 'Rocket' || name === 'gator-social (rocket)') return 'Rocket';
  return typeof name === 'string' && name.startsWith('gator-social') ? 'gator-social' : 'another app';
}

class SwarmKeyInUse extends Error {
  constructor(owner) {
    const app = ownerApp(owner);
    super(`This network key is already in use by ${app} (pid ${owner.pid}${owner.dataDir ? ', data ' + owner.dataDir : ''}).`);
    this.app = app;
  }
}

/** Claim one local Hyperswarm public key. Stale records can be taken over. Returns a release function. */
export function lockSwarmKey(publicKey, { dir = identityLockDir(), app = 'gator-social', dataDir = '', isAlive = processAlive } = {}) {
  if (typeof publicKey !== 'string' || !/^[a-f0-9]{64}$/.test(publicKey)) throw new TypeError('Expected a public key');
  dir = resolve(dir);
  ensureIdentityLockDir(dir);
  const file = join(dir, createHash('sha256').update('intercom-gator/identity-lock/v1\n' + publicKey).digest('hex').slice(0, 32) + '.lock');
  if (held.has(file)) throw new SwarmKeyInUse(held.get(file));
  const owner = { pid: process.pid, app, dataDir, since: Date.now(), token: randomBytes(12).toString('hex') };
  editLocks(dir, () => {
    let other;
    try { other = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    if (other && isAlive(other.pid)) throw new SwarmKeyInUse(other);
    rmSync(file, { force: true });
    writeFileSync(file, JSON.stringify(owner) + '\n', { flag: 'wx', mode: 0o600 });
  });
  held.set(file, owner);
  return () => {
    if (held.get(file) !== owner) return;
    editLocks(dir, () => {
      try { if (JSON.parse(readFileSync(file, 'utf8')).token === owner.token) rmSync(file, { force: true }); }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    });
    held.delete(file);
  };
}

/** Load and claim a data directory's transport key, separating a copied key from its live owner. */
export function claimSwarmKey(dataDir, options) {
  const lockOptions = { ...options, dataDir };
  const keyPair = loadOrCreateSwarmKeyPair(dataDir);
  try {
    return { keyPair, release: lockSwarmKey(keyPair.publicKey.toString('hex'), lockOptions) };
  } catch (error) {
    if (!(error instanceof SwarmKeyInUse)) throw error;
    const replacement = replaceSharedSwarmKeyPair(dataDir);
    const release = lockSwarmKey(replacement.publicKey.toString('hex'), lockOptions);
    return { keyPair: replacement, release, warning: `This app's network key was in use by ${error.app}; it now uses its own.` };
  }
}

/** Claim a supplied transport, replacing it only if it loaded this data directory's copied key. */
export async function claimCustomSwarmKey(transport, options) {
  try {
    return { transport, release: lockSwarmKey(transport.swarmPublicKey, options) };
  } catch (error) {
    if (!(error instanceof SwarmKeyInUse) || transport.swarmKeyDataDir !== resolve(options.dataDir) ||
        typeof transport.withSwarmKeyPair !== 'function') throw error;
  }
  const claim = claimSwarmKey(options.dataDir, options);
  if (claim.keyPair.publicKey.toString('hex') === transport.swarmPublicKey) return { ...claim, transport };
  try {
    await transport.close();
    return { ...claim, transport: transport.withSwarmKeyPair(claim.keyPair) };
  } catch (error) {
    claim.release();
    throw error;
  }
}
