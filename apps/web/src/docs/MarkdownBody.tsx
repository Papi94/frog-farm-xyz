import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import type { CalloutTone, DocBlock, InlineNode } from "./markdown";
import { DocViz } from "./viz";

const CALLOUT_META: Record<CalloutTone, { label: string; icon: string }> = {
  note: { label: "Field note", icon: "journal" },
  rule: { label: "On-chain rule", icon: "shield" },
  warning: { label: "Honest risk", icon: "alert" },
  soon: { label: "Coming soon", icon: "clock" },
  hold: { label: "On hold", icon: "gate" },
};

function renderInline(nodes: readonly InlineNode[], keyPrefix: string): ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case "text":
        return <Fragment key={key}>{node.value}</Fragment>;
      case "strong":
        return <strong key={key}>{renderInline(node.children, key)}</strong>;
      case "em":
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case "code":
        return (
          <code key={key} className="docs-inline-code">
            {node.value}
          </code>
        );
      case "link":
        if (node.external) {
          return (
            <a
              key={key}
              href={node.href}
              target="_blank"
              rel="noopener noreferrer"
              className="docs-link docs-link-external"
            >
              {renderInline(node.children, key)}
              <Icon name="external" className="docs-link-ext-icon" />
            </a>
          );
        }
        return (
          <Link key={key} href={node.href} className="docs-link">
            {renderInline(node.children, key)}
          </Link>
        );
    }
  });
}

function renderBlocks(blocks: readonly DocBlock[], keyPrefix: string): ReactNode {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.type) {
      case "heading": {
        const content = renderInline(block.children, key);
        if (block.level === 1) return <h1 key={key} id={block.id}>{content}</h1>;
        if (block.level === 2) return <h2 key={key} id={block.id}>{content}</h2>;
        if (block.level === 3) return <h3 key={key} id={block.id}>{content}</h3>;
        return <h4 key={key} id={block.id}>{content}</h4>;
      }
      case "paragraph":
        return <p key={key}>{renderInline(block.children, key)}</p>;
      case "list":
        if (block.ordered) {
          return (
            <ol key={key} className="docs-list docs-list-ordered">
              {block.items.map((item, i) => (
                <li key={`${key}-li-${i}`}>{renderInline(item, `${key}-li-${i}`)}</li>
              ))}
            </ol>
          );
        }
        return (
          <ul key={key} className="docs-list">
            {block.items.map((item, i) => (
              <li key={`${key}-li-${i}`}>{renderInline(item, `${key}-li-${i}`)}</li>
            ))}
          </ul>
        );
      case "code":
        return (
          <div key={key} className="docs-code-block">
            {block.lang && <span className="docs-code-lang">{block.lang}</span>}
            <pre>
              <code>{block.value}</code>
            </pre>
          </div>
        );
      case "table":
        return (
          <div key={key} className="docs-table-wrap">
            <table className="docs-table">
              <thead>
                <tr>
                  {block.headers.map((header, i) => (
                    <th key={`${key}-th-${i}`}>{renderInline(header, `${key}-th-${i}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={`${key}-tr-${r}`}>
                    {row.map((cell, c) => (
                      <td key={`${key}-td-${r}-${c}`}>{renderInline(cell, `${key}-td-${r}-${c}`)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "blockquote":
        return (
          <blockquote key={key} className="docs-quote">
            {renderBlocks(block.blocks, key)}
          </blockquote>
        );
      case "callout": {
        const meta = CALLOUT_META[block.tone];
        return (
          <aside key={key} className={`docs-callout docs-callout-${block.tone}`}>
            <div className="docs-callout-head">
              <Icon name={meta.icon} />
              <strong>{block.title ?? meta.label}</strong>
            </div>
            <div className="docs-callout-body">{renderBlocks(block.blocks, key)}</div>
          </aside>
        );
      }
      case "viz":
        return <DocViz key={key} id={block.id} />;
      case "hr":
        return <hr key={key} className="docs-divider" />;
    }
  });
}

/**
 * Renders pre-parsed safe Markdown blocks into React elements.
 * Never injects raw HTML strings or uses dangerouslySetInnerHTML.
 */
export function MarkdownBody({ blocks }: { blocks: readonly DocBlock[] }) {
  return <div className="docs-prose">{renderBlocks(blocks, "doc")}</div>;
}
