// Подставной `claude -p` для сквозных тестов (14 «Тестирование»): сервер запускает его вместо CLI,
// если задана переменная JOBFINDER_CLAUDE. Отвечает через 1,5 с — как будто письмо пишется.

const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf('--json-schema') + 1] ?? '{}') as { properties?: Record<string, unknown> };

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

const title = /Название: (.+)/.exec(prompt)?.[1] ?? 'вакансия';
let output: unknown;
if (schema.properties && 'plan' in schema.properties) {
  // Сообщение (BR-08): своё у каждого вызова — тест сверяет, что вернулся именно этот текст.
  output = {
    plan: [],
    gaps: [],
    subject: `Отклик: ${title}`,
    text: `Тестовое сообщение для «${title}» №${Math.random().toString(36).slice(2, 8)}`,
  };
} else if (schema.properties && 'actions' in schema.properties) {
  const map = (subject: string) => ({ op: 'propose', type: 'map_set', proposal: null, summary: subject, params_json: JSON.stringify({ subject, kind: 'tool', level: 'have', evidence: 'два года' }) });
  output = /предложи две записи/.test(prompt) ? { reply: 'Предлагаю две записи карты.', actions: [map('Redpanda'), map('Temporal')] } : { reply: 'Тестовый ответ агента.', actions: [] };
} else {
  process.stdout.write(JSON.stringify({ is_error: true, result: 'подставной Claude не умеет этот вызов' }));
  process.exit(0);
}

await new Promise((resolve) => setTimeout(resolve, 1500));
process.stdout.write(JSON.stringify({ is_error: false, result: '', structured_output: output, usage: {} }));
