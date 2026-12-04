# Frog Farm art assets

Web-optimised artwork for the Frog Farm web app, adapted from the staged UI package (v0.1 and v0.2). The illustrations were generated with ImageGen. UI text, buttons, field data, statuses and permissions are rendered in HTML and never baked into the artwork. The full-size PNG sources stay outside this repository with the staged UI package.

## Inventory

| File | Dimensions | Use |
| --- | --- | --- |
| `hero-farm.webp` | 1152 × 768 · 188,966 B | Landing-page farm illustration, with the center Farmhand's hat corrected |
| `home-panorama.webp` | 1800 × 667 · 196,436 B | Desktop home banner with the original owner's proportions and a full-width fence |
| `crew-field-edge.webp` | 1200 × 73 · 37,638 B · alpha | Low planted border joining the crew to the lower landing sections |
| `farm-map.webp` | 1200 × 800 · 183,300 B | Below-the-fold landing map illustration |
| `farm-atlas.webp` | 1536 × 1024 · 160,382 B | Farm workspace background. HTML plot positions align with its four beds |
| `farmhand-bluechip.webp` | 640 × 640 | Blue Chip (Stock Trader on Base): passport and catalogue portrait |
| `farmhand-bluechip-128.webp` | 128 × 128 | Blue Chip avatar on field cards, the header logo and small frames |
| `farmhand-hash.webp` | 640 × 640 | Hopper (Hedera testnet demo Farmhand): passport and catalogue portrait |
| `farmhand-hash-128.webp` | 128 × 128 | Hopper avatar |
| `field-rest.webp` | 640 × 640, transparent | Empty and waiting states |
| `permission-gate.webp` | 640 × 640, transparent | Permission and owner-boundary components |
| `blue-chip-at-work.webp` | 384 × 389 · 23,600 B · alpha | Blue Chip sprite for active Base fields |
| `hash-at-work.webp` | 384 × 421 · 24,406 B · alpha | Hopper sprite for active Hedera fields |
| `resting-farmhand.webp` | 384 × 410 · 35,766 B · alpha | Seated sprite for fields waiting on rate-limit windows |
| `seed-satchel.webp` | 384 × 256 · 27,000 B · alpha | Unassigned fields, setup parameters, loading and pending transactions |
| `custom-agent-farmhand.webp` | 384 × 370 · 41,386 B · alpha | Pepe mechanic for the home shortcut to operator permissions |
| `farm-world-bg.webp` | 1376 × 768 · 130,076 B | Calm countryside Frog Farm meadow backdrop for secondary folio screens |
| `farm-world-bg-home.webp` | 1376 × 768 · 143,650 B | Home screen backdrop with solar-roofed barn, silo antenna, Weathervane beside the barn, Trench Digger in a black-and-purple Hedera "H" cap digging at the right field edge, and subtle multi-chain/DeFi farm markers (rustic "H" fence post, blue-circle mailbox, tiny brass hayloft hexagon), leaving the center calm behind the onboarding card |
| `farmer-welcome.webp` | 474 × 680 · 83,682 B · alpha | Classic Pepe farmer with a single woven straw hat, plaid shirt, denim overalls, garden spade and potted seedling |
| `farmhand-weathervane.webp` | 472 × 620 · 63,206 B · alpha | Weathervane, classic Pepe Farmhand in a single straw hat and field vest holding a brass weathervane staff and notebook (active pose) |
| `farmhand-weathervane-resting.webp` | 452 × 560 · 70,600 B · alpha | Weathervane Pepe resting calmly on a wooden crate beside his brass weathervane staff (resting in cash / idle pose) |
| `farmhand-trench-digger.webp` | 340 × 620 · 53,764 B · alpha | Trench Digger, classic Pepe dip buyer in a single khaki work cap and blue denim overalls holding a digging shovel |
| `farmhand-blue-chip.webp` | 367 × 620 · 46,510 B · alpha | Blue Chip, classic Pepe stocks specialist in a single navy newsboy cap and denim overalls holding a brass-clasped ledger and carpenter pencil |
| `price-guard-scale.webp` | 520 × 484 · 59,400 B · alpha | Timber barn bracket holding a level antique brass balance scale representing the on-chain Chainlink price floor |
| `vault-barn-chest.webp` | 560 × 496 · 102,862 B · alpha | Closed honey-oak vault chest with wrought-iron straps, golden padlock, two tied seed pouches, and a sprout for the Barn and Harvest screens |
| `contract-scroll-seal.webp` | 516 × 560 · 55,278 B · alpha | Rolled cream parchment work contract with terracotta-crimson leaf wax seal and carpenter pencil for Permits and Revoke |
| `docs-almanac-cover.webp` | 417 × 580 · 63,594 B · alpha | Classic Pepe farmer sitting on a wooden bench reading a sage-green linen field almanac beside a tiny tree frog, for the Field Guide cover |
| `docs-chapter-start.webp` | 560 × 405 · 47,964 B · alpha | Open stitched field notebook, antique brass compass, honey-wood signpost arrow, and potted sprout, for the Start here chapter header |
| `docs-chapter-permit.webp` | 484 × 580 · 65,156 B · alpha | Classic Pepe farmer stamping a cream parchment permit scroll with a crimson wax seal beside a wooden hourglass, for the Hiring a Farmhand chapter header |
| `docs-chapter-scale.webp` | 519 × 560 · 68,372 B · alpha | Antique brass two-pan fair-price balance scale on a honey-oak plinth beside a wrought-iron sprout vault seal, for The price check chapter header |
| `docs-chapter-crew.webp` | 560 × 540 · 70,672 B · alpha | Brass frog weathervane, honey-wood digging shovel, small wooden balance scale, and woven straw hat vignette, for the Meet the Farmhands chapter header |
| `docs-chapter-journal.webp` | 560 × 407 · 52,248 B · alpha | Open stitched cream farm ledger book with green checkmarks, dip pen in green inkwell, and brass magnifying glass, for the Reading the journal and results chapter header |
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

