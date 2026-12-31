import type { SwitchReason } from "./switch-reasons";

export class SwitchError extends Error {
  constructor(
    public reason: SwitchReason,
    /** Names to show with the reason: accounts, permissions or campaigns. */
    public names: string[] = []
  ) {
    super(reason);
  }
}
