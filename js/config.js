// 網站設定。

/**
 * 「告訴我」按鈕開啟的 Google 表單：貼上表單的「預先填入的連結」，
 * 並在要自動帶入村里名稱的那一題填 PLACE。例如
 *   https://docs.google.com/forms/d/e/…/viewform?usp=pp_url&entry.123456=PLACE
 * 設定步驟見 README。留空時改為開啟 GitHub issue。
 */
export const SUGGEST_FORM =
  'https://docs.google.com/forms/d/e/1FAIpQLScQAqBcUrSlvJCatF1Ga-ylhawHGHvRZfZ5AGcijh0E0tugnA/viewform?usp=pp_url&entry.1946253084=PLACE';

const SUGGEST_ISSUE = 'https://github.com/JeremyCCHsu/twtowns/issues/new';

/** 推薦景點的連結，已填好地點，例如「臺北市信義區西村里」。 */
export function suggestUrl(place) {
  if (SUGGEST_FORM) return SUGGEST_FORM.replaceAll('PLACE', encodeURIComponent(place));
  const query = new URLSearchParams({
    title: `推薦景點：${place}`,
    body: `地點：${place}\n景點、美食或小吃的名稱：\n為什麼值得去：\n`,
  });
  return `${SUGGEST_ISSUE}?${query}`;
}
