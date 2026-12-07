import * as v from "valibot";
import { http } from "../../../lib/http.ts";
import { MATCH_POLICY } from "../trackMatching/nativeMatcher.ts";
import { normalizeTitle } from "./deezer.ts";
import createCache from "./simpleCache.ts";
import createRateLimiter from "./rateLimiter.ts";

// The iTunes Search API is keyless and returns a 30-second previewUrl for most
// songs in a storefront. It is the second preview source, asked only when
// Deezer has no clip and only when someone presses play. Apple asks for about
// 20 requests a minute, so searches are paced at one every three seconds.
const ITUNES_SEARCH = "https://itunes.apple.com/search";
const DEEZER_INFOS = "https://api.deezer.com/infos";

const itunesSongSchema = v.looseObject({
  wrapperType: v.optional(v.string()),
  kind: v.optional(v.string()),
  artistName: v.optional(v.string()),
  trackName: v.optional(v.string()),
  trackCensoredName: v.optional(v.string()),
  trackTimeMillis: v.optional(v.number()),
  previewUrl: v.optional(v.string()),
});
const itunesSearchSchema = v.looseObject({
  results: v.optional(v.array(v.unknown())),
});
const deezerInfosSchema = v.looseObject({ country_iso: v.optional(v.string()) });
type ItunesSong = v.InferOutput<typeof itunesSongSchema>;

const limiter = createRateLimiter(3000, { maxQueue: 20, shared: ITUNES_SEARCH });

// A cache whose load() runs one fetch per key at a time and keeps only
// successful answers, so a failed search is tried again on the next play.
function createLoadingCache<Value>(ttlSeconds: number, maxEntries: number) {
  const cache = createCache<Value>(ttlSeconds, maxEntries);
  const inflight = new Map<string, Promise<Value>>();
  const load = async (key: string, fetch: () => Promise<Value>) => {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const running = inflight.get(key);
    if (running) return running;
    const promise = fetch().then((value) => {
      cache.set(key, value);
      return value;
    });
    inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      inflight.delete(key);
    }
  };
  return { ...cache, load };
}

const searchCache = createLoadingCache<ItunesSong[]>(6 * 3600, 2000);
const countryCache = createLoadingCache<string>(24 * 3600, 1);

export function clearItunesCaches() {
  searchCache.flushAll();
  countryCache.flushAll();
}

// Search the storefront of the country the server is in, as Deezer sees it,
// so a clip that plays is one that is licensed where the listener is. No new
// setting: Deezer already answers per country for the same server.
async function storefrontCountry() {
  return countryCache.load("country", async () => {
    try {
      const { data } = await http.get(DEEZER_INFOS, { timeoutMs: 3000 });
      const infos = v.safeParse(deezerInfosSchema, data);
      const iso = infos.success ? infos.output.country_iso : undefined;
      return iso && /^[A-Z]{2}$/i.test(iso) ? iso.toUpperCase() : "US";
    } catch {
      return "US";
    }
  });
}

async function searchSongs(artistName: string, trackName: string) {
  const country = await storefrontCountry();
  const term = `${artistName} ${trackName}`.trim();
  return searchCache.load(`${country}\0${term.toLowerCase()}`, () =>
    limiter.schedule(async () => {
      const { data } = await http.get(ITUNES_SEARCH, {
        query: { term, media: "music", entity: "song", limit: "15", country },
        timeoutMs: 4000,
      });
      const body = v.parse(itunesSearchSchema, data);
      return (body.results ?? []).flatMap((entry) => {
        const song = v.safeParse(itunesSongSchema, entry);
        return song.success && song.output.kind === "song" && song.output.previewUrl
          ? [song.output]
          : [];
      });
    }),
  );
}

// Exact text first, then Aurral's title normaliser. The normaliser drops
// non-Latin letters, so it is used only when it leaves something to compare.
const sameName = (left: unknown, right: unknown) => {
  const a = String(left || "")
    .trim()
    .toLowerCase();
  const b = String(right || "")
    .trim()
    .toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  return Boolean(na && nb && na === nb);
};

const mainArtistOf = (artistName: string) =>
  artistName.split(/,|&|\s(?:feat\.?|ft\.?|with|x)\s/i)[0]?.trim() || "";

export function selectItunesPreview(
  songs: ItunesSong[],
  {
    artistName,
    trackName,
    durationMs,
  }: { artistName: string; trackName: string; durationMs?: number | null },
) {
  const wanted = durationMs && durationMs > 0 ? durationMs : null;
  const gap = (song: ItunesSong) =>
    wanted === null ? 0 : Math.abs((song.trackTimeMillis ?? Infinity) - wanted);
  const byArtist = (artist: string) => {
    const fits = songs
      .filter(
        (song) =>
          song.previewUrl &&
          (sameName(song.artistName, artist) ||
            sameName(mainArtistOf(song.artistName || ""), artist)) &&
          gap(song) <= MATCH_POLICY.maxDurationGapMs,
      )
      .sort((a, b) => gap(a) - gap(b));
    return (
      fits.find((song) => sameName(song.trackName, trackName)) ??
      fits.find((song) => sameName(song.trackCensoredName, trackName)) ??
      // A partial title ("Song" for "Song (Live at X)") needs a known length
      // to tell it from a different recording.
      (wanted === null
        ? undefined
        : fits.find((song) => {
            const candidate = normalizeTitle(song.trackName);
            const target = normalizeTitle(trackName);
            return Boolean(
              candidate && target && (candidate.includes(target) || target.includes(candidate)),
            );
          }))
    );
  };
  const mainArtist = mainArtistOf(artistName);
  return (
    byArtist(artistName) ||
    (mainArtist && mainArtist !== artistName ? byArtist(mainArtist) : null) ||
    null
  );
}

export async function itunesPreviewLinkFor({
  artistName,
  trackName,
  durationMs,
}: {
  artistName: string;
  trackName: string;
  durationMs?: number | null;
}) {
  if (!String(artistName || "").trim() || !String(trackName || "").trim()) return null;
  try {
    const songs = await searchSongs(artistName, trackName);
    return selectItunesPreview(songs, { artistName, trackName, durationMs })?.previewUrl ?? null;
  } catch {
    return null;
  }
}
