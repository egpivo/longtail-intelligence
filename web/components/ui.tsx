import type { ReactNode } from "react";
import type { Evidence, Provenance, Unresolved } from "../../src/evidence/types.ts";
import { LEVEL_LABEL, MISSING, time } from "../format.ts";

/** A formatted value; null/undefined/"—" renders as an explicit "unavailable" marker, never 0. */
export function Val({ text, title, className }: { text: string; title?: string; className?: string }) {
  if (text === MISSING) {
    return (
      <span className="missing" title="Unavailable: not reported or not computable from the data" aria-label="unavailable">
        {MISSING}
      </span>
    );
  }
  return (
    <span className={className} title={title}>
      {text}
    </span>
  );
}

export function LevelBadge({ level }: { level: string }) {
  return <span className={`lvl lvl-${level}`}>{LEVEL_LABEL[level] ?? level}</span>;
}

export function Section({ title, kind, aside, children, id }: { title: string; kind?: string; aside?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section className="section" id={id}>
      <header className="section-head">
        <h2>{title}</h2>
        {kind && <span className="kind">{kind}</span>}
        {aside && <div className="aside">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

export function Loading({ label }: { label: string }) {
  return (
    <div className="state" role="status">
      <span className="spinner" aria-hidden /> {label}
    </div>
  );
}

export function ErrorState({ title, message, action }: { title: string; message: string; action?: ReactNode }) {
  return (
    <div className="state state-error" role="alert">
      <strong>{title}</strong>
      <p>{message}</p>
      {action}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="state state-empty">{children}</div>;
}

/** Horizontal bar scaled to `max` (visual scale only; the printed value is the reported one). */
export function Bar({ value, max, label, tone = "a" }: { value: number | null | undefined; max: number; label: string; tone?: "a" | "b" | "c" }) {
  const ok = typeof value === "number" && Number.isFinite(value) && max > 0;
  const w = ok ? Math.max(0.5, Math.min(100, (value! / max) * 100)) : 0;
  return (
    <div className="bar">
      <div className="bar-track">{ok && <div className={`bar-fill tone-${tone}`} style={{ width: `${w}%` }} />}</div>
      <Val text={label} />
    </div>
  );
}

export function EvidenceMeta({ ev }: { ev: Pick<Evidence<unknown>, "level" | "provenance" | "caveats"> | null | undefined }) {
  if (!ev) return <span className="missing">no evidence</span>;
  const at = ev.provenance[0]?.fetchedAt;
  return (
    <span className="ev-meta">
      <LevelBadge level={ev.level} />
      {at && <span className="muted">{time(at)}</span>}
      {ev.provenance.some((p) => p.fromCache) && <span className="muted">cached</span>}
    </span>
  );
}

export function ProvenanceList({ items }: { items: Provenance[] }) {
  if (items.length === 0) return <Empty>No upstream requests recorded.</Empty>;
  const rows = dedupe(items);
  return (
    <table className="tbl tbl-compact">
      <thead>
        <tr>
          <th>Source</th>
          <th>Endpoint</th>
          <th>Fetched</th>
          <th>Cache</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((p, i) => (
          <tr key={i}>
            <td>{p.source}</td>
            <td className="mono wrap">{endpoint(p.requestUrl)}</td>
            <td className="mono">{time(p.fetchedAt)}</td>
            <td>{p.fromCache ? "hit" : "live"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function UnresolvedList({ items, empty = "No unresolved fields." }: { items: Unresolved[]; empty?: string }) {
  if (items.length === 0) return <p className="muted">{empty}</p>;
  return (
    <ul className="gaps">
      {items.map((u, i) => (
        <li key={i}>
          <code>{u.field}</code> <span>{u.reason}</span>
          {u.wouldResolve && <span className="muted"> · would resolve: {u.wouldResolve}</span>}
        </li>
      ))}
    </ul>
  );
}

export function Caveats({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="caveats">
      {items.map((c, i) => (
        <li key={i}>{c}</li>
      ))}
    </ul>
  );
}

function endpoint(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + (u.search ? u.search : "");
  } catch {
    return url;
  }
}

function dedupe(items: Provenance[]): Provenance[] {
  const seen = new Set<string>();
  return items.filter((p) => {
    const k = `${p.source}|${p.requestUrl}|${p.fetchedAt}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
