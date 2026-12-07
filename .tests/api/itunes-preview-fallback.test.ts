import assert from "node:assert/strict";
import { test, beforeAll, beforeEach, afterEach, afterAll, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  listeningAddress,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { listen } from "../helpers/honoApp.ts";

vi.mock("../../backend/services/apiClients/rateLimiter.ts", async (importOriginal) => {
  const { default: createRateLimiter } =
    await importOriginal<typeof import("../../backend/services/apiClients/rateLimiter.ts")>();
  return {
    default: (_minTime: number, options: Parameters<typeof createRateLimiter>[1]) =>
      createRateLimiter(0, options),
  };
});

const [
  state,
  { db },
  { dbOps, userOps },
  { app },
  { http },
  { createSession },
  { clearDeezerCaches },
  { clearItunesCaches },
] = await setupIsolatedBackend(
  "itunes-preview-fallback",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/app.ts"),
  () => import("../../lib/http.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/services/apiClients/deezer.ts"),
  () => import("../../backend/services/apiClients/itunes.ts"),
);

let server: import("node:http").Server;
let baseUrl: string;

const ITUNES = "https://itunes.apple.com/search";
const appleClip = (id: number) =>
  `https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview/${id}.m4a`;
const song = (id: number, artistName: string, trackName: string, trackTimeMillis: number) => ({
  wrapperType: "track",
  kind: "song",
  trackId: id,
  artistName,
  trackName,
  trackTimeMillis,
  previewUrl: appleClip(id),
});

function stub(routes: Record<string, (query: Record<string, unknown>) => unknown>) {
  const requests: { url: string; query: Record<string, unknown> }[] = [];
  vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    const query = (options?.query ?? {}) as Record<string, unknown>;
    requests.push({ url: String(url), query });
    const route = routes[String(url)];
    if (!route) throw new Error(`unexpected request to ${url}`);
    return { status: 200, statusText: "OK", headers: {}, data: route(query) };
  });
  return requests;
}

const signedIn = () => {
  const user = userOps.createUser(`listener-${Math.random()}`, "password-hash");
  assert.ok(user);
  return createSession(user.id).token;
};
const requestPreview = (path: string) => fetch(`${baseUrl}${path}`, { redirect: "manual" });

beforeAll(async () => {
  server = await listen(app);
  baseUrl = `http://127.0.0.1:${listeningAddress(server).port}`;
});

beforeEach(() => {
  resetDatabase(db);
  dbOps.updateSettings({
    onboardingComplete: true,
    integrations: { general: { authUser: "test", authPassword: "password" } },
    security: { localNetworkBypass: { enabled: false } },
  });
  clearDeezerCaches();
  clearItunesCaches();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await cleanupIsolatedState(state);
});

test("a track Deezer has no clip for plays the iTunes preview from the server's storefront", async () => {
  const requests = stub({
    "https://api.deezer.com/search": () => ({
      data: [{ id: 1, title: "Broken Man", artist: { name: "Paul Young" }, preview: "" }],
    }),
    "https://api.deezer.com/infos": () => ({ country_iso: "GB" }),
    [ITUNES]: () => ({
      results: [
        song(9, "Someone Else", "Broken Man", 245_000),
        song(7, "Paul Young", "Broken Man", 246_000),
      ],
    }),
  });
  const path = `/api/deezer/preview?artist=Paul+Young&track=Broken+Man&durationMs=247000&token=${signedIn()}`;

  const response = await requestPreview(path);

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), appleClip(7));
  const search = requests.find((request) => request.url === ITUNES);
  assert.equal(search?.query.country, "GB");
  assert.equal(search?.query.entity, "song");
});

test("a track Deezer can play never asks iTunes", async () => {
  const link = "https://cdnt-preview.dzcdn.net/20.mp3";
  const requests = stub({
    "https://api.deezer.com/search": () => ({
      data: [{ id: 20, title: "Night Drive", artist: { name: "Neon Coast" }, preview: link }],
    }),
    "https://api.deezer.com/track/20": () => ({ id: 20, title: "Night Drive", preview: link }),
  });

  const response = await requestPreview(
    `/api/deezer/preview?artist=Neon+Coast&track=Night+Drive&token=${signedIn()}`,
  );

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), link);
  assert.ok(!requests.some((request) => request.url.includes("itunes.apple.com")));
});

test("an iTunes song of another length or artist is not used", async () => {
  stub({
    "https://api.deezer.com/search": () => ({ data: [] }),
    "https://api.deezer.com/infos": () => ({ country_iso: "GB" }),
    [ITUNES]: () => ({
      results: [
        song(1, "Alison Moyet", "All Cried Out", 410_000),
        song(2, "Cover Band", "All Cried Out", 222_000),
      ],
    }),
  });

  const response = await requestPreview(
    `/api/deezer/preview?artist=Alison+Moyet&track=All+Cried+Out&durationMs=222000&token=${signedIn()}`,
  );

  assert.equal(response.status, 404);
});

test("a Deezer track id without a clip falls back to iTunes by its artist and title", async () => {
  stub({
    "https://api.deezer.com/track/31": () => ({
      id: 31,
      title: "Senza una donna",
      duration: 271,
      artist: { name: "Zucchero" },
      preview: "",
    }),
    "https://api.deezer.com/search": () => ({ data: [] }),
    "https://api.deezer.com/infos": () => ({ country_iso: "GB" }),
    [ITUNES]: () => ({ results: [song(5, "Zucchero", "Senza una donna", 270_000)] }),
  });

  const response = await requestPreview("/api/deezer/preview/31.mp3");

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), appleClip(5));
});

test("an iTunes outage leaves the track without a preview instead of failing", async () => {
  vi.spyOn(http, "get").mockImplementation(async (url) => {
    if (String(url) === "https://api.deezer.com/search") {
      return { status: 200, statusText: "OK", headers: {}, data: { data: [] } };
    }
    throw new Error("network down");
  });

  const response = await requestPreview(
    `/api/deezer/preview?artist=Anyone&track=Anything&token=${signedIn()}`,
  );

  assert.equal(response.status, 404);
});
