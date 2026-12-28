// Подставной `claude -p` для сквозных тестов (14 «Тестирование»): сервер запускает его вместо CLI,
// если задана переменная JOBFINDER_CLAUDE. Отвечает через 1,5 с — как будто письмо пишется; на «не торопись» — через 8 с.
import { record } from '../src/shared/read.ts';

const args = process.argv.slice(2);
const properties = record(record(JSON.parse(args[args.indexOf('--json-schema') + 1] ?? '{}')).properties);

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

const title = /Название: (.+)/.exec(prompt)?.[1] ?? 'вакансия';
let output: unknown;
let delay = 1500;
if ('plan' in properties) {
  // Сообщение (BR-08): своё у каждого вызова — тест сверяет, что вернулся именно этот текст.
  output = {
    plan: [],
    gaps: [],
    subject: `Отклик: ${title}`,
    text: `Тестовое сообщение для «${title}» №${Math.random().toString(36).slice(2, 8)}`,
  };
} else if ('actions' in properties) {
  const map = (subject: string, evidence = 'два года') => ({ op: 'propose', type: 'map_set', proposal: null, summary: subject, params_json: JSON.stringify({ subject, kind: 'tool', level: 'have', evidence }) });
  const said = prompt.slice(prompt.lastIndexOf('[соискатель]'));
  const longer = map('Redpanda', `два года: ${'очереди событий, '.repeat(20)}последнее слово`);
  if (/не торопись/.test(said)) {
    delay = 8000;
    output = { reply: 'Ответ на долгий вопрос.', actions: [] };
  } else if (/предложи записать Pulsar/.test(said)) output = { reply: 'Предлагаю запись карты.', actions: [map('Pulsar')] };
  else if (/предложи две записи/.test(said)) output = { reply: 'Предлагаю две записи карты.', actions: [map('Redpanda'), map('Temporal')] };
  else output = /уточни основание/.test(said) ? { reply: 'Предлагаю.', actions: [longer] } : { reply: 'Тестовый ответ агента.', actions: [] };
} else {
  process.stdout.write(JSON.stringify({ is_error: true, result: 'подставной Claude не умеет этот вызов' }));
  process.exit(0);
}

await new Promise((resolve) => setTimeout(resolve, delay));
process.stdout.write(JSON.stringify({ is_error: false, result: '', structured_output: output, usage: {} }));
