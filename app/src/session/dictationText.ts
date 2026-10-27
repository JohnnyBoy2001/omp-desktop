/**
 * Where and how a dictated segment lands in the composer text. Pure (unit-tested by `dictationText.test.ts` under
 * `node --test`).
 */

/** The segment's first word as the model capitalizes a sentence start ("Then"), not a name-like "I", "OK", "iPhone". */
const PLAIN_CAPITALIZED = /^[A-Z][a-z]+(?![A-Za-z'’])/;
const SENTENCE_END = /[.!?…]["'”’)\]]*$/;
/** Text right after which a dictated segment needs no separating space. */
const OPENS = /(?:[(\[{/“‘]|(?:^|\s)["'])$/;
/** Text that attaches to the preceding word: closing punctuation. */
const CLOSES = /^[,.;:!?)\]}”’…%]/;

/**
 * Inserts a finalized dictation segment into `value`, replacing the selection `start..end`:
 * - a space separates it from adjacent words (none next to whitespace, opening brackets/quotes or closing punctuation);
 * - its first letter is upper-cased at a sentence start (empty text before, after `.!?…` or a line break) and a plain
 *   capitalized first word is lower-cased mid-sentence ("fix the" + "Parser" → "fix the parser");
 * - a trailing period is dropped when lower-case text follows (the sentence continues).
 * Returns the new text and the caret position right after the inserted segment. Blank `segment` changes nothing.
 */
export function insertDictation(value: string, start: number, end: number, segment: string): { text: string; caret: number } {
  let words = segment.trim();
  if (words === "") return { text: value, caret: end };
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = before.trimEnd();
  const sentenceStart = lead === "" || SENTENCE_END.test(lead) || /\n[ \t]*$/.test(before);
  if (sentenceStart && /^[a-z](?![A-Z])/.test(words)) words = words[0].toUpperCase() + words.slice(1);
  else if (!sentenceStart && PLAIN_CAPITALIZED.test(words)) words = words[0].toLowerCase() + words.slice(1);
  if (/^\s*[a-z]/.test(after) && /[^.]\.$/.test(words)) words = words.slice(0, -1);
  const spaceBefore = before !== "" && !/\s$/.test(before) && !OPENS.test(before) && !CLOSES.test(words);
  const spaceAfter = after !== "" && !/^\s/.test(after) && !CLOSES.test(after);
  const head = `${before}${spaceBefore ? " " : ""}${words}`;
  return { text: `${head}${spaceAfter ? " " : ""}${after}`, caret: head.length };
}
