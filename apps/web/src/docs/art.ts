import { art, type ArtAsset } from "@/art/manifest";

/** Spot illustrations dedicated to the Field Guide (/docs), logged in public/art/ASSETS.md. */
export const docsArt = {
  almanacCover: {
    src: "/art/docs-almanac-cover.webp",
    width: 417,
    height: 580,
    alt: "Pepe frog farmer sitting on a wooden bench reading a green field almanac beside a small tree frog.",
  },
  chapterStart: {
    src: "/art/docs-chapter-start.webp",
    width: 560,
    height: 405,
    alt: "Open stitched field notebook beside a brass compass, wooden signpost arrow, and potted green sprout.",
  },
  chapterPermit: {
    src: "/art/docs-chapter-permit.webp",
    width: 484,
    height: 580,
    alt: "Pepe frog farmer at a wooden desk sealing a parchment permit scroll beside a small hourglass.",
  },
  chapterScale: {
    src: "/art/docs-chapter-scale.webp",
    width: 519,
    height: 560,
    alt: "Antique brass two-pan balance scale on a wooden plinth beside a wrought-iron sprout vault seal.",
  },
  chapterCrew: {
    src: "/art/docs-chapter-crew.webp",
    width: 560,
    height: 540,
    alt: "Frog weathervane, wooden digging shovel, balance scale, and woven straw hat.",
  },
  chapterJournal: {
    src: "/art/docs-chapter-journal.webp",
    width: 560,
    height: 407,
    alt: "Open stitched farm ledger book with green checkmarks beside a dip pen, inkwell, and magnifying glass.",
  },
  chapterVault: {
    src: art.vaultBarnChest.src,
    width: art.vaultBarnChest.width,
    height: art.vaultBarnChest.height,
    alt: art.vaultBarnChest.alt,
  },
  chapterGate: {
    src: art.permissionGate.src,
    width: art.permissionGate.width,
    height: art.permissionGate.height,
    alt: "Closed wooden farm gate representing owner-set on-chain permission boundaries.",
  },
  chapterBuild: {
    src: art.customAgentFarmhand.src,
    width: art.customAgentFarmhand.width,
    height: art.customAgentFarmhand.height,
    alt: "Pepe farm mechanic in a canvas cap holding a spanner and a potted green sprout.",
  },
} as const satisfies Record<string, ArtAsset>;

export type DocsArtKey = keyof typeof docsArt;
