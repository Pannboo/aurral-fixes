import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { selectItunesPreview } from "../../backend/services/apiClients/itunes.ts";

const song = (
  artistName: string,
  trackName: string,
  trackTimeMillis: number,
  previewUrl = `${artistName}/${trackName}.m4a`,
) => ({
  kind: "song",
  artistName,
  trackName,
  trackTimeMillis,
  previewUrl,
});

test("iTunes matching needs the artist, the title and a length within ten seconds", () => {
  const songs = [
    song("Paul Young", "Broken Man", 300_000, "long.m4a"),
    song("Other", "Broken Man", 246_000, "other.m4a"),
    song("Paul Young", "Broken Man", 246_000, "right.m4a"),
  ];

  assert.equal(
    selectItunesPreview(songs, {
      artistName: "Paul Young",
      trackName: "Broken Man",
      durationMs: 247_000,
    })?.previewUrl,
    "right.m4a",
  );
});

test("iTunes matching ignores remaster notes and accepts the main artist of a collaboration", () => {
  const songs = [song("Zucchero", "Senza una donna (Without a Woman) [2004 Remaster]", 270_000)];

  assert.ok(
    selectItunesPreview(songs, {
      artistName: "Zucchero & Paul Young",
      trackName: "Senza una donna (Without a Woman)",
      durationMs: 271_000,
    }),
  );
});

test("iTunes matching compares non-Latin titles exactly", () => {
  const songs = [
    song("さユり", "花の塔", 276_000, "hana.m4a"),
    song("さユり", "ミカヅキ", 276_000, "other.m4a"),
  ];

  assert.equal(
    selectItunesPreview(songs, { artistName: "さユり", trackName: "花の塔", durationMs: 276_000 })
      ?.previewUrl,
    "hana.m4a",
  );
});

test("a partial title match needs a known length", () => {
  const songs = [song("Paul Young", "Broken Man", 246_000)];
  const wanted = { artistName: "Paul Young", trackName: "Broken Man (Extended Mix)" };

  assert.equal(selectItunesPreview(songs, wanted), null);
  assert.ok(selectItunesPreview(songs, { ...wanted, durationMs: 250_000 }));
});
