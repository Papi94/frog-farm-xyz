/**
 * Artwork used by the farm map. Files live in public/art/ (see public/art/README.md). To ship the team's own art,
 * replace the placeholder files with the same names, or point an entry at a new file and update its size.
 */
export interface ArtAsset {
  src: string;
  width: number;
  height: number;
  alt: string;
}

export const art = {
  /** One vault, drawn as a field tile. */
  field: { src: "/art/field.svg", width: 320, height: 200, alt: "Vault field" },
  /** One operator (Farmhand) standing on a field. Revoked or expired Farmhands are dimmed with CSS. */
  farmhand: { src: "/art/farmhand.svg", width: 64, height: 64, alt: "Farmhand" },
} as const satisfies Record<string, ArtAsset>;
