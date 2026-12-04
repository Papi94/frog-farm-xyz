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
  chapterBuild: {
    src: art.customAgentFarmhand.src,
    width: art.customAgentFarmhand.width,
    height: art.customAgentFarmhand.height,
    alt: "Pepe farm mechanic in a canvas cap holding a spanner and a potted green sprout.",
  },
} as const satisfies Record<string, ArtAsset>;

export type DocsArtKey = keyof typeof docsArt;
