import Link from "next/link";
import { art } from "@/art/manifest";
import { Brand } from "@/components/Brand";
import { SpotArt } from "@/components/SpotArt";

export default function NotFound() {
  return (
    <main className="farm-not-found">
      <section className="vault-ledger" aria-labelledby="not-found-title">
        <header className="vault-ledger-rail"><Brand /></header>
        <div className="ledger-form-body">
          <SpotArt asset={art.fieldRest} className="farm-not-found-art" />
          <h1 id="not-found-title">Page not found</h1>
          <p className="muted">This address doesn’t lead to a Frog Farm page.</p>
          <div className="actions">
            <Link className="btn btn-primary" href="/farm">Open farm map</Link>
            <Link className="text-link" href="/">Return home</Link>
          </div>
        </div>
      </section>
    </main>
  );
}
