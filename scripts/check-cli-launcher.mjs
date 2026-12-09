#!/usr/bin/env node
// Checks that the Linux `agy` launcher hands the Nix store to agy's terminal
// sandbox (issue #167).
//
//   node scripts/check-cli-launcher.mjs <CLI store path or result link>
//
// A sandboxed command needs a signed-in agy, which CI does not have. This
// runs a copy of bin/agy against a stub that prints its arguments, and checks
// the --settings rules the launcher injects and the arguments it forwards.
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const SYSTEM_PATHS = ['/nix/store', '/nix/var/nix/profiles', '/run/current-system'];

function launcherArgs(launcherText, binary, tmp, home, args) {
  const stub = path.join(tmp, 'stub');
  fs.writeFileSync(stub, '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n', { mode: 0o755 });
  const copy = path.join(tmp, 'agy');
  fs.writeFileSync(copy, launcherText.replace(`"${binary}"`, `"${stub}"`), { mode: 0o755 });
  const out = execFileSync(copy, args, { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
  return out.split('\n').slice(0, -1);
}

function allowRules(received) {
  if (received[0] !== '--settings') {
    throw new Error(`CLI launcher: first argument is "${received[0]}", expected "--settings"`);
  }
  let settings;
  try {
    settings = JSON.parse(received[1]);
  } catch (err) {
    throw new Error(`CLI launcher: --settings is not valid JSON (${err.message}): ${received[1]}`);
  }
  const allow = settings?.permissions?.allow;
  if (!Array.isArray(allow)) throw new Error(`CLI launcher: --settings has no permissions.allow list: ${received[1]}`);
  return allow;
}

export function checkCliLauncher(cliOut) {
  const root = fs.realpathSync(cliOut);
  const launcher = path.join(root, 'bin/agy');
  const binary = path.join(root, 'libexec/agy');
  if (!fs.existsSync(binary)) {
    throw new Error(`CLI launcher: ${binary} is missing, so bin/agy is the bare binary and agy's terminal sandbox cannot see /nix/store (issue #167)`);
  }
  const launcherText = fs.readFileSync(launcher, 'utf8');
  if (!launcherText.startsWith('#!')) throw new Error(`CLI launcher: ${launcher} is not a script`);
  if (!launcherText.includes(`"${binary}"`)) throw new Error(`CLI launcher: ${launcher} does not exec ${binary}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launcher-'));
  try {
    // A home with the profile links a `nix profile` user has.
    const home = path.join(tmp, 'home');
    const profiles = path.join(home, '.local/state/nix/profiles');
    fs.mkdirSync(profiles, { recursive: true });
    fs.symlinkSync(profiles, path.join(home, '.nix-profile'));

    const userArgs = ['mcp', 'list', 'two words'];
    const received = launcherArgs(launcherText, binary, tmp, home, userArgs);
    const allow = allowRules(received);

    for (const p of SYSTEM_PATHS) {
      const expected = fs.existsSync(p);
      if (allow.includes(`read_file(${p})`) !== expected) {
        throw new Error(`CLI launcher: read_file(${p}) is ${expected ? 'missing from' : 'present in'} the allow rules although the path ${expected ? 'exists' : 'does not exist'}: ${JSON.stringify(allow)}`);
      }
    }
    for (const p of [path.join(home, '.nix-profile'), profiles]) {
      if (!allow.includes(`read_file(${p})`)) {
        throw new Error(`CLI launcher: read_file(${p}) is missing from the allow rules: ${JSON.stringify(allow)}`);
      }
    }
    const forwarded = received.slice(2);
    if (JSON.stringify(forwarded) !== JSON.stringify(userArgs)) {
      throw new Error(`CLI launcher: forwarded ${JSON.stringify(forwarded)}, expected ${JSON.stringify(userArgs)}`);
    }

    // A home whose path would break the JSON or the rule syntax is left out,
    // and the rest of the rules still parse.
    const oddHome = path.join(tmp, 'ho"me (1)');
    fs.mkdirSync(path.join(oddHome, '.local/state/nix/profiles'), { recursive: true });
    const oddAllow = allowRules(launcherArgs(launcherText, binary, tmp, oddHome, []));
    if (oddAllow.some((rule) => rule.includes(oddHome))) {
      throw new Error(`CLI launcher: a rule carries the unescaped home path: ${JSON.stringify(oddAllow)}`);
    }
    if (!oddAllow.includes('read_file(/nix/store)')) {
      throw new Error(`CLI launcher: read_file(/nix/store) is missing when the home path is skipped: ${JSON.stringify(oddAllow)}`);
    }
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
    console.log(`ok: bin/agy passes ${allow.length} read-only rules to agy and forwards its arguments unchanged`);
  } catch (err) {
    console.error(`FAIL: ${err.message}`);
    process.exit(1);
  }
}