### Hopper

Square waist-up portrait of a distinct classic Pepe Farmhand wearing a charcoal work cap without a symbol, slate blue work shirt and olive overalls. He naturally holds a cream seed sack with a small green sprout illustration. Heavy eyelids, broad reddish-brown lips, calm expression. Cream and pale green background shapes. Whole cap visible, no UI or border.

### Farm map

Wide 3:2 overhead farm illustration with four large rectangular fields in a 2×2 layout, separated by a wide cross-shaped earth path. Quiet flat areas within the plots allow HTML cards to remain readable. Mix green crop rows, ploughed soil and seedlings. Small red barn and silo at the upper-right perimeter, pond at the lower-left, sparse trees and a coherent outer fence. No people, signs, labels, tokens or lettering.

**Workspace atlas revision.** The built-in ImageGen tool produced a text-free orthographic field-guide print. Four geometric beds sit against a cream crossroads, with fine furrows, sparse sprouts, muted sage, clay and wheat. A dark woodland perimeter, slate-teal pond and rust outbuilding roof anchor the image. Separately rendered characters and HTML controls supply field state, names and selection. The full-size source is `generated/farm-atlas.png` in the staging folder.

### Spot illustrations (v0.2)

`field-rest`: a resting, empty field patch with a few seedlings, for empty and waiting states. `permission-gate`: a closed wooden farm gate, for owner-set permission boundaries. Both are text-free, on a transparent background, in the same ink, cream and green palette.

### Farm scene and feedback (UI refinement)

The built-in ImageGen tool produced the corrected hero and four new transparent assets. Full-size sources are in the staging folder's `generated/` directory. Prompt briefs used for this pass:

