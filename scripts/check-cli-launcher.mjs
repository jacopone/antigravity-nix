#!/usr/bin/env node
// Checks the Linux `agy` launcher (issue #167): it has to add read-only rules
// for the Nix store to the saved agy settings, keep everything else in that
// file, and start the binary with its arguments, input and directory unchanged.
//
//   node scripts/check-cli-launcher.mjs <CLI store path or result link>
//
// A sandboxed command needs a signed-in agy and a model request, which CI does
// not have. So this checks the two halves that lead up to it:
//
// - checkCliLauncher runs a copy of bin/agy against a stub in throwaway homes
//   and reads the settings file it leaves behind;
// - checkAgyLoadsRules starts the real bin/agy on an empty stream-json input,
//   which runs no turn and makes no model request, and reads from agy's log
//   which permissions it loaded.
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { isDeepStrictEqual } from 'util';

const SYSTEM_PATHS = ['/nix/store', '/nix/var/nix/profiles', '/run/current-system'];
const SETTINGS = '.gemini/antigravity-cli/settings.json';
const STORE_RULE = 'read_file(/nix/store)';
// The stub reports what it was started with and exits with a status of its own.
const STUB_STATUS = 7;
const STUB = `#!/bin/sh
printf 'cwd=%s\\n' "$PWD"
IFS= read -r line || line=
printf 'stdin=%s\\n' "$line"
for a in "$@"; do printf 'arg=%s\\n' "$a"; done
exit ${STUB_STATUS}
`;

function fail(message) {
  throw new Error(`CLI launcher: ${message}`);
}

function makeTmp() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launcher-')));
  // The stub path is spliced into the launcher, and the homes below get rules
  // of their own: neither works under a directory with these characters.
  if (/[()$`"'\\\s]/.test(tmp)) {
    fs.rmSync(tmp, { recursive: true, force: true });
    fail(`the temporary directory ${tmp} has a character this check cannot work under; set TMPDIR to a plain path`);
  }
  return tmp;
}

// Runs the launcher copy. PATH names no directory, so the launcher can only
// use the tools it was built with. `home: undefined` leaves HOME unset.
function launch(copy, { home, args = [], env = {}, cwd, input = '' }) {
  const res = spawnSync(copy, args, {
    env: { PATH: '/nonexistent', ...(home === undefined ? {} : { HOME: home }), ...env },
    cwd,
    input,
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  if (res.error) fail(`could not run ${copy} with HOME=${home}: ${res.error.message}`);
  if (res.status !== STUB_STATUS) {
    fail(`exit status ${res.status} with HOME=${home}, expected the binary's own status ${STUB_STATUS}: ${res.stderr}`);
  }
  const lines = res.stdout.split('\n').slice(0, -1);
  const field = (name) => lines.filter((l) => l.startsWith(`${name}=`)).map((l) => l.slice(name.length + 1));
  return { received: field('arg'), stdin: field('stdin')[0], cwd: field('cwd')[0], stderr: res.stderr };
}

function expectForwarded(received, args, what) {
  if (!isDeepStrictEqual(received, args)) {
    fail(`${what}: the binary received ${JSON.stringify(received)}, expected ${JSON.stringify(args)}`);
  }
}

function settingsFile(home) {
  return path.join(home, SETTINGS);
}

function readSettings(home) {
  const file = settingsFile(home);
  if (!fs.existsSync(file)) fail(`${file} was not written`);
  const text = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    fail(`${file} is not valid JSON (${err.message}): ${text}`);
  }
}

