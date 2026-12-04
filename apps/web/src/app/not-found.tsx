import Link from "next/link";
import { art } from "@/art/manifest";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";

export default function NotFound() {
  return (
    <div className="farm-not-found">
      <section className="game-not-found-card" aria-labelledby="not-found-title">
        <SpotArt asset={art.fieldRest} className="farm-not-found-art" />
        <span className="barn-kicker">
          <Icon name="gate" /> 404 · PAST THE FENCE LINE
        </span>
        <h1 id="not-found-title">Past the fence line</h1>
        <p className="muted">
          That path doesn&apos;t lead to any Frog Farm screen. Head back to your farms to view your vaults, balances, and Farmhand permissions.
        </p>
        <div className="actions game-not-found-actions">
          <Link className="game-btn game-btn-gold" href="/">
            <Icon name="field" /> Return to your farms
          </Link>
          <Link className="game-btn game-btn-wood" href="/farmhands">
            <Icon name="farmer" /> Meet the Farmhands
          </Link>
        </div>
      </section>
    </div>
  );
}
