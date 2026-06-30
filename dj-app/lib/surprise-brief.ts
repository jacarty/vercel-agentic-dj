export type SeedTrack = {
  uri: string;
  name: string;
  artist: string;
};

/** Agent message for a surprise-me build — mirrors /api/show seed injection. */
export function formatSurpriseBrief(seed: SeedTrack, count: number): string {
  return (
    `Surprise-me show seeded from the listener's Liked Songs.\n\n` +
    `Seed track (must appear exactly once, using this URI): "${seed.name}" by ${seed.artist} (${seed.uri})\n\n` +
    `Programme exactly ${count} tracks. Place the seed where it best serves the energy ` +
    `arc — it does not have to open the show. Build a cohesive themed set around it: ` +
    `same vibe, scene, era, or emotional shape. Slots that are not the seed should ` +
    `feel like discovery — avoid tracks flagged as already in the listener's library. ` +
    `Do not substitute remixes/alternate versions of the seed.`
  );
}
