// On its own so the browser can import it without lib/env.ts and its zod schema.
/**
 * The public demo, and the only host where sign-in is blocked. This repo is
 * something other people clone and deploy; a self-hoster's own domain must
 * never match this and must never be blocked from logging in — that's the
 * entire point of self-hosting. components/demo-notice.tsx uses
 * the same host for its banner.
 */
export const DEMO_HOST = "openreply.diwen.dev";
