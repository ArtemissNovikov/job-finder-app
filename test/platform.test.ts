// Windows и macOS: папки по системе, ключи в Связке ключей, приложение для Mac, голос и папка PDF.
// Тесты идут на любой системе: системные команды не вызываются, проверяется то, что им передаётся.
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { configPaths, findWhisper, platformDirs } from '../src/server/config.ts';
import { migrate, openDb } from '../src/server/db.ts';
import { getSetting } from '../src/server/repo.ts';
import { KEYCHAIN_SERVICE, keychainAddScript, keychainValue, readSecret, saveSecret } from '../src/server/secrets.ts';
import { agentSettings, settingsForAgent } from '../src/server/agent-settings.ts';
import { powershellText } from '../src/server/resume-pdf.ts';
import { sanitizeSettings } from '../src/server/settings.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';
import { transcribe } from '../src/server/stt.ts';
import { appleScript, shQuote } from '../scripts/shortcut.mjs';

test('папки по системе — на Mac всё в ~/Library/Application Support, вход LinkedIn — не в папке приложения', () => {
  const home = '/Users/demo';
  assert.deepEqual(platformDirs({}, 'darwin', home), { data: join(home, 'Library', 'Application Support', 'JobFinder'), local: join(home, 'Library', 'Application Support', 'JobFinder') });
  assert.deepEqual(platformDirs({ APPDATA: 'C:\\A', LOCALAPPDATA: 'C:\\L' }, 'win32', home), { data: join('C:\\A', 'JobFinder'), local: join('C:\\L', 'JobFinder') });
  assert.equal(platformDirs({ XDG_DATA_HOME: '/x' }, 'linux', home).data, join('/x', 'JobFinder'));
  const mac = configPaths({ PATH: '' }, 'darwin');
  assert.ok(mac.linkedinProfileDir.endsWith(join('Library', 'Application Support', 'JobFinder', 'linkedin-profile')));
  assert.ok(mac.dbPath.endsWith(join('Application Support', 'JobFinder', 'jobfinder.db')));
  assert.equal(configPaths({ JOBFINDER_DATA_DIR: join(tmpdir(), 'jf'), PATH: '' }, 'darwin').dataDir, join(tmpdir(), 'jf'), 'переменная сильнее');
});

test('голос на Mac — whisper-cli без .exe в папке whisper или в PATH (Homebrew)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-whisper-mac-'));
  assert.equal(findWhisper(dir, '', 'darwin').exe, join(dir, 'whisper-cli'), 'ничего нет — путь для Mac без .exe');
  mkdirSync(join(dir, 'build', 'bin'), { recursive: true });
  writeFileSync(join(dir, 'build', 'bin', 'whisper-cli'), '');
  assert.equal(findWhisper(dir, '', 'darwin').exe, join(dir, 'build', 'bin', 'whisper-cli'));
  // В PATH — когда в папке whisper программы нет (разделитель PATH — по системе; здесь Windows-вид).
  const empty = mkdtempSync(join(tmpdir(), 'jf-whisper-path-'));
  const bin = mkdtempSync(join(tmpdir(), 'jf-whisper-bin-'));
  writeFileSync(join(bin, 'whisper-cli.exe'), '');
  assert.equal(findWhisper(empty, `C:\nope;${bin}`, 'win32').exe, join(bin, 'whisper-cli.exe'));
});

test('ключ hirify на Windows зашифрован под пользователя, а не на весь компьютер', { skip: process.platform !== 'win32' }, async () => {
  const db = openDb(':memory:');
  migrate(db);
  await saveSecret(db, 'demo', 'demo-key');
  const blob = Buffer.from(String(getSetting(db, 'secret:demo')), 'base64');
  assert.equal(blob.subarray(4, 20).toString('hex'), 'd08c9ddf0115d1118c7a00c04fc297eb', 'это DPAPI');
  assert.equal(blob.readUInt32LE(40) & 4, 0, 'флаг CRYPTPROTECT_LOCAL_MACHINE не стоит');
  assert.equal(await readSecret(db, 'demo'), 'demo-key');
});

test('ключ на Mac — в Связку ключей через stdin в base64; ответ читается без лишнего', () => {
  const script = keychainAddScript('hirify', 'секрет "с кавычками" и $знаками');
  assert.match(script, new RegExp(`^add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "hirify" -w "[A-Za-z0-9+/=]+"\n$`));
  assert.ok(!script.includes('секрет'), 'открытого текста в команде нет');
  const b64 = Buffer.from('ключ-123', 'utf8').toString('base64');
  assert.equal(keychainValue(`security> ${b64}\nsecurity> `), 'ключ-123');
  assert.equal(keychainValue(''), null);
  assert.throws(() => keychainAddScript('hirify"; rm', 'x'), /недопустимое имя/);
});

test('приложение «Job Finder» на Mac запускает лаунчер по абсолютным путям, кавычки экранированы', () => {
  const script = appleScript('/opt/homebrew/bin/node', "/Users/demo/Job's Finder/launcher.ts");
  assert.equal(script, String.raw`do shell script "'/opt/homebrew/bin/node' '/Users/demo/Job'\\''s Finder/launcher.ts' > /dev/null 2>&1"`);
  assert.equal(shQuote("a'b"), String.raw`'a'\''b'`);
});

test('папка PDF — путь Windows или Mac; относительный — нет', () => {
  assert.equal(sanitizeSettings({ resumeDir: '/Users/demo/Documents/CV' }).resumeDir, '/Users/demo/Documents/CV');
  assert.equal(sanitizeSettings({ resumeDir: String.raw`C:\Users\demo\CV` }).resumeDir, String.raw`C:\Users\demo\CV`);
  assert.equal(sanitizeSettings({ resumeDir: 'CV' }).resumeDir, undefined);
});

