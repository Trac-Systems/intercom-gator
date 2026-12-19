import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import packageInfo from '../package.json' with { type: 'json' };
import { main } from '../src/cli.js';
import { httpClient } from '../src/client.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { fixture } from './fixtures.js';

const bin = fileURLToPath(new URL('../../../bin/gator.js', import.meta.url));
const exec = promisify(execFile);
const expected = homeRouter => ({ homeRouter, appliesAfterRestart: true });

test('the executable and MCP stdio read and write the same setting without a daemon', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'home-router-'));
  const data = join(dir, 'data'), file = join(data, 'config.json');
  const client = new Client({ name: 'home-router-test', version: '1' });
  t.after(async () => {
    try { await client.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const run = async (...args) => {
    const { stdout } = await exec(process.execPath, [bin, 'home-router', ...args, '--data', data], { timeout: 10000 });
    return JSON.parse(stdout);
  };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', '--data', data], stderr: 'pipe' }));
  assert.equal(client.getServerVersion().version, packageInfo.version);
  const call = (args = {}) => client.callTool({ name: 'home_router', arguments: args });
  const first = await call();
  assert.deepEqual(first.structuredContent, expected(false));
  assert.match(first.content[0].text, /off by default/);
  assert.deepEqual(await run(), expected(false));
  assert.equal(existsSync(data), false);
  assert.equal((await call({ enable: 'on' })).isError, true);
  await assert.rejects(run('yes'), /gator home-router/);
  assert.equal(existsSync(data), false);

  assert.deepEqual(await run('on'), expected(true));
  assert.deepEqual((await call()).structuredContent, expected(true));
  assert.deepEqual(await run('off'), expected(false));
  assert.doesNotMatch((await call()).content[0].text, /by default/);
  assert.deepEqual((await call({ enable: true })).structuredContent, expected(true));
  const off = await call({ enable: false });
  assert.deepEqual(off.structuredContent, expected(false));
  assert.match(off.content[0].text, /set to off.*after restart/);
  assert.deepEqual(await run(), expected(false));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).homeRouter, false);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('ordinary config saves preserve an answer written after settings were loaded', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'home-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { config } = loadConfig(dir);
  const file = join(dir, 'config.json');
  saveConfig(dir, { ...config, theme: 'dark' });
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')), 'homeRouter'), false);
  await main(['home-router', 'on', '--data', dir], { log: () => {} });
  assert.equal(loadConfig(dir).config.theme, 'dark');
  saveConfig(dir, { ...config, theme: 'light' });
  assert.equal(loadConfig(dir).homeRouter, true);
  assert.equal(loadConfig(dir).config.theme, 'light');
});

test('daemon startup applies the persisted mode and status reports the running value', async t => {
  const f = fixture(t), name = 'home-router', data = join(f.dir, name);
  const lines = [];
  const run = async (...args) => {
    await main([...args, '--data', data], { log: line => lines.push(line) });
    return JSON.parse(lines.pop());
  };
  const first = await f.start(name);
  assert.equal((await run('status')).network.homeRouter, false);
  assert.deepEqual(await run('home-router', 'on'), expected(true));
  assert.equal((await run('status')).network.homeRouter, false);
  await first.close();
  const restarted = await f.start(name);
  assert.equal((await run('status')).network.homeRouter, true);
  const agent = httpClient(restarted.dataDir), owner = httpClient(restarted.dataDir, { owner: true });
  assert.deepEqual(await run('home-router', 'off'), expected(false));
  await owner('PUT', '/settings', {}, { theme: 'light' });
  assert.equal((await agent('GET', '/network')).homeRouter, true);
  await restarted.close();
  await f.start(name);
  assert.equal((await run('status')).network.homeRouter, false);
});
