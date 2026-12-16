const PLACEHOLDER_PATTERN = /^your_.*_here$/i;

function splitKeyString(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 0 && !PLACEHOLDER_PATTERN.test(k));
}

/**
 * Resolve múltiplas chaves de API para um provedor a partir de:
 * - argumentos explícitos (string separada por vírgula ou array de strings)
 * - `<PREFIX>_API_KEY` (única ou separada por vírgula)
 * - `<PREFIX>_API_KEYS` (separadas por vírgula)
 * - `<PREFIX>_API_KEY_1`, `<PREFIX>_API_KEY_2`, ... (ordenadas numericamente)
 */
export function resolveProviderKeys(
  prefix: string,
  explicit?: string | string[],
  env: Record<string, string | undefined> = process.env
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const add = (key: string) => {
    if (!seen.has(key)) {
      seen.add(key);
      result.push(key);
    }
  };

  if (Array.isArray(explicit)) {
    for (const item of explicit) {
      for (const k of splitKeyString(item)) add(k);
    }
  } else if (typeof explicit === 'string') {
    for (const k of splitKeyString(explicit)) add(k);
  }

  const upper = prefix.toUpperCase();
  for (const k of splitKeyString(env[`${upper}_API_KEY`])) add(k);
  for (const k of splitKeyString(env[`${upper}_API_KEYS`])) add(k);

  const numberedPrefix = `${upper}_API_KEY_`;
  const numberedKeys = Object.keys(env)
    .filter((name) => name.startsWith(numberedPrefix) && /^\d+$/.test(name.slice(numberedPrefix.length)))
    .sort((a, b) => Number(a.slice(numberedPrefix.length)) - Number(b.slice(numberedPrefix.length)));

  for (const name of numberedKeys) {
    for (const k of splitKeyString(env[name])) add(k);
  }

  return result;
}
