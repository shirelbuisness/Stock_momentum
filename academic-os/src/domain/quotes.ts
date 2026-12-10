import { daysBetween } from './time';

export interface Quote { text: string; author: string; source: string }

/**
 * Daily quotes on order, focus and saying no. Only quotes with a known author and source:
 * no "attributed to" guesses. Translations are the public-domain ones named in `source`.
 * To add one, check it against the original text first.
 */
export const QUOTES: readonly Quote[] = [
  { text: "People think focus means saying yes to the thing you've got to focus on. But that's not what it means at all. It means saying no to the hundred other good ideas that there are.",
    author: 'Steve Jobs', source: 'Apple Worldwide Developers Conference, 1997' },
  { text: 'Have nothing in your houses that you do not know to be useful, or believe to be beautiful.',
    author: 'William Morris', source: 'The Beauty of Life, 1880' },
  { text: 'How we spend our days is, of course, how we spend our lives.',
    author: 'Annie Dillard', source: 'The Writing Life, 1989' },
  { text: "If it isn't a clear yes, then it's a clear no.",
    author: 'Greg McKeown', source: 'Essentialism, 2014' },
  { text: 'It is not that we have a short space of time, but that we waste much of it.',
    author: 'Seneca', source: 'On the Shortness of Life (tr. J. W. Basore)' },
  { text: 'Occupy thyself with few things, says the philosopher, if thou wouldst be tranquil.',
    author: 'Marcus Aurelius', source: 'Meditations 4.24 (tr. George Long)' },
  { text: 'We are what we repeatedly do. Excellence, then, is not an act, but a habit.',
    author: 'Will Durant', source: 'The Story of Philosophy, 1926 (summing up Aristotle)' },
  { text: "The key is not to prioritize what's on your schedule, but to schedule your priorities.",
    author: 'Stephen R. Covey', source: 'The 7 Habits of Highly Effective People, 1989' },
  { text: 'Almost everything will work again if you unplug it for a few minutes, including you.',
    author: 'Anne Lamott', source: 'TED talk, 2017' },
  { text: 'There is surely nothing quite so useless as doing with great efficiency what should not be done at all.',
    author: 'Peter F. Drucker', source: 'Harvard Business Review, 1963' },
  { text: 'Clarity about what matters provides clarity about what does not.',
    author: 'Cal Newport', source: 'Deep Work, 2016' },
  { text: 'It is not your duty to finish the work, but neither are you free to desist from it.',
    author: 'Rabbi Tarfon', source: 'Pirkei Avot 2:16' },
  { text: 'If not now, when?',
    author: 'Hillel', source: 'Pirkei Avot 1:14' },
  { text: 'Less, but better.',
    author: 'Dieter Rams', source: 'his principle of good design' },
  { text: 'Do what you can, with what you have, where you are.',
    author: 'Theodore Roosevelt', source: 'An Autobiography, 1913 (quoting Bill Widener)' },
  { text: 'Simplicity is about subtracting the obvious and adding the meaningful.',
    author: 'John Maeda', source: 'The Laws of Simplicity, 2006' },
  { text: 'My experience is what I agree to attend to.',
    author: 'William James', source: 'The Principles of Psychology, 1890' },
  { text: 'All the unhappiness of men arises from one single fact, that they cannot stay quietly in their own chamber.',
    author: 'Blaise Pascal', source: 'Pensées 139 (tr. W. F. Trotter)' },
  { text: 'Our life is frittered away by detail. Simplify, simplify.',
    author: 'Henry David Thoreau', source: 'Walden, 1854' },
  { text: 'The question of what you want to own is actually the question of how you want to live your life.',
    author: 'Marie Kondo', source: 'The Life-Changing Magic of Tidying Up, 2014' },
];

/** The same quote all day, a different one each day, cycling through the whole list. */
export function quoteFor(date: string): Quote {
  const n = QUOTES.length;
  return QUOTES[((daysBetween('2026-01-01', date) % n) + n) % n]!;
}
