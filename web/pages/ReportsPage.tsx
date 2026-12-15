import { useMemo, useState, type DragEvent } from "react";
import { buildModel, evidenceJson, parseRoutingReport, renderHtml, renderMarkdown, shortMint, type RoutingReport } from "../lib/exitReport.ts";
import { ErrorState, Section } from "../components/ui.tsx";
import { time } from "../format.ts";

/**
 * Research Reports: open server evidence (a RoutingReport, a run_router_loo result or a
 * get_research_evidence record) and render the same standalone report the CLI writes.
 * Files are read locally in the browser; nothing is uploaded.
 */
export function ReportsPage() {
  const [report, setReport] = useState<RoutingReport | null>(null);
  const [name, setName] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);

  const load = async (file: File) => {
    setError(null);
    try {
      const parsed = parseRoutingReport(JSON.parse(await file.text()));
      if ("error" in parsed) throw new Error(parsed.error);
      // Render once here so an unexpected value surfaces as a message, not a React crash.
      renderHtml(parsed.report);
      setReport(parsed.report);
      setName(file.name);
    } catch (e) {
      setReport(null);
      setError(e instanceof SyntaxError ? "The file is not valid JSON." : e instanceof Error ? e.message : "The report could not be rendered.");
    }
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const f = e.dataTransfer.files[0];
    if (f) void load(f);
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="eyebrow">Research reports</div>
          <h1>Exit routing reports</h1>
          <p className="sub">Open the evidence an agent run produced and render an analyst report. Every number comes from the evidence file; nothing is recomputed.</p>
        </div>
      </div>

      <div className={`file-drop ${over ? "over" : ""}`} onDragOver={(e) => (e.preventDefault(), setOver(true))} onDragLeave={() => setOver(false)} onDrop={onDrop}>
        <p>
          Drop an evidence JSON here, or{" "}
          <label className="btn btn-small">
            choose a file
            <input type="file" accept="application/json,.json" hidden onChange={(e) => e.target.files?.[0] && void load(e.target.files[0])} aria-label="Evidence JSON file" />
          </label>
        </p>
        <p className="small">
          Accepted: <code>run_router_loo</code> result, <code>get_research_evidence</code> record, <code>npm run probe:routing</code> report.json. The file stays in your browser.
        </p>
      </div>
      {error && <ErrorState title="Cannot open this file" message={error} />}
      {report && <ReportViewer report={report} name={name} />}
    </div>
  );
}

function download(filename: string, type: string, body: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ReportViewer({ report, name }: { report: RoutingReport; name: string }) {
  const html = useMemo(() => renderHtml(report), [report]);
  const m = useMemo(() => buildModel(report), [report]);
  const base = `longtail-exit-${shortMint(m.inputMint).replace("…", "-")}`;
  return (
    <>
      <Section
        title="Report"
        kind={`${name} · generated ${time(m.generatedAt)}`}
        aside={
          <div className="head-actions">
            <button className="btn btn-small" onClick={() => download(`${base}.html`, "text/html", html)}>
              Download HTML
            </button>
            <button className="btn btn-small" onClick={() => download(`${base}.md`, "text/markdown", renderMarkdown(report))}>
              Markdown
            </button>
            <button className="btn btn-small" onClick={() => download(`${base}.evidence.json`, "application/json", evidenceJson(report, { source: name }))}>
              Evidence JSON
            </button>
          </div>
        }
      >
        <iframe className="report-frame" title="Exit routing report" sandbox="" srcDoc={html} />
      </Section>
    </>
  );
}
