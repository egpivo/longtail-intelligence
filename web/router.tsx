/** Minimal pushState router. */
import { useEffect, useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from "react";

export type Route =
  | { page: "radar" }
  | { page: "token"; mint: string }
  | { page: "research"; mint: string }
  | { page: "reports" }
  | { page: "agent" }
  | { page: "notfound"; path: string };

export function parseRoute(path: string): Route {
  if (path === "/" || path === "") return { page: "radar" };
  if (/^\/reports\/?$/.test(path)) return { page: "reports" };
  if (/^\/agent\/?$/.test(path)) return { page: "agent" };
  const r = path.match(/^\/token\/([^/]+)\/research\/?$/);
  if (r) return { page: "research", mint: decodeURIComponent(r[1]!) };
  const t = path.match(/^\/token\/([^/]+)\/?$/);
  if (t) return { page: "token", mint: decodeURIComponent(t[1]!) };
  return { page: "notfound", path };
}

export const tokenHref = (mint: string) => `/token/${encodeURIComponent(mint)}`;
export const researchHref = (mint: string) => `/token/${encodeURIComponent(mint)}/research`;

export function navigate(to: string): void {
  if (to === window.location.pathname + window.location.search) return;
  window.history.pushState(null, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
  window.scrollTo?.(0, 0);
}

export function useLocationPath(): string {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const on = () => setPath(window.location.pathname);
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  return path;
}

export function Link({ to, children, ...rest }: { to: string; children: ReactNode } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={onClick} {...rest}>
      {children}
    </a>
  );
}
