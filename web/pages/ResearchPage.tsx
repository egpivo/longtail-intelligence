import { useEffect, useRef, useState } from "react";
import type { Fact } from "../../src/agent/facts.ts";
import type { Statement } from "../../src/agent/report.ts";
import { ApiError, getResearch, type ResearchReport } from "../api.ts";
import { Caveats, Empty, ErrorState, LevelBadge, Section, UnresolvedList } from "../components/ui.tsx";
import { time } from "../format.ts";
import { Link, tokenHref } from "../router.tsx";

/** Section order and titles mirror the backend's SECTION_KEYS / SECTION_TITLES. */
const SECTIONS = [
  ["executiveSummary", "1. Executive Summary"],
  ["liquidityStructure", "2. Liquidity Structure"],
  ["tradingActivity", "3. Trading Activity"],
  ["riskAndDataQuality", "4. Risk & Data Quality"],
  ["researchConclusion", "5. Research Conclusion"],
] as const;

const FACT_SECTION_LABEL: Record<string, string> = { identity: "Identity", liquidity: "Reported liquidity", activity: "Historical activity", coverage: "Coverage" };

type State = { kind: "idle" } | { kind: "loading"; startedAt: number } | { kind: "error"; message: string } | { kind: "done"; report: ResearchReport };

export function ResearchPage({ mint }: { mint: string }) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const acRef = useRef<AbortController | null>(null);

  // Reset when the mint changes; never auto-generate.
  useEffect(() => {
    setState({ kind: "idle" });
    return () => acRef.current?.abort();
  }, [mint]);

  const generate = () => {
    acRef.current?.abort();
    const ac = new AbortController();
    acRef.current = ac;
    setState({ kind: "loading", startedAt: Date.now() });
    getResearch(mint, ac.signal)
      .then((report) => setState({ kind: "done", report }))
      .catch((e) => {
        if ((e as Error).name === "AbortError") return;
        setState({ kind: "error", message: e instanceof ApiError ? e.message : "Unexpected error" });
      });
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="eyebrow">Research agent · fact-sheet report</div>
          <h1>Research report</h1>
          <p className="mono sub wrap">{mint}</p>
        </div>
        <div className="head-actions">
          <Link to={tokenHref(mint)} className="btn">
            ← Token analysis
          </Link>
        </div>
      </div>

      {state.kind !== "done" && (
        <div className="gen-panel">
          <p>
            Generates an evidence-checked research summary: CoinGecko pool data is turned into a numbered fact sheet, MiniMax writes the interpretation, and every number it writes is validated against the facts. No exit quotes, no
            RPC, no recommendations.
          </p>
          <p className="muted small">One research run, with up to two LLM calls if the initial output fails validation (typically 20–60 s). Nothing is generated until you press the button.</p>
          {state.kind === "loading" ? (
            <div className="gen-row">
              <Elapsed since={state.startedAt} />
              <span className="muted small">Leaving this page does not guarantee that server-side processing or provider charges stop.</span>
            </div>
          ) : (
            <button className="btn btn-primary" onClick={generate}>
              Generate research report
            </button>
          )}
          {state.kind === "error" && <ErrorState title="Research request failed" message={`${state.message} No automatic retry was made.`} />}
        </div>
      )}

      {state.kind === "done" && <ResearchView r={state.report} onRegenerate={generate} />}
    </div>
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <span role="status">
      <span className="spinner" aria-hidden /> Generating… {Math.round((now - since) / 1000)} s
    </span>
  );
}

const STATUS_TEXT: Record<ResearchReport["status"], string> = {
  complete: "Complete: AI interpretation validated against the fact sheet.",
  facts_only: "Facts only: AI interpretation is unavailable for this run. The source-reported facts and derived values remain available below. Review their evidence levels, provenance and caveats.",
  no_candidate: "No candidate: nothing was selected, so no research was produced.",
};

