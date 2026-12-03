# Farm map artwork

The files in this folder are neutral placeholders so the farm map works before the team's artwork exists. They are plain shapes on purpose: they do not draw or imitate any existing character. The team supplies its own character and field art.

## Expected files

| File | Used for | Size | Notes |
| --- | --- | --- | --- |
| `field.svg` | One vault, shown as a field tile on the farm map | 320 × 200 px (8:5) | Leave the lower half calm; Farmhands stand on it and the vault label sits on top. |
| `farmhand.svg` | One operator (Farmhand) on a field | 64 × 64 px (1:1) | Transparent background, figure centered and standing on the bottom edge. Revoked or expired Farmhands are dimmed with CSS, so one image is enough. |

PNG or WebP work too. Export at 2× (640 × 400 and 128 × 128) for sharp rendering on high-density screens and keep the same aspect ratio.

## Replacing the placeholders

1. Put the new files in this folder.
2. Keep the names above, or change `src` (and `width`/`height` if the aspect ratio changes) in [`src/art/manifest.ts`](../../src/art/manifest.ts).
3. Run `pnpm dev` and check the farm map with zero, one, and several Farmhands on a field.

Only commit artwork the team has the rights to use.
