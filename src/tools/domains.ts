import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, ApiError } from "../client.js";
import { requireBrandId } from "../state.js";
import { detailParam, projectList, type Projector } from "../detail.js";
import { apiPath } from "../apiPath.js";

function slimDomain(d: any) {
  return {
    id: d.id,
    domain: d.domain,
    isVerified: d.isVerified,
    isPrimary: d.isPrimary,
    sslStatus: d.sslStatus,
    primaryContentType: d.primaryContentType,
    // "postking" (default) — PostKing/universal-lp serves this domain. "self_hosted" —
    // the customer's own infra serves it (see set_landing_page_distribution / the
    // self-hosted note on add_domain and verify_domain below); verification for those
    // is TXT-ownership only, no A record.
    hostingMode: d.hostingMode ?? "postking",
    connectedBlogs: (d.blogs ?? []).map((b: any) => ({ id: b.id, title: b.title, routingType: b.routingType, pathPrefix: b.pathPrefix })),
    connectedLandingPages: (d.landingPages ?? []).map((p: any) => ({ id: p.id, name: p.name, slug: p.slug, status: p.status })),
  };
}

export function registerDomainTools(server: McpServer) {
  // ── List domains ──────────────────────────────────────────────────────────
  server.tool(
    "list_domains",
    "List the brand's custom domains. Higher detail adds SSL status, verification, and connected blogs or landing pages.",
    {
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
      detail: detailParam("short"),
    },
    async ({ brandId, detail }) => {
      const id = requireBrandId(brandId);
      const data = await api.get<unknown>(apiPath`/api/agent/v1/domains?brandId=${id}`);
      const raw = (data as any)?.domains ?? (Array.isArray(data) ? data : []);
      const proj: Projector<unknown> = {
        short: (d) => ({
          id: (d as any).id,
          domain: (d as any).domain,
          status: (d as any).sslStatus ?? ((d as any).isVerified ? "verified" : "pending"),
        }),
        medium: (d) => slimDomain(d as any),
      };
      const text = JSON.stringify({ count: raw.length, detail, domains: projectList(detail, raw, proj) });
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // ── Add domain ────────────────────────────────────────────────────────────
  server.tool(
    "add_domain",
    "Add a custom domain to the active brand, then call verify_domain to check DNS and activate it. Before connect_landing_page_domain, the domain's hostingMode must match the page's distribution (postking with hosted, self_hosted with self_hosted; set_landing_page_distribution changes it), else 409.",
    {
      domain: z.string().describe("e.g. 'myblog.com' (protocol and www are stripped)."),
      primaryContentType: z.enum(["landing_page", "blog"]).optional().describe("What the domain mainly serves."),
      isPrimary: z.boolean().optional().describe("Make it the brand's primary domain."),
      hostingMode: z
        .enum(["postking", "self_hosted"])
        .optional()
        .describe(
          "postking (default): PostKing serves it; verified by A and TXT records. self_hosted: the customer's own server serves it via the public landing-pages API; verified by TXT only, must not point at PostKing."
        ),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ domain, primaryContentType, isPrimary, hostingMode, brandId }) => {
      const id = requireBrandId(brandId);
      const data = await api.post<any>(apiPath`/api/agent/v1/domains`, { brandId: id, domain, primaryContentType, isPrimary, hostingMode });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(slimDomain(data?.domain ?? data), null, 2) }],
      };
    }
  );

  // ── Verify domain ─────────────────────────────────────────────────────────
  server.tool(
    "verify_domain",
    "Check a domain's DNS verification and what's still needed. postking hosting mode (default) needs an A record to PostKing and a TXT ownership record. self_hosted needs only the TXT: the domain must not point at PostKing.",
    { domainId: z.string().describe("From list_domains") },
    async ({ domainId }) => {
      const data = await api.post<any>(apiPath`/api/agent/v1/domains/${domainId}/verify`);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // ── Delete domain ─────────────────────────────────────────────────────────
  server.tool(
    "delete_domain",
    "Remove a custom domain. Connected blogs and landing pages are unlinked but not deleted.",
    { domainId: z.string().describe("Domain ID to delete (from list_domains)") },
    async ({ domainId }) => {
      await api.delete<any>(apiPath`/api/agent/v1/domains/${domainId}`);
      return {
        content: [{ type: "text" as const, text: `Domain ${domainId} deleted.` }],
      };
    }
  );

  // ── Switch hosting mode (atomic) ──────────────────────────────────────────
  server.tool(
    "switch_domain_hosting_mode",
    "Switch a VERIFIED domain between postking and self_hosted, along with every landing page and blog connected to it, in one transaction. Non-destructive and reversible: nothing is disconnected and URLs/noindex/routing stay; use instead of delete_domain + re-add. First call with dryRun: true, show the user the changes, confirm, then call for real. Errors: 404 domain_not_found; 409 domain_not_verified (run verify_domain); 409 external_attachments (an 'external' page or blog is attached and can't be switched). self_hosted also needs a revalidate secret: set_domain_revalidate_secret.",
    {
      domainId: z.string().describe("From list_domains; must be verified."),
      hostingMode: z.enum(["postking", "self_hosted"]).describe("Target mode."),
      dryRun: z.boolean().optional().describe("true = preview only, writes nothing."),
    },
    async ({ domainId, hostingMode, dryRun }) => {
      try {
        const data = await api.post<any>(apiPath`/api/agent/v1/domains/${domainId}/hosting-mode`, { hostingMode, dryRun });
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
          const hint =
            err.code === "domain_not_verified"
              ? " Run verify_domain for this domain first, then retry."
              : err.code === "external_attachments"
                ? " Detach or change the external landing pages/blogs it names (set_landing_page_distribution / set_publication_hosting_mode), then retry."
                : "";
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ error: err.code ?? (err.status === 404 ? "domain_not_found" : "conflict"), message: (err.message || "Hosting-mode switch refused.") + hint }),
              },
            ],
          };
        }
        throw err;
      }
    }
  );

  // ── Set / clear the revalidate secret ─────────────────────────────────────
  server.tool(
    "set_domain_revalidate_secret",
    "Set or clear a domain's shared revalidate secret, sent as the x-revalidate-secret header on cache-revalidate pings to self_hosted sites. Pass exactly one of secret or clear:true. The secret is never returned. Do not repeat it to the user or write it to files or logs.",
    {
      domainId: z.string().describe("From list_domains."),
      secret: z.string().min(16).optional().describe("At least 16 characters."),
      clear: z.boolean().optional().describe("true removes the stored secret."),
    },
    async ({ domainId, secret, clear }) => {
      if ((secret === undefined) === (clear !== true)) {
        return { content: [{ type: "text" as const, text: "Pass exactly one of: secret (>= 16 chars) to set it, or clear: true to remove it." }] };
      }
      const data = await api.put<any>(apiPath`/api/agent/v1/domains/${domainId}`, { revalidateSecret: clear === true ? null : secret });
      const d = data?.domain ?? data;
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ domainId: d?.id ?? domainId, domain: d?.domain, hasRevalidateSecret: !!d?.hasRevalidateSecret }, null, 2) }],
      };
    }
  );

  // ── Connect blog to publication ───────────────────────────────────────────
  server.tool(
    "connect_domain_to_publication",
    "Connect a verified domain to a blog publication so articles are served from it. Domain hostingMode must match the publication's (set_publication_hosting_mode), else hosting_mode_mismatch.",
    {
      publicationId: z.string().describe("From list_blogs."),
      domainId: z.string().describe("From list_domains, same brand. For subdomain mode pass the APEX domain's ID (acme.com), not a blog.* row."),
      routingType: z.enum(["path", "root", "subdomain"]).optional().describe(
        "path: {domain}/blog or pathPrefix. root: bare domain (409 if a landing page is connected). subdomain: blog.{domain}; creates/reuses a separate Domain row needing its OWN DNS verification (CNAME/A on 'blog'; run add_domain/verify_domain for it after connecting)."
      ),
      pathPrefix: z.string().optional().describe("For path routing, e.g. /blog."),
      brandId: z.string().optional().describe("Brand ID (uses active brand if omitted)"),
    },
    async ({ publicationId, domainId, routingType, pathPrefix, brandId }) => {
      const id = requireBrandId(brandId);
      try {
        const data = await api.patch<any>(apiPath`/api/agent/v1/brands/${id}/publications/${publicationId}`, {
          domainId,
          routingType,
          pathPrefix,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "hosting_mode_mismatch",
                  message:
                    (err.message || "This domain's hostingMode doesn't match the publication's hostingMode.") +
                    " Call set_publication_hosting_mode to switch the publication's hostingMode to match this domain's hostingMode, or add_domain with a hostingMode that matches the publication's current hostingMode, then retry connect_domain_to_publication.",
                }),
              },
            ],
          };
        }
        throw err;
      }
    }
  );
}
