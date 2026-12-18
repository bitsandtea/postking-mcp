import { webUrl } from "./config.js";

export type DashboardSection =
  | "overview"
  | "seo"
  | "seo_competitors"
  | "seo_keywords"
  | "seo_clusters"
  | "seo_plan"
  | "seo_briefs"
  | "seo_results"
  | "posts"
  | "blogs"
  | "landing_pages"
  | "reddit"
  | "jobs"
  | "weekly_schedule"
  | "brandmind"
  | "storylines"
  | "knowledge"
  | "trends"
  | "competitors"
  | "search_performance"
  | "tools";

const SECTION_PATHS: Record<DashboardSection, string> = {
  overview: "",
  seo: "/seo",
  seo_competitors: "/seo?tab=competitors",
  seo_keywords: "/seo?tab=keywords",
  seo_clusters: "/seo?tab=clusters",
  // The Plan tab is read from the URL hash by SeoWorkspaceClient (not ?tab=).
  seo_plan: "/seo#plan",
  seo_briefs: "/seo?tab=briefs",
  seo_results: "/seo?tab=results",
  posts: "/posts",
  blogs: "/blogs",
  landing_pages: "/landing-pages",
  reddit: "/reddit",
  jobs: "/jobs",
  weekly_schedule: "/weekly-schedule",
  brandmind: "/brandmind",
  storylines: "/storylines",
  knowledge: "/knowledge",
  trends: "/trends",
  competitors: "/competitors",
  search_performance: "/search-performance",
  tools: "/tools",
};

export function brandDashboardUrl(brandId: string, section: DashboardSection = "overview"): string {
  const path = SECTION_PATHS[section];
  return `${webUrl}/dashboard/brands/${brandId}${path}`;
}

export function generateSessionUrl(brandId: string, sessionId: string): string {
  return `${webUrl}/dashboard/brands/${brandId}/generate/session/${sessionId}?total=1`;
}

export function visualEditorUrl(brandId: string, postId: string, platform: string): string {
  return `${webUrl}/dashboard/brands/${brandId}/visual-creator/${postId}/edit?platform=${encodeURIComponent(platform)}`;
}

export function postDetailUrl(brandId: string, postId: string): string {
  return `${webUrl}/dashboard/brands/${brandId}/posts/${postId}`;
}

/** The Medium version's own page in PostKing: review it and send it from there. */
export function mediumSendUrl(brandId: string, articleId: string): string {
  return `${webUrl}/dashboard/brands/${brandId}/articles/${articleId}`;
}
