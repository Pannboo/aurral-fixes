import {
  deezerPreviewLinkFor,
  getDeezerPreviewLink,
  getDeezerTrackIdentity,
} from "./apiClients/deezer.ts";
import { itunesPreviewLinkFor } from "./apiClients/itunes.ts";

type PreviewTrack = { artistName: string; trackName: string; durationMs?: number | null };

// Preview sources in a fixed order: Deezer as before, then the iTunes Search
// API when Deezer has no clip. A track Deezer can play never reaches iTunes.
export async function previewLinkFor(track: PreviewTrack) {
  const deezer = await deezerPreviewLinkFor(track).catch(() => null);
  return deezer || itunesPreviewLinkFor(track);
}

// For a Deezer track id: its own clip, or the same song from iTunes. A Deezer
// outage still throws, so the route can answer 502 as before.
export async function previewLinkForDeezerTrack(trackId: string) {
  const deezer = await getDeezerPreviewLink(trackId);
  if (deezer) return deezer;
  const identity = await getDeezerTrackIdentity(trackId).catch(() => null);
  return identity ? itunesPreviewLinkFor(identity) : null;
}
