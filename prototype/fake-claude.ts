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
let output: unknown;
let delay = 300;

if (has('requirements') && has('verdict')) {
  // Анализ (ADR 0004): номер записи карты — по слову из демо-данных в тексте карты в промпте.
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
    verdict: demo?.verdict ?? 'weak_gap',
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
} else if (has('stop') && has('factor')) {
  // Предварительный отсев (06 раздел 9).
  const quote = /Fluent English and Serbian[^\n]*/.exec(prompt)?.[0] ?? null;
  output = quote
    ? { stop: true, factor: 'language', quote, reason: 'Обязателен сербский язык.' }
    : { stop: false, factor: null, quote: null, reason: 'Явных стоп-факторов нет.' };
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
} else if (has('actions')) {
  // Агент (ADR 0012): интервью (08 TP-5b) и несогласие — по последней реплике соискателя.
  delay = 1200;
  const system = args.includes('--system-prompt-file') ? readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8') : '';
  const lines = prompt.split(/\r?\n/);
  const replicas = lines.filter((l) => l.startsWith('[соискатель] ')).map((l) => l.slice(13));
  const said = (replicas.at(-1) ?? '').toLowerCase();
  const talk = replicas.join(' ').toLowerCase();
  const appliedIds = new Set([...prompt.matchAll(/\(применено предложение (\d+)/g)].map((m) => Number(m[1])));
  const open = [...prompt.matchAll(/\(предложение (\d+), (interview_set|conditions_set|resume_rules_set|resume_style_set)/g)]
    .map((m) => ({ id: Number(m[1]), type: m[2] }))
    .filter((p) => !appliedIds.has(p.id));
  const conditions = JSON.parse(/<conditions>\s*(\{[\s\S]*?\})\s*<\/conditions>/.exec(system)?.[1] ?? '{}') as { relocateSelf?: string[]; extra?: string[] };
  const country = ['Польша', 'Литва', 'Латвия', 'Болгария', 'Сербия', 'Турция', 'Кипр', 'Армения'].find((c) => said.includes(c.toLowerCase().slice(0, 5)));
  const inVacancy = /<vacancy id="(\d+)">/.test(prompt);
  const resumeRules = JSON.parse(/<resume_rules>\s*(\[[\s\S]*?\])\s*<\/resume_rules>/.exec(system)?.[1] ?? '[]') as string[];
  // Первичная настройка (08 TP-0): пока в промпте есть <setup>, макет ведёт по шагам — резюме и роль → оформление → условия.
  const inSetup = system.includes('<setup>');
  const openAny = [...prompt.matchAll(/\(предложение (\d+), (\w+)/g)].map((m) => ({ id: Number(m[1]), type: m[2] })).filter((p) => !appliedIds.has(p.id));
  const stepLeft = (title: string) => new RegExp(`\\[не сделано\\] ${title}`).test(system);
  const propose = (type: string, summary: string, params: unknown) => ({ op: 'propose', type, proposal: null, summary, params_json: JSON.stringify(params) });
  if (inSetup && /^(да|давай|ок|записывай)/.test(said.trim()) && openAny.length) {
    const designNow = /\[не сделано, необязательно\] Резюме: пункты и оформление/.test(system) && !openAny.some((p) => p.type === 'resume_style_set');
    const next = stepLeft('Резюме и опыт') && !openAny.some((p) => p.type === 'story_set')
      ? 'Загрузите резюме кнопкой «📎 Резюме» — разберу его на роль, карту и истории.'
      : designNow && openAny.some((p) => p.type === 'story_set')
        ? 'Записал. Пункты у вас сильные: глагол и результат с цифрой. Теперь оформление: образец — «Настройки → Профиль → Показать оформление». Собирать резюме как в вашем файле или оставить классическое?'
        : stepLeft('Мои условия') && !openAny.some((p) => p.type === 'conditions_set')
          ? 'Записал. Следующий шаг — условия: где вы живёте, какое гражданство, куда готовы переехать сами и на каких языках работаете?'
          : 'Записал. Остались шаги, которые делаете вы сами: «Настройки → Шапка резюме» и «Настройки → Источники». После них нажмите «Проверить».';
    output = { reply: next, actions: openAny.map((p) => ({ op: 'apply', type: p.type, proposal: p.id, summary: 'Применить', params_json: '{}' })) };
  } else if (inSetup && stepLeft('Резюме и опыт') && /резюме/.test(said)) {
    // Реплика с резюме многострочная — длину считаем от начала последней реплики до конца разговора.
    output = prompt.slice(prompt.lastIndexOf('[соискатель] ')).split('</conversation>')[0].trim().length < 120
      ? { reply: 'Загрузите резюме кнопкой «📎 Резюме» — приложение уберёт контакты, я разберу его на роль, карту близости и истории.', actions: [] }
      : {
          reply: 'По резюме предлагаю роль, три записи карты и первую историю (демо макета: записи одни и те же для любого текста). Поправить можно по номерам: «третье убери». После «да» — проверка пунктов и оформление.',
          actions: [
            propose('role_set', 'Роль', { name: 'Бизнес- и системный аналитик', targetTitles: ['business analyst', 'system analyst', 'системный аналитик', 'бизнес-аналитик'], juniorStop: true }),
            propose('map_set', 'Карта', { subject: 'SQL', kind: 'tool', level: 'have', evidence: 'Lumen Pay, 3 года: выборки для сверки платежей', section: 'Инструменты', aliases: null, replaces: null }),
            propose('map_set', 'Карта', { subject: 'REST API', kind: 'skill', level: 'have', evidence: 'Lumen Pay: спецификации интеграций с банками', section: 'Навыки', aliases: null, replaces: null }),
            propose('map_set', 'Карта', { subject: 'Платежи', kind: 'domain', level: 'have', evidence: 'Lumen Pay, 3 года', section: 'Домены', aliases: null, replaces: null }),
            propose('story_set', 'История', {
              code: 'PR-01',
              section: 'Lumen Pay',
              title: 'Сверка платежей с банками',
              short: 'Спроектировал автоматическую сверку платежей с тремя банками',
              did: 'Собрал требования, описал форматы выписок и правила сопоставления, написал спецификацию API',
              result: 'нет данных',
              bullets: [{ en: 'Designed automated payment reconciliation with three partner banks: requirements, statement formats, matching rules and API specification.', ru: 'Спроектировал автоматическую сверку платежей с тремя банками-партнёрами: требования, форматы выписок, правила сопоставления и спецификация API.', only: null }],
            }),
          ],
        };
  } else if (/оформлени|как в (моём|моем) резюме|классическ|компакт|шрифт|заголовк/.test(said)) {
    // 19 RS-19: оформление — предложением; параметры — из описания резюме соискателя или «Классическое».
    const design = JSON.parse(/<resume_design>\s*(\{[\s\S]*?\})\s*<\/resume_design>/.exec(system)?.[1] ?? 'null') as { style?: Record<string, unknown> } | null;
    const own = /как в (моём|моем) резюме|моё|мое|как у меня/.test(said) && design?.style;
    const params = own ? design!.style! : /классическ/.test(said) ? { preset: 'classic' } : /компакт/.test(said) ? { preset: 'compact' } : /шрифт/.test(said) ? { fontSize: 13.5 } : { accentColor: '#1f4e79' };
    output = { reply: own ? 'Предлагаю собирать резюме в оформлении вашего файла — проверьте.' : 'Предлагаю так — проверьте.', actions: [propose('resume_style_set', 'Оформление', params)] };
  } else if (inSetup && stepLeft('Мои условия') && /живу|гражданств|переех|язык/.test(said)) {
    output = { reply: 'Записываю условия — проверьте.', actions: [propose('conditions_set', 'Условия', { residence: 'Армения', citizenship: 'Казахстан', relocateSelf: ['Сербия', 'Кипр'], languages: ['ru', 'en'] })] };
  } else if (inSetup && stepLeft('Роль') && /ищу|роль|вакансии|junior|джун/.test(said)) {
    output = { reply: 'Записываю роль — проверьте.', actions: [propose('role_set', 'Роль', { name: 'Бизнес- и системный аналитик', targetTitles: ['business analyst', 'system analyst', 'системный аналитик', 'бизнес-аналитик'], juniorStop: true })] };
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
    const done = { interview_set: 'Записал.', resume_rules_set: 'Записал правило. Действует на новые сборки; собранные резюме — «могло устареть».', resume_style_set: 'Готово: резюме собираются в новом оформлении — образец в «Настройки → Профиль → Оформление резюме».' } as Record<string, string>;
    output = { reply: done[last.type] ?? 'Поправил условия. На новые вакансии — сразу, разобранные — по перепроверке.', actions: [{ op: 'apply', type: last.type, proposal: last.id, summary: 'Применить', params_json: '{}' }] };
  } else if (country && /переезд|переед|стран/.test(said)) {
    // 06 CN-02: правка «Моих условий» — предложение, применяется после «Да».
    const list = conditions.relocateSelf ?? [];
    const remove = /убер|удали|исключ/.test(said);
    const next = remove ? list.filter((c) => c !== country) : [...list, country];
    output = { reply: remove ? `Убираю ${country} из стран переезда — проверьте.` : `Добавляю ${country} в страны, куда вы переедете сами, — проверьте.`, actions: [{ op: 'propose', type: 'conditions_set', proposal: null, summary: 'Условия', params_json: JSON.stringify({ relocateSelf: next }) }] };
  } else if (/стоп-фактор|не рассматрива/.test(said)) {
    const what = (/(?:стоп-фактор|не рассматриваем)[:,—\s]+(.+)/.exec(replicas.at(-1) ?? '')?.[1] ?? 'нужен допуск к коммерческой тайне заказчика').replace(/[.!]$/, '');
    const current = /<vacancy id="(\d+)">/.test(prompt);
    output = {
      reply: `Записываю в ваши стоп-факторы: «${what}» — проверьте.${current ? ' Вердикт этой вакансии отметил как стоп-фактор.' : ''}`,
      actions: [
        { op: 'propose', type: 'conditions_set', proposal: null, summary: 'Условия', params_json: JSON.stringify({ extra: [...(conditions.extra ?? []), what] }) },
        ...(current ? [{ op: 'do', type: 'disagree', proposal: null, summary: 'Несогласие', params_json: JSON.stringify({ verdict: 'stop', comment: `стоп-фактор соискателя: ${what}` }) }] : []),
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
  const verdict = /мэтч|подходит/.test(last) ? 'match' : /слаб/.test(last) ? 'weak_gap' : /сильн/.test(last) ? 'strong_gap' : /стоп/.test(last) ? 'stop' : null;
  output = output ?? (verdict
    ? {
        reply: 'Понял, записываю несогласие.',
        actions: [{ op: 'do', type: 'disagree', proposal: null, summary: 'Несогласие с вердиктом', params_json: JSON.stringify({ verdict, comment: 'демо: из чата макета' }) }],
      }
    : { reply: 'Какой вердикт правильный — мэтч, слабый гэп, сильный гэп или стоп? И коротко почему.', actions: [] });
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
