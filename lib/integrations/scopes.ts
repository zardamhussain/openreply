/** Client-safe constants; do not import the database into client components. */
export const SERVICE_SCOPES = ["campaigns:read"] as const;
export const MCP_SCOPES = ["campaigns:read", "posts:read", "posts:write"] as const;
