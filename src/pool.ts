/** Run `fn` over `items`, `size` at a time, starting no new item once `halt` says so; returns the items not started. */
export async function runPool<T>(items: T[], size: number, fn: (item: T) => Promise<void>, halt: () => boolean = () => false): Promise<T[]> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length && !halt()) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return items.slice(next);
}
