#!/usr/bin/env node
// Checks the Linux `agy` launcher (issue #167): it has to add read-only rules
// for the Nix store to the saved agy settings, keep everything else in that
// file, and hand its arguments to the binary unchanged.
//
//   node scripts/check-cli-launcher.mjs <CLI store path or result link>
//
// A sandboxed command needs a signed-in agy, which CI does not have. This
// runs a copy of bin/agy against a stub that prints its arguments, in
// throwaway home directories, and reads the settings file it leaves behind.
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { isDeepStrictEqual } from 'util';

const SYSTEM_PATHS = ['/nix/store', '/nix/var/nix/profiles', '/run/current-system'];
const SETTINGS = '.gemini/antigravity-cli/settings.json';

function fail(message) {
  throw new Error(`CLI launcher: ${message}`);
}

// Runs the launcher copy with `home` as HOME. Returns the arguments the stub
// received and what the launcher wrote to stderr.
function launch(copy, home, args = []) {
  const res = spawnSync(copy, args, { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
  if (res.error) fail(`could not run ${copy}: ${res.error.message}`);
  if (res.status !== 0) fail(`exit status ${res.status} with HOME=${home}: ${res.stderr}`);
  return { received: res.stdout.split('\n').slice(0, -1), stderr: res.stderr };
}

function expectForwarded(received, args, what) {
  if (JSON.stringify(received) !== JSON.stringify(args)) {
    fail(`${what}: the binary received ${JSON.stringify(received)}, expected ${JSON.stringify(args)}`);
  }
}

function readSettings(home) {
  const file = path.join(home, SETTINGS);
  if (!fs.existsSync(file)) fail(`${file} was not written`);
  const text = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    fail(`${file} is not valid JSON (${err.message}): ${text}`);
  }
}

function writeSettings(home, text) {
  const file = path.join(home, SETTINGS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function expectStoreRule(settings, what) {
  const allow = settings?.permissions?.allow;
  if (!Array.isArray(allow) || !allow.includes('read_file(/nix/store)')) {
    fail(`${what}: read_file(/nix/store) is missing from permissions.allow: ${JSON.stringify(settings)}`);
  }
  if (new Set(allow).size !== allow.length) fail(`${what}: permissions.allow has duplicates: ${JSON.stringify(allow)}`);
  return allow;
}

// The file must stay byte for byte as it was, with a warning on stderr.
function expectLeftAlone(copy, home, text, what) {
  const file = writeSettings(home, text);
  const { received, stderr } = launch(copy, home, ['x']);
  expectForwarded(received, ['x'], what);
  if (fs.readFileSync(file, 'utf8') !== text) fail(`${what}: ${file} was changed to ${fs.readFileSync(file, 'utf8')}`);
  if (!stderr.includes('sandboxed commands will fail')) fail(`${what}: no warning on stderr: "${stderr}"`);
}

export function checkCliLauncher(cliOut) {
  const root = fs.realpathSync(cliOut);
  const launcher = path.join(root, 'bin/agy');
  const binary = path.join(root, 'libexec/agy');
  if (!fs.existsSync(binary)) {
    fail(`${binary} is missing, so bin/agy is the bare binary and agy's terminal sandbox cannot see /nix/store (issue #167)`);
  }
  const launcherText = fs.readFileSync(launcher, 'utf8');
  if (!launcherText.startsWith('#!')) fail(`${launcher} is not a script`);
  if (launcherText.split(`"${binary}"`).length !== 2) fail(`${launcher} does not name ${binary} exactly once`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launcher-'));
  try {
    const stub = path.join(tmp, 'stub');
    fs.writeFileSync(stub, '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n', { mode: 0o755 });
    const copy = path.join(tmp, 'agy');
    fs.writeFileSync(copy, launcherText.replace(`"${binary}"`, `"${stub}"`), { mode: 0o755 });
    const newHome = (name) => {
      const home = path.join(tmp, name);
      fs.mkdirSync(home);
      return home;
    };

    // A first start, in a home with the profile links a `nix profile` user has.
    const home = newHome('home');
    const profiles = path.join(home, '.local/state/nix/profiles');
    fs.mkdirSync(profiles, { recursive: true });
    fs.symlinkSync(profiles, path.join(home, '.nix-profile'));
    const userArgs = ['--settings', '{"model":"x"}', 'mcp', 'list', 'two words'];
    const first = launch(copy, home, userArgs);
    expectForwarded(first.received, userArgs, 'first start');
    const allow = expectStoreRule(readSettings(home), 'first start');
    for (const p of SYSTEM_PATHS) {
      const expected = fs.existsSync(p);
      if (allow.includes(`read_file(${p})`) !== expected) {
        fail(`read_file(${p}) is ${expected ? 'missing from' : 'present in'} permissions.allow although the path ${expected ? 'exists' : 'does not exist'}: ${JSON.stringify(allow)}`);
      }
    }
    for (const p of [path.join(home, '.nix-profile'), profiles]) {
      if (!allow.includes(`read_file(${p})`)) fail(`read_file(${p}) is missing from permissions.allow: ${JSON.stringify(allow)}`);
    }
    if (!first.stderr.includes(path.join(home, SETTINGS))) fail(`first start: stderr does not name the file it changed: "${first.stderr}"`);
    const settingsFile = path.join(home, SETTINGS);
    if ((fs.statSync(settingsFile).mode & 0o077) !== 0) fail(`${settingsFile} is readable by other users`);

    // A second start changes nothing and says nothing.
    const before = fs.readFileSync(settingsFile, 'utf8');
    const inode = fs.statSync(settingsFile).ino;
    const second = launch(copy, home, userArgs);
    expectForwarded(second.received, userArgs, 'second start');
    if (fs.readFileSync(settingsFile, 'utf8') !== before || fs.statSync(settingsFile).ino !== inode) {
      fail(`second start rewrote ${settingsFile}`);
    }
    if (second.stderr !== '') fail(`second start wrote to stderr: "${second.stderr}"`);

    // Saved settings keep every key and rule; the new rules come after the user's.
    const saved = {
      model: 'x',
      permissions: {
        allow: ['command(git status)', 'read_file(/nix/store)'],
        deny: ['read_file(/secret)'],
        ask: ['command(git push)'],
      },
      trustedWorkspaces: ['/w'],
    };
    const savedHome = newHome('saved');
    writeSettings(savedHome, JSON.stringify(saved));
    launch(copy, savedHome);
    const merged = readSettings(savedHome);
    const mergedAllow = expectStoreRule(merged, 'saved settings');
    if (JSON.stringify(mergedAllow.slice(0, 2)) !== JSON.stringify(saved.permissions.allow)) {
      fail(`saved settings: the user's allow rules are not kept first: ${JSON.stringify(mergedAllow)}`);
    }
    if (mergedAllow.length <= 2) fail(`saved settings: no rule was added: ${JSON.stringify(mergedAllow)}`);
    const rest = (s) => ({ ...s, permissions: { ...s.permissions, allow: null } });
    if (!isDeepStrictEqual(rest(merged), rest(saved))) fail(`saved settings: other keys changed: ${JSON.stringify(merged)}`);

    // agy accepts a settings file with a UTF-8 byte order mark.
    const bomHome = newHome('bom');
    writeSettings(bomHome, '﻿{"model":"x"}\n');
    launch(copy, bomHome);
    const bom = readSettings(bomHome);
    expectStoreRule(bom, 'byte order mark');
    if (bom.model !== 'x') fail(`byte order mark: other keys changed: ${JSON.stringify(bom)}`);

    // A symlinked settings file is written through, not replaced.
    const linkHome = newHome('link');
    const linkTarget = path.join(tmp, 'dotfiles-settings.json');
    fs.writeFileSync(linkTarget, '{}');
    fs.mkdirSync(path.dirname(path.join(linkHome, SETTINGS)), { recursive: true });
    fs.symlinkSync(linkTarget, path.join(linkHome, SETTINGS));
    launch(copy, linkHome);
    if (!fs.lstatSync(path.join(linkHome, SETTINGS)).isSymbolicLink()) fail('symlinked settings: the link was replaced by a file');
    expectStoreRule(JSON.parse(fs.readFileSync(linkTarget, 'utf8')), 'symlinked settings');

    // A file the launcher cannot interpret is left alone, with a warning.
    expectLeftAlone(copy, newHome('malformed'), '{"permissions":', 'malformed settings');
    expectLeftAlone(copy, newHome('not-a-list'), '{"permissions":{"allow":"read_file(/x)"}}', 'permissions.allow that is not a list');

    // So is a settings directory it cannot write to (root can write anywhere).
    if (process.getuid() !== 0) {
      const lockedHome = newHome('locked');
      const lockedDir = path.dirname(path.join(lockedHome, SETTINGS));
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.chmodSync(lockedDir, 0o555);
      try {
        const locked = launch(copy, lockedHome, ['x']);
        expectForwarded(locked.received, ['x'], 'read-only settings directory');
        if (!locked.stderr.includes('sandboxed commands will fail')) fail(`read-only settings directory: no warning on stderr: "${locked.stderr}"`);
        if (fs.readdirSync(lockedDir).length !== 0) fail(`read-only settings directory: left ${fs.readdirSync(lockedDir)} behind`);
      } finally {
        fs.chmodSync(lockedDir, 0o755);
      }
    }

    // A home whose path the rule syntax cannot express gets the system rules only.
    const oddHome = newHome('ho"me (1)');
    fs.mkdirSync(path.join(oddHome, '.local/state/nix/profiles'), { recursive: true });
    launch(copy, oddHome);
    const oddAllow = expectStoreRule(readSettings(oddHome), 'home path with quotes and parentheses');
    if (oddAllow.some((rule) => rule.includes(oddHome))) fail(`a rule carries a path with parentheses: ${JSON.stringify(oddAllow)}`);

    // Without a home directory there is nothing to write, and nothing to say.
    const missingHome = path.join(tmp, 'missing');
    const missing = launch(copy, missingHome, ['--version']);
    expectForwarded(missing.received, ['--version'], 'missing home');
    if (fs.existsSync(missingHome) || missing.stderr !== '') fail(`missing home: wrote ${fs.existsSync(missingHome) ? 'files' : `"${missing.stderr}" to stderr`}`);

    return allow;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (!target) {
    console.error('usage: node scripts/check-cli-launcher.mjs <CLI store path or result link>');
    process.exit(2);
  }
  try {
    const allow = checkCliLauncher(target);
    console.log(`ok: bin/agy saves ${allow.length} read-only rules, keeps the user's settings and forwards its arguments unchanged`);
  } catch (err) {
    console.error(`FAIL: ${err.message}`);
    process.exit(1);
  }
}
