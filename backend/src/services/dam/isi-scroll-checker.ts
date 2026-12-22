/**
 * ISI (Important Safety Information) scroll-speed check.
 *
 * FDA guidance on scrolling ISI in broadcast/digital promotional material is
 * that the text must be readable — the working threshold this implements is a
 * maximum of 40 words per minute of on-screen scroll time.
 */
export const FDA_MAX_WORDS_PER_MINUTE = 40;

export interface IsiScrollResult {
  wordCount: number;
  scrollDurationSeconds: number;
  wordsPerMinute: number;
  fdaThreshold: number;
  status: "pass" | "fail";
  recommendedMinDuration: number;
  message: string;
}

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter((w) => w.length > 0).length;
}

export function checkIsiScrollSpeed(
  isiText: string,
  scrollDurationSeconds: number,
): IsiScrollResult {
  const wordCount = countWords(isiText);
  const duration = Math.max(0, Number(scrollDurationSeconds) || 0);
  const wordsPerMinute = duration > 0 ? (wordCount / (duration / 60)) : Number.POSITIVE_INFINITY;
  const recommendedMinDuration = Math.ceil((wordCount / FDA_MAX_WORDS_PER_MINUTE) * 60);
  const pass = Number.isFinite(wordsPerMinute) && wordsPerMinute <= FDA_MAX_WORDS_PER_MINUTE;
  return {
    wordCount,
    scrollDurationSeconds: duration,
    wordsPerMinute: Number.isFinite(wordsPerMinute) ? Math.round(wordsPerMinute * 10) / 10 : 0,
    fdaThreshold: FDA_MAX_WORDS_PER_MINUTE,
    status: pass ? "pass" : "fail",
    recommendedMinDuration,
    message: pass
      ? `ISI scrolls at ${Math.round(wordsPerMinute)} wpm, within the ${FDA_MAX_WORDS_PER_MINUTE} wpm limit.`
      : `ISI scrolls at ${Number.isFinite(wordsPerMinute) ? Math.round(wordsPerMinute) : "∞"} wpm, above the ` +
        `${FDA_MAX_WORDS_PER_MINUTE} wpm limit. Extend the scroll to at least ${recommendedMinDuration}s ` +
        `(currently ${duration}s) for ${wordCount} words.`,
  };
}
