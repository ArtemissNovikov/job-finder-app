import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_DEMO } from '../prototype/data.ts';
import { parseCliOutput } from '../src/server/analysis/claude.ts';

// Макет показывает вердикт, который приложение считает по оценкам требований (06 MR-01).
// У демо-вакансии записан ожидаемый вердикт — он должен сходиться с её требованиями, иначе макет покажет не то.
test('макет: вердикт демо-вакансии сходится с оценками её требований (06 MR-01)', () => {
  for (const demo of ALL_DEMO) {
    // Отсеянные до анализа — по языку текста или дешёвой моделью — требований не имеют.
    if (demo.followUp?.do === 'error' || demo.requirements.length === 0) continue;
    const out = parseCliOutput(
      JSON.stringify({
        is_error: false,
        structured_output: {
          summary: demo.summary,
          vacancy: { publisher: demo.publisher ?? 'employer', agency_client: null, contact: null },
          requirements: demo.requirements.map((r) => ({
            quote: r.quote,
            mandatory: r.mandatory,
            assessment: r.assessment,
            map_entry: null,
            rationale: r.rationale ?? '',
            needs_caveat: !!r.caveat,
          })),
          map_proposals: [],
        },
      }),
      { title: demo.title, company: demo.company, description: demo.text },
      'demo',
    );
    assert.equal(out.kind, 'ok', demo.title);
    if (out.kind !== 'ok') continue;
    assert.equal(out.verdict, demo.verdict, `«${demo.title}»: вердикт по требованиям`);
    // Цитаты демо-данных — дословно из текста: иначе в макете не будет подсветки. Исключение — намеренный пример
    // отказа по условию без цитаты: приложение его не засчитывает (06 MR-14).
    const planned = demo.requirements.filter((r) => r.noQuote).map((r) => r.quote);
    assert.deepEqual(out.reasons.filter((r) => !r.quoteFound).map((r) => r.quote), planned, `«${demo.title}»: цитаты из текста`);
    assert.deepEqual(out.reasons.filter((r) => r.uncounted).map((r) => r.quote), planned, `«${demo.title}»: не засчитан только пример без цитаты`);
  }
});