- **Hero edit:** Edit the original 3:2 scene and preserve the crop, ink texture, palette, composition and poses. Remove the duplicate straw lobe below the center crate worker's brim, above his eye. Draw one crown and one continuous brim with one tip on each side. Keep the foreground owner's folded arms and visible torso above the two fence rails. Keep each other character's original single hat.
- **Blue Chip at work:** Full-body classic Pepe with heavy eyelids, reddish-brown lips, a straw hat, cream work shirt, denim overalls and dark boots. Walk gently right with a blue crate of leafy greens. Show the full silhouette from slightly above in three-quarter view for the farm map. Use flat dark ink, muted greens, wheat, cream and denim with light stippling. Genuine alpha with no landscape, ground or shadow.
- **Hopper at work:** Full-body classic Pepe in a charcoal cap, slate blue shirt and olive overalls. Heavy eyelids and reddish-brown lips. Walk right carrying a cream seed sack. Use a slightly elevated three-quarter view and a compact silhouette, with flat ink, muted greens, wheat, cream, denim and stippling. Genuine alpha with no landscape or shadow.
- **Resting Farmhand:** Full-body, sleepy classic Pepe sitting on a small wood crate with boots planted and one straw hat tipped back. Cream shirt and dusty denim overalls, dark contours and light print stippling. Slightly elevated three-quarter view. Keep the hat, boots and crate inside the frame. Genuine alpha with no landscape, ground or shadow.
- **Seed satchel:** A tied cream cloth seed sack, dark wooden hand trowel and three young green seedlings in a compact soil patch. Single clustered silhouette in dark flat ink, moss green, wheat, cream and dusty denim with light stippling. Genuine alpha with no distant scene or floor.

The prompts exclude text, labels, numbers, logos, UI and watermarks.

### Home banner

The built-in ImageGen tool mocked up the whole home screen from a browser screenshot. The approved concept joins the hero, ownership strip and crew on a single surface. The app implements that layout with HTML and CSS. The full-size reference and exports are in the staging folder’s `generated/` directory.

- **`home-panorama.webp`:** Recompose the original farm in a wide panorama. Preserve the foreground owner's folded arms above two coherent fence rails, the two Farmhands and their single hats, crop rows, barn and silo. Run the fence across the whole lower edge. Fade the landscape into cream paper across the left third for HTML copy. Keep flat dark ink and retro stippling.
- **`custom-agent-farmhand.webp`:** A waist-up classic Pepe farm mechanic with heavy eyelids, broad reddish-brown lips, one cream canvas cap, a rust-red bandana and faded denim overalls. He holds a small spanner and a potted sprout. Frame the silhouette on genuine alpha. Use flat ink and restrained stippling. Both assets exclude text, logos, UI and watermarks.
- **Panorama revision:** Keep the wide background and fence intact. Match the original owner's wider head, relaxed eyes, curved lips, single straw hat and folded-arm pose. Save the full-size revision as `home-panorama-v2.png`.
- **Field edge:** A low panoramic fringe of grass, clover and seedlings in muted olive ink with a shared root edge. Use sparse tufts and genuine alpha. Keep it text-free. The WebP crops the transparent margins of `crew-field-edge.png`.

### Game world hero assets (Game UI pass)

Three new illustrations extend the same dark forest-ink, flat matte storybook, vintage print-stippled world for the full-screen Game Shell and Farm Home:

