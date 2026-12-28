import axios from "axios";
import https from "https";
import { SocksProxyAgent } from "socks-proxy-agent";
import type { Request, Response } from "express";

const httpsAgent = new https.Agent({
  family: 4,
  rejectUnauthorized: false,
});

const ANILIST_BASE = "https://graphql.anilist.co";
const PER_PAGE = 24;
const NO_IMAGE = "https://via.placeholder.com/500x750?text=No+Image+Available";

const ANIME_GENRES: { id: number; name: string; slug: string }[] = [
  { id: 1, name: "Action", slug: "action" },
  { id: 2, name: "Adventure", slug: "adventure" },
  { id: 3, name: "Comedy", slug: "comedy" },
  { id: 4, name: "Drama", slug: "drama" },
  { id: 5, name: "Ecchi", slug: "ecchi" },
  { id: 6, name: "Fantasy", slug: "fantasy" },
  { id: 7, name: "Horror", slug: "horror" },
  { id: 8, name: "Mahou Shoujo", slug: "mahou-shoujo" },
  { id: 9, name: "Mecha", slug: "mecha" },
  { id: 10, name: "Music", slug: "music" },
  { id: 11, name: "Mystery", slug: "mystery" },
  { id: 12, name: "Psychological", slug: "psychological" },
  { id: 13, name: "Romance", slug: "romance" },
  { id: 14, name: "Sci-Fi", slug: "sci-fi" },
  { id: 15, name: "Slice of Life", slug: "slice-of-life" },
  { id: 16, name: "Sports", slug: "sports" },
  { id: 17, name: "Supernatural", slug: "supernatural" },
  { id: 18, name: "Thriller", slug: "thriller" },
];

const SLUG_TO_ANILIST: Record<string, string> = {
  action: "Action",
  adventure: "Adventure",
  comedy: "Comedy",
  drama: "Drama",
  ecchi: "Ecchi",
  fantasy: "Fantasy",
  horror: "Horror",
  "mahou-shoujo": "Mahou Shoujo",
  mecha: "Mecha",
  music: "Music",
  mystery: "Mystery",
  psychological: "Psychological",
  romance: "Romance",
  "sci-fi": "Sci-Fi",
  "slice-of-life": "Slice of Life",
  sports: "Sports",
  supernatural: "Supernatural",
  thriller: "Thriller",
};

const stripHtml = (str: string | null | undefined): string => {
  if (!str) return "";
  return str
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .trim();
};

const pickTitle = (title: any): string => {
  if (!title) return "Unknown Title";
  return title.english || title.romaji || title.native || "Unknown Title";
};

const formatScore = (score: number | null | undefined): string => {
  if (typeof score !== "number" || isNaN(score)) return "N/A";
  return (score / 10).toFixed(1);
};

const hasCoverImage = (item: any): boolean =>
  Boolean(
    item?.coverImage?.extraLarge ||
    item?.coverImage?.large ||
    item?.coverImage?.medium,
  );

const formatAnimeCard = (item: any) => ({
  id: item.id,
  title: pickTitle(item.title),
  type: "anime" as const,
  rating: formatScore(item.averageScore),
  image:
    item.coverImage?.extraLarge ||
    item.coverImage?.large ||
    item.coverImage?.medium ||
    NO_IMAGE,
});

const DEFAULT_ANILIST_PROXIES = [
  "socks5h://127.0.0.1:10802",
  "socks5h://127.0.0.1:10803",
  "socks5h://127.0.0.1:10804",
  "socks5h://127.0.0.1:10805",
  "socks5h://127.0.0.1:10806",
  "socks5h://127.0.0.1:10807",
  "socks5h://127.0.0.1:10808",
  "socks5h://127.0.0.1:10809",
  "socks5h://127.0.0.1:10810",
  "socks5h://127.0.0.1:40000",
  "socks5h://127.0.0.1:10800",
];
const DIRECT_KEY = "__direct__";
const proxyAgentCache = new Map<string, SocksProxyAgent>();
const cooldownUntil = new Map<string, number>();
const inflightQueries = new Map<string, Promise<any>>();
const staleCache = new Map<string, { data: any; expiresAt: number }>();
const STALE_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_MAX = 400;
let rrCursor = 0;

