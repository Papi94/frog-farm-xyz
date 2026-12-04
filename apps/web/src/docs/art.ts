import { art, type ArtAsset } from "@/art/manifest";

/** Spot illustrations used across Docs (/docs), logged in public/art/ASSETS.md. */
export const docsArt = {
  docsCover: {
    src: "/art/docs-almanac-cover.webp",
    width: 417,
    height: 580,
    alt: "Illustrated frog character sitting on a wooden bench reading a green guidebook beside a small tree frog.",
  },
  pageIntro: {
    src: "/art/docs-chapter-start.webp",
    width: 560,
    height: 405,
    alt: "Open notebook beside a brass compass, wooden signpost, and potted sprout.",
  },
  pagePermissions: {
    src: "/art/docs-chapter-permit.webp",
    width: 484,
    height: 580,
    alt: "Illustrated frog character at a wooden desk sealing a permission document beside an hourglass.",
  },
  pagePriceCheck: {
    src: "/art/docs-chapter-scale.webp",
    width: 519,
    height: 560,
    alt: "Brass two-pan balance scale on a wooden plinth beside a vault seal.",
  },
  pageAgents: {
    src: "/art/docs-chapter-crew.webp",
    width: 560,
    height: 540,
    alt: "Weathervane, digging shovel, balance scale, and straw hat representing the Frog Farm Farmhands.",
  },
  pageActivity: {
    src: "/art/docs-chapter-journal.webp",
    width: 560,
    height: 407,
    alt: "Open activity notebook with green checkmarks beside a pen, inkwell, and magnifying glass.",
  },
  pageVault: {
    src: art.vaultBarnChest.src,
    width: art.vaultBarnChest.width,
    height: art.vaultBarnChest.height,
    alt: "Locked oak chest with iron straps and golden padlock representing a personal smart-contract vault.",
  },
  pageCustom: {
    src: art.customAgentFarmhand.src,
    width: art.customAgentFarmhand.width,
    height: art.customAgentFarmhand.height,
    alt: "Illustrated mechanic character holding a wrench and a small potted sprout.",
  },
} as const satisfies Record<string, ArtAsset>;

export type DocsArtKey = keyof typeof docsArt;
