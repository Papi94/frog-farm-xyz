import Link from "next/link";
import { BYO_AVAILABILITY } from "@/lib/farmhandRoster";
import { DOCS_ROSTER } from "../roster";
import { DOCS_TERMS } from "../terms";

/** Full agent comparison table and detailed profiles driven from DOCS_ROSTER. */
export function RosterFullView() {
  return (
    <div className="docs-roster-stack">
      <div className="docs-table-wrap">
        <table className="docs-table">
          <thead>
            <tr>
              <th>Farmhand</th>
              <th>How it works</th>
              <th>Sells?</th>
              <th>Availability</th>
            </tr>
          </thead>
          <tbody>
            {DOCS_ROSTER.map((entry) => (
              <tr key={entry.id}>
                <td>
                  <strong>{entry.name}</strong>
                </td>
                <td>{entry.howItWorks}</td>
                <td>{entry.sells}</td>
                <td>{entry.availability}</td>
              </tr>
            ))}
            <tr>
              <td>
                <strong>Bring your own agent</strong>
              </td>
              <td>Your own agent connected to the hosted skill and the frogfarm-agent MCP server</td>
              <td>Per permissions</td>
              <td>{BYO_AVAILABILITY}</td>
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
          {entry.riskNote && <p className="docs-roster-note">{entry.riskNote}</p>}
        </section>
      ))}
    </div>
  );
}

/** Compact agent summary list for What Frog Farm is, driven from DOCS_ROSTER. */
export function RosterBriefView() {
  return (
    <ul className="docs-list">
      {DOCS_ROSTER.map((entry) => (
        <li key={entry.id}>
          <strong>{entry.name}</strong> {entry.shortLine}
        </li>
      ))}
      <li>
        <strong>Bring your own agent</strong> connects Claude Code, OpenCode, or any MCP client to your vault with
        wallets you create yourself. Read full details in{" "}
        <Link href="/docs/bring-your-own-agent" className="docs-link">
          Bring your own agent
        </Link>
        .
      </li>
    </ul>
  );
}

/** Unified plain term glossary driven from DOCS_TERMS. */
export function TermsTableView() {
  return (
    <div className="docs-table-wrap">
      <table className="docs-table">
        <thead>
          <tr>
            <th>Term</th>
            <th>Where you see it</th>
            <th>Plain meaning</th>
          </tr>
        </thead>
        <tbody>
          {DOCS_TERMS.map((item) => (
            <tr key={item.term}>
              <td>
                <strong>{item.term}</strong>
              </td>
              <td>{item.whereInApp}</td>
              <td>{item.meaning}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