function getConfiguredProxies(): string[] {
  const raw = process.env.ANILIST_PROXY_URLS;
  if (raw === undefined) return DEFAULT_ANILIST_PROXIES;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return [];
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function getProxyAgent(proxyUrl: string): SocksProxyAgent {
  let agent = proxyAgentCache.get(proxyUrl);
  if (!agent) {
    agent = new SocksProxyAgent(proxyUrl);
    proxyAgentCache.set(proxyUrl, agent);
  }
  return agent;
}

function isCoolingDown(key: string, now: number): boolean {
  const until = cooldownUntil.get(key);
  if (!until) return false;
  if (now >= until) {
    cooldownUntil.delete(key);
    return false;
  }
  return true;
}

function putStale(key: string, data: any): void {
  if (staleCache.size >= STALE_MAX) {
    const first = staleCache.keys().next().value;
    if (first !== undefined) staleCache.delete(first);
  }
  staleCache.set(key, { data, expiresAt: Date.now() + STALE_TTL_MS });
}

function getStale(key: string): any | null {
  const entry = staleCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    staleCache.delete(key);
    return null;
  }
  return entry.data;
}

async function runAniListRequest(
  query: string,
  variables: Record<string, any>,
  cacheKey: string,
): Promise<any> {
  const now = Date.now();
  const proxies = getConfiguredProxies();

  // Build ordered transports: healthy direct first, then round-robin healthy proxies
  const healthyProxies = proxies.filter((p) => !isCoolingDown(p, now));
  const rotatedProxies: string[] = [];
  if (healthyProxies.length > 0) {
    const start = rrCursor % healthyProxies.length;
    rrCursor = (rrCursor + 1) % healthyProxies.length;
    for (let i = 0; i < healthyProxies.length; i++) {
      rotatedProxies.push(healthyProxies[(start + i) % healthyProxies.length]);
    }
  }

  const candidates: (string | null)[] = [];
  if (!isCoolingDown(DIRECT_KEY, now)) candidates.push(null);
  candidates.push(...rotatedProxies);
  if (candidates.length === 0) {
    candidates.push(null, ...proxies.slice(0, 3));
  }

  const maxTries = Math.min(candidates.length, 4);
  let lastError: any;

  for (let idx = 0; idx < maxTries; idx++) {
    const candidate = candidates[idx];
    const transportKey = candidate ?? DIRECT_KEY;
    const label = candidate ? `proxy(${candidate})` : "direct";
    const agent = candidate ? getProxyAgent(candidate) : httpsAgent;

    try {
      const res = await axios.post(
        ANILIST_BASE,
        { query, variables },
        {
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": "StreamXTV/2.0 (+https://streamxtv.pro)",
          },
          httpAgent: candidate ? agent : undefined,
          httpsAgent: agent,
          proxy: false,
          timeout: 4500,
        },
      );
      if (res.data?.errors?.length && !res.data?.data) {
        throw new Error(res.data.errors[0]?.message || "AniList GraphQL error");
      }
      putStale(cacheKey, res.data);
      return res.data;
    } catch (err: any) {
      lastError = err;
      const status = err?.response?.status;
      console.warn(`AniList ${label} fail (${idx + 1}/${maxTries}): ${err.message}`);
      if (status === 404) throw err;

      if (status === 403) {
        cooldownUntil.set(transportKey, Date.now() + 15 * 60 * 1000);
      } else if (status === 429) {
        const retrySec = Number(err?.response?.headers?.["retry-after"]) || 45;
        cooldownUntil.set(transportKey, Date.now() + Math.min(retrySec, 90) * 1000);
      } else {
        cooldownUntil.set(transportKey, Date.now() + 2 * 60 * 1000);
      }
    }
  }

  const stale = getStale(cacheKey);
  if (stale) {
    console.warn(`AniList serving stale fallback for ${cacheKey.slice(0, 60)}`);
    return stale;
  }
  throw lastError;
}

const fetchAniList = async (
  query: string,
  variables: Record<string, any>,
): Promise<any> => {
  const cacheKey = `${query.trim().slice(0, 40)}:${JSON.stringify(variables)}`;
  const existing = inflightQueries.get(cacheKey);
  if (existing) return existing;

  const promise = runAniListRequest(query, variables, cacheKey).finally(() => {
    inflightQueries.delete(cacheKey);
  });
  inflightQueries.set(cacheKey, promise);
  return promise;
};

