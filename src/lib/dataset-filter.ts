/** undefined means unfiltered; an explicitly supplied invalid scope fails closed. */
export function parseDatasetIds(single: unknown, multiple: unknown): string[] | undefined | null {
  if (single === undefined && multiple === undefined) return undefined;
  if (single !== undefined && multiple !== undefined) return null;
  const values = multiple === undefined ? [single] : multiple;
  if (!Array.isArray(values) || values.length === 0) return null;
  const ids: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) return null;
    ids.push(value.trim());
  }
  return [...new Set(ids)];
}

export function readDatasetIds(params: URLSearchParams) {
  const single = params.getAll('datasetId');
  return parseDatasetIds(single.length <= 1 ? single[0] : single, params.has('datasetIds') ? params.getAll('datasetIds') : undefined);
}
