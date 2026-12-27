"use client";

/**
 * The Posts filters: a button that shows how many are active, and the form it
 * opens. The form is laid out after everything else in the row.
 */

import Form from "next/form";
import Link from "next/link";
import { useId, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n/provider";
import { button, primary } from "./post-elements";

export default function PostFilters({
  activeCount,
  clearHref,
  children,
}: {
  activeCount: number;
  clearHref: string;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();

  function closeOnEscape(event: React.KeyboardEvent) {
    if (event.key !== "Escape") return;
    setOpen(false);
    toggle.current?.focus();
  }

  return (
    <>
      <button
        ref={toggle}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={closeOnEscape}
        className={button + (open ? " bg-surface-hover" : "")}
      >
        {activeCount
          ? t("Filters ({count})", { count: activeCount })
          : t("Filters")}
      </button>
      <Form
        id={id}
        action="/posts"
        hidden={!open}
        onKeyDown={closeOnEscape}
        className="panel order-last basis-full space-y-4 rounded p-4"
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {children}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button className={primary}>{t("Apply filters")}</button>
          {activeCount > 0 && (
            <Link href={clearHref} className={button}>
              {t("Clear filters")}
            </Link>
          )}
        </div>
      </Form>
    </>
  );
}