const DISCOVER_QUERY = `
  query ($page: Int, $perPage: Int, $genre: String, $seasonYear: Int, $sort: [MediaSort]) {
    Page(page: $page, perPage: $perPage) {
      pageInfo { total currentPage lastPage hasNextPage perPage }
      media(type: ANIME, isAdult: false, genre: $genre, seasonYear: $seasonYear, sort: $sort) {
        id
        title { romaji english native }
        averageScore
        coverImage { extraLarge large medium }
      }
    }
  }
`;

const DETAILS_QUERY = `
  query ($id: Int) {
    Media(id: $id, type: ANIME) {
      id
      idMal
      title { romaji english native }
      description(asHtml: false)
      episodes
      duration
      status
      season
      seasonYear
      averageScore
      genres
      format
      bannerImage
      coverImage { extraLarge large color }
      startDate { year }
      nextAiringEpisode { episode airingAt }
      trailer { id site }
      studios(isMain: true) { nodes { name } }
      characters(perPage: 12, sort: [ROLE, RELEVANCE]) {
        edges {
          role
          node { id name { full } image { large medium } }
          voiceActors(language: JAPANESE) { id name { full } image { large medium } }
        }
      }
    }
  }
`;

const SEARCH_QUERY = `
  query ($search: String, $perPage: Int) {
    Page(page: 1, perPage: $perPage) {
      media(type: ANIME, isAdult: false, search: $search, sort: [SEARCH_MATCH, POPULARITY_DESC]) {
        id
        title { romaji english native }
        averageScore
        coverImage { extraLarge large medium }
      }
    }
  }
`;

const TRENDING_QUERY = `
  query ($perPage: Int) {
    Page(page: 1, perPage: $perPage) {
      media(type: ANIME, isAdult: false, sort: [TRENDING_DESC]) {
        id
        title { romaji english native }
        averageScore
        coverImage { extraLarge large medium }
      }
    }
  }
`;

const discoverAnime = async (req: Request, res: Response): Promise<void> => {
  const page = Number(req.query.page) || 1;
  const genreSlug = (req.query.genre as string | undefined)?.toLowerCase();
  const year = req.query.year ? Number(req.query.year) : undefined;
  const sortParam = (req.query.sort as string | undefined)?.toUpperCase();

  const sortMap: Record<string, string[]> = {
    POPULAR: ["POPULARITY_DESC"],
    TRENDING: ["TRENDING_DESC"],
    RATING: ["SCORE_DESC"],
    NEWEST: ["START_DATE_DESC"],
  };
  const sort = sortMap[sortParam || "POPULAR"] || sortMap.POPULAR;

  const variables: Record<string, any> = {
    page,
    perPage: PER_PAGE,
    sort,
  };
  if (genreSlug && SLUG_TO_ANILIST[genreSlug]) {
    variables.genre = SLUG_TO_ANILIST[genreSlug];
  }
  if (year && !isNaN(year)) {
    variables.seasonYear = year;
  }

  try {
    const data = await fetchAniList(DISCOVER_QUERY, variables);
    const pageData = data?.data?.Page;
    if (!pageData) {
      throw new Error("AniList returned empty page payload");
    }
    const results = (pageData.media || [])
      .filter(hasCoverImage)
      .map(formatAnimeCard);
    res.json({
      page,
      totalPages: pageData.pageInfo?.lastPage || 1,
      results,
    });
  } catch (err: any) {
    console.error("Anime Discover Error:", err.message);
    res.status(502).json({ error: "Failed to load anime catalog." });
  }
};