function writeSettings(home, text) {
  const file = settingsFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function expectStoreRule(settings, what) {
  const allow = settings?.permissions?.allow;
  if (!Array.isArray(allow) || !allow.includes(STORE_RULE)) {
    fail(`${what}: ${STORE_RULE} is missing from permissions.allow: ${JSON.stringify(settings)}`);
  }
  if (new Set(allow).size !== allow.length) fail(`${what}: permissions.allow has duplicates: ${JSON.stringify(allow)}`);
  return allow;
}

// The launcher must start the binary, name the settings file in a warning and
// leave `home` exactly as `snapshot` describes it.
function expectWarning(copy, home, what, unchanged) {
  const { received, stderr } = launch(copy, { home, args: ['x'] });
  expectForwarded(received, ['x'], what);
  if (!stderr.includes(settingsFile(home))) fail(`${what}: no warning that names the settings file on stderr: "${stderr}"`);
  const problem = unchanged();
  if (problem) fail(`${what}: ${problem}`);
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
  if (!launcherText.includes(binary)) fail(`${launcher} does not start ${binary}`);

  const skipped = [];
  const tmp = makeTmp();
  try {
    const stub = path.join(tmp, 'stub');
    fs.writeFileSync(stub, STUB, { mode: 0o755 });
    const copy = path.join(tmp, 'agy');
    fs.writeFileSync(copy, launcherText.replaceAll(binary, () => stub), { mode: 0o755 });
    const newDir = (name) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir);
      return dir;
    };
    const work = newDir('work');

    // A first start, in a home with the profile links a `nix profile` user has.
    // The binary gets the arguments, the input and the directory of the call.
    const home = newDir('home');
    const profiles = path.join(home, '.local/state/nix/profiles');
    fs.mkdirSync(profiles, { recursive: true });
    fs.symlinkSync(profiles, path.join(home, '.nix-profile'));
    const userArgs = ['--settings', '{"model":"x"}', 'mcp', 'list', 'two words'];
    const first = launch(copy, { home, args: userArgs, cwd: work, input: 'piped prompt\n' });
    expectForwarded(first.received, userArgs, 'first start');
    if (first.stdin !== 'piped prompt') fail(`first start: the binary read "${first.stdin}" from stdin, expected "piped prompt"`);
    if (first.cwd !== work) fail(`first start: the binary ran in ${first.cwd}, expected ${work}`);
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
    const file = settingsFile(home);
    if (!first.stderr.includes(file)) fail(`first start: stderr does not name the file it changed: "${first.stderr}"`);
    for (const p of [file, path.dirname(file)]) {
      if ((fs.statSync(p).mode & 0o077) !== 0) fail(`${p} is open to other users`);
    }
    const left = fs.readdirSync(path.dirname(file));
    if (!isDeepStrictEqual(left, ['settings.json'])) fail(`first start left ${JSON.stringify(left)} in the settings directory`);

    // A second start changes nothing and says nothing, also when the file is
    // read-only: it has the rules already.
    const before = fs.readFileSync(file, 'utf8');
    const inode = fs.statSync(file).ino;
    fs.chmodSync(file, 0o444);
    const second = launch(copy, { home, args: userArgs });
    fs.chmodSync(file, 0o600);
    expectForwarded(second.received, userArgs, 'second start');
    if (fs.readFileSync(file, 'utf8') !== before || fs.statSync(file).ino !== inode) fail(`second start rewrote ${file}`);
    if (second.stderr !== '') fail(`second start wrote to stderr: "${second.stderr}"`);

    // Saved settings keep every key and rule, in their order; the new rules
    // come after the user's. This home has no profile links: no rule for them.
    const saved = {
      model: 'x',
      permissions: {
        allow: [STORE_RULE, 'command(git status)'],
        deny: ['read_file(/secret)'],
        ask: ['command(git push)'],
      },
      trustedWorkspaces: ['/w'],
    };
    const savedHome = newDir('saved');
    writeSettings(savedHome, JSON.stringify(saved));
    launch(copy, { home: savedHome });
    const merged = readSettings(savedHome);
    const mergedAllow = expectStoreRule(merged, 'saved settings');
    if (!isDeepStrictEqual(mergedAllow.slice(0, 2), saved.permissions.allow)) {
      fail(`saved settings: the user's allow rules are not kept first and in order: ${JSON.stringify(mergedAllow)}`);
    }
    if (mergedAllow.length <= 2) fail(`saved settings: no rule was added: ${JSON.stringify(mergedAllow)}`);
    if (mergedAllow.some((rule) => rule.includes(savedHome))) {
      fail(`saved settings: a rule names a profile path that does not exist: ${JSON.stringify(mergedAllow)}`);
    }
    const rest = (s) => ({ ...s, permissions: { ...s.permissions, allow: null } });
    if (!isDeepStrictEqual(rest(merged), rest(saved))) fail(`saved settings: other keys changed: ${JSON.stringify(merged)}`);

    // XDG_STATE_HOME moves the profile directory of `nix profile`.
    const xdgHome = newDir('xdg-home');
    const state = newDir('state');
    fs.mkdirSync(path.join(state, 'nix/profiles'), { recursive: true });
    fs.mkdirSync(path.join(xdgHome, '.local/state/nix/profiles'), { recursive: true });
    launch(copy, { home: xdgHome, env: { XDG_STATE_HOME: state } });
    const xdgAllow = expectStoreRule(readSettings(xdgHome), 'XDG_STATE_HOME');
    if (!xdgAllow.includes(`read_file(${state}/nix/profiles)`) || xdgAllow.some((rule) => rule.includes(xdgHome))) {
      fail(`XDG_STATE_HOME: expected a rule for ${state}/nix/profiles and none under ${xdgHome}: ${JSON.stringify(xdgAllow)}`);
    }

    // agy accepts a settings file with a UTF-8 byte order mark.
    const bomHome = newDir('bom');
    writeSettings(bomHome, `${String.fromCharCode(0xfeff)}{"model":"x"}\n`);
    launch(copy, { home: bomHome });
    const bom = readSettings(bomHome);
    expectStoreRule(bom, 'byte order mark');
    if (bom.model !== 'x') fail(`byte order mark: other keys changed: ${JSON.stringify(bom)}`);

    // A symlinked settings file is written through, not replaced, also when
    // the link is relative and the call comes from another directory.
    const linkHome = newDir('link');
    const linkTarget = path.join(newDir('dotfiles'), 'agy-settings.json');
    fs.writeFileSync(linkTarget, '{}');
    const link = settingsFile(linkHome);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(link), linkTarget), link);
    launch(copy, { home: linkHome, cwd: work });
    if (!fs.lstatSync(link).isSymbolicLink()) fail('symlinked settings: the link was replaced by a file');
    expectStoreRule(JSON.parse(fs.readFileSync(linkTarget, 'utf8')), 'symlinked settings');

    // A file the launcher cannot interpret is left alone, with a warning.
    for (const [name, text] of [
      ['malformed settings', '{"permissions":'],
      ['permissions.allow that is not a list', '{"permissions":{"allow":"read_file(/x)"}}'],
    ]) {
      const badHome = newDir(name.replaceAll(/\W/g, '-'));
      const badFile = writeSettings(badHome, text);
      expectWarning(copy, badHome, name, () =>
        fs.readFileSync(badFile, 'utf8') === text ? null : `${badFile} was changed to ${fs.readFileSync(badFile, 'utf8')}`);
    }

    // So is a directory where the settings file belongs.
    const dirHome = newDir('directory');
    const dirFile = settingsFile(dirHome);
    fs.mkdirSync(dirFile, { recursive: true });
    expectWarning(copy, dirHome, 'directory in place of the settings file', () => {
      const inside = fs.readdirSync(dirFile);
      const beside = fs.readdirSync(path.dirname(dirFile));
      return inside.length === 0 && isDeepStrictEqual(beside, ['settings.json'])
        ? null
        : `left ${JSON.stringify(inside)} inside it and ${JSON.stringify(beside)} beside it`;
    });

    // A settings file linked into the Nix store, as Home Manager does, is never
    // replaced, even where the store is writable. This copy of the launcher
    // takes a directory of this check for the store.
    const storeLine = /^store=.*$/gm;
    if ((launcherText.match(storeLine) ?? []).length !== 1) fail(`${launcher} does not set the store directory in one \`store=\` line`);
    const fakeStore = newDir('store');
    const storeCopy = path.join(tmp, 'agy-with-writable-store');
    fs.writeFileSync(storeCopy, fs.readFileSync(copy, 'utf8').replace(storeLine, () => `store="${fakeStore}"`), { mode: 0o755 });
    const hmHome = newDir('home-manager');
    const hmTarget = path.join(fakeStore, 'abc-hm_settings.json');
    const hmText = '{"model":"x"}';
    fs.writeFileSync(hmTarget, hmText);
    const hmInode = fs.statSync(hmTarget).ino;
    fs.mkdirSync(path.dirname(settingsFile(hmHome)), { recursive: true });
    fs.symlinkSync(hmTarget, settingsFile(hmHome));
    expectWarning(storeCopy, hmHome, 'settings file in the Nix store', () =>
      fs.readFileSync(hmTarget, 'utf8') === hmText && fs.statSync(hmTarget).ino === hmInode && fs.readdirSync(fakeStore).length === 1
        ? null
        : `the store was written to: ${JSON.stringify(fs.readdirSync(fakeStore))}`);

    // So is a named pipe, which would block a reader for ever.
    const pipeHome = newDir('pipe');
    const pipeFile = settingsFile(pipeHome);
    fs.mkdirSync(path.dirname(pipeFile), { recursive: true });
    if (spawnSync('mkfifo', [pipeFile]).status === 0) {
      expectWarning(copy, pipeHome, 'named pipe in place of the settings file', () =>
        fs.statSync(pipeFile).isFIFO() ? null : `${pipeFile} was replaced`);
    } else {
      skipped.push('named pipe in place of the settings file (no mkfifo on PATH)');
    }

    // So are a file it cannot read, a file its owner made read-only and a
    // directory it cannot write to. Root can read and write all three, so
    // these cases need another user.
    if (process.getuid() === 0) {
      skipped.push(
        'unreadable settings file (running as root)',
        'read-only settings file (running as root)',
        'read-only settings directory (running as root)',
      );
    } else {
      const roHome = newDir('read-only-file');
      const roText = '{"model":"x"}';
      const roFile = writeSettings(roHome, roText);
      fs.chmodSync(roFile, 0o444);
      const roInode = fs.statSync(roFile).ino;
      expectWarning(copy, roHome, 'read-only settings file', () => {
        const st = fs.statSync(roFile);
        return fs.readFileSync(roFile, 'utf8') === roText && st.ino === roInode && (st.mode & 0o777) === 0o444
          ? null
          : `${roFile} was replaced`;
      });

      const secretHome = newDir('unreadable');
      const secretText = '{"model":"x"}';
      const secretFile = writeSettings(secretHome, secretText);
      fs.chmodSync(secretFile, 0o000);
      try {
        expectWarning(copy, secretHome, 'unreadable settings file', () => {
          fs.chmodSync(secretFile, 0o600);
          return fs.readFileSync(secretFile, 'utf8') === secretText ? null : `${secretFile} was changed`;
        });
      } finally {
        fs.chmodSync(secretFile, 0o600);
      }

      const lockedHome = newDir('locked');
      const lockedDir = path.dirname(settingsFile(lockedHome));
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.chmodSync(lockedDir, 0o555);
      try {
        expectWarning(copy, lockedHome, 'read-only settings directory', () =>
          fs.readdirSync(lockedDir).length === 0 ? null : `left ${fs.readdirSync(lockedDir)} behind`);
      } finally {
        fs.chmodSync(lockedDir, 0o755);
      }
    }

    // A home whose path the rule syntax cannot express gets the system rules,
    // and a warning for each rule left out.
    const oddHome = newDir('ho"me (1)');
    fs.mkdirSync(path.join(oddHome, '.local/state/nix/profiles'), { recursive: true });
    const odd = launch(copy, { home: oddHome });
    const oddAllow = expectStoreRule(readSettings(oddHome), 'home path with quotes and parentheses');
    if (oddAllow.some((rule) => rule.includes(oddHome))) fail(`a rule carries a path with parentheses: ${JSON.stringify(oddAllow)}`);
    if (!odd.stderr.includes(`${oddHome}/.local/state/nix/profiles`)) {
      fail(`home path with quotes and parentheses: no warning for the rule left out: "${odd.stderr}"`);
    }

    // agy creates a home directory that does not exist yet; so does the launcher.
    const lateHome = path.join(tmp, 'not-yet');
    launch(copy, { home: lateHome });
    expectStoreRule(readSettings(lateHome), 'home directory that does not exist yet');

    // agy refuses to start without HOME: nothing to write, nothing to say.
    const noHome = launch(copy, { home: undefined, args: ['--version'] });
    expectForwarded(noHome.received, ['--version'], 'HOME not set');
    if (noHome.stderr !== '') fail(`HOME not set: wrote "${noHome.stderr}" to stderr`);

    return { allow, skipped };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Starts the real bin/agy in a throwaway home and returns the line in which
