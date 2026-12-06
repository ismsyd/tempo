import { useState } from "react";
import { Link } from "react-router";
import { AnimatePresence, motion } from "motion/react";
import { ChevronRight } from "lucide-react";
import { formatMinutes, type WeekItemRow } from "@tempo/shared";
import { MonoTile } from "./ui";
import { EASE_IN_OUT, EASE_OUT } from "../lib/motion";

function ShareBar({ row, delay }: { row: WeekItemRow; delay: number }) {
  return (
    <span className="usage-bar" aria-hidden>
      <motion.span
        className="usage-bar-fill"
        style={{ background: `var(--chart-${row.color})`, width: `${Math.max(3, row.share * 100)}%` }}
        initial={{ scaleX: 0 }}
        whileInView={{ scaleX: 1 }}
        viewport={{ once: true }}
        transition={{ duration: 0.8, delay, ease: EASE_IN_OUT }}
      />
    </span>
  );
}

/**
 * One app or website in the weekly list. Browsers carry their websites as `children`
 * and get an expand toggle; the row itself still opens the detail page.
 */
export function UsageRow({ row, index, linkFor }: { row: WeekItemRow; index: number; linkFor: (id: string) => string }) {
  const [open, setOpen] = useState(false);
  const delay = Math.min(index, 12) * 0.05;
  const kids = row.children ?? [];
  const meta =
    kids.length > 0
      ? `Browser · ${kids.length} ${kids.length === 1 ? "website" : "websites"}`
      : `${row.kind === "app" ? "App" : "Website"} · ${row.category}`;

  return (
    <motion.li
      className="usage-row-wrap"
      initial={{ opacity: 0, y: 10 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "0px 0px -20px 0px" }}
      transition={{ duration: 0.45, delay, ease: EASE_OUT }}
    >
      <div className={`usage-line ${open ? "is-open" : ""}`}>
        {kids.length > 0 ? (
          <button
            type="button"
            className="usage-toggle"
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} websites visited in ${row.name}`}
            onClick={() => setOpen((v) => !v)}
          >
            <motion.span animate={{ rotate: open ? 90 : 0 }} transition={{ duration: 0.22, ease: EASE_OUT }} style={{ display: "grid" }}>
              <ChevronRight size={16} strokeWidth={1.8} />
            </motion.span>
          </button>
        ) : (
          <span className="usage-toggle-space" aria-hidden />
        )}
        <Link to={linkFor(row.id)} className="usage-row">
          <span className="usage-row-inner">
            <MonoTile name={row.name} color={row.color} />
            <span className="usage-info">
              <span className="t-heading-s usage-name">{row.name}</span>
              <span className="t-body-s c-tertiary">{meta}</span>
            </span>
          </span>
          <ShareBar row={row} delay={delay + 0.15} />
          <span className="t-data-m usage-time tabular">{formatMinutes(row.minutes)}</span>
          <ChevronRight size={18} strokeWidth={1.6} className="usage-chevron" />
        </Link>
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.ul
            className="usage-children"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.32, ease: EASE_OUT }}
          >
            {(row.ownMinutes ?? 0) >= 0.5 && (
              <li className="usage-child is-own">
                <span className="usage-child-dot" aria-hidden />
                <span className="usage-info">
                  <span className="t-body-s">{row.name} itself</span>
                  <span className="t-body-s c-tertiary">New tab, settings and other browser pages</span>
                </span>
                <span className="t-data-s c-secondary usage-time tabular">{formatMinutes(row.ownMinutes ?? 0)}</span>
                <span className="usage-chevron-space" aria-hidden />
              </li>
            )}
            {kids.map((c, i) => (
              <motion.li
                key={c.id}
                initial={{ opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.25, delay: Math.min(i, 10) * 0.03, ease: EASE_OUT }}
              >
                <Link to={linkFor(c.id)} className="usage-child">
                  <MonoTile name={c.name} color={c.color} size={28} />
                  <span className="usage-info">
                    <span className="t-body-s usage-name">{c.name}</span>
                  </span>
                  <ShareBar row={c} delay={0} />
                  <span className="t-data-s c-secondary usage-time tabular">{formatMinutes(c.minutes)}</span>
                  <ChevronRight size={18} strokeWidth={1.6} className="usage-chevron is-child" />
                </Link>
              </motion.li>
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </motion.li>
  );
}
