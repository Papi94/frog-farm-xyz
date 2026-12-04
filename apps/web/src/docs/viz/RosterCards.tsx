import Link from "next/link";
import { DOCS_ROSTER } from "../roster";

/** Full roster comparison table and detailed profiles driven from DOCS_ROSTER. */
export function RosterFullView() {
  return (
    <div className="docs-roster-stack">
      <div className="docs-table-wrap">
        <table className="docs-table">
          <thead>
            <tr>
              <th>Farmhand</th>
              <th>How it decides</th>
              <th>Sells?</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {DOCS_ROSTER.map((entry) => (
              <tr key={entry.id}>
                <td>
                  <strong>{entry.name}</strong>
                </td>
                <td>{entry.howItDecides}</td>
                <td>{entry.sells}</td>
                <td>{entry.status}</td>
              </tr>
            ))}
            <tr>
              <td>
                <strong>Bring your own agent</strong>
              </td>
              <td>Your own coding agent pointed at our hosted skill</td>
              <td>Per permit</td>
              <td>Coming soon</td>
            </tr>
          </tbody>
        </table>
      </div>

      {DOCS_ROSTER.map((entry) => (
        <section key={entry.id} id={entry.id} className="docs-roster-entry" aria-labelledby={`roster-${entry.id}`}>
          <h2 id={`roster-${entry.id}`}>{entry.name}</h2>
          <p>{entry.lead}</p>
          <ul className="docs-list">
            {entry.bullets.map((bullet) => (
              <li key={bullet.lead}>
                <strong>{bullet.lead}</strong> {bullet.text}
              </li>
            ))}
          </ul>
          {entry.note && <p className="docs-roster-note">{entry.note}</p>}
        </section>
      ))}
    </div>
  );
}

/** Compact crew summary list for Start here, driven from DOCS_ROSTER. */
export function RosterBriefView() {
  return (
    <ul className="docs-list">
      {DOCS_ROSTER.map((entry) => (
        <li key={entry.id}>
          <strong>{entry.name}</strong> {entry.shortLine}
        </li>
      ))}
      <li>
        <strong>Bring your own agent</strong>, coming soon, lets you point your own coding agent at our hosted skill
        using a wallet you bring yourself. Developers will also be able to{" "}
        <Link href="/docs/build-your-own-farmhand" className="docs-link">
          build their own Farmhand
        </Link>{" "}
        on the upcoming public SDK.
      </li>
    </ul>
  );
}
