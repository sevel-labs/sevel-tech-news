/**
 * Normalise un emoji : retire les modificateurs de teinte de peau (U+1F3FB à U+1F3FF)
 * et le sélecteur de variante U+FE0F. Ainsi 👍🏽 devient 👍 et ❤️ devient ❤.
 */
export function normalizeEmoji(emoji: string): string {
  return emoji.replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0F}]/gu, '').trim();
}
