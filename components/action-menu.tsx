"use client";

/**
 * "More actions" button with a menu, following the ARIA menu button pattern:
 * arrow keys, Home and End move, Escape closes and returns to the button.
 */

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n/provider";

export interface MenuAction {
  label: string;
  /** A link when set; `external` opens it in a new tab. */
  href?: string;
  external?: boolean;
  onSelect?: () => void;
  /** Leaves the menu open, for an action that reports back in its own label. */
  keepOpen?: boolean;
  danger?: boolean;
}

export default function ActionMenu({
  subject,
  actions,
  disabled,
}: {
  /** What the actions apply to, read out with the button. */
  subject: string;
  actions: MenuAction[];
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  function close() {
    setOpen(false);
    button.current?.focus();
  }

  function onMenuKeyDown(event: React.KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    const items = Array.from(
      menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []
    );
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = {
      ArrowDown: (at + 1) % items.length,
      ArrowUp: (at - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  }

  return (
    <div ref={root} className="relative shrink-0">
      <button
        ref={button}
        type="button"
        disabled={disabled}
        aria-label={`${t("More actions")}: ${subject}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          setOpen(true);
        }}
        className="grid h-9 w-9 place-items-center rounded text-lg leading-none text-muted hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
      >
        ⋯
      </button>
      {open && (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label={subject}
          onKeyDown={onMenuKeyDown}
          className="absolute right-0 z-20 mt-1 w-max min-w-40 max-w-[70vw] rounded border border-border bg-surface py-1 shadow-lg"
        >
          {actions.map((action, i) => {
            const props = {
              role: "menuitem",
              tabIndex: -1,
              className: `block w-full px-3 py-2 text-left text-sm hover:bg-surface-hover focus-visible:-outline-offset-2 ${
                action.danger ? "text-error" : "text-foreground"
              }`,
            };
            if (action.href) {
              return action.external ? (
                <a
                  key={i}
                  {...props}
                  href={action.href}
                  target="_blank"
                  rel="noreferrer"
                  onClick={close}
                >
                  {action.label}
                </a>
              ) : (
                <Link key={i} {...props} href={action.href}>
                  {action.label}
                </Link>
              );
            }
            return (
              <button
                key={i}
                {...props}
                type="button"
                onClick={() => {
                  if (!action.keepOpen) close();
                  action.onSelect?.();
                }}
              >
                {action.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
