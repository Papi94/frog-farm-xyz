import type { ArtAsset } from "@/art/manifest";

/** Decorative art paired with a visible label or status. */
export function SpotArt({ asset, className }: { asset: ArtAsset; className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- pre-optimised WebP, with alpha where needed
    <img src={asset.src} width={asset.width} height={asset.height} alt="" aria-hidden="true" loading="lazy" decoding="async" className={className} />
  );
}
