import { useEffect, useState } from "react";
import { ApiError, getRadar, type RadarCandidate, type RadarReport, type SortField, type SortOrder } from "../api.ts";
import { Caveats, Empty, ErrorState, Loading, Section, UnresolvedList, Val } from "../components/ui.tsx";
import { FEED_LABEL, int, num, pct, shortAddr, time, usd, usdExact } from "../format.ts";
import { navigate, tokenHref } from "../router.tsx";

/** Columns sortable via the backend's own SORT_FIELDS (GET /api/radar?sort=&order=). */
const COLUMNS: { key: string; label: string; sort?: SortField; numeric?: boolean; hint?: string }[] = [
  { key: "token", label: "Token" },
  { key: "source", label: "Source", sort: "discoverySource" },
  { key: "price", label: "Price", numeric: true, hint: "CoinGecko reported price, not an execution price" },
  { key: "tvl", label: "Reported TVL", sort: "tvl", numeric: true, hint: "Marked capital across all pools; not executable depth" },
  { key: "vol", label: "24h volume", sort: "volumeH24", numeric: true, hint: "Historical activity" },
  { key: "top1", label: "Top-1 TVL share", sort: "top1TvlShare", numeric: true, hint: "Fetched pools only" },
  { key: "neff", label: "Eff. pools (TVL)", sort: "effectivePoolsTvl", numeric: true, hint: "1/HHI over fetched pools" },
  { key: "turn", label: "24h turnover", sort: "turnoverH24", numeric: true, hint: "Volume / reported TVL, eligible fetched pools" },
  { key: "pools", label: "Pools", numeric: true, hint: "Distinct pools fetched; + = list truncated (lower bound)" },
  { key: "go", label: "" },
];

const defaultOrder = (f: SortField): SortOrder => (f === "selectionOrder" || f === "discoveryOrder" || f === "discoverySource" ? "asc" : "desc");