test('сетевую папку для PDF агент не ставит, а путь к папке — с именем пользователя — ему не виден', () => {
  for (const resumeDir of [String.raw`\\198.51.100.7\share`, '//198.51.100.7/share', String.raw`\\?\UNC\198.51.100.7\share`]) {
    assert.throws(() => agentSettings(DEFAULT_SETTINGS, { resumeDir }), /сетевую папку/, resumeDir);
  }
  assert.equal(agentSettings(DEFAULT_SETTINGS, { resumeDir: String.raw`D:\CV` }).after.resumeDir, String.raw`D:\CV`);
  for (const resumeDir of [String.raw`C:\Users\Alex Demin\Документы\CV`, '/Users/alex.demin/CV']) {
    const told = settingsForAgent({ ...DEFAULT_SETTINGS, resumeDir });
    assert.doesNotMatch(told, /Demin/i);
    assert.match(told, /resumeDir = "…\/CV"/);
    const { text } = agentSettings({ ...DEFAULT_SETTINGS, resumeDir }, { resumeDir: String.raw`D:\Резюме` });
    assert.equal(text, String.raw`resumeDir: "…/CV" → "D:\\Резюме"`, 'строка «применено» тоже уходит агенту; новая папка до «Да» видна целиком');
  }
  for (const resumeDir of [homedir(), `${homedir()}${sep}`, homedir().toUpperCase(), homedir().split(sep).join('/')]) assert.match(settingsForAgent({ ...DEFAULT_SETTINGS, resumeDir }), /resumeDir = "~"/);
});

test('кавычка в названии компании не ломает команду копирования PDF', () => {
  assert.equal(powershellText("C:\\CV\\Alex_Demin_L’Oréal_O'Hara.pdf"), "'C:\\CV\\Alex_Demin_L’’Oréal_O''Hara.pdf'");
});

test('запись голоса после распознавания не остаётся на диске — даже если оно не удалось', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jf-voice-'));
  const model = join(dir, 'model.bin');
  const recordings = join(dir, 'voice');
  writeFileSync(model, '');
  mkdirSync(recordings);
  const result = await transcribe({ exe: process.execPath, model, dir: recordings }, Buffer.from('RIFF'), '');
  assert.equal(result.kind, 'error', 'вместо whisper — программа, которая его ключей не знает');
  assert.deepEqual(readdirSync(recordings), []);
});

test('вход LinkedIn на Windows лежит в местной папке, а не в той, что переезжает вместе с учётной записью; база — наоборот', () => {
  const { linkedinProfileDir, dbPath } = configPaths({ APPDATA: 'C:\\Roaming', LOCALAPPDATA: 'C:\\Local', PATH: '' }, 'win32');
  assert.equal(linkedinProfileDir, join('C:\\Local', 'JobFinder', 'linkedin-profile'));
  assert.equal(dbPath, join('C:\\Roaming', 'JobFinder', 'jobfinder.db'));
  const own = configPaths({ APPDATA: 'C:\\Roaming', LOCALAPPDATA: 'C:\\Local', JOBFINDER_DATA_DIR: 'D:\\data', PATH: '' }, 'win32');
  assert.equal(own.linkedinProfileDir, linkedinProfileDir, 'своя папка данных вход не забирает');
});

test('ключ не виден в списке процессов: и на Windows, и на Mac он уходит системной программе через stdin, а не аргументом', async (t) => {
  const SECRET = 'demo-secret-key-0001';
  const forms = [SECRET, Buffer.from(SECRET, 'utf8').toString('base64')];
  const { spawn } = child;
  const seen: { command: string; args: string[]; env: string; input: string }[] = [];
  let answer = '';
  t.mock.method(child, 'spawn', (command: string, args: string[], options: child.SpawnOptionsWithoutStdio) => {
    const run = spawn(process.execPath, ['-e', `process.stdin.resume().on('end', () => process.stdout.write(${JSON.stringify(answer)}))`], options);
    const call = { command, args, env: JSON.stringify(options.env ?? {}), input: '' };
    seen.push(call);
    const end = run.stdin.end.bind(run.stdin);
    t.mock.method(run.stdin, 'end', (input: string) => ((call.input = input), end(input)));
    return run;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const { platform: system } = process;
  t.after(() => Object.defineProperty(process, 'platform', { value: system }));
  for (const [platform, program] of [['win32', 'powershell.exe'], ['darwin', 'security']] as const) {
    Object.defineProperty(process, 'platform', { value: platform });
    const db = openDb(':memory:');
    migrate(db);
    answer = platform === 'win32' ? 'зашифровано' : '';
    await saveSecret(db, 'hirify', SECRET);
    assert.ok(!forms.some((form) => JSON.stringify(getSetting(db, 'secret:hirify')).includes(form)), `${platform}: в базе ключа нет`);
    answer = forms[1];
    assert.equal(await readSecret(db, 'hirify'), SECRET);
    const calls = seen.splice(0);
    assert.deepEqual(calls.map((c) => c.command), [program, program]);
    assert.ok(calls[0].input.includes(forms[1]), `${platform}: ключ ушёл через stdin`);
    for (const { args, env } of calls) for (const form of forms) assert.ok(!args.join(' ').includes(form) && !env.includes(form), `${platform}: ключ в аргументах или переменных`);
  }
});

test('порт у сервера, ярлыка и сборки интерфейса один — иначе ярлык не найдёт запущенное приложение', () => {
  const { port } = configPaths({ PATH: '' });
  for (const file of ['launcher.ts', 'vite.config.ts']) {
    const text = readFileSync(join(import.meta.dirname, '..', file), 'utf8');
    assert.deepEqual([...new Set(text.match(/\b\d{5}\b/g))], [String(port)], file);
  }
});
