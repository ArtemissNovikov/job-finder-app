// Демо-данные макета (13): вымышленные вакансии, по которым видны все состояния интерфейса.
// Разбор каждой — заранее заданный ответ подставного Claude (prototype/fake-claude.ts); сохраняется через настоящий воркер.
import type { Verdict } from '../src/shared/types.ts';
import { titleAllowed, type BankPlace } from '../src/server/resume-bank.ts';

export interface DemoRequirement {
  quote: string;
  mandatory: boolean;
  assessment: 'covered' | 'near' | 'far' | 'other_profession' | 'condition';
  /** Слово для поиска записи карты близости; нет — «оценено агентом». */
  map?: string;
  rationale?: string;
  caveat?: boolean;
  /** Цитаты намеренно нет в тексте вакансии — пример отказа по условию, который приложение не засчитало (06 MR-14). */
  noQuote?: boolean;
}

export interface DemoVacancy {
  key: string;
  source: 'hirify' | 'linkedin';
  title: string;
  company: string;
  daysAgo: number;
  text: string;
  /** Ожидаемый вердикт: приложение считает его по оценкам требований (06 MR-01) — сверяет тест. */
  verdict: Verdict;
  summary: string;
  requirements: DemoRequirement[];
  publisher?: 'employer' | 'agency';
  /** Что с вакансией после разбора — шаги соискателя в приложении. */
  then?:
    | { do: 'seen' }
    | { do: 'letter' }
    | { do: 'disagree'; verdict: Verdict; comment: string }
    | { do: 'apply'; contact: string; status?: 'applied' | 'screen' | 'tech' | 'offer' | 'declined'; daysAgo?: number }
    | { do: 'skip' }
    | { do: 'error' };
  /** Копия этой вакансии в другом источнике (D-11). */
  copyIn?: 'hirify' | 'linkedin';
  hints?: Record<string, unknown>;
}

const block = (about: string, tasks: string[], reqs: string[], conditions: string[]) =>
  `${about}\n\nЗадачи:\n${tasks.map((t) => `- ${t}`).join('\n')}\n\nТребования:\n${reqs.map((t) => `- ${t}`).join('\n')}\n\nУсловия:\n${conditions.map((t) => `- ${t}`).join('\n')}`;

const en = (about: string, tasks: string[], reqs: string[], conditions: string[]) =>
  `About the job\n${about}\n\nResponsibilities\n${tasks.map((t) => `- ${t}`).join('\n')}\n\nRequirements\n${reqs.map((t) => `- ${t}`).join('\n')}\n\nWhat we offer\n${conditions.map((t) => `- ${t}`).join('\n')}`;

