// https://aniwaffle.com/docs/emotion-tags and https://aniwaffle.com/docs/stereo
const PAIRED_TAGS =
  'happy|sad|angry|afraid|disgusted|surprised|embarrassed|aroused|whispering|shouting|center|(?:left|right):(?:near|far)';
const SOUND_TAGS = 'sighing|gasping|panting|sniffing|laughing|groaning|crying|coughing|licking';

/** Mastra separates thinking that the provider reports as such, but not a block the model writes into its answer. */
const THINKING = /^\s*<think>.*?(?:<\/think>|$)/is;
/** `[words](url "title")`, also as an image. */
const LINK = /!?\[([^[\]\n]*)\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)*(?:\s+"[^"\n]*")?\)/;
const MARKUP = new RegExp(
  [LINK.source, /\\[<>[\]\\]/.source, `</?(?:${PAIRED_TAGS})>`, `\\[(?:${SOUND_TAGS})\\]`, /[<[\\]/.source].join('|'),
  'g',
);

/**
 * Turns an agent's answer into text for Aniwaffle, which refuses the whole
 * request at a tag it does not know. Its tags and escapes stay, links keep their
 * words, and any other `[`, `<` or `\` gets a backslash, so that it is spoken.
 */
export function toSpeechText(answer: string): string {
  const speak = (text: string): string =>
    text.replace(MARKUP, (markup, words?: string) => {
      if (words !== undefined) return speak(words);
      return markup.length === 1 ? `\\${markup}` : markup;
    });
  return speak(answer.replace(THINKING, '')).trim();
}
