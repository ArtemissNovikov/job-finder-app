// Подставной `claude -p` для макета (13): сервер запускает его вместо CLI, если задана JOBFINDER_CLAUDE.
// Отвечает по схеме вызова; разбор вакансий — заранее заданный в prototype/data.ts, остальное — правдоподобная заглушка.
import { readFileSync } from 'node:fs';
import { ALL_DEMO, demoResume } from './data.ts';
import { parseBank } from '../src/server/resume-bank.ts';
import { demoReview, SLOW_MARK } from './transcript.ts';

const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf('--json-schema') + 1] ?? '{}') as { properties?: Record<string, unknown> };
const has = (key: string) => !!schema.properties && key in schema.properties;

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

const title = /Название: (.+)/.exec(prompt)?.[1]?.trim() ?? 'вакансия';
// Строка таблицы ролей, которую подставной агент предлагает по резюме (06 GR-02): ячейки — словами.
const DEMO_ROLE_ROW = {
  name: 'Бизнес- и системный аналитик',
  aliases: ['fullstack-аналитик', 'it-аналитик'],
  grades: { intern: 'не подходит', junior: 'не подходит', middle: 'подходит', senior: 'подходит', lead: 'не подходит, если обязательно управление людьми' },
};
let output: unknown;
let delay = 300;

