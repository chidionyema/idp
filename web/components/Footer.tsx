import Link from "next/link";
import { Logo } from "@/components/Logo";
import { resolveHeartbeatHref } from "@/lib/public-heartbeat.mjs";

export function Footer() {
  const heartbeatHref = resolveHeartbeatHref(process.env);
  return (
    <footer className="mi-footer">
      <div className="mi-shell">
        <div className="mi-footer-top">
          <div>
            <Logo tone="light" />
            <p>Independent AI laboratory, technology consultancy and venture builder.</p>
          </div>
          <div className="mi-footer-links">
            <div>
              <span>EXPLORE</span>
              <Link href="/consulting">Consultancy</Link>
              <Link href="/research">Laboratory</Link>
              <Link href="/products">Ventures</Link>
            </div>
            <div>
              <span>CONNECT</span>
              <Link href="/contact">Start a conversation</Link>
              <Link href="/writing">Insights</Link>
              <Link href="/case-studies">Our approach</Link>
              {heartbeatHref && (
                <a href={heartbeatHref} target="_blank" rel="noopener noreferrer">
                  Estate Heartbeat <span aria-hidden="true">↗</span>
                </a>
              )}
            </div>
          </div>
        </div>
        <div className="mi-footer-giant" aria-hidden="true">MERIDIAN<span>⁎</span></div>
        <div className="mi-footer-bottom">
          <span>© {new Date().getFullYear()} MERIDIAN INTELLIGENCE</span>
          <span>RESEARCH · ENGINEER · BUILD</span>
          <span>UNITED KINGDOM · GLOBAL</span>
        </div>
      </div>
    </footer>
  );
}
