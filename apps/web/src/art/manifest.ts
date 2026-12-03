/**
 * Artwork shipped in public/art/ (see public/art/ASSETS.md for sizes and art briefs). Replace a file with one of the
 * same name and aspect ratio to restyle the app without touching components.
 */
export interface ArtAsset {
  src: string;
  width: number;
  height: number;
  alt: string;
}

export const art = {
  hero: {
    src: "/art/hero-farm.webp",
    width: 1536,
    height: 1024,
    alt: "Pepe farmer with folded arms standing behind a straight wooden fence, watching two Farmhands tending crops near a red barn.",
  },
  homePanorama: { src: "/art/home-panorama.webp", width: 1800, height: 667, alt: "" },
  customAgentFarmhand: { src: "/art/custom-agent-farmhand.webp", width: 384, height: 370, alt: "" },
  farmMap: { src: "/art/farm-map.webp", width: 1536, height: 1024, alt: "Top-down illustrated farm with four field plots and paths" },
  farmAtlas: { src: "/art/farm-atlas.webp", width: 1536, height: 1024, alt: "" },
  blueChip: { src: "/art/farmhand-bluechip.webp", width: 640, height: 640, alt: "Blue Chip, a Pepe Farmhand holding a crop ledger" },
  blueChipAvatar: { src: "/art/farmhand-bluechip-128.webp", width: 128, height: 128, alt: "Blue Chip" },
  hash: { src: "/art/farmhand-hash.webp", width: 640, height: 640, alt: "Hopper, a Pepe Farmhand in a work cap carrying a seed bag" },
  hashAvatar: { src: "/art/farmhand-hash-128.webp", width: 128, height: 128, alt: "Hopper" },
  fieldRest: { src: "/art/field-rest.webp", width: 640, height: 640, alt: "" },
  permissionGate: { src: "/art/permission-gate.webp", width: 640, height: 640, alt: "" },
  blueChipAtWork: { src: "/art/blue-chip-at-work.webp", width: 384, height: 389, alt: "" },
  hashAtWork: { src: "/art/hash-at-work.webp", width: 384, height: 421, alt: "" },
  restingFarmhand: { src: "/art/resting-farmhand.webp", width: 384, height: 410, alt: "" },
  seedSatchel: { src: "/art/seed-satchel.webp", width: 384, height: 256, alt: "" },
} as const satisfies Record<string, ArtAsset>;

export type FarmhandId = "blue-chip" | "hash";

/** Farmhand identities. Artwork is cosmetic; template, version and chain stay in text. */
export const farmhands: Record<FarmhandId, { name: string; template: string; version: string; chain: string; portrait: ArtAsset; avatar: ArtAsset }> = {
  "blue-chip": { name: "Blue Chip", template: "Stock Trader", version: "1.0.0", chain: "Base", portrait: art.blueChip, avatar: art.blueChipAvatar },
  hash: { name: "Hopper", template: "Crypto Trader", version: "1.0.0", chain: "Hedera testnet", portrait: art.hash, avatar: art.hashAvatar },
};
