/** Rules shared by the OpenAI-compatible endpoint forms (the server checks them again). */

export const ENDPOINT_ID_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;
export const ENDPOINT_ID_MAX = 24;
export const ENDPOINT_NAME_MAX = 40;

/** Suggested id from a display name: "NVIDIA NIM" → "nvidia-nim". */
export function suggestEndpointId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, ENDPOINT_ID_MAX)
    .replace(/-+$/, '');
}

export function endpointIdProblem(id: string, takenIds: string[], reservedIds: readonly string[]): string | null {
  if (!ENDPOINT_ID_PATTERN.test(id)) return 'Id: 2–24 lowercase letters, digits or dashes, starting with a letter';
  if (reservedIds.includes(id)) return 'This id is used by a built-in provider';
  if (takenIds.includes(id)) return 'Another endpoint already uses this id';
  return null;
}

/** Ids of built-in providers; an endpoint id must differ so model references stay unambiguous. */
export const RESERVED_ENDPOINT_IDS = ['anthropic', 'openai', 'ollama', 'kairo-premium', 'gemini', 'compatible'] as const;

export function errorText(e: unknown, fallback: string): string {
  return e instanceof Error ? e.message : fallback;
}
