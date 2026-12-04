/**
 * Picks the language the guide answers in.
 *
 * The voice agent's LLM fills the tool's `language` arg, and it can get it
 * wrong: in koko-125 QA (Dec 2026) it sent "es" for three English questions
 * in a row, and every reply came back in Spanish. The search-query step also
 * judges the language from the visitor's own words (`detected`).
 *
 * The agent's value wins unless the detection clearly contradicts it: the
 * words it was judged from must have at least MIN_WORDS words, so a short
 * "OK" or a bare name can't flip the language. With no agent value, the
 * detected one is used.
 */
const MIN_WORDS = 3;

export type LanguageChoice = {
  /** ISO 639-1 code to answer in; null = follow the question's language. */
  language: string | null;
  /** True when the detected language replaced the agent's. */
  overridden: boolean;
};

export function chooseAnswerLanguage(opts: {
  agent: string | null;
  detected: string | null;
  /** What the detection was judged from: the visitor's words, else the query. */
  words: string;
}): LanguageChoice {
  const { agent, detected, words } = opts;
  if (!detected || detected === agent) return { language: agent, overridden: false };
  if (!agent) return { language: detected, overridden: false };
  return wordCount(words) >= MIN_WORDS
    ? { language: detected, overridden: true }
    : { language: agent, overridden: false };
}

/** Word count that also works for scripts written without spaces (zh, ja). */
export function wordCount(text: string): number {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
  let n = 0;
  for (const s of segmenter.segment(text)) if (s.isWordLike) n++;
  return n;
}