export function RadarPage() {
  const [sort, setSort] = useState<SortField | undefined>(undefined);
  const [order, setOrder] = useState<SortOrder>("desc");
  const [data, setData] = useState<RadarReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [query, setQuery] = useState("");

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    getRadar(sort, sort ? order : undefined, ac.signal)
      .then((r) => setData(r))
      .catch((e) => {
        if ((e as Error).name === "AbortError") return;
        setError(e instanceof ApiError ? e.message : "Unexpected error");
      })
      .finally(() => !ac.signal.aborted && setLoading(false));
    return () => ac.abort();
  }, [sort, order, reloadKey]);

  const onSort = (f: SortField) => {
    if (sort === f) setOrder(order === "asc" ? "desc" : "asc");
    else {
      setSort(f);
      setOrder(defaultOrder(f));
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="eyebrow">Discovery</div>
          <h1>Market Radar</h1>
          <p className="sub">Solana long-tail tokens discovered from CoinGecko trending and new pools. Discovery, not a recommendation; no composite score.</p>
        </div>
        {data && (
          <dl className="kv-inline">
            <div>
              <dt>Generated</dt>
              <dd className="mono">{time(data.generatedAt)}</dd>
            </div>
            <div>
              <dt>Candidates</dt>
              <dd>
                {data.candidateCount} of {data.eligibleMintCount} eligible
              </dd>
            </div>
            <div>
              <dt>Upstream requests</dt>
              <dd>
                {data.requestsIssued} / {data.upstreamRequestBound}
              </dd>
            </div>
          </dl>
        )}
      </div>

      <div className="toolbar">
        <input className="input" type="search" placeholder="Filter by symbol, name or mint" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Filter candidates" />
        <span className="muted">Sort:</span>
        <button className={`chip ${!sort ? "on" : ""}`} onClick={() => setSort(undefined)} disabled={loading && !sort}>
          Selection order
        </button>
        {sort && (
          <span className="chip on" aria-live="polite">
            {COLUMNS.find((c) => c.sort === sort)?.label ?? sort} · {order}
          </span>
        )}
        <span className="muted small">Sorting reorders only the selected candidates (server-side).</span>
      </div>

      {loading && !data && <Loading label="Scanning CoinGecko feeds… (up to ~30 requests, ~15 s)" />}
      {error && (
        <ErrorState
          title="Radar unavailable"
          message={error}
          action={
            <button className="btn" onClick={() => setReloadKey((k) => k + 1)}>
              Try again
            </button>
          }
        />
      )}
      {data && !error && (
        <>
          {data.candidates.length === 0 ? (
            <Empty>No eligible candidates were discovered in this scan.</Empty>
          ) : (
            <div className={`tbl-wrap ${loading ? "is-stale" : ""}`}>
              <table className="tbl tbl-radar">
                <thead>
                  <tr>
                    {COLUMNS.map((c) => (
                      <th key={c.key} className={c.numeric ? "num" : ""} title={c.hint} aria-sort={c.sort && sort === c.sort ? (order === "asc" ? "ascending" : "descending") : undefined}>
                        {c.sort ? (
                          <button className="th-sort" onClick={() => onSort(c.sort!)} data-sort={c.sort}>
                            {c.label}
                            <span className="sort-ind">{sort === c.sort ? (order === "asc" ? "▲" : "▼") : ""}</span>
                          </button>
                        ) : (
                          c.label
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.candidates.filter((c) => matches(c, query)).map((c) => (
                    <RadarRow key={c.mint} c={c} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="grid-2">
            <Section title="Discovery sources">
              <table className="tbl tbl-compact">
                <tbody>
                  {data.discoverySources.map((d) => (
                    <tr key={d.feed}>
                      <td>{FEED_LABEL[d.feed] ?? d.feed}</td>
                      <td>
                        <span className={`status status-${d.status}`}>{d.status}</span>
                      </td>
                      <td className="num">{d.poolCount} pools</td>
                      <td className="num">{data.selectedByFeed[d.feed]} selected</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data.excludedMintsSeen.length > 0 && (
                <p className="muted small">Excluded by mint registry: {data.excludedMintsSeen.map((e) => `${e.symbol} (${e.category.replace("_", " ")})`).join(", ")}</p>
              )}
            </Section>
            <Section title="Caveats" kind="from API">
              <Caveats items={data.caveats} />
              <UnresolvedList items={data.unresolved} />
            </Section>
          </div>
        </>
      )}
    </div>
  );
}

/** Client-side text filter over already-loaded rows (no metric, no request). */
function matches(c: RadarCandidate, q: string): boolean {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  return [c.symbol, c.name, c.mint].some((v) => typeof v === "string" && v.toLowerCase().includes(s));
}

function RadarRow({ c }: { c: RadarCandidate }) {
  const href = tokenHref(c.mint);
  const go = () => navigate(href);
  const pools = c.poolCount.value.count;
  return (
    <tr className="row-link" onClick={go} tabIndex={0} onKeyDown={(e) => e.key === "Enter" && go()} data-mint={c.mint}>
      <td>
        <a href={href} onClick={(e) => (e.preventDefault(), go())} className="tok">
          <span className="sym">{c.symbol ?? <span className="missing">no symbol</span>}</span>
          <span className="name">{c.name ?? ""}</span>
        </a>
        <span className="mono muted small">{shortAddr(c.mint)}</span>
      </td>
      <td>
        {c.discoverySources.map((s) => (
          <span key={s} className={`tag tag-${s}`}>
            {FEED_LABEL[s] ?? s}
          </span>
        ))}
      </td>
      <td className="num">
        <Val text={usd(c.referencePriceUsd.value)} title={usdExact(c.referencePriceUsd.value)} />
      </td>
      <td className="num">
        <Val text={usd(c.totalReserveUsd.value)} title={usdExact(c.totalReserveUsd.value)} />
      </td>
      <td className="num">
        <Val text={usd(c.volumeUsdH24.value)} title={usdExact(c.volumeUsdH24.value)} />
      </td>
      <td className="num">
        <Val text={pct(c.concentration?.tvl.value.top1Share)} />
      </td>
      <td className="num">
        <Val text={num(c.concentration?.tvl.value.effectivePools)} />
      </td>
      <td className="num">
        <Val text={num(c.turnoverH24?.value.value)} />
      </td>
      <td className="num">
        <Val text={pools === null ? "—" : `${int(pools)}${c.poolCount.value.isLowerBound ? "+" : ""}`} />
      </td>
      <td className="num">
        <span className="btn btn-small">Investigate →</span>
      </td>
    </tr>
  );
}
