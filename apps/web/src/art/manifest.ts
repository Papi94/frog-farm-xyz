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
    width: 1152,
    height: 768,
    alt: "Pepe farmer with folded arms standing behind a straight wooden fence, watching two Farmhands tending crops near a red barn.",
  },
  homePanorama: { src: "/art/home-panorama.webp", width: 1800, height: 667, alt: "" },
  customAgentFarmhand: {
    src: "/art/custom-agent-farmhand.webp",
    width: 426,
    height: 620,
    alt: "Bring your own agent Pepe mechanic in a tan cap with brass goggles, red bandana, and denim overalls holding a wrench and a mint signal tablet.",
  },
  farmMap: { src: "/art/farm-map.webp", width: 1200, height: 800, alt: "Top-down illustrated farm with four field plots and paths" },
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
  farmWorldBg: {
    src: "/art/farm-world-bg.webp",
    width: 1376,
    height: 768,
    alt: "Sunny hand-illustrated Frog Farm countryside meadow with a red vault barn, silo, wooden fence, curving footpath, and frog pond.",
  },
  farmWorldBgHome: {
    src: "/art/farm-world-bg-home.webp",
    width: 1376,
    height: 768,
    alt: "Sunny hand-illustrated Frog Farm homestead with Weathervane reading the wind beside the solar-roofed red barn, Trench Digger wearing a black and purple Hedera H cap digging at the right field edge, and subtle farm markers along the wooden fence.",
  },
  farmerWelcome: {
    src: "/art/farmer-welcome.webp",
    width: 474,
    height: 680,
    alt: "Pepe frog farmer in a single straw hat, red plaid shirt, and blue denim overalls holding a garden spade and a potted seedling.",
  },
  vaultBarnChest: {
    src: "/art/vault-barn-chest.webp",
    width: 560,
    height: 496,
    alt: "Sturdy honey-oak vault chest locked with a brass padlock beside two tied linen seed pouches and a young green sprout.",
  },
  contractScrollSeal: {
    src: "/art/contract-scroll-seal.webp",
    width: 516,
    height: 560,
    alt: "Rolled parchment permission scroll stamped with a terracotta wax leaf seal beside a yellow carpenter pencil.",
  },
  weathervane: {
    src: "/art/farmhand-weathervane.webp",
    width: 472,
    height: 620,
    alt: "Weathervane, a classic Pepe farmer in a single woven straw hat and field vest holding a brass weathervane staff and leather notebook.",
  },
  weathervaneResting: {
    src: "/art/farmhand-weathervane-resting.webp",
    width: 452,
    height: 560,
    alt: "Weathervane Pepe resting calmly on a wooden farm crate with closed eyes and his brass weathervane staff leaning beside him.",
  },
  trenchDigger: {
    src: "/art/farmhand-trench-digger.webp",
    width: 340,
    height: 620,
    alt: "Trench Digger, a classic Pepe dip buyer in a single khaki cap and blue denim overalls holding a digging shovel.",
  },
  blueChipPepe: {
    src: "/art/farmhand-blue-chip.webp",
    width: 367,
    height: 620,
    alt: "Blue Chip, a classic Pepe stocks specialist in a single navy newsboy cap and denim overalls holding a brass-clasped ledger and carpenter pencil.",
  },
  priceGuardScale: {
    src: "/art/price-guard-scale.webp",
    width: 520,
    height: 484,
    alt: "Timber barn bracket holding a level antique brass balance scale with an emerald-green gauge needle pointing straight up.",
  },
} as const satisfies Record<string, ArtAsset>;

export type FarmhandId = "blue-chip" | "hash";

/** Chain-level Farmhand fallback metadata. Specific hosted strategies come from verified on-chain hire settings. */
export const farmhands: Record<FarmhandId, { name: string; template: string; version: string; chain: string; portrait: ArtAsset; avatar: ArtAsset }> = {
  "blue-chip": { name: "Hosted Farmhand", template: "BTC, ETH & Tokenized Stocks", version: "1.0.0", chain: "Base", portrait: art.restingFarmhand, avatar: art.blueChipAvatar },
  hash: { name: "Hosted Farmhand", template: "BTC & ETH", version: "1.0.0", chain: "Hedera testnet", portrait: art.restingFarmhand, avatar: art.hashAvatar },
};
