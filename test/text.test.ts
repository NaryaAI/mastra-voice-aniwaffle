import { expect, it } from 'vitest';
import { toSpeechText } from '../src/text.js';

it.each([
  // Aniwaffle's tags and escapes stay, also a span that is not closed: the API then says what is wrong.
  ['<happy>Hi!</happy> [laughing] <whispering>Bye.</whispering>', '<happy>Hi!</happy> [laughing] <whispering>Bye.</whispering>'],
  ['<left:near><sad>Hi.</sad></left:near>', '<left:near><sad>Hi.</sad></left:near>'],
  ['<happy>Hi', '<happy>Hi'],
  ['Press \\[Enter\\] or \\<Tab\\>, not \\\\', 'Press \\[Enter\\] or \\<Tab\\>, not \\\\'],
  // Everything else is spoken.
  ['Read [NASA] today [1]', 'Read \\[NASA] today \\[1]'],
  ['[happy] [Laughing] <laughing>', '\\[happy] \\[Laughing] \\<laughing>'],
  ['a < b, C:\\temp, <br>', 'a \\< b, C:\\\\temp, \\<br>'],
  ['「猫」【朗読】🐈', '「猫」【朗読】🐈'],
  // Links keep their words.
  ['See [the docs](https://example.org/a_(b) "Docs").', 'See the docs.'],
  ['![a cat](cat.png) [a < b](x)', 'a cat a \\< b'],
  ['[docs][ref] [a](b', '\\[docs]\\[ref] \\[a](b'],
  // Thinking at the start goes. Later in the answer the tag is only text.
  ['<think>plan</think>\nHi', 'Hi'],
  [' <THINK>two\nlines</THINK>Hi', 'Hi'],
  ['<think>private', ''],
  ['The <think> tag', 'The \\<think> tag'],
])('%s', (input, expected) => {
  expect(toSpeechText(input)).toBe(expected);
});

it.each(['<think>', '<', '[', '[a](', '[a](b(', '![', '\\'])('reads 20,000 characters of %j quickly', unit => {
  const start = performance.now();
  toSpeechText(unit.repeat(20_000 / unit.length));
  expect(performance.now() - start).toBeLessThan(500);
});
