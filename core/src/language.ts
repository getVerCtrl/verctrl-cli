/** Common words that tell languages in Latin script apart. A word may count for more than one language. */
const WORDS: Record<string, string> = {
  en: 'the and is are was my your you i to of for with this that it have has can could will would what not please order thank thanks sorry be on we do how if need',
  fr: "le la les un une des du de est sont je vous nous il elle et ou pour mon ma votre vos que qui pas ne dans sur avec bonjour merci commande suis avez c'est j'ai",
  de: 'der die das den dem ein eine einen ist sind ich sie wir es und oder nicht kein keine mein meine ihr ihre ihnen mit für auf zu von bitte danke gerne hallo bestellung haben habe kann können möchten jetzt',
  es: 'el la los las un una es son está yo usted y o mi su tu que por para con no en de del hola gracias pedido puedo puede tengo quiero necesito nuestro pero como más lo ayuda',
  pt: 'o a os as um uma é são está eu você vocês e ou meu minha seu sua que por para com não em do da no na olá obrigado obrigada pedido posso pode tenho temos quero preciso nosso mas como mais ainda também',
  it: 'il lo la gli le un una è sono io lei e o mio mia suo sua che per con non in di del della ciao grazie ordine posso può ho voglio nostro ma come più buongiorno',
  nl: 'de het een is zijn ik u jij wij en of niet geen mijn uw dat die voor met op van hallo bedankt bestelling heb kan kunt graag',
};
const WORD_SETS = Object.entries(WORDS).map(([lang, w]) => [lang, new Set(w.split(' '))] as const);

/**
 * The language of a text only when it is clear, otherwise "und". A rule must not be marked broken on a
 * guess: Portuguese shares many words with Spanish, and a two-word reply says little.
 */
export function clearLanguage(text: string): string {
  const byScript = scriptLanguage(text);
  if (byScript) return byScript;
  // Links, email addresses and codes are in no language.
  const words = text
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => !/[@/\d]/.test(w))
    .join(' ')
    .match(/[\p{L}'’]+/gu);
  if (!words) return 'und';
  const scores = WORD_SETS.map(
    ([lang, set]) => [lang, words.filter((w) => set.has(w.replace('’', "'"))).length] as const,
  ).sort((a, b) => b[1] - a[1]);
  const [first, second] = scores;
  if (!first || !second || first[1] < 3 || first[1] < second[1] * 1.4) return 'und';
  return first[0];
}

/** Cheap script-based language detection, good enough for persona and locale rules. */
export function detectLanguage(text: string): string {
  const byScript = scriptLanguage(text);
  if (byScript) return byScript;
  const clear = clearLanguage(text);
  if (clear !== 'und') return clear;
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

/** The language a script gives away, "und" for a text without letters, null for Latin script. */
function scriptLanguage(text: string): string | null {
  const letters = text.replace(/[\s\d\p{P}\p{S}]/gu, '');
  if (!letters) return 'und';
  const count = (re: RegExp) => (letters.match(re) ?? []).length / letters.length;
  if (count(/\p{Script=Arabic}/gu) > 0.15) return 'ar';
  if (count(/\p{Script=Cyrillic}/gu) > 0.3) return 'ru';
  // Japanese mixes kana into Han characters; Chinese has none, beyond a stray one in a product name.
  const han = count(/\p{Script=Han}/gu);
  const kana = count(/\p{Script=Hiragana}|\p{Script=Katakana}/gu);
  if (kana > 0.05 && han + kana > 0.2) return 'ja';
  if (han > 0.3) return 'zh';
  if (count(/\p{Script=Hangul}/gu) > 0.3) return 'ko';
  if (count(/\p{Script=Devanagari}/gu) > 0.3) return 'hi';
  if (count(/\p{Script=Greek}/gu) > 0.3) return 'el';
  if (count(/\p{Script=Hebrew}/gu) > 0.3) return 'he';
  return null;
}
