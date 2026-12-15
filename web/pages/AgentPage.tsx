import { useState, type FormEvent } from "react";
import { Section } from "../components/ui.tsx";
import { navigate, researchHref, tokenHref } from "../router.tsx";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Steps the agent workflow performs today (MCP tools behind the shared harness). */
const LIVE = [
  ["Resolve capabilities", "resolve_capabilities returns a deterministic plan and request budget for the question."],
  ["Budget consent", "The agent shows the budget and waits for an explicit yes."],
  ["Human approval", "request_approval opens a browser approval page; the human signs in and approves the exact arguments."],
  ["Quote probe", "run_router_loo runs the matched leave-one-out quote experiment (quote stage only)."],
  ["Evidence", "get_research_evidence returns the journal record: arguments, budget, raw quotes, derived metrics."],
  ["Trace", "record_execution_trace stores the workflow; request totals are derived by the server."],
  ["Report", "npm run report:render turns the evidence into Markdown, a standalone HTML report and evidence JSON (Reports page)."],
] as const;

/** Planned; not implemented. */
const PLANNED = [
  ["Hypotheses", "Catalogued hypotheses (e.g. TVL concentration, router dependence) with server-side status rules."],
  ["Evidence gaps", "Server-computed missing or conflicting evidence, with bounded follow-up decisions."],
  ["Claims", "Conclusions as claims with status and fact ids; research-quality evaluation."],
  ["Web-hosted loop", "Running this workflow from the web UI. Today /api/research is a single-pass fact sheet with LLM narration."],
] as const;

export function AgentPage() {
  const [mint, setMint] = useState("");
  const valid = BASE58.test(mint.trim());
  const go = (e: FormEvent, to: (m: string) => string) => {
    e.preventDefault();
    if (valid) navigate(to(mint.trim()));
  };
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="eyebrow">Research agent</div>
          <h1>Agent workspace</h1>
          <p className="sub">What the research agent does today, and what is planned. Live steps run from an agent host (Claude Code) through the remote MCP server; no step here is simulated.</p>
        </div>
      </div>

      <Section title="Research question" kind="Start from a mint address">
        <form className="toolbar" onSubmit={(e) => go(e, tokenHref)}>
          <input className="input mono" placeholder="Solana mint address" value={mint} onChange={(e) => setMint(e.target.value)} aria-label="Mint address" style={{ flex: 1, minWidth: 320 }} />
          <button className="btn btn-primary" type="submit" disabled={!valid}>
            Open workbench
          </button>
          <button className="btn" type="button" disabled={!valid} onClick={(e) => go(e, researchHref)}>
            Fact-sheet research
          </button>
        </form>
        <p className="muted small">
          From Claude Code with the LongTail plugin, ask for example: <code>How exitable is &lt;mint&gt; at $100?</code> The agent follows the live steps below, then open its evidence in Reports.
        </p>
      </Section>

      <div className="grid-2">
        <Section title="Workflow" kind="Implemented">
          <ol className="steps">
            {LIVE.map(([t, d]) => (
              <li key={t}>
                <strong>{t}</strong> <span className="tag tag-live">live</span>
                <div className="small">{d}</div>
              </li>
            ))}
          </ol>
        </Section>
        <Section title="Reasoning loop" kind="Proposed · not implemented">
          <ol className="steps">
            {PLANNED.map(([t, d]) => (
              <li key={t} className="planned">
                <strong>{t}</strong> <span className="tag tag-planned">planned</span>
                <div className="small">{d}</div>
              </li>
            ))}
          </ol>
          <p className="muted small">The current planner is deterministic; the LLM chooses no tools and never computes numbers.</p>
        </Section>
      </div>
    </div>
  );
}
