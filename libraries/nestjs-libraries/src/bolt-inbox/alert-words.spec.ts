import { alertMatcher, alertRanges, cleanSafeWords, cleanWords } from './alert-words';

describe('alert words', () => {
  it('keeps plain words, lowercased, without repeats', () => {
    expect(cleanWords('Fuck, idiot  fuck,a, fword')).toEqual(['fuck', 'fword', 'idiot']);
    expect(cleanWords(['Idiot', 42, null])).toEqual(['42', 'idiot']);
    expect(cleanWords(undefined)).toEqual([]);
  });

  it('sees through the usual disguises', () => {
    const hit = alertMatcher(['fuck', 'dumbass']);
    expect(hit('What the fuck')).toEqual(['fuck']);
    expect(hit('Why the f**k MAGA dumba**es')).toEqual(['fuck', 'dumbass']);
    expect(hit('F*CKING clown')).toEqual(['fuck']);
    expect(hit('f.u.c.k off')).toEqual(['fuck']);
    expect(hit('f-ck')).toEqual(['fuck']);
  });

  it('leaves ordinary words alone', () => {
    const hit = alertMatcher(['fuck', 'ass']);
    expect(hit('Thanks for the update, great class!')).toEqual([]);
    expect(hit('if u can keep it')).toEqual([]);
    expect(hit('')).toEqual([]);
    expect(alertMatcher([])('fuck')).toEqual([]);
  });

  it('leaves everyday words that only start like an alert word', () => {
    const hit = alertMatcher(['ass', 'hell', 'cock', 'tit']);
    expect(hit('Sexual assault is a crime. Assume nothing, assess the assets, assist the association')).toEqual([]);
    expect(hit('ASSAULT')).toEqual([]);
    expect(hit('Hello, great title, meet for a cocktail')).toEqual([]);
    expect(hit('Their interpretations of it in Heller, Caetano and Bruen')).toEqual([]);
    // the word itself, longer forms, disguises, and a real one next to an ordinary one still count
    expect(hit('you asshole')).toEqual(['ass']);
    expect(hit('asses')).toEqual(['ass']);
    expect(hit('a$$ault')).toEqual(['ass']);
    expect(hit('assault by an ass')).toEqual(['ass']);
    expect(hit('hellish')).toEqual(['hell']);
  });

  it('matches a quoted word only on its own', () => {
    expect(cleanWords('"ass", \u201chell\u201d, f**k, sh!t, idiot!')).toEqual(['"ass"', '"hell"', 'idiot']);
    const hit = alertMatcher(cleanWords('"ass", "hell"'));
    expect(hit('kiss my ass')).toEqual(['"ass"']);
    expect(hit('what an a$$!')).toEqual(['"ass"']);
    expect(hit('Go to hell.')).toEqual(['"hell"']);
    expect(hit('Hello, can you assist? Asses')).toEqual([]);
  });
});

describe('safe words', () => {
  const hit = alertMatcher(['hell', 'ass', 'dumb'], cleanSafeWords(['Hellcat!', 'Assante']));

  it('leaves out only the exact word marked safe', () => {
    expect(hit('Nice Hellcat! Assante wrote it')).toEqual([]);
    expect(hit('hellcats')).toEqual(['hell']);
    expect(hit('that hellcat can go to hell')).toEqual(['hell']);
    expect(hit('hellcat, you dumb man')).toEqual(['dumb']);
    expect(hit('h*llcat')).toEqual(['hell']);
  });

  it('keeps single words only', () => {
    expect(cleanSafeWords([' Heller ', 'heller', 'two words', 'a', '', null, 'x'.repeat(41), '"q"'])).toEqual(['heller']);
    expect(cleanSafeWords('heller')).toEqual([]);
  });

  it('highlights only what still counts', () => {
    const text = 'that hellcat can go to hell';
    expect(alertRanges(['hell'], text, ['hellcat']).map(([a, b]) => text.slice(a, b))).toEqual(['hell']);
  });
});

describe('alert highlights', () => {
  it('marks each hit to the end of its word', () => {
    const text = 'Why the f**king MAGA dumba**es, go to hell';
    const marks = alertRanges(['fuck', 'dumbass', '"hell"'], text).map(([a, b]) => text.slice(a, b));
    expect(marks).toEqual(['f**king', 'dumba**es', 'hell']);
  });

  it('marks the real hit, not an ordinary word, but still explains an old flag', () => {
    const marks = (text: string) => alertRanges(['ass'], text).map(([a, b]) => text.slice(a, b));
    expect(marks('assault by an ass')).toEqual(['ass']);
    expect(marks('assault')).toEqual(['assault']);
  });
});
