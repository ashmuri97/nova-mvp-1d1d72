export type Language = 'ar' | 'en' | 'other';

export function detectLanguage(text: string): Language {
  const arabic = (text.match(/[\u0600-\u06FF]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (arabic === 0 && latin === 0) return 'other';
  return arabic >= latin ? 'ar' : 'en';
}

export function isRtl(language: Language): boolean {
  return language === 'ar';
}
