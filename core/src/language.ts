/** Cheap script-based language detection, good enough for persona and locale rules. */
export function detectLanguage(text: string): string {
  const letters = text.replace(/[\s\d\p{P}\p{S}]/gu, '');
  if (!letters) return 'und';
  const count = (re: RegExp) => (letters.match(re) ?? []).length / letters.length;
  if (count(/\p{Script=Arabic}/gu) > 0.15) return 'ar';
  if (count(/\p{Script=Cyrillic}/gu) > 0.3) return 'ru';
  if (count(/\p{Script=Han}/gu) > 0.3) return 'zh';
  if (count(/\p{Script=Hiragana}|\p{Script=Katakana}/gu) > 0.2) return 'ja';
  if (count(/\p{Script=Hangul}/gu) > 0.3) return 'ko';
  if (count(/\p{Script=Devanagari}/gu) > 0.3) return 'hi';
  if (count(/\p{Script=Greek}/gu) > 0.3) return 'el';
  if (count(/\p{Script=Hebrew}/gu) > 0.3) return 'he';
  const lower = ` ${text.toLowerCase()} `;
  const hits = (words: string[]) => words.filter((w) => lower.includes(` ${w} `)).length;
  const scores: [string, number][] = [
    ['en', hits(['the', 'and', 'is', 'my', 'you', 'i', 'to', 'can', 'what', 'order'])],
    ['fr', hits(['le', 'la', 'est', 'je', 'vous', 'et', 'pour', 'mon', 'commande'])],
    ['de', hits(['der', 'die', 'das', 'ist', 'ich', 'und', 'nicht', 'meine', 'bestellung'])],
    ['es', hits(['el', 'la', 'es', 'yo', 'y', 'mi', 'pedido', 'por', 'que'])],
  ];
  scores.sort((a, b) => b[1] - a[1]);
  return (scores[0]?.[1] ?? 0) > 0 ? (scores[0]?.[0] ?? 'en') : 'en';
}
