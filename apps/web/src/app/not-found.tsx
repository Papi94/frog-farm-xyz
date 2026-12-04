import Link from "next/link";
import { art } from "@/art/manifest";
import { SpotArt } from "@/components/SpotArt";

export default function NotFound() {
  return (
    <div className="farm-not-found">
      <section className="vault-ledger" aria-labelledby="not-found-title">
        <div className="ledger-form-body">
          <SpotArt asset={art.fieldRest} className="farm-not-found-art" />
          <h1 id="not-found-title">Past the fence line</h1>
          <p className="muted">That path doesn&apos;t lead to a Frog Farm place.</p>
          <div className="actions">
            <Link className="game-btn game-btn-gold" href="/">
              Return to your farm
            </Link>
          </div>
        </div>
      </section>
    </div>
  );
}
