// Resolving one URI against the document that wrote it.

/**
 * Resolve `uri` against `base`, keeping the base's query string.
 *
 * A signed URL carries its signature in the query (`tileset.json?sig=...`), and
 * a tileset writes its content as bare relative names. Plain URL resolution
 * drops the query, so the first document would load and every tile after it
 * would come back 403.
 *
 * Kept only when the result has no query of its own and stays on the SAME
 * ORIGIN: a signature is a credential, and a content URI pointing at another
 * host is not a reason to hand it over.
 */
export function resolveUri(base: string, uri: string): string {
  try {
    const from = new URL(base);
    const url = new URL(uri, from);
    if (url.search === "" && url.origin === from.origin && url.protocol !== "data:") {
      url.search = from.search;
    }
    return url.href;
  } catch {
    return uri;
  }
}
