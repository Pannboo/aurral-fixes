import { Hono } from "hono";
import { http } from "../../lib/http.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import * as v from "valibot";
import { requireStreamAuth } from "../middleware/guards.ts";
import { validate } from "../middleware/validate.ts";
import { getDeezerPreviewLink } from "../services/apiClients/deezer.ts";
import { previewLinkFor, previewLinkForDeezerTrack } from "../services/previews.ts";

const previewNotFound = { error: "Preview not found" };

export default new Hono<AppEnv>()
  .basePath("/deezer")
  .get(
    "/preview",
    requireStreamAuth,
    validate(
      "query",
      v.object({
        artist: v.string(),
        track: v.string(),
        durationMs: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1))),
      }),
    ),
    async (c) => {
      const { artist, track, durationMs } = c.req.valid("query");
      const link = await previewLinkFor({
        artistName: artist,
        trackName: track,
        durationMs,
      }).catch(() => null);
      c.header("Cache-Control", "no-store");
      return link ? c.redirect(link, 302) : c.json(previewNotFound, 404);
    },
  )
  .get("/preview/:file{[^/]+\\.mp3}", async (c) => {
    const trackId = c.req.param("file").slice(0, -".mp3".length);
    if (!/^\d{1,20}$/.test(trackId)) return c.json(previewNotFound, 404);
    try {
      const download = c.req.query("download") !== undefined;
      // A download serves Deezer's MP3 itself; playback can fall back to iTunes.
      const link = download
        ? await getDeezerPreviewLink(trackId)
        : await previewLinkForDeezerTrack(trackId);
      if (!link) return c.json(previewNotFound, 404);
      c.header("Cache-Control", "no-store");
      if (!download) return c.redirect(link, 302);
      const clip = await http.get(link, { responseType: "buffer", timeoutMs: 20_000 });
      if (!Buffer.isBuffer(clip.data)) return c.json(previewNotFound, 404);
      return c.body(new Uint8Array(clip.data), 200, { "Content-Type": "audio/mpeg" });
    } catch {
      return c.json({ error: "Deezer is unavailable" }, 502);
    }
  });
