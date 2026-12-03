import Link from "next/link";
import { art } from "@/art/manifest";

export function Brand() {
  return (
    <Link href="/" className="brand" aria-label="Frog Farm home">
      <span className="brand-mark">
        {/* eslint-disable-next-line @next/next/no-img-element -- 128 px avatar, cropped by CSS */}
        <img src={art.blueChipAvatar.src} alt="" width={55} height={55} />
      </span>
      Frog Farm
    </Link>
  );
}
