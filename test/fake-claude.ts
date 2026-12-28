// Подставной Claude: записывает, как его запустили и что ему передали, и отвечает заданным.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Launch {
  args: string[];
  cwd: string;
  files: string[];
  env: string[];
  system: string;
  prompt: string;
}

export async function launches(use: (sandboxDir: string) => Promise<unknown>, answer: unknown = { is_error: true, result: 'хватит' }): Promise<{ sandboxDir: string; calls: Launch[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'jf-launch-'));
  const sandboxDir = join(dir, 'claude-sandbox');
  const log = join(dir, 'log');
  mkdirSync(sandboxDir);
  mkdirSync(log);
  const fake = join(dir, 'fake.mjs');
  writeFileSync(fake, `
    import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const at = args.indexOf('--system-prompt-file');
    let prompt = '';
    process.stdin.setEncoding('utf8').on('data', (c) => (prompt += c)).on('end', () => {
      writeFileSync(${JSON.stringify(log)} + '/' + process.hrtime.bigint() + '.json', JSON.stringify({ args, cwd: process.cwd(), files: readdirSync('.'), env: Object.keys(process.env), system: at < 0 ? '' : readFileSync(args[at + 1], 'utf8'), prompt }));
      process.stdout.write(${JSON.stringify(JSON.stringify(answer))});
    });`);
  const before = { claude: process.env.JOBFINDER_CLAUDE, key: process.env.ANTHROPIC_API_KEY, other: process.env.JF_OTHER };
  process.env.JOBFINDER_CLAUDE = fake;
  process.env.ANTHROPIC_API_KEY = 'demo-not-a-key';
  process.env.JF_OTHER = '1';
  try {
    await use(sandboxDir);
  } finally {
    for (const [name, value] of [['JOBFINDER_CLAUDE', before.claude], ['ANTHROPIC_API_KEY', before.key], ['JF_OTHER', before.other]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  return { sandboxDir, calls: readdirSync(log).sort().map((f): Launch => JSON.parse(readFileSync(join(log, f), 'utf8'))) };
}