export function ResearchView({ r, onRegenerate }: { r: ResearchReport; onRegenerate?: () => void }) {
  const [highlight, setHighlight] = useState<string | null>(null);
  const factIds = new Set(r.facts.map((f) => f.id));
  const showFact = (id: string) => {
    setHighlight(id);
    document.getElementById(`fact-${id}`)?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  };
  const i = r.interpretation;

  return (
    <>
      <div className={`banner banner-${r.status}`} data-status={r.status}>
        <strong>{r.status.replace("_", " ")}</strong> <span>{STATUS_TEXT[r.status]}</span>
      </div>
      <p className="disclaimer">{r.disclaimer}</p>
      <dl className="kv-inline">
        <div>
          <dt>Generated</dt>
          <dd className="mono">{time(r.generatedAt)}</dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd>{i ? i.model : <span className="missing">none</span>}</dd>
        </div>
        <div>
          <dt>Attempts</dt>
          <dd>{i ? i.attempts : <span className="missing">—</span>}</dd>
        </div>
        <div>
          <dt>Selection</dt>
          <dd>{r.selection.mode}</dd>
        </div>
        {onRegenerate && (
          <div>
            <button className="btn btn-small" onClick={onRegenerate}>
              Generate again
            </button>
          </div>
        )}
      </dl>
      <p className="muted small">{r.selection.explanation}</p>

      {r.status === "no_candidate" ? (
        <Empty>No token was selected, so there is nothing to analyse.</Empty>
      ) : (
        <>
          {i ? (
            <div className="report">
              {SECTIONS.map(([key, title]) => (
                <Section key={key} title={title} kind="AI interpretation · validated">
                  <Statements items={i[key]} known={factIds} onFact={showFact} />
                </Section>
              ))}
              <div className="grid-2">
                <Section title="Uncertainties" kind="AI">
                  <ul className="plain">{i.uncertainties.map((u, k) => <li key={k}>{u}</li>)}</ul>
                </Section>
                <Section title="Further data needed" kind="AI">
                  {i.furtherData.length ? <ul className="plain">{i.furtherData.map((u, k) => <li key={k}>{u}</li>)}</ul> : <p className="muted">None listed.</p>}
                </Section>
              </div>
            </div>
          ) : (
            <Section title="AI interpretation" kind="unavailable">
              <p>The interpretation was not produced or did not pass validation, so only deterministic facts are shown.</p>
              {r.interpretationIssues.length > 0 && (
                <ul className="gaps">
                  {r.interpretationIssues.map((m, k) => (
                    <li key={k}>{m}</li>
                  ))}
                </ul>
              )}
            </Section>
          )}

          <Section title="Fact sheet" kind="Deterministic · the only source of numbers" id="facts">
            <FactTable facts={r.facts} highlight={highlight} />
          </Section>

          <div className="grid-2">
            <Section title="Data quality" kind="Deterministic">
              {r.dataQuality.notes.length > 0 && <Caveats items={r.dataQuality.notes} />}
              <h3>Unavailable facts</h3>
              {r.dataQuality.nullFacts.length ? (
                <ul className="gaps">{r.dataQuality.nullFacts.map((n) => <li key={n}>{n}</li>)}</ul>
              ) : (
                <p className="muted">None.</p>
              )}
              <h3>Upstream gaps</h3>
              <UnresolvedList items={r.dataQuality.unresolved} empty="None." />
              <h3>Not requested in this workflow</h3>
              {r.dataQuality.notRequested.length ? (
                <ul className="gaps">
                  {r.dataQuality.notRequested.map((n, k) => (
                    <li key={k}>
                      <code>{n.field}</code> <span className="muted">({n.source})</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">None.</p>
              )}
              {i && r.interpretationIssues.length > 0 && (
                <>
                  <h3>Rejected model attempts</h3>
                  <ul className="gaps">{r.interpretationIssues.map((m, k) => <li key={k}>{m}</li>)}</ul>
                </>
              )}
            </Section>
            <Section title="Sources" kind="Endpoints and fetch times">
              {r.sources.endpoints.length ? (
                <table className="tbl tbl-compact">
                  <thead>
                    <tr>
                      <th>Endpoint</th>
                      <th>Fetched</th>
                      <th>Cache</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.sources.endpoints.map((e, k) => (
                      <tr key={k}>
                        <td className="mono wrap">{e.endpoint}</td>
                        <td className="mono">{time(e.fetchedAt)}</td>
                        <td>{e.fromCache ? "hit" : "live"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">No endpoints recorded.</p>
              )}
              <p className="muted small">Token report generated {time(r.sources.tokenReportGeneratedAt)}{r.sources.radarGeneratedAt ? ` · radar ${time(r.sources.radarGeneratedAt)}` : ""}</p>
            </Section>
          </div>
        </>
      )}

      <Section title="Limitations">
        <Caveats items={r.limitations} />
      </Section>
    </>
  );
}

function Statements({ items, known, onFact }: { items: Statement[]; known: Set<string>; onFact: (id: string) => void }) {
  return (
    <ul className="statements">
      {items.map((s, k) => (
        <li key={k}>
          <span>{s.text}</span>{" "}
          {s.factIds.map((id) =>
            known.has(id) ? (
              <a key={id} href={`#fact-${id}`} className="fact-ref" onClick={(e) => (e.preventDefault(), onFact(id))}>
                {id}
              </a>
            ) : (
              <span key={id} className="fact-ref fact-ref-missing" title="Fact id not in this report">
                {id}
              </span>
            ),
          )}
        </li>
      ))}
    </ul>
  );
}

function FactTable({ facts, highlight }: { facts: Fact[]; highlight: string | null }) {
  if (facts.length === 0) return <Empty>No facts.</Empty>;
  return (
    <div className="tbl-wrap">
      <table className="tbl tbl-facts">
        <thead>
          <tr>
            <th>ID</th>
            <th>Group</th>
            <th>Fact</th>
            <th>Value (as displayed to the model)</th>
            <th>Evidence</th>
            <th>Source</th>
          </tr>
        </thead>
        <tbody>
          {facts.map((f) => (
            <tr key={f.id} id={`fact-${f.id}`} className={highlight === f.id ? "hl" : ""} data-fact={f.id}>
              <td className="mono">{f.id}</td>
              <td className="small">{FACT_SECTION_LABEL[f.section] ?? f.section}</td>
              <td>{f.label}</td>
              <td className="mono wrap">
                {f.value === null ? <span className="missing">unavailable</span> : f.display}
                {f.untrusted && <span className="tag tag-untrusted" title="Third-party text; never used as evidence for numbers">untrusted</span>}
              </td>
              <td>
                <LevelBadge level={f.level} />
              </td>
              <td className="small mono wrap">
                {f.sources.join(", ") || "—"}
                {f.fetchedAt && <div className="muted">{time(f.fetchedAt)}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
