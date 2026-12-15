import { useEffect, useState } from "react";
import type { Provenance } from "../../src/evidence/types.ts";
import { ApiError, getToken, type TokenReport } from "../api.ts";
import { PoolComposition, ExitLadderChart } from "../components/charts.tsx";
import { Bar, Caveats, Empty, ErrorState, EvidenceMeta, Loading, ProvenanceList, Section, UnresolvedList, Val } from "../components/ui.tsx";
import { MISSING, num, pct, rawUnits, shortAddr, time, usd, usdExact } from "../format.ts";
import { Link, researchHref } from "../router.tsx";

/** USDC has 6 decimals; used only to display quoted raw output amounts. */
const USDC_DECIMALS = 6;

type Rung = NonNullable<TokenReport["exitLadder"]>["rungs"][number];

export function TokenPage({ mint }: { mint: string }) {
  const [data, setData] = useState<TokenReport | null>(null);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    setData(null);
    setError(null);
    getToken(mint, ac.signal)
      .then(setData)
      .catch((e) => {
        if ((e as Error).name === "AbortError") return;
        setError(e instanceof ApiError ? { status: e.status, message: e.message } : { status: 0, message: "Unexpected error" });
      });
    return () => ac.abort();
  }, [mint, reloadKey]);

  if (error) {
    return (
      <div className="page">
        <ErrorState
          title={error.status === 400 ? "Invalid token address" : "Token analysis unavailable"}
          message={error.message}
          action={
            error.status !== 400 && (
              <button className="btn" onClick={() => setReloadKey((k) => k + 1)}>
                Try again
              </button>
            )
          }
        />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="page">
        <Loading label="Loading mint facts, pools and exit quotes…" />
      </div>
    );
  }
  return <TokenView r={data} />;
}