if (has('requirements') && has('map_proposals')) {
  // Анализ (ADR 0004): номер записи карты — по слову из демо-данных в тексте карты в промпте.
  // Вердикта в ответе нет — приложение считает его по оценкам требований (06 MR-01).
  const demo = ALL_DEMO.find((d) => d.title === title);
  if (demo?.then?.do === 'error') {
    // Ошибка анализа (S-10): после трёх попыток вакансия во «Входящих» без вердикта.
    process.stdout.write(JSON.stringify({ is_error: true, result: 'демо: ошибка анализа' }));
    process.exit(0);
  }
  const mapLine = (word?: string) => {
    if (!word) return null;
    const line = prompt.split('\n').find((l) => /^- \[\d+\]/.test(l) && l.toLowerCase().includes(word.toLowerCase()));
    return line ? Number(/\[(\d+)\]/.exec(line)![1]) : null;
  };
  output = {
    summary: demo?.summary ?? 'Демо-разбор.',
    vacancy: { publisher: demo?.publisher ?? 'employer', agency_client: null, contact: /@\w+_hr/.exec(prompt)?.[0] ?? null },
    requirements: (demo?.requirements ?? []).map((r) => ({
      quote: r.quote,
      mandatory: r.mandatory,
      assessment: r.assessment,
      map_entry: r.assessment === 'covered' ? mapLine(r.map) : null,
      rationale: r.assessment === 'covered' ? '' : (r.rationale ?? 'Демо-обоснование.'),
      needs_caveat: !!r.caveat,
    })),
    map_proposals: [],
  };
} else if (has('items')) {
  // Отбор по названию (06 раздел 1): подставная модель решает по словам названия — чужая профессия или грейд из таблицы демо-роли.
  const lines = (/<cards>\n([\s\S]*?)\n<\/cards>/.exec(prompt)?.[1] ?? '').split('\n');
  output = {
    items: lines.map((line) => {
      const [, n, name] = /^(\d+)\. (.*)$/.exec(line) ?? [];
      const po = /product owner|владелец продукта/i.test(name ?? '');
      const grade = /intern|trainee|стаж/i.test(name ?? '') ? 'Intern' : /junior|jr\.?\b|младш/i.test(name ?? '') ? 'Junior' : /senior|sr\.?\b|старш/i.test(name ?? '') ? 'Senior' : null;
      const foreign = /1с|data analyst|аналитик данных|supply|marketing|financial|bi-аналитик|developer|engineer|manager/i.test(name ?? '');
      const badGrade = po ? grade === 'Senior' : grade === 'Intern' || grade === 'Junior';
      return {
        n: Number(n),
        decision: foreign ? 'drop_role' : badGrade ? 'drop_grade' : 'keep',
        role: foreign ? null : po ? 'Product Owner' : 'Бизнес- и системный аналитик',
        grade,
      };
    }),
  };
} else if (has('stop') && has('factor')) {
  // Предварительный отсев (06 раздел 9).
  const quote = /Fluent English and Serbian[^\n]*/.exec(prompt)?.[0] ?? null;
  output = quote
    ? { stop: true, factor: 'language', quote, reason: 'Обязателен сербский язык.' }
    : { stop: false, factor: null, quote: null, reason: 'Явных отказов по условию нет.' };
} else if (has('style') && has('notes')) {
  // Оформление резюме по картинке (08 ON-08): демо — «современное» оформление с синими заголовками.
  delay = 1500;
  output = {
    style: { font: 'calibri', fontSize: 12, lineHeight: 1.35, nameSize: 30, margin: 48, nameColor: '#1f4e79', accentColor: '#1f4e79', textColor: '#222222', align: 'left', headingCase: 'upper', headingRule: 'line', datesPosition: 'right', skillsLayout: 'inline', layout: 'experience-first' },
    notes: 'Демо макета: имя слева крупно, синие заголовки с линией, шрифт без засечек. Узкая цветная полоса сверху параметрами не передаётся.',
  };
} else if (has('plan')) {
  delay = 2500;
  output = {
    plan: [],
    gaps: [],
    subject: `Отклик: ${title}`,
    text: `Здравствуйте! Увидел вакансию «${title}». Шесть лет в системном и бизнес-анализе: интеграции, REST API, BPMN. Буду рад обсудить. (демо-текст макета)`,
  };
} else if (has('actions') && /агент первичной настройки/.test(args.includes('--system-prompt-file') ? readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8') : '')) {
  // Агент шага первичной настройки (22, разделы 4–5; 25): макет ведёт по шагу — ответы одни и те же для любого резюме.
  delay = 900;
  const system = readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
  const step = /сейчас шаг «([^»]+)»/.exec(system)?.[1] ?? '';
  const replicas = prompt.split(/\r?\n/).filter((l) => l.startsWith('[соискатель] ')).map((l) => l.slice(13));
  const said = (replicas.at(-1) ?? '').toLowerCase();
  const self = !/Ответь на последнюю реплику соискателя/.test(prompt);
  const yes = /^(да|давай|ок|согласен|создавай|верно)/.test(said.trim());
  const appliedIds = new Set([...prompt.matchAll(/\(применено предложение (\d+)/g)].map((m) => Number(m[1])));
  const open = [...prompt.matchAll(/\(предложение (\d+), (\w+)/g)].map((m) => ({ id: Number(m[1]), type: m[2] })).filter((p) => !appliedIds.has(p.id));
  const act = (op: string, type: string, params: unknown, proposal: number | null = null) => ({ op, type, proposal, summary: type, params_json: JSON.stringify(params) });
  const applyOpen = () => open.map((p) => act('apply', p.type, {}, p.id));
  const role = JSON.parse(/<role>\s*(\{[\s\S]*?\})\s*<\/role>/.exec(system)?.[1] ?? '{}') as { roles?: { id: string; name: string; aliases: string[]; grades: Record<string, string> }[]; foreignProfessions?: string[]; memoRules?: string[] };
  const nums = (text: string) => [...text.matchAll(/\d+/g)].map((m) => Number(m[0]));
  const ADJACENT = { name: 'Product Owner', aliases: ['владелец продукта'], grades: { intern: 'не подходит', junior: 'подходит', middle: 'подходит', senior: 'не подходит', lead: 'не подходит' } };
  if (step === 'Роль') {
    if (self && !role.roles?.length) {
      output = { reply: 'По резюме предлагаю такую роль и грейды — строка появится в таблице после вашего «да». Какие грейды вы рассматриваете и какие похожие профессии не ваши? (демо макета: предложение одно и то же для любого резюме)', actions: [act('propose', 'role_set', { name: 'Бизнес- и системный аналитик', roles: [DEMO_ROLE_ROW], foreignProfessions: ['data analyst', 'devops-инженер'] })] };
    } else if (self) {
      output = { reply: 'Резюме заменено. Сверьте таблицу ролей с новым текстом: если роли и грейды те же — ничего менять не нужно.', actions: [] };
    } else if (yes && open.length) {
      output = { reply: 'Записал. По резюме вы могли бы претендовать ещё на одну роль. Какие добавить?\n1. Product Owner, до Middle — вели бэклог платёжного сервиса\nНазовите номера или скажите «не надо».', actions: applyOpen() };
    } else if (/бер[уё]|первую|^1\b|добав/.test(said)) {
      output = { reply: 'Добавил Product Owner до Middle — строка в таблице выше. Грейды можно включать и выключать галочками. Если всё верно — нажмите «Роль готова, дальше».', actions: [act('do', 'role_set', { roles: [...(role.roles ?? []), ADJACENT] })] };
    } else {
      output = { reply: 'Хорошо. Грейды включаются галочками в таблице; названия и условия правлю я с ваших слов. Если всё верно — нажмите «Роль готова, дальше».', actions: [] };
    }
  } else if (step === 'Опыт: что делали') {
    const records = (/<records>\n([\s\S]*?)\n<\/records>/.exec(system)?.[1] ?? '').split('\n').map((l) => /^(\d+)\. \[[^\]]+\] (.+?)(?: — .*)?$/.exec(l)).filter(Boolean).map((m) => ({ n: Number(m![1]), subject: m![2] }));
    if (self && !records.length) {
      output = {
        reply: 'Это всё, что я нашёл в резюме. Всё верно? Шестое есть только в списке навыков: делали сами или только видели? (демо макета)',
        actions: [act('do', 'map_fill', { entries: [
          { subject: 'Опыт в анализе', section: 'Общее', evidence: '6 лет, с 2019 года' },
          { subject: 'Английский', section: 'Общее', evidence: 'C1' },
          { subject: 'Сбор и описание требований', section: 'Навыки', evidence: '6 лет, три места работы' },
          { subject: 'Проектирование интеграций', section: 'Навыки', evidence: '3 года, платёжный сервис' },
          { subject: 'SQL', section: 'Инструменты', evidence: '5 лет, два места работы' },
          { subject: 'Kafka', section: 'Инструменты', evidence: 'только в списке навыков' },
          { subject: 'Платежи', section: 'Домены', evidence: '3 года, платёжный сервис' },
        ] })],
      };
    } else if (self) {
      output = { reply: 'Резюме заменено. Сверьте список: если чего-то не хватает или что-то лишнее — скажите по номерам.', actions: [] };
    } else {
      const drop = /убер|удал|только видел/.test(said) ? nums(said).map((n) => records.find((r) => r.n === n)).filter(Boolean) : [];
      const named = /шест|kafka/.test(said) && /видел|убер/.test(said) ? records.filter((r) => r.subject === 'Kafka') : [];
      const gone = [...new Map([...drop, ...named].map((r) => [r!.subject, r!])).values()];
      output = gone.length
        ? { reply: `Убрал: ${gone.map((r) => r.subject).join(', ')}. Если список верен — нажмите «Список верен, дальше».`, actions: gone.map((r) => act('do', 'map_delete', { subject: r.subject })) }
        : { reply: 'Хорошо. Если список верен — нажмите «Список верен, дальше».', actions: [] };
    }
  } else if (step === 'Опыт: чего не делали') {
    const has = !/списка ещё нет/.test(/<requirements>\n([\s\S]*?)\n<\/requirements>/.exec(system)?.[1] ?? 'списка ещё нет');
    if (!has) {
      output = {
        reply: 'Отметьте номерами: что делали, что похожее, остальное — не делали. (демо макета: список один и тот же)',
        actions: [act('do', 'requirements_set', { items: ['Проектирование высоконагруженных систем', 'Опыт с AWS', 'Защита архитектурных решений', 'gRPC', 'Описание процессов в BPMN', 'Событийная архитектура', 'Управление бэклогом', 'A/B-эксперименты', 'Работа с BI-системами', 'Нагрузочное тестирование', 'UML', 'Интеграция с государственными системами'] })],
      };
    } else if (self) {
      output = { reply: 'Отметьте номерами: что делали, что похожее, остальное — не делали.', actions: [] };
    } else {
      const part = (re: RegExp) => nums(re.exec(said)?.[1] ?? '');
      const params: Record<string, unknown> = { did: part(/(?<!не )делал[а-я]*[:\s]+([\d,\s]+)/), similar: part(/похож[а-я]*[:\s]+([\d,\s]+)/), didnt: part(/не делал[а-я]*[:\s]+([\d,\s]+)/) };
      if (/остальн/.test(said)) params.rest = 'didnt';
      output = { reply: /остальн/.test(said) ? 'Отметил всё. Нажмите «Отметки верны, дальше».' : 'Отметил. Остальное можно одной фразой: «остальное не делал».', actions: [act('do', 'requirements_mark', params)] };
    }
  } else if (step === 'Условия') {
    if (self) {
      output = { reply: 'Языки из резюме: английский, русский — верно? И про страны:\n1. Где готовы жить и работать в любом формате — офис, гибрид, удалёнка?\n2. Где готовы жить, но работать только удалённо?\n3. В каких отраслях и типах компаний не хотите работать?\n4. Что ещё точно не подходит?\nМожно называть регионы — «ЕС», «страны Залива»: я разверну их в страны, лишние уберёте.', actions: [] };
    } else if (/ирак/.test(said)) {
      output = { reply: 'В «Странах Персидского залива» у меня шесть стран Совета сотрудничества, Ирака среди них нет. Добавить Ирак в этот регион? Тогда он появится и в списке, где регион стоит.', actions: [act('propose', 'region_edit', { region: 'страны Залива', country: 'Ирак', op: 'add' })] };
    } else if (yes && open.length) {
      output = { reply: 'Добавил.', actions: applyOpen() };
    } else {
      output = {
        reply: 'Записал. «ЕС» развернул в страны, Францию убрал, Португалию записал в «Только удалённо» вместе со странами Залива. Гемблинг записал в особые правила. Удалёнка без привязки к стране подходит всегда. Что-то поправить? (демо макета: запись одна и та же для любого ответа)',
        actions: [
          act('do', 'conditions_set', { languages: ['ru', 'en'], anyFormat: { add: ['ЕС', 'Сербия'], remove: ['Франция'] }, remoteOnly: { add: ['Португалия', 'страны Залива'] } }),
          act('do', 'role_set', { memoRules: [...(role.memoRules ?? []).filter((r) => !/гемблинг/.test(r)), 'гемблинг — не подходит'] }),
        ],
      };
    }
  } else {
    // «Источники»: фильтры строит приложение из роли, грейдов и стран — на сайте источника человек ничего не настраивает.
    const connected = /LinkedIn: вход выполнен/.test(system);
    const filters = JSON.parse(/<filters>\n(\[[\s\S]*?\])\n<\/filters>/.exec(system)?.[1] ?? '[]') as { id: string; title: string; state: string; numbers?: { found: number; kept: number } }[];
    const first = role.roles?.[0]?.name ?? 'Бизнес- и системный аналитик';
    if (!connected) {
      output = { reply: 'Последний шаг — источники. Фильтр — это один поиск в источнике; по подходящим фильтрам приложение потом и будет искать вакансии. Подключите источник: войдите в LinkedIn или введите ключ hirify в таблице — и я предложу фильтры по вашим ролям, грейдам и странам.', actions: [] };
    } else if (yes && open.length) {
      output = { reply: 'Создал — строки в таблице, пока «не проверен». Нажмите «Проверить фильтры»: посмотрим, сколько вакансий по ним приходит.', actions: applyOpen() };
    } else if (/Проверка фильтров закончилась/.test(prompt)) {
      const checked = filters.filter((f) => f.numbers);
      const wide = checked.find((f) => f.numbers!.kept * 3 < f.numbers!.found);
      output = { reply: `Проверил: ${checked.map((f) => `«${f.title}» — взято ${f.numbers!.kept} из ${f.numbers!.found}`).join('; ')}.${wide ? ` В «${wide.title}» много лишнего — можно сузить слова.` : ''} Что устраивает — отметьте «Подходит» или скажите мне.`, actions: [] };
    } else if (!filters.length && (self || /фильтр|предлож/.test(said))) {
      output = {
        reply: 'Вход в LinkedIn выполнен. По вашим ролям, грейдам и странам предлагаю такие фильтры:\n1. business analyst · Serbia — Сербия у вас «В любом формате»\n2. business analyst · European Union — один фильтр на весь ЕС вместо фильтра на каждую страну: быстрее проверять; вакансии из Франции попадут в выдачу, их отсеет оценка. Могу и по странам — скажите\n3. business analyst · Portugal · удалённо — Португалия у вас «Только удалённо»\n4. system analyst · Worldwide · удалённо\nСоздать все четыре? Можно поправить словами.',
        actions: [act('propose', 'filters_set', { filters: [
          { source: 'linkedin', role: first, keywords: 'business analyst', place: 'Сербия', remote: false },
          { source: 'linkedin', role: first, keywords: 'business analyst', place: 'ЕС', remote: false },
          { source: 'linkedin', role: first, keywords: 'business analyst', place: 'Португалия', remote: true },
          { source: 'linkedin', role: first, keywords: 'system analyst', place: '', remote: true },
        ] })],
      };
    } else if (/подход|норм|устраива/.test(said)) {
      const ids = filters.filter((f) => f.state === 'проверен, ждёт решения').map((f) => f.id);
      output = ids.length
        ? { reply: 'Отметил проверенные фильтры подходящими — заново их проверять не буду. Можно нажать «Закончить настройку».', actions: [act('do', 'filter_approve', { ids, approved: true })] }
        : { reply: 'Отмечать пока нечего — сначала нажмите «Проверить фильтры».', actions: [] };
    } else {
      output = { reply: 'Скажите, что поменять в фильтре — слова, место или формат, — или удалите его крестиком. Проверенные фильтры отметьте «Подходит».', actions: [] };
    }
  }
} else if (has('actions')) {
  // Агент (ADR 0012): интервью (08 TP-5b) и несогласие — по последней реплике соискателя.
  delay = 1200;
  const system = args.includes('--system-prompt-file') ? readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8') : '';
  const lines = prompt.split(/\r?\n/);
  const replicas = lines.filter((l) => l.startsWith('[соискатель] ')).map((l) => l.slice(13));
  const said = (replicas.at(-1) ?? '').toLowerCase();
  const talk = replicas.join(' ').toLowerCase();
  const appliedIds = new Set([...prompt.matchAll(/\(применено предложение (\d+)/g)].map((m) => Number(m[1])));
  const open = [...prompt.matchAll(/\(предложение (\d+), (interview_set|conditions_set|role_set|resume_rules_set|resume_style_set)/g)]
    .map((m) => ({ id: Number(m[1]), type: m[2] }))
    .filter((p) => !appliedIds.has(p.id));
  const role = JSON.parse(/<role>\s*(\{[\s\S]*?\})\s*<\/role>/.exec(system)?.[1] ?? '{}') as { memoRules?: string[] };
  const country = ['Польша', 'Литва', 'Латвия', 'Болгария', 'Сербия', 'Турция', 'Кипр', 'Армения'].find((c) => said.includes(c.toLowerCase().slice(0, 5)));
  const inVacancy = /<vacancy id="(\d+)">/.test(prompt);
  const resumeRules = JSON.parse(/<resume_rules>\s*(\[[\s\S]*?\])\s*<\/resume_rules>/.exec(system)?.[1] ?? '[]') as string[];
  const propose = (type: string, summary: string, params: unknown) => ({ op: 'propose', type, proposal: null, summary, params_json: JSON.stringify(params) });
  if (/оформлени|как в (моём|моем) резюме|классическ|компакт|шрифт|заголовк/.test(said)) {
    // 19 RS-19: оформление — предложением; параметры — из описания резюме соискателя или «Классическое».
    const design = JSON.parse(/<resume_design>\s*(\{[\s\S]*?\})\s*<\/resume_design>/.exec(system)?.[1] ?? 'null') as { style?: Record<string, unknown> } | null;
    const own = /как в (моём|моем) резюме|моё|мое|как у меня/.test(said) && design?.style;
    const params = own ? design!.style! : /классическ/.test(said) ? { preset: 'classic' } : /компакт/.test(said) ? { preset: 'compact' } : /шрифт/.test(said) ? { fontSize: 13.5 } : { accentColor: '#1f4e79' };
    output = { reply: own ? 'Предлагаю собирать резюме в оформлении вашего файла — проверьте.' : 'Предлагаю так — проверьте.', actions: [propose('resume_style_set', 'Оформление', params)] };
  } else if (/^правил[оа] резюме[:\s]/.test(said.trim())) {
    // 19 RS-18: правило резюме — предложение, применяется после «Да».
    const rule = (replicas.at(-1) ?? '').replace(/^правил[оа] резюме[:\s]*/i, '').trim().replace(/[.!]$/, '');
    output = rule
      ? { reply: `Записываю в правила резюме: «${rule}» — проверьте.`, actions: [{ op: 'propose', type: 'resume_rules_set', proposal: null, summary: 'Правила резюме', params_json: JSON.stringify({ rules: [...resumeRules, rule] }) }] }
      : { reply: 'Какое правило добавить? Например: «в навыках сначала инструменты из вакансии».', actions: [] };
  } else if (inVacancy && /резюме|подними|опусти|убери пункт|название\s*[—-]|на русском|на английском/.test(said)) {
    // 08 RV-09: «Агент» — диспетчер, сборщик резюме — инструмент (resume_build, ADR 0012).
    const lang = /на русском/.test(said) ? 'ru' : /на английском/.test(said) ? 'en' : null;
    const wish = (replicas.at(-1) ?? '').replace(/^поправить резюме:\s*/i, '').trim();
    output = {
      reply: `Пересобираю резюме${lang ? (lang === 'ru' ? ' на русском' : ' на английском') : ''}: «${wish}». Оно обновится в карточке через несколько секунд.`,
      actions: [{ op: 'do', type: 'resume_build', proposal: null, summary: 'Резюме', params_json: JSON.stringify({ wish, lang }) }],
    };
  } else if (/^(да|давай|ок|записывай)/.test(said.trim()) && open.length) {
    const last = open.reduce((a, b) => (b.id > a.id ? b : a));
    const done = { interview_set: 'Записал.', role_set: 'Поправил роль. На новые вакансии — сразу, разобранные — по перепроверке.', resume_rules_set: 'Записал правило. Действует на новые сборки; собранные резюме — «могло устареть».', resume_style_set: 'Готово: резюме собираются в новом оформлении — образец в «Настройки → Профиль → Оформление резюме».' } as Record<string, string>;
    output = { reply: done[last.type] ?? 'Поправил условия. На новые вакансии — сразу, разобранные — по перепроверке.', actions: [{ op: 'apply', type: last.type, proposal: last.id, summary: 'Применить', params_json: '{}' }] };
  } else if (country && /удал[её]нно|формат|не работа|стран/.test(said)) {
    // 06 CN-02: правка «Моих условий» — предложение, применяется после «Да».
    const remove = /убер|удали|исключ|не работа/.test(said);
    const list = /удал[её]нно/.test(said) ? 'remoteOnly' : 'anyFormat';
    const params = remove ? { anyFormat: { remove: [country] }, remoteOnly: { remove: [country] } } : { [list]: { add: [country] } };
    output = { reply: remove ? `Убираю ${country} из ваших стран — проверьте.` : `Добавляю ${country} в «${list === 'remoteOnly' ? 'Только удалённо' : 'В любом формате'}» — проверьте.`, actions: [{ op: 'propose', type: 'conditions_set', proposal: null, summary: 'Условия', params_json: JSON.stringify(params) }] };
  } else if (/не подходит|стоп-фактор|не рассматрива/.test(said)) {
    const what = (/(?:не подходит|стоп-фактор|не рассматриваем)[:,—\s]+(.+)/.exec(replicas.at(-1) ?? '')?.[1] ?? 'нужен допуск к коммерческой тайне заказчика').replace(/[.!]$/, '');
    const current = /<vacancy id="(\d+)">/.test(prompt);
    output = {
      reply: `Записываю в особые правила: «${what} — не подходит» — проверьте.${current ? ' Вердикт этой вакансии отметил как «Не подходит».' : ''}`,
      actions: [
        { op: 'propose', type: 'role_set', proposal: null, summary: 'Роль', params_json: JSON.stringify({ memoRules: [...(role.memoRules ?? []), `${what} — не подходит`] }) },
        ...(current ? [{ op: 'do', type: 'disagree', proposal: null, summary: 'Несогласие', params_json: JSON.stringify({ verdict: 'no', comment: `условие соискателя: ${what}` }) }] : []),
      ],
    };
  } else if (/интервью|interview|собес|техничк|скрининг/.test(talk)) {
    const minutes = /(\d+)\s*(мин|minutes|min)/.exec(talk)?.[1] ?? (/полчаса|30/.test(talk) ? '30' : /час|hour/.test(talk) ? '60' : null);
    // Отклик: текущая вакансия или по компании из <applications>.
    const current = /<vacancy id="(\d+)">/.exec(prompt)?.[1];
    const apps = [...system.matchAll(/- vacancy_id (\d+): ([^—\r\n]+) —/g)].map((m) => ({ id: m[1], company: m[2].trim() }));
    const found = current ?? apps.find((a) => talk.includes(a.company.toLowerCase().split(' ')[0]))?.id;
    if (!found) {
      output = { reply: `С какой компанией интервью? Активные отклики: ${apps.map((a) => a.company).join(', ')}.`, actions: [] };
    } else if (!minutes) {
      output = { reply: 'Сколько длится интервью? В сообщении не сказано.', actions: [] };
    } else {
      const time = /(\d{1,2})[:.](\d{2})/.exec(talk) ?? /в (\d{1,2})/.exec(talk);
      const hour = time ? Number(time[1]) : 12;
      const min = time && time[2] ? time[2] : '00';
      const day = new Date(Date.now() + 2 * 86_400_000);
      const local = `${day.toISOString().slice(0, 10)}T${String(hour).padStart(2, '0')}:${min}`;
      const tz = /cet|cest|белград/.test(talk) ? 'Europe/Belgrade' : 'Asia/Yerevan';
      const stage = /тех|tech/.test(talk) ? 'tech' : /фит|fit|финал/.test(talk) ? 'fit' : /менеджер|руководител|manager/.test(talk) ? 'manager' : /тестов|с командой|ceo|бар-рейзер/.test(talk) ? 'other' : 'screen';
      const stageName = stage !== 'other' ? null : /тестов/.test(talk) ? 'Разбор тестового' : /ceo/.test(talk) ? 'С CEO' : 'С командой';
      const link = /(https?:\/\/\S+)/.exec(replicas.join(' '))?.[1] ?? null;
      const inCalendar = /invite sent|приглашени|уже в google|уже в календар|в календарь не надо|не синхрон/.test(talk);
      output = {
        reply: 'Записываю интервью — проверьте.',
        actions: [{ op: 'propose', type: 'interview_set', proposal: null, summary: 'Интервью', params_json: JSON.stringify({ vacancy_id: Number(found), interview_id: null, stage, stage_name: stageName, local, tz, duration_min: Number(minutes), link, in_calendar: inCalendar }) }],
      };
    }
  }
  const last = prompt.slice(-800).toLowerCase();
  const verdict = /не подходит|сильн|стоп/.test(last) ? 'no' : /оговорк|слаб/.test(last) ? 'caveats' : /подходит|мэтч/.test(last) ? 'ok' : null;
  output = output ?? (verdict
    ? {
        reply: 'Понял, записываю несогласие.',
        actions: [{ op: 'do', type: 'disagree', proposal: null, summary: 'Несогласие с вердиктом', params_json: JSON.stringify({ verdict, comment: 'демо: из чата макета' }) }],
      }
    : { reply: 'Какой вердикт правильный — «Подходит», «Подходит с оговорками» или «Не подходит»? И коротко почему.', actions: [] });
} else if (has('places') && has('coverage')) {
  // Резюме под вакансию (08 RV-04): демо-сборка; «название — …» в пожелании агента меняет название.
  delay = 3000;
  const lang = /Язык резюме: русский/.test(prompt) ? 'ru' : 'en';
  const wished = /название\s*[—-]\s*([^\r\n,«»"]+)/i.exec(/<wish>([\s\S]*?)<\/wish>/.exec(prompt)?.[1] ?? '')?.[1]?.trim();
  // Пункты — из банка в системном промпте сборщика (<stories>), как у настоящей модели.
  const system = readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
  output = demoResume(wished ?? title, lang, parseBank(/<stories>\n([\s\S]*?)\n<\/stories>/.exec(system)?.[1] ?? ''));
} else if (has('questions') && has('summary')) {
  // Разбор интервью по транскрипту (08 TP-5c): вопросы — из самого транскрипта; с пометкой — «идёт» почти до таймаута.
  const transcript = /<transcript>\n([\s\S]*?)\n<\/transcript>/.exec(prompt)?.[1] ?? '';
  const system = readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
  delay = transcript.includes(SLOW_MARK) ? 580_000 : 4000;
  output = demoReview(transcript, [...system.matchAll(/^### (PR-\d+\. .+)$/gm)].map((m) => m[1].trim()));
} else if (has('people')) {
  delay = 2000;
  output = {
    company_linkedin_url: 'https://www.linkedin.com/company/example/',
    people: [
      { name: 'Анна Демо', role: 'IT Recruiter', priority: 2, why: 'Нанимает в IT (демо).', linkedin_url: 'https://www.linkedin.com/in/demo-anna/', email: null, email_kind: null, email_evidence_url: null, email_pattern: null, source_url: 'https://www.linkedin.com/in/demo-anna/', confidence: 'medium' },
    ],
    notes: 'Демо-поиск макета.',
  };
} else {
  process.stdout.write(JSON.stringify({ is_error: true, result: 'подставной Claude макета не умеет этот вызов' }));
  process.exit(0);
}

await new Promise((resolve) => setTimeout(resolve, delay));
process.stdout.write(JSON.stringify({ is_error: false, result: '', structured_output: output, total_cost_usd: 0, usage: {} }));
