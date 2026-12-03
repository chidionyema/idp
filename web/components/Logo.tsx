import Link from "next/link";
import styles from "./Logo.module.css";

type Tone = "ink" | "light";

// Meridian Axis: one reference frame, an inclined meridian, and the summit.
// Geometry is shared with the downloadable marks and favicon; the smoke test
// checks their rendered geometry, rather than trusting separate drawings.
export function LogoMark({ size = 28, tone = "ink" }: { size?: number; tone?: Tone }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
      className="logo-mark" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.7" stroke="currentColor" strokeWidth="1.5" />
      <ellipse cx="12" cy="12" rx="3.83" ry="8.7" transform="rotate(36 12 12)" stroke="currentColor" strokeWidth="1.4" />
      <path d="M12 0.9V23.1" stroke={tone === "light" ? "#C5A36B" : "#80602F"} strokeWidth="1.4" strokeLinecap="round" className={styles.axis} />
      <circle cx="12" cy="3.3" r="1.45" fill={tone === "light" ? "#EAC47E" : "#80602F"} />
    </svg>
  );
}

export function Logo({ tone = "ink", size = 28 }: { tone?: Tone; size?: number }) {
  return (
    <Link href="/" className={`logo${tone === "light" ? " logo-light" : ""}`} aria-label="Meridian Intelligence — home">
      <LogoMark size={size} tone={tone} />
      <span className={`logo-word ${styles.wordmark}`}>
        <span className={styles.brandName}>Meridian</span>
        <span className={styles.descriptor}>Intelligence</span>
      </span>
    </Link>
  );
}
