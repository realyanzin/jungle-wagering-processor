import { createHash } from 'node:crypto';

/**
 * Serializa qualquer valor em JSON canonico (chaves de objeto ordenadas alfabeticamente,
 * campos undefined omitidos e sem espacos extras) para garantir hash deterministico.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();

  const entries = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
  );
  return `{${entries.join(',')}}`;
}

/**
 * Calcula SHA-256 hex (64 caracteres) sobre o JSON canonico do payload de negocio.
 * Headers e metadados de transporte nunca entram aqui.
 */
export function computePayloadHash(payload: Record<string, unknown>): string {
  const serialized = canonicalJson(payload);
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}
