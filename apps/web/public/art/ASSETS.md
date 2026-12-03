# Frog Farm art assets

Web-optimised artwork for the Frog Farm web app, adapted from the staged UI package (v0.1 and v0.2). The illustrations were generated with ImageGen. UI text, buttons, field data, statuses and permissions are rendered in HTML and never baked into the artwork. The full-size PNG sources stay outside this repository with the staged UI package.

## Inventory

| File | Dimensions | Use |
| --- | --- | --- |
| `hero-farm.webp` | 1536 × 1024 | Landing-page farm illustration |
| `farm-map.webp` | 1536 × 1024 | Farm-map background with four field slots for the HTML field cards |
| `farmhand-bluechip.webp` | 640 × 640 | Blue Chip (Stock Trader on Base): passport and catalogue portrait |
| `farmhand-bluechip-128.webp` | 128 × 128 | Blue Chip avatar on field cards, the header logo and small frames |
| `farmhand-hash.webp` | 640 × 640 | Hash (Hedera testnet demo Farmhand): passport and catalogue portrait |
| `farmhand-hash-128.webp` | 128 × 128 | Hash avatar |
| `field-rest.webp` | 640 × 640, transparent | Empty and waiting states |
| `permission-gate.webp` | 640 × 640, transparent | Permission and owner-boundary components |
| `favicon.svg` | Vector | Browser tab icon |
| `icons/frog-farm.svg` | 14 symbols, 24 px grid | Custom icon sprite: `field`, `permit`, `farmer`, `gate`, `barn`, `journal`, `crate`, `sprout`, `tools`, `shield`, `search`, `leaf`, `ticket`, `copy` |

`field-rest.webp` and `permission-gate.webp` keep their alpha channel. Do not matte them onto a background colour.

The display font is TeX Gyre Bonum (bold and regular) in `../fonts/`, under the GUST Font License that ships next to the files. It replaces the URW Bookman Demi font bundled with the staged prototype, whose licence exception covers only PostScript and PDF embedding.

## Art direction

Classic Pepe identity: wide green head, heavy eyelids, broad reddish-brown lips and a calm, quietly satisfied expression. Flat dark ink contours, muted greens, warm cream, wheat, dusty sky blue and denim. Light print stippling adds retro character without glossy lighting or gradients. Farmhands look like workers doing agricultural jobs, with different clothing, tools and portrait silhouettes.

The owner stands behind a coherent wooden fence. Folded arms remain entirely above the top rail, with a visible strip of torso between the two. Two horizontal rails attach consistently to straight posts. There is no decorative yellow headline underline.

## ImageGen prompt briefs

Each asset was generated separately with the built-in ImageGen tool, using the approved retro Pepe landing mockup as a style reference. Common constraints: standalone artwork, no UI, no text, no labels, no numbers, no logos, no returns or finance graphics, no glossy 3D rendering, and no watermark.

### Hero

Landscape 3:2 illustration of a countryside farm beneath dusty blue sky, cream clouds, distant red barn and silo, and neat crop rows. Foreground Pepe owner in a straw hat, red plaid shirt and blue overalls, with naturally folded arms and a complete proportionate torso. He stands behind a waist-high wooden fence with exactly two straight rails and regularly spaced posts. Arms are independent of the fence and entirely above its top rail. No floating wood, merged limbs or inconsistent joints. Behind him, a straw-hatted Farmhand sorts blue crates beside crops and a worker in a charcoal cap rakes a seedbed. Agricultural work, clean classic Pepe faces, restrained detail.

### Blue Chip

Square waist-up three-quarter portrait of classic Pepe in a straw hat, cream work shirt and blue overalls. One arm holds a crop ledger against his chest; the other naturally holds a pencil. Heavy eyelids and broad reddish-brown lips. Simple muted sky and pale green hills. Whole hat visible, clear silhouette, no frame. Ledger contains only a few marks, not text.

### Hash

Square waist-up portrait of a distinct classic Pepe Farmhand wearing a charcoal work cap without a symbol, slate blue work shirt and olive overalls. He naturally holds a cream seed sack with a small green sprout illustration. Heavy eyelids, broad reddish-brown lips, calm expression. Cream and pale green background shapes. Whole cap visible, no UI or border.

### Farm map

Wide 3:2 overhead farm illustration with four large rectangular fields in a 2×2 layout, separated by a wide cross-shaped earth path. Quiet flat areas within the plots allow HTML cards to remain readable. Mix green crop rows, ploughed soil and seedlings. Small red barn and silo at the upper-right perimeter, pond at the lower-left, sparse trees and a coherent outer fence. No people, signs, labels, tokens or lettering.

### Spot illustrations (v0.2)

`field-rest`: a resting, empty field patch with a few seedlings, for empty and waiting states. `permission-gate`: a closed wooden farm gate, for owner-set permission boundaries. Both are text-free, on a transparent background, in the same ink, cream and green palette.

## Replacing or extending artwork

- Replace an image with a new file of the same name and aspect ratio to keep existing references working. The app references these files from `src/art/manifest.ts` and the farm-map background in `src/styles/workspace.css`.
- Portraits work as square sources at large and small sizes. Keep hats, faces and distinguishing accessories inside safe margins so they survive avatar cropping.
- A custom portrait is cosmetic. Chain, template, version, status and permission information stay in HTML, so a visual change can never imply a change of authority.
- Keep text and field labels out of image assets so copy, responsive layouts and accessible alternatives stay in HTML.
- Generate new artwork from the briefs above, keep it text-free, and keep full-size sources outside the repository. Commit only web-optimised exports.