const getAnimeDetails = async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(404).json({ error: "Invalid anime id." });
    return;
  }
  try {
    const data = await fetchAniList(DETAILS_QUERY, { id });
    const m = data?.data?.Media;
    if (!m) {
      res.status(404).json({ error: "Anime not found." });
      return;
    }
    const cast = (m.characters?.edges || []).slice(0, 12).map((edge: any) => {
      const va = edge.voiceActors?.[0];
      const node = edge.node;
      const image =
        va?.image?.large ||
        va?.image?.medium ||
        node?.image?.large ||
        node?.image?.medium ||
        null;
      return {
        name: va?.name?.full || node?.name?.full || "Unknown",
        character: node?.name?.full || edge.role || "",
        profilePath: image,
      };
    });

    const studios = (m.studios?.nodes || [])
      .map((s: any) => s.name)
      .filter(Boolean);

    // AniList exposes only youtube/dailymotion for trailers; we surface YouTube for the embed.
    const trailerSite = (m.trailer?.site || "").toLowerCase();
    const trailer =
      m.trailer?.id && trailerSite === "youtube"
        ? { key: m.trailer.id, site: "YouTube" }
        : null;

    res.json({
      id: m.id,
      title: pickTitle(m.title),
      backdropImage:
        m.bannerImage ||
        m.coverImage?.extraLarge ||
        m.coverImage?.large ||
        NO_IMAGE,
      coverImage: m.coverImage?.extraLarge || m.coverImage?.large || NO_IMAGE,
      description: stripHtml(m.description) || "Description unavailable.",
      rating: m.averageScore
        ? `${Math.round(m.averageScore)}% Match`
        : "No Rating",
      year: m.seasonYear || m.startDate?.year || "Unknown Year",
      maturityRating:
        m.format === "MOVIE" ? "Anime Movie" : m.format || "TV Anime",
      quality: "HD",
      totalEpisodes: resolveTotalEpisodes(m) || 1,
      duration: m.duration ? `${m.duration}m` : null,
      status: m.status || "UNKNOWN",
      genres: m.genres || [],
      studios,
      isAnime: true,
      cast,
      trailer,
    });
  } catch (err: any) {
    console.error("Anime Detail Error:", err.message);
    res.status(404).json({ error: "Not found." });
  }
};

const resolveTotalEpisodes = (m: any): number => {
  if (typeof m?.episodes === "number" && m.episodes > 0) return m.episodes;
  // Ongoing shows: AniList exposes the next airing episode number — aired count is one less.
  const nextEp = m?.nextAiringEpisode?.episode;
  if (typeof nextEp === "number" && nextEp > 1) return nextEp - 1;
  return 0;
};

const getAnimeEpisodes = async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    res.status(200).json({ episodes: [] });
    return;
  }
  try {
    const data = await fetchAniList(DETAILS_QUERY, { id });
    const m = data?.data?.Media;
    const total = resolveTotalEpisodes(m);
    if (!total) {
      res.status(200).json({ episodes: [] });
      return;
    }
    const duration = m.duration ? `${m.duration}m` : "24m";
    const cover =
      m.coverImage?.extraLarge ||
      m.coverImage?.large ||
      m.bannerImage ||
      NO_IMAGE;
    const episodes = Array.from({ length: total }, (_, i) => ({
      num: i + 1,
      title: `Episode ${i + 1}`,
      duration,
      desc: "",
      image: cover,
    }));
    res.json({ episodes });
  } catch (err: any) {
    console.error("Anime Episodes Error:", err.message);
    res.status(200).json({ episodes: [] });
  }
};

const searchAnime = async (req: Request, res: Response): Promise<void> => {
  const query = (req.query.q as string) || (req.query.query as string);
  if (!query) {
    res.status(200).json({ results: [] });
    return;
  }
  try {
    const data = await fetchAniList(SEARCH_QUERY, {
      search: query,
      perPage: 24,
    });
    const pageData = data?.data?.Page;
    if (!pageData) {
      throw new Error("AniList returned empty search payload");
    }
    const results = (pageData.media || [])
      .filter(hasCoverImage)
      .map(formatAnimeCard);
    res.json({ results });
  } catch (err: any) {
    console.error("Anime Search Error:", err.message);
    res.status(502).json({ error: "Failed to search anime." });
  }
};

const getAnimeTrending = async (
  _req: Request,
  res: Response,
): Promise<void> => {
  try {
    const data = await fetchAniList(TRENDING_QUERY, { perPage: 24 });
    const pageData = data?.data?.Page;
    if (!pageData) {
      throw new Error("AniList returned empty trending payload");
    }
    const results = (pageData.media || [])
      .filter(hasCoverImage)
      .map(formatAnimeCard);
    res.json({ results });
  } catch (err: any) {
    console.error("Anime Trending Error:", err.message);
    res.status(502).json({ error: "Failed to load trending anime." });
  }
};

const getAnimeGenres = (_req: Request, res: Response): void => {
  res.json({ type: "anime", genres: ANIME_GENRES });
};

export default {
  discoverAnime,
  getAnimeDetails,
  getAnimeEpisodes,
  searchAnime,
  getAnimeTrending,
  getAnimeGenres,
};
