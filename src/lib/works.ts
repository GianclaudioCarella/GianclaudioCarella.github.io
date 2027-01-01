import { getCollection, type CollectionEntry } from 'astro:content';

export async function getSortedWorks(): Promise<CollectionEntry<'works'>[]> {
  return (await getCollection('works')).sort((a, b) => {
    const orderA = a.data.order ?? Number.MAX_SAFE_INTEGER;
    const orderB = b.data.order ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return (b.data.publishDate?.valueOf() ?? 0) - (a.data.publishDate?.valueOf() ?? 0);
  });
}
