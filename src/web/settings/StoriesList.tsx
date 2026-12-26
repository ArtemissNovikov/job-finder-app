import { Fragment, useState } from 'react';
import type { StoriesView } from '../../shared/types.ts';

export function StoriesList({ stories }: { stories: StoriesView }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const flip = (key: string) =>
    setOpen((was) => {
      const next = new Set(was);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <div className="wide stories">
      {stories.places.map((place) => (
        <section key={place.heading}>
          <h3 className="place">{place.heading}</h3>
          {place.intro.map((line, i) => (
            <p key={i} className="muted small place-intro">
              {line}
            </p>
          ))}
          {place.stories.map((story) => {
            const expanded = open.has(story.code);
            return (
              <div key={story.code} className={expanded ? 'story open' : 'story'}>
                <button type="button" className="story-head" aria-expanded={expanded} onClick={() => flip(story.code)}>
                  <span className="story-code">{story.code}</span>
                  <span className="story-title">{story.title}</span>
                  <span className="story-chevron">{expanded ? '▴' : '▾'}</span>
                </button>
                {story.short && <p className="muted story-short">{story.short}</p>}
                {expanded && (
                  <dl className="story-fields">
                    {story.fields.map((f, i) => (
                      <Fragment key={i}>
                        <dt>{f.label}</dt>
                        <dd>{f.value}</dd>
                      </Fragment>
                    ))}
                    {story.bullets.length > 0 && (
                      <>
                        <dt>Пункты резюме</dt>
                        <dd>
                          <ol className="story-bullets">
                            {story.bullets.map((b, i) => (
                              <li key={i}>
                                <div>{b.en}</div>
                                <div className="muted">{b.ru}</div>
                                {b.only && <div className="muted small">Только с пунктом {b.only}</div>}
                              </li>
                            ))}
                          </ol>
                        </dd>
                      </>
                    )}
                  </dl>
                )}
              </div>
            );
          })}
        </section>
      ))}
      {stories.general.length > 0 && (
        <div className={open.has('general') ? 'story general open' : 'story general'}>
          <button type="button" className="story-head" aria-expanded={open.has('general')} onClick={() => flip('general')}>
            <span className="story-title">{stories.general.map((g, i) => (i ? g.heading.toLowerCase() : g.heading)).join(' и ')}</span>
            <span className="story-chevron">{open.has('general') ? '▴' : '▾'}</span>
          </button>
          {open.has('general') &&
            stories.general.map((g) => (
              <div key={g.heading} className="general-block">
                <div className="muted small">{g.heading}</div>
                <ul>
                  {g.items.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