// agy logs the permissions it loaded. The input is an empty stream-json
// stream on a pipe: the session starts, reads no message, runs no turn and
// ends. agy writes the line before it signs in, so this works without an
// account. The session bus address names no socket, which keeps agy from the
// keyring of whoever runs this: it stays signed out.
export function checkAgyLoadsRules(cliOut) {
  const launcher = path.join(fs.realpathSync(cliOut), 'bin/agy');
  const tmp = makeTmp();
  try {
    const home = path.join(tmp, 'home');
    const work = path.join(tmp, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    const res = spawnSync(launcher, ['--input-format', 'stream-json', '--output-format', 'stream-json'], {
      env: { HOME: home, PATH: process.env.PATH, BROWSER: 'true', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent' },
      cwd: work,
      input: '',
      encoding: 'utf8',
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
    const outcome = res.error ? res.error.message : `exit status ${res.status}`;
    expectStoreRule(readSettings(home), `real start (${outcome})`);
    const log = path.join(home, '.gemini/antigravity-cli/cli.log');
    const line = fs.existsSync(log)
      ? fs.readFileSync(log, 'utf8').split('\n').find((l) => l.includes('CLI settings initialized'))
      : undefined;
    if (!line) {
      fail(`agy did not log the permissions it loaded (${outcome}; stderr: "${res.stderr}"). Check that it still reads permissions.allow from ~/${SETTINGS} and that the sandbox still takes its paths from there (issue #167).`);
    }
    if (!line.includes(STORE_RULE)) fail(`agy did not load ${STORE_RULE} from ~/${SETTINGS} (issue #167). It logged: ${line}`);
    return line.replace(/^.*CLI settings initialized: /, '');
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
    const { allow, skipped } = checkCliLauncher(target);
    console.log(`ok: bin/agy saves ${allow.length} read-only rules, keeps the user's settings and starts the binary unchanged`);
    for (const s of skipped) console.log(`skipped: ${s}`);
    console.log(`ok: agy loads them: ${checkAgyLoadsRules(target)}`);
  } catch (err) {
    console.error(`FAIL: ${err.message}`);
    process.exit(1);
  }
}