export const DEMO: DemoVacancy[] = [
  {
    key: 'alfa',
    source: 'hirify',
    title: 'Системный аналитик (Платежи)',
    company: 'Альфа Финтех',
    daysAgo: 1,
    text: block(
      'Альфа Финтех — платёжный сервис для малого бизнеса. Ищем системного аналитика в команду эквайринга.',
      ['Проектировать интеграции с банками-партнёрами', 'Писать требования и контракты REST API', 'Описывать процессы в BPMN'],
      ['Опыт системного анализа от 3 лет', 'Проектирование REST API и OpenAPI', 'Нотация BPMN 2.0', 'SQL на уровне сложных запросов'],
      ['Удалённо', 'Зарплата от 300 000 ₽'],
    ),
    verdict: 'ok',
    summary: 'Все требования есть в карте: интеграции, REST API, BPMN, SQL.',
    requirements: [
      { quote: 'Опыт системного анализа от 3 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Проектирование REST API и OpenAPI', mandatory: true, assessment: 'covered', map: 'REST API' },
      { quote: 'Нотация BPMN 2.0', mandatory: true, assessment: 'covered', map: 'BPMN' },
      { quote: 'SQL на уровне сложных запросов', mandatory: true, assessment: 'covered', map: 'SQL' },
    ],
    copyIn: 'linkedin',
    hints: { work_format: ['remote'], grades: ['middle', 'senior'], salary: { from: 300000, currency: 'RUB', period: 'month' } },
  },
  {
    key: 'nordpay',
    source: 'linkedin',
    title: 'Senior Business Analyst (Payments)',
    company: 'Nordpay',
    daysAgo: 2,
    text: en(
      'Nordpay builds card issuing for European neobanks. We are hiring a Senior Business Analyst in Belgrade.',
      ['Gather and document requirements for card processing', 'Work with product owners and engineering', 'Support UAT'],
      ['5+ years as a Business Analyst', 'Experience with card schemes (Visa, Mastercard)', 'Writing user stories and acceptance criteria', 'Fluent English'],
      ['Hybrid in Belgrade', 'Relocation support'],
    ),
    verdict: 'caveats',
    summary: 'Карточный процессинг знаком только по смежному опыту платежей — подходит с оговоркой.',
    requirements: [
      { quote: '5+ years as a Business Analyst', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Experience with card schemes (Visa, Mastercard)', mandatory: true, assessment: 'near', rationale: 'Платежи были, карточные схемы — нет.', caveat: true },
      { quote: 'Writing user stories and acceptance criteria', mandatory: true, assessment: 'covered', map: 'User Story' },
      { quote: 'Fluent English', mandatory: true, assessment: 'covered', map: 'Английский' },
      // 06 MR-14: модель сослалась на требование, которого в тексте нет, — отказ не засчитан, в карточке — пометка.
      { quote: 'Fluent Serbian is required', mandatory: true, assessment: 'condition', rationale: 'Обязателен сербский язык.', noQuote: true },
    ],
    hints: { location: 'Belgrade, Serbia', workplace: 'Hybrid', employment: 'Full-time' },
  },
  {
    key: 'beta',
    source: 'hirify',
    title: 'Бизнес-аналитик (CRM)',
    company: 'Бета Ритейл',
    daysAgo: 3,
    text: block(
      'Бета Ритейл развивает программу лояльности. Нужен бизнес-аналитик на внедрение CRM.',
      ['Собирать требования у маркетинга', 'Готовить постановки для команды CRM', 'Проводить UAT'],
      ['Опыт бизнес-анализа от 3 лет', 'Опыт внедрения CRM', 'Знание Salesforce будет плюсом'],
      ['Гибрид, Москва', 'Белая зарплата'],
    ),
    verdict: 'caveats',
    summary: 'CRM есть, Salesforce — нет; это желательное требование.',
    requirements: [
      { quote: 'Опыт бизнес-анализа от 3 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Опыт внедрения CRM', mandatory: true, assessment: 'covered', map: 'CRM' },
      { quote: 'Знание Salesforce будет плюсом', mandatory: false, assessment: 'near', rationale: 'Работал с другой CRM.' },
    ],
    then: { do: 'seen' },
  },
  {
    key: 'gamma',
    source: 'hirify',
    title: 'Product Owner (Интеграции)',
    company: 'Гамма Логистик',
    daysAgo: 4,
    text: block(
      'Гамма Логистик — платформа для перевозчиков. Ищем владельца продукта для направления интеграций.',
      ['Вести бэклог интеграций с партнёрами', 'Приоритизировать задачи', 'Общаться с партнёрами и командой'],
      ['Опыт работы владельцем продукта или аналитиком от 3 лет', 'Понимание REST API и интеграций', 'Английский B2'],
      ['Удалённо', 'Контакт для отклика: @gamma_hr в Telegram'],
    ),
    verdict: 'caveats',
    summary: 'Роль владельца продукта — смежная: был гибрид аналитика и менеджера.',
    requirements: [
      { quote: 'Опыт работы владельцем продукта или аналитиком от 3 лет', mandatory: true, assessment: 'near', rationale: 'Был гибрид аналитика и менеджера.' },
      { quote: 'Понимание REST API и интеграций', mandatory: true, assessment: 'covered', map: 'REST API' },
      { quote: 'Английский B2', mandatory: true, assessment: 'covered', map: 'Английский' },
    ],
    then: { do: 'letter' },
  },
  {
    key: 'cyfin',
    source: 'linkedin',
    title: 'System Analyst',
    company: 'Cyfin Brokers',
    daysAgo: 1,
    text: en(
      'Cyfin Brokers is a regulated broker in Limassol. We need a System Analyst for our trading platform integrations.',
      ['Design integrations with liquidity providers', 'Write API specifications', 'Analyse incidents together with support'],
      ['3+ years in system analysis', 'REST and message queues', 'SQL'],
      ['Office in Limassol', 'Relocation package'],
    ),
    verdict: 'ok',
    summary: 'Интеграции, API и SQL — всё есть в карте.',
    requirements: [
      { quote: '3+ years in system analysis', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'REST and message queues', mandatory: true, assessment: 'covered', map: 'REST API' },
      { quote: 'SQL', mandatory: true, assessment: 'covered', map: 'SQL' },
    ],
    hints: { location: 'Limassol, Cyprus', workplace: 'On-site', employment: 'Full-time' },
  },
  {
    key: 'delta',
    source: 'hirify',
    title: 'Аналитик (Страхование)',
    company: 'Дельта Страхование',
    daysAgo: 2,
    text: block('Дельта Страхование ищет аналитика в команду урегулирования убытков.', ['Описывать процессы'], ['Опыт анализа от 2 лет'], ['Офис']),
    verdict: 'ok',
    summary: '',
    requirements: [],
    then: { do: 'error' },
  },
  // --- Отсеянные ---
  {
    key: 'serb',
    source: 'linkedin',
    title: 'Business Analyst',
    company: 'Belcard',
    daysAgo: 2,
    text: en(
      'Belcard is a payment processor in Belgrade.',
      ['Gather requirements for issuing and acquiring'],
      ['3+ years as a Business Analyst', 'Fluent English and Serbian, written and spoken'],
      ['On-site in Belgrade'],
    ),
    verdict: 'no',
    summary: '',
    requirements: [],
  },
  {
    key: 'mes',
    source: 'hirify',
    title: 'Системный аналитик (MES)',
    company: 'Эпсилон Завод',
    daysAgo: 5,
    text: block(
      'Эпсилон Завод автоматизирует производство.',
      ['Внедрять MES', 'Интегрировать MES с ERP'],
      ['Опыт внедрения MES от 3 лет', 'Знание протоколов OPC UA', 'SQL'],
      ['Офис, Екатеринбург'],
    ),
    verdict: 'no',
    summary: 'Нужен практический опыт MES и промышленных протоколов — его нет.',
    requirements: [
      { quote: 'Опыт внедрения MES от 3 лет', mandatory: true, assessment: 'far', rationale: 'MES не внедрял.' },
      { quote: 'Знание протоколов OPC UA', mandatory: true, assessment: 'far', rationale: 'Промышленных протоколов в опыте нет.' },
      { quote: 'SQL', mandatory: true, assessment: 'covered', map: 'SQL' },
    ],
  },
  {
    key: 'rf',
    source: 'hirify',
    title: 'Бизнес-аналитик (Госсектор)',
    company: 'Зета Гос',
    daysAgo: 6,
    text: block(
      'Зета Гос разрабатывает системы для госзаказчиков.',
      ['Собирать требования у заказчика'],
      ['Опыт бизнес-анализа от 3 лет', 'Наличие допуска к гостайне'],
      ['Офис, Москва'],
    ),
    verdict: 'no',
    summary: 'Нужен допуск к гостайне — не подходит по условию.',
    requirements: [
      { quote: 'Опыт бизнес-анализа от 3 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Наличие допуска к гостайне', mandatory: true, assessment: 'condition', rationale: 'Нужен допуск — особое правило соискателя.' },
    ],
  },
  {
    key: 'theta',
    source: 'hirify',
    title: 'Системный аналитик (Телеком)',
    company: 'Тета Телеком',
    daysAgo: 7,
    text: block(
      'Тета Телеком развивает биллинг.',
      ['Писать требования к биллингу'],
      ['Опыт системного анализа от 3 лет', 'Опыт работы с биллингом'],
      ['Удалённо'],
    ),
    verdict: 'caveats',
    summary: 'Биллинг знаком по смежному опыту платежей.',
    requirements: [
      { quote: 'Опыт системного анализа от 3 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Опыт работы с биллингом', mandatory: true, assessment: 'near', rationale: 'Биллинг — смежный с платежами.' },
    ],
    then: { do: 'disagree', verdict: 'no', comment: 'Биллинг тут — основная работа, без него не возьмут.' },
  },
  // --- Мои отклики ---
  {
    key: 'iota',
    source: 'hirify',
    title: 'Системный аналитик (Банк)',
    company: 'Йота Банк',
    daysAgo: 12,
    text: block('Йота Банк ищет системного аналитика.', ['Интеграции с АБС'], ['Опыт системного анализа от 3 лет', 'REST API'], ['Удалённо']),
    verdict: 'ok',
    summary: 'Требования покрыты.',
    requirements: [
      { quote: 'Опыт системного анализа от 3 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'REST API', mandatory: true, assessment: 'covered', map: 'REST API' },
    ],
    then: { do: 'apply', contact: '@iota_recruiter', daysAgo: 8 },
  },
  {
    key: 'kappa',
    source: 'linkedin',
    title: 'Business Systems Analyst',
    company: 'Kappa Games',
    daysAgo: 14,
    text: en('Kappa Games is an iGaming studio in Yerevan.', ['Integrations with payment providers'], ['4+ years as a BA/SA', 'Payments integrations'], ['Office in Yerevan']),
    verdict: 'ok',
    summary: 'Требования покрыты.',
    requirements: [
      { quote: '4+ years as a BA/SA', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Payments integrations', mandatory: true, assessment: 'covered', map: 'платёж' },
    ],
    then: { do: 'apply', contact: 'https://www.linkedin.com/in/kappa-talent/', status: 'tech', daysAgo: 9 },
  },
  {
    key: 'lambda',
    source: 'hirify',
    title: 'Бизнес-аналитик (Маркетплейс)',
    company: 'Лямбда Маркет',
    daysAgo: 30,
    text: block('Лямбда Маркет — маркетплейс.', ['Требования к витрине'], ['Опыт бизнес-анализа от 3 лет', 'Опыт в e-commerce'], ['Удалённо']),
    verdict: 'caveats',
    summary: 'Требования покрыты, домен знаком частично.',
    requirements: [
      { quote: 'Опыт бизнес-анализа от 3 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Опыт в e-commerce', mandatory: true, assessment: 'near', rationale: 'Маркетплейсов не было, смежное — платежи интернет-магазинов.', caveat: true },
    ],
    then: { do: 'apply', contact: 'hr@lambda.example', daysAgo: 20 },
  },
  {
    key: 'mu',
    source: 'hirify',
    title: 'Системный аналитик (Медтех)',
    company: 'Мю Медикал',
    daysAgo: 25,
    text: block('Мю Медикал делает сервисы для клиник.', ['Интеграции с МИС'], ['Опыт системного анализа от 3 лет'], ['Удалённо']),
    verdict: 'ok',
    summary: 'Требования покрыты.',
    requirements: [{ quote: 'Опыт системного анализа от 3 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' }],
    then: { do: 'apply', contact: '@mu_hr', status: 'declined', daysAgo: 15 },
  },
  {
    key: 'nu',
    source: 'hirify',
    title: 'Бизнес-аналитик (EdTech)',
    company: 'Ню Скул',
    daysAgo: 9,
    text: block('Ню Скул — онлайн-школа.', ['Требования к платформе'], ['Опыт бизнес-анализа от 2 лет', 'Опыт в образовательных продуктах'], ['Удалённо']),
    verdict: 'caveats',
    summary: 'Домен незнаком — оговорка в отклике.',
    requirements: [
      { quote: 'Опыт бизнес-анализа от 2 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Опыт в образовательных продуктах', mandatory: true, assessment: 'near', rationale: 'Домена не было — нужна оговорка в отклике.', caveat: true },
    ],
    then: { do: 'skip' },
  },
  {
    // 06 MR-13: вакансия на украинском — отсев по языку без анализа.
    key: 'omicron',
    source: 'hirify',
    title: 'Бізнес-аналітик (Платежі)',
    company: 'Омікрон Пей',
    daysAgo: 1,
    text: `Омікрон Пей шукає бізнес-аналітика у команду, яка розробляє платіжні сервіси для європейського ринку.

Твої обов'язки:
- збір і аналіз вимог від замовника;
- опис бізнес-процесів у BPMN;
- підготовка технічних завдань для розробників, участь у демо.

Ми пропонуємо гнучкий графік, віддалену роботу та медичне страхування. Досвід роботи від трьох років, знання SQL та REST API буде перевагою.`,
    verdict: 'no',
    summary: '',
    requirements: [],
  },
];

/** Карточки, отсеянные по названию до чтения текста (06 TR-09): список «По названию» в «Отсеянных» с первого экрана макета. */
export const DEMO_TITLE_DROPPED: { key: string; source: 'hirify' | 'linkedin'; title: string; company: string; decision: 'drop_role' | 'drop_grade'; role: string | null; grade: string | null }[] = [
  { key: 'onec', source: 'linkedin', title: 'Бизнес-аналитик 1С', company: 'Omega Bank', decision: 'drop_role', role: null, grade: null },
  { key: 'supply', source: 'linkedin', title: 'Supply Chain Analyst', company: 'Delta Foods', decision: 'drop_role', role: null, grade: null },
  { key: 'fullstack', source: 'linkedin', title: 'Аналитик-проектировщик', company: 'Sigma Soft', decision: 'drop_role', role: null, grade: null },
  { key: 'junior', source: 'linkedin', title: 'Junior Business Analyst', company: 'Softline Hub', decision: 'drop_grade', role: 'Бизнес- и системный аналитик', grade: 'Junior' },
  { key: 'spo', source: 'hirify', title: 'Senior Product Owner', company: 'Kappa Pay', decision: 'drop_grade', role: 'Product Owner', grade: 'Senior' },
];

/** Карточки следующей проверки LinkedIn, которые отбор по названию отсеет на глазах (подставная модель — по словам названия). */
export const DEMO_NEXT_NOISE = [
  { key: 'data-next', title: 'Data Analyst', company: 'Wolt' },
  { key: 'intern-next', title: 'Business Analyst Intern', company: 'Endava' },
  { key: 'marketing-next', title: 'Marketing Analyst', company: 'Glovo' },
];

/** Что «найдёт» «Проверить» в макете: по одной новой вакансии в каждом источнике. */
export const DEMO_NEXT: DemoVacancy[] = [
  {
    key: 'sigma',
    source: 'hirify',
    title: 'Системный аналитик (Лояльность)',
    company: 'Сигма Бонус',
    daysAgo: 0,
    text: block('Сигма Бонус — сервис бонусных программ.', ['Интеграции с кассами'], ['Опыт системного анализа от 3 лет', 'REST API'], ['Удалённо']),
    verdict: 'ok',
    summary: 'Требования покрыты.',
    requirements: [
      { quote: 'Опыт системного анализа от 3 лет', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'REST API', mandatory: true, assessment: 'covered', map: 'REST API' },
    ],
  },
  {
    key: 'tau',
    source: 'linkedin',
    title: 'Business Analyst (Fintech)',
    company: 'Tau Pay',
    daysAgo: 0,
    text: en('Tau Pay is a fintech in Dubai.', ['Payments requirements'], ['3+ years as a Business Analyst', 'Payments'], ['Office in Dubai', 'Visa and relocation']),
    verdict: 'caveats',
    summary: 'Домен знаком частично.',
    requirements: [
      { quote: '3+ years as a Business Analyst', mandatory: true, assessment: 'covered', map: 'Опыт бизнес' },
      { quote: 'Payments', mandatory: true, assessment: 'near', rationale: 'Смежный опыт платежей.' },
    ],
    hints: { location: 'Dubai, UAE', workplace: 'On-site', employment: 'Full-time' },
  },
];

export const ALL_DEMO = [...DEMO, ...DEMO_NEXT];

/** Периоды мест на языке резюме — модель переводит их из заголовка места, демо-сборка берёт готовые. */
const DEMO_DATES: Record<string, { en: string; ru: string }> = {
  'Lumen Pay': { en: 'March 2024 — Present', ru: 'март 2024 — по настоящее время' },
  Shopline: { en: 'June 2022 — February 2024', ru: 'июнь 2022 — февраль 2024' },
  Brightsoft: { en: 'January 2020 — May 2022', ru: 'январь 2020 — май 2022' },
  Webcraft: { en: 'September 2018 — December 2019', ru: 'сентябрь 2018 — декабрь 2019' },
};

/**
 * Резюме под вакансию (08 TP-3b): демо-сборка по банку пунктов из списка историй (19 RS-16) — первые пункты каждого места;
 * название — из вакансии в границах места (RS-07…RS-09).
 */
export function demoResume(vacancyTitle: string, lang: 'en' | 'ru', bank: BankPlace[]) {
  const core = vacancyTitle.replace(/\(.*?\)|,.*$/g, '').replace(/^(Senior|Middle|Lead)\s+/i, '').trim() || 'Business Analyst';
  const ru = lang === 'ru';
  const take = [4, 3, 2, 1];
  const places = bank.map((place, i) => {
    const wanted = place.grade ? `${place.grade} ${core}` : core;
    return {
      title: titleAllowed(wanted, place) ? wanted : (place.official ?? core),
      company: place.company,
      domain: place.domain?.[lang] ?? '',
      dates: DEMO_DATES[place.company]?.[lang] ?? '',
      bullets: place.bullets.slice(0, take[i] ?? 1).map((b) => b[lang]),
    };
  });
  const first = (company: string) => places.find((p) => p.company === company)?.bullets[0]?.slice(0, 40) ?? null;
  return {
    // 19 RS-06: от роли из вакансии, коротко, без штампов.
    summary: ru
      ? `${core}, 6+ лет на стыке бизнес и системного анализа: платежи, маркетплейс, enterprise. Проектирую интеграции и API-контракты под нагрузку до ~3k RPS, довожу размытые требования до проверяемых NFR и разбираю прод через SQL, логи и код.`
      : `${core} with 6+ years across payments, e-commerce and enterprise, mostly on API-heavy platforms (~3k RPS). I turn vague business and regulatory asks into clear requirements, BPMN flows and API contracts, and check them against real data with SQL and logs.`,
    places,
    skills: [
      { group: 'System Analysis & Architecture', items: ['Requirements Engineering', 'BPMN', 'UML', 'REST APIs', 'OpenAPI/Swagger', 'System Integration', 'Event-Driven Architecture', 'NFR Definition'] },
      { group: 'Technical & Production Analysis', items: ['SQL', 'PostgreSQL', 'Kafka', 'Postman', 'Log Analysis', 'Node.js Code Inspection'] },
      { group: 'Collaboration & Delivery', items: ['Stakeholder Management', 'Discovery Workshops', 'UAT', 'Backlog Refinement', 'Jira', 'Confluence'] },
    ],
    coverage: [
      { requirement: 'Regulated domain, compliance', covered: first('Lumen Pay') },
      { requirement: 'REST API design, OpenAPI', covered: first('Shopline') },
      { requirement: 'Stakeholder workshops', covered: first('Brightsoft') },
      { requirement: 'Card schemes (Visa, Mastercard)', covered: null },
    ],
  };
}