export function TokenView({ r }: { r: TokenReport }) {
  const t = r.token?.value ?? null;
  const mf = r.mintFacts?.value ?? null;
  const allProv: Provenance[] = [
    ...(r.mintFacts?.provenance ?? []),
    ...(r.token?.provenance ?? []),
    ...(r.tokenInfo?.provenance ?? []),
    ...(r.pools?.provenance ?? []),
    ...(r.exitLadder?.rungs.flatMap((x) => x.provenance) ?? []),
  ];
  const sources = [...new Set(allProv.map((p) => p.source))];
  const quotedRungs = r.exitLadder?.rungs.filter((x) => x.level !== "unresolved").length ?? 0;
  return (
    <div className="page">
      <header className="ident">
        <div className="ident-avatar" aria-hidden>
          {(t?.symbol ?? "?").slice(0, 3)}
        </div>
        <div>
          <div className="eyebrow">Token workbench · Solana</div>
          <h1>
            {t?.symbol ?? <span className="missing">Unknown symbol</span>} <span className="h-name">{t?.name ?? ""}</span>
          </h1>
          <div className="ident-meta">
            <span className="pill mono" title={r.mint}>
              {r.mint}
            </span>
            <span className={`pill ${mf ? "ok" : "warn"}`}>
              <span className="dot" />
              {mf ? `mint verified · ${mf.program === "spl-token-2022" ? "Token-2022" : "SPL"}` : "mint not verified on-chain"}
            </span>
            <span className={`pill ${r.exitLadder?.mode === "quoted" ? "ok" : "warn"}`}>
              <span className="dot" />
              {r.exitLadder?.mode === "quoted" ? `exit quotes ${quotedRungs}/${r.exitLadder.rungs.length}` : "screening only"}
            </span>
            <span className="pill">
              <span className="dot" />
              sources: {sources.join(", ") || "none"}
            </span>
            <span className="pill">data as of {time(r.generatedAt)}</span>
          </div>
        </div>
        <div className="head-actions">
          <Link to={researchHref(r.mint)} className="btn btn-primary">
            Research report →
          </Link>
        </div>
      </header>

      <div className="wb-grid">
        <Section title="Executive summary" kind="Deterministic · from the fields below">
          <ExecutiveSummary r={r} />
        </Section>
        <div className="wb-col">
          <Section title="Router dependence" kind="Leave-one-out · agent probe">
            <div className="callout">
              <strong>Not measured on this page.</strong> Router leave-one-out is a budgeted, human-approved probe (<code>run_router_loo</code>) run from an agent host. Open its evidence in{" "}
              <Link to="/reports">Reports</Link> to see the comparison chart for this token.
            </div>
            {r.exitLadder?.mode === "quoted" && (
              <>
                <h3>Router selected per rung (this page's quotes)</h3>
                <RouterStrip rungs={r.exitLadder.rungs} />
              </>
            )}
          </Section>
          <Section title="Venue composition" kind="Reported TVL by pool · not exit capacity">
            {r.pools?.value ? <PoolComposition rows={r.pools.value.rows} /> : <Empty>Pool data unavailable.</Empty>}
            <p className="muted small">Widths are visual only; values are CoinGecko-reported TVL. TVL concentration does not establish where executable exit depth sits.</p>
          </Section>
        </div>
      </div>

      {/* 1. Overview */}
      <Section title="Token overview" kind="Reported market data · RPC mint facts">
        <div className="stats">
          <Stat label="Reference price" value={usd(r.referencePrice?.value.priceUsd ?? null)} title={usdExact(r.referencePrice?.value.priceUsd ?? null)} note="CoinGecko; not an execution price" ev={r.referencePrice} />
          <Stat label="Reported TVL (all pools)" value={usd(t?.totalReserveUsd)} title={usdExact(t?.totalReserveUsd)} note="Marked capital; not executable depth" ev={r.token} />
          <Stat label="24h volume" value={usd(t?.volumeUsdH24)} title={usdExact(t?.volumeUsdH24)} note="Historical activity" ev={r.token} />
          <Stat label="Token program" value={mf ? (mf.program === "spl-token-2022" ? "Token-2022" : "SPL Token") : MISSING} note={mf ? `${mf.decimals} decimals${mf.slot !== null ? ` · slot ${mf.slot}` : ""}` : "Mint not verified"} ev={r.mintFacts} />
        </div>
        {mf && (
          <dl className="kv">
            <dt>Supply</dt>
            <dd className="mono">{rawUnits(mf.supplyRaw, mf.decimals)}</dd>
            <dt>Mint authority</dt>
            <dd className="mono">{mf.mintAuthority ?? "none (revoked)"}</dd>
            <dt>Freeze authority</dt>
            <dd className="mono">{mf.freezeAuthority ?? "none (revoked)"}</dd>
            <dt>Extensions</dt>
            <dd>{mf.extensions.length ? mf.extensions.join(", ") : "none"}</dd>
          </dl>
        )}
      </Section>

      {/* 3. Exit liquidity */}
      <Section title="Exit liquidity" kind="Router quote evidence (Jupiter V2, quote only)">
        <ExitLadder r={r} />
      </Section>

      {/* 2. Liquidity structure */}
      <Section title="Liquidity structure" kind="Reported liquidity · historical activity">
        <LiquidityStructure r={r} />
      </Section>

      {/* 4. Data quality */}
      <Section title="Data quality" kind="Gaps · provenance · scope">
        <h3>Unresolved fields</h3>
        <UnresolvedList items={r.unresolved} />
        <h3>Sources</h3>
        <ProvenanceList items={allProv} />
        <h3>Scope</h3>
        <Caveats items={r.scope} />
      </Section>
    </div>
  );
}

type Tone = "pos" | "neg" | "warn" | "unknown";

/** Plain-language lines built only from reported fields; each names its source field. No scores, no new metrics. */
function ExecutiveSummary({ r }: { r: TokenReport }) {
  const lines: { tone: Tone; text: string; src: string }[] = [];
  const l = r.exitLadder;
  if (!l || l.mode === "screening_only") {
    lines.push({ tone: "warn", text: "Exit liquidity was not measured: no router quotes were obtained for this token.", src: "exitLadder.mode = screening_only" });
  } else {
    const q = l.rungs.filter((x) => x.level !== "unresolved" && typeof x.value.valueRetention === "number");
    const first = q[0], last = q[q.length - 1];
    if (first) lines.push({ tone: "pos", text: `Selling ${usd(first.value.notionalUsd)} was quoted to retain ${pct(first.value.valueRetention, 2)} of notional value (router ${first.value.router ?? "n/a"}).`, src: "exitLadder.rungs[].valueRetention" });
    if (last && last !== first)
      lines.push({ tone: (last.value.valueRetention ?? 1) < 0.97 ? "neg" : "pos", text: `At the largest quoted size, ${usd(last.value.notionalUsd)}, the quote retained ${pct(last.value.valueRetention, 2)}; degradation vs the first rung ${pct(last.value.degradationVsFirst, 2)}.`, src: "exitLadder.rungs[].degradationVsFirst" });
    const failed = l.rungs.filter((x) => x.level === "unresolved");
    if (failed.length) lines.push({ tone: "warn", text: `${failed.length} of ${l.rungs.length} sizes returned no quote (${failed.map((x) => usd(x.value.notionalUsd)).join(", ")}); they are not estimated.`, src: "exitLadder.rungs[].failureReason" });
  }
  const c = r.concentration?.tvl.value;
  if (c && typeof c.top1Share === "number")
    lines.push({ tone: c.top1Share >= 0.8 ? "warn" : "unknown", text: `By reported TVL, the largest pool holds ${pct(c.top1Share)} across ${c.includedPoolCount} pools (effective pools ${num(c.effectivePools)}). This describes capital, not exit capacity.`, src: "concentration.tvl" });
  const tu = r.aggregateTurnoverH24?.value;
  if (tu && typeof tu.value === "number") lines.push({ tone: "unknown", text: `24h turnover is ${num(tu.value)} (volume ÷ reported TVL): an activity signal, not an execution cost.`, src: "aggregateTurnoverH24" });
  if (r.unresolved.length) lines.push({ tone: "warn", text: `${r.unresolved.length} field(s) could not be resolved; see Data quality.`, src: "unresolved[]" });
  return (
    <div className="summary">
      {lines.map((x, i) => (
        <div key={i} className={`summary-line t-${x.tone}`}>
          <span className="mark" />
          <span>
            {x.text}
            <span className="src mono">{x.src}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

function RouterStrip({ rungs }: { rungs: Rung[] }) {
  return (
    <table className="tbl tbl-compact">
      <tbody>
        {rungs.map((rg, i) => (
          <tr key={i}>
            <td className="num">{usd(rg.value.notionalUsd)}</td>
            <td>{rg.level === "unresolved" ? <span className="status status-failed">no quote</span> : (rg.value.router ?? <span className="missing">—</span>)}</td>
            <td className="small muted">{rg.value.distinctVenues.join(", ")}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Stat({ label, value, title, note, ev }: { label: string; value: string; title?: string; note?: string; ev?: Parameters<typeof EvidenceMeta>[0]["ev"] }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">
        <Val text={value} {...(title ? { title } : {})} />
      </div>
      {note && <div className="stat-note">{note}</div>}
      <EvidenceMeta ev={ev} />
    </div>
  );
}

function LiquidityStructure({ r }: { r: TokenReport }) {
  const c = r.concentration;
  const pools = r.pools?.value ?? null;
  if (!pools) return <Empty>Pool data unavailable from CoinGecko for this token (see Data quality).</Empty>;
  const rows = pools.rows;
  const maxRes = Math.max(0, ...rows.map((p) => p.reserveUsd ?? 0));
  const maxVol = Math.max(0, ...rows.map((p) => p.volumeUsd.h24 ?? 0));
  const tu = r.aggregateTurnoverH24;
  return (
    <>
      <div className="conc-grid">
        <ConcCard title="TVL-weighted" c={c?.tvl.value ?? null} ev={c?.tvl ?? null} />
        <ConcCard title="24h-volume-weighted" c={c?.volumeH24.value ?? null} ev={c?.volumeH24 ?? null} />
        <div className="stat">
          <div className="stat-label">Aggregate 24h turnover</div>
          <div className="stat-value">
            <Val text={num(tu?.value.value)} />
          </div>
          <div className="stat-note">
            {tu ? `${tu.value.includedPoolCount} pools included · ${tu.value.excludedPoolCount} excluded` : "unavailable"}
          </div>
          <EvidenceMeta ev={tu} />
        </div>
      </div>
      <p className="coverage">
        Coverage: {rows.length} pool rows from {pools.pagesFetched} page(s).{" "}
        {pools.truncated ? <strong className="warn">Pool list truncated: metrics cover fetched pools only.</strong> : "Pool list complete."}
      </p>
      {rows.length === 0 ? (
        <Empty>No pools returned for this mint.</Empty>
      ) : (
        <div className="tbl-wrap">
          <table className="tbl tbl-pools">
            <thead>
              <tr>
                <th>Pool</th>
                <th>DEX</th>
                <th className="num">Reported TVL</th>
                <th className="w-bar">TVL distribution</th>
                <th className="num">24h volume</th>
                <th className="w-bar">Volume distribution</th>
                <th className="num">Turnover</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p, i) => (
                <tr key={`${p.poolId}-${i}`}>
                  <td>
                    <span className="mono" title={p.poolId}>
                      {shortAddr(p.poolId)}
                    </span>{" "}
                    <span className="muted small">{p.name ?? ""}</span>
                  </td>
                  <td>{p.dex ?? <span className="missing">—</span>}</td>
                  <td className="num">
                    <Val text={usd(p.reserveUsd)} title={usdExact(p.reserveUsd)} />
                  </td>
                  <td className="w-bar">
                    <Bar value={p.reserveUsd} max={maxRes} label="" tone="a" />
                  </td>
                  <td className="num">
                    <Val text={usd(p.volumeUsd.h24)} title={usdExact(p.volumeUsd.h24)} />
                  </td>
                  <td className="w-bar">
                    <Bar value={p.volumeUsd.h24} max={maxVol} label="" tone="b" />
                  </td>
                  <td className="num">
                    <Val text={num(p.turnoverH24)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Caveats items={r.pools?.caveats ?? []} />
    </>
  );
}

function ConcCard({ title, c, ev }: { title: string; c: NonNullable<TokenReport["concentration"]>["tvl"]["value"] | null; ev: Parameters<typeof EvidenceMeta>[0]["ev"] }) {
  return (
    <div className="stat">
      <div className="stat-label">{title} concentration</div>
      <dl className="kv kv-tight">
        <dt>Top-1 share</dt>
        <dd>
          <Val text={pct(c?.top1Share)} />
        </dd>
        <dt>HHI</dt>
        <dd>
          <Val text={num(c?.hhi, 3)} />
        </dd>
        <dt>Effective pools</dt>
        <dd>
          <Val text={num(c?.effectivePools)} />
        </dd>
        <dt>Pools in / out / dup</dt>
        <dd>{c ? `${c.includedPoolCount} / ${c.excludedPoolCount} / ${c.duplicatePoolCount}` : <span className="missing">—</span>}</dd>
      </dl>
      <div className="stat-note">{c?.label ?? "unavailable"}</div>
      <EvidenceMeta ev={ev} />
    </div>
  );
}

const ROUTER_KIND_LABEL: Record<string, string> = { amm: "AMM", rfq_external: "RFQ / external", unknown: "Unknown" };

function ExitLadder({ r }: { r: TokenReport }) {
  const l = r.exitLadder;
  if (!l) return <Empty>No exit ladder in this report.</Empty>;
  if (l.mode === "screening_only") {
    return (
      <div className="screening">
        <p>
          <span className="status status-partial">screening only</span> No router quotes were requested for this token, so exit liquidity is <strong>not measured</strong>. Reported TVL above is not a substitute.
        </p>
        <UnresolvedList items={l.unresolved} />
      </div>
    );
  }
  const caveats = [...new Set(l.rungs.flatMap((x) => x.caveats))];
  return (
    <>
      <ExitLadderChart rungs={l.rungs} />
      <div className="tbl-wrap">
        <table className="tbl tbl-ladder">
          <thead>
            <tr>
              <th className="num">Sell size (USD)</th>
              <th className="w-bar">Value retained</th>
              <th className="num">Degradation vs first</th>
              <th className="num">Price impact</th>
              <th className="num">USDC out (quoted)</th>
              <th className="num">Min out (quoted)</th>
              <th>Router</th>
              <th>Venues</th>
              <th>Quoted at</th>
            </tr>
          </thead>
          <tbody>
            {l.rungs.map((rg, i) => (
              <LadderRow key={i} rg={rg} />
            ))}
          </tbody>
        </table>
      </div>
      <UnresolvedList items={l.unresolved} empty="" />
      <Caveats items={caveats} />
    </>
  );
}

function LadderRow({ rg }: { rg: Rung }) {
  const v = rg.value;
  if (rg.level === "unresolved") {
    return (
      <tr className="row-failed">
        <td className="num">{usd(v.notionalUsd)}</td>
        <td colSpan={8}>
          <span className="status status-failed">no quote</span> <span className="muted">{v.failureReason ?? "unavailable"}</span>
        </td>
      </tr>
    );
  }
  return (
    <tr>
      <td className="num">{usd(v.notionalUsd)}</td>
      <td className="w-bar">
        <Bar value={v.valueRetention} max={1} label={pct(v.valueRetention, 2)} tone="c" />
      </td>
      <td className="num">
        <Val text={pct(v.degradationVsFirst, 2)} title="Backend degradationVsFirst: 1 − effective price / first rung's effective price" />
      </td>
      <td className="num">
        <Val text={pct(v.priceImpact, 2)} />
      </td>
      <td className="num mono">
        <Val text={rawUnits(v.outAmountRaw, USDC_DECIMALS)} />
      </td>
      <td className="num mono">
        <Val text={rawUnits(v.minOutAmountRaw, USDC_DECIMALS)} title="Quote's minimum output after slippage; not an on-chain guarantee" />
      </td>
      <td>
        {v.router ?? <span className="missing">—</span>} <span className={`tag tag-router-${v.routerKind}`}>{ROUTER_KIND_LABEL[v.routerKind] ?? v.routerKind}</span>
      </td>
      <td className="small">{v.distinctVenues.length ? v.distinctVenues.join(", ") : <span className="missing">—</span>}</td>
      <td className="mono small">{time(v.quotedAt)}</td>
    </tr>
  );
}