- **`farm-world-bg.webp`:** Calm 16:9 countryside meadow beneath an uncluttered dusty-blue sky and cream clouds with rolling sage hills, red vault barn, silo, frog pond, wooden fence, and open meadow used behind secondary folio screens.
- **`farm-world-bg-home.webp`:** Full-bleed 16:9 home screen illustration preserving the same hand-inked countryside composition and calm center meadow while adding solar panels on the barn roof, a small antenna on the silo, Weathervane beside the barn reading the wind, Trench Digger digging at the right field edge, and subtle multi-chain/DeFi farm markers (a rustic "H" fence marker, a blue-circle mailbox beside the path, a tiny brass hayloft hexagon charm, and wildflowers around the pond).
- **`farmhand-weathervane.webp` / `farmhand-weathervane-resting.webp`:** Full-body classic Pepe in a single woven straw hat and field vest holding a brass weathervane staff and notebook (active pose), plus a calm seated version resting on a wooden farm crate (resting in cash pose). Genuine alpha transparency.
- **`farmhand-trench-digger.webp`:** Full-body classic Pepe in a single khaki cap, cream work shirt, and clean blue denim overalls holding a digging shovel. Genuine alpha transparency.
- **`farmhand-blue-chip.webp`:** Full-body classic Pepe stocks specialist in a single navy newsboy flat cap, cream shirt, and indigo denim overalls with a gold wheat lapel pin, holding a brass-clasped leather ledger and yellow carpenter pencil. Genuine alpha transparency.
- **`price-guard-scale.webp`:** Timber barn bracket holding a level antique brass balance scale representing the on-chain Chainlink fair-price floor. Genuine alpha transparency.
- **`vault-barn-chest.webp`:** Chunky honey-oak farm vault chest with dark wrought-iron straps, brass corner rivets, closed golden padlock, two tied cream seed pouches, and a tiny two-leaf sprout. Used on the Barn (`/vault`) and Harvest (`/withdraw`) screens. Genuine alpha transparency.
- **`contract-scroll-seal.webp`:** Curled cream parchment permit scroll with blank hand-inked ruling lines, terracotta-crimson wax seal embossed with a simple two-leaf sprout, sage ribbon tails, and a yellow carpenter pencil. Used on the Permits (`/permissions`) and Stop-work Gate (`/revoke`) screens. Genuine alpha transparency.

### Field Guide docs spot illustrations

Three text-free transparent WebP illustrations extend the same hand-inked Pepe-farmer storybook style to the Field Guide (`/docs`):

- **`docs-almanac-cover.webp`:** Classic Pepe farmer in one woven straw hat, red plaid shirt, blue denim overalls, and leather boots seated on a honey-oak bench reading a thick sage-green field almanac with a terracotta bookmark ribbon, beside a tiny green tree frog. Used on the Field Guide cover (`/docs`). Genuine alpha transparency.
- **`docs-chapter-start.webp`:** Clustered field-guide vignette with an open stitched cream notebook showing blank ruling lines and a small sprout sketch, an unmarked brass pocket compass, a honey-wood signpost arrow, and a potted seedling. Used on the Start here chapter header. Genuine alpha transparency.
- **`docs-chapter-permit.webp`:** Waist-up classic Pepe farmer behind a honey-oak desk pressing a brass wax seal stamp onto a rolled parchment scroll beside a wooden sand hourglass. Used on the Hiring a Farmhand chapter header. Genuine alpha transparency.
- **`docs-chapter-scale.webp`:** Antique brass two-pan balance scale on a honey-oak plinth beside a wrought-iron and brass vault seal embossed with a simple two-leaf sprout. Represents the price check rule built into the vault. Used on The price check chapter header. Genuine alpha transparency.
- **`docs-chapter-crew.webp`:** Clustered tool vignette pairing a frog-topped brass weathervane, honey-wood digging shovel, wooden balance beam, and straw hat to represent Weathervane, Trench Digger, and Balancer. Used on the Meet the Farmhands chapter header. Genuine alpha transparency.
- **`docs-chapter-journal.webp`:** Open stitched cream farm ledger with ruled lines and green checkmarks beside a dip pen in a green inkwell and a brass magnifying glass. Used on the Reading the journal and results and Glossary chapter headers. Genuine alpha transparency.

## Replacing or extending artwork

- Replace an image with a new file of the same name and aspect ratio to keep existing references working. The app references images from `src/art/manifest.ts`. Keep the four growing beds in the same positions to align with the controls in `src/styles/farm.css`.
- Portraits work as square sources at large and small sizes. Keep hats, faces and distinguishing accessories inside safe margins so they survive avatar cropping.
- A custom portrait is cosmetic. Chain, template, version, status and permission information stay in HTML, so a visual change can never imply a change of authority.
- Keep text and field labels out of image assets so copy, responsive layouts and accessible alternatives stay in HTML.
- Generate new artwork from the briefs above, keep it text-free, and keep full-size sources outside the repository. Commit only web-optimised exports.
