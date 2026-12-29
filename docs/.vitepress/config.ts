import navigation from "./navigation.json" with { type: "json" };
import { loadPosts, siteOrigin, writeDiscovery } from "../../scripts/site-content.mjs";
import { resolve } from "node:path";

import { defineConfig, type DefaultTheme, type HeadConfig, type PageData } from "vitepress";

import { groupTitles, loadPreludes, type PreludeGroup } from "./preludes.ts";
import { fenceOptions, pageMode } from "./formaFences.ts";

// Static samples use the editor's restrained dark syntax palette in both page themes.
const codeTheme = {
  name: "forma-code",
  type: "dark" as const,
  settings: [
    { settings: { background: "#0b0f1a", foreground: "#eef1fa" } },
    { scope: ["comment", "punctuation"], settings: { foreground: "#b3bbd0" } },
    { scope: ["keyword", "storage", "constant.language"], settings: { foreground: "#d2bbef" } },
    { scope: ["string"], settings: { foreground: "#b0d7b5" } },
    { scope: ["constant.numeric", "entity.name.function", "entity.name.type", "support", "constant.other"], settings: { foreground: "#9fd6ff" } },
  ],
};

const preludeSidebar: DefaultTheme.SidebarItem[] = [
  { text: "Preludes", items: [{ text: "Catalog", link: "/preludes/" }, { text: "What is a prelude?", link: "/preludes/explained" }, { text: "Writing a form", link: "/writing-a-form" }] },
  ...(Object.keys(groupTitles) as PreludeGroup[]).map((group) => ({
    text: groupTitles[group],
    items: loadPreludes()
      .filter((prelude) => prelude.group === group)
      .map((prelude) => ({ text: prelude.slug, link: `/preludes/${prelude.slug}` })),
  })),
];

// Dated posts are the Atom feed's entries; they are the site's only articles.
const postPaths = new Set(loadPosts().map(post => post.path));

// The series reads in order, so its parts are numbered; other posts list by title, newest first.
const seriesPath = "/blog/in-the-beginning/";
const seriesParts = loadPosts().filter(post => post.path.startsWith(seriesPath)).sort((left, right) => left.path.localeCompare(right.path));

const blogSidebar: DefaultTheme.SidebarItem[] = [
  {
    text: "Blog",
    items: [
      { text: "All posts", link: "/blog/" },
      ...loadPosts().filter(post => !post.path.startsWith(seriesPath)).map(post => ({ text: post.title, link: post.path })),
    ],
  },
  {
    text: "From Lists to Languages",
    items: [
      { text: "About the series", link: seriesPath },
      ...seriesParts.map((post, index) => ({ text: `${index + 1}. ${post.title}`, link: post.path })),
    ],
  },
];

// The guide sidebar runs from first steps to project records. Labels are short
// and plain; the page keeps its fuller title.
const docsSidebar: DefaultTheme.SidebarItem[] = [
  {
    text: "Start here",
    items: [
      { text: "Getting started", link: "/authoring" },
      { text: "Language guide", link: "/language" },
      { text: "Cheat sheet", link: "/cheatsheet" },
      { text: "File modules", link: "/modules" },
    ],
  },
  {
    text: "Build domain languages",
    collapsed: false,
    items: [
      { text: "What is a prelude?", link: "/preludes/explained" },
      { text: "Writing a form", link: "/writing-a-form" },
      { text: "Prelude catalog", link: "/preludes/" },
      { text: "Literate Markdown", link: "/literate-markdown" },
    ],
  },
  {
    text: "Effect & targets",
    collapsed: false,
    items: [
      { text: "Forma for Effect", link: "/effect" },
      { text: "Domain modeling", link: "/domain-modeling" },
      { text: "Effect and Blood targets", link: "/targets" },
      { text: "Effect UI", link: "/effect-ui" },
    ],
  },
  {
    text: "Effect reference",
    collapsed: true,
    items: [
      { text: "Overview", link: "/effect/reference" },
      { text: "HTTP APIs", link: "/effect/http-api" },
      { text: "RPC", link: "/effect/rpc" },
      { text: "Cluster entities", link: "/effect/cluster" },
      { text: "One Effect system", link: "/effect/system" },
      { text: "Effect UI reference", link: "/effect-ui/reference" },
    ],
  },
  {
    text: "Agents, verification & host",
    collapsed: false,
    items: [
      { text: "MCP server", link: "/mcp" },
      { text: "Embedding & verification", link: "/embedding" },
      { text: "Language services", link: "/language-services" },
      { text: "For agents", link: "/agents" },
    ],
  },
  {
    text: "Explorations & essays",
    collapsed: true,
    items: [
      { text: "Email automation", link: "/email" },
      { text: "Ontology modeling", link: "/ontology" },
      { text: "Workflows", link: "/workflows" },
      { text: "Effect PDF", link: "/effect-pdf" },
      { text: "Effect Torch", link: "/effect-torch" },
      { text: "Clojure spellings", link: "/clojure" },
      { text: "Structure and interpretation", link: "/structure-and-interpretation" },
      { text: "Roots of Lisp", link: "/roots-of-lisp" },
      { text: "Live embeds", link: "/workbench-embeds" },
    ],
  },
  {
    text: "Architecture & project",
    collapsed: true,
    items: [
      { text: "Vision", link: "/vision" },
      { text: "Roadmap", link: "/roadmap" },
      { text: "Technical specification", link: "/spec" },
      { text: "Architecture", link: "/architecture" },
      { text: "Design decisions", link: "/design-decisions" },
      { text: "Publishing", link: "/publishing" },
    ],
  },
];

function pageMetadata(pageData: PageData): HeadConfig[] {
  const path = "/" + pageData.relativePath.replace(/index\.md$/, "").replace(/\.md$/, "");
  const url = siteOrigin + path;
  const description = pageData.description || "Define your domain. Check its programs.";
  return [
    ["link", { rel: "canonical", href: url }],
    ["meta", { property: "og:type", content: postPaths.has(path) ? "article" : "website" }],
    ["meta", { property: "og:url", content: url }],
    ["meta", { property: "og:title", content: pageData.title === "Forma" ? "Forma" : `${pageData.title} · Forma` }],
    ["meta", { property: "og:description", content: description }],
    ["meta", { property: "og:image", content: `${siteOrigin}/og-image.png` }],
  ];
}

export default defineConfig({
  lang: "en-US",
  title: "Forma",
  titleTemplate: ":title · Forma",
  description: "A programmable type system for Lisp.",
  cleanUrls: true,
  appearance: { initialValue: "auto", storageKey: "forma-theme" },
  async buildEnd(config) { await writeDiscovery(config.outDir); },
  // RFCs are design records for the repository, not site pages.
  srcExclude: ["rfcs/**", "proposals/**"],
  lastUpdated: true,
  outDir: resolve(import.meta.dirname, "../../dist-docs"),
  head: [
    ["link", { rel: "icon", href: "/favicon.ico", sizes: "48x48" }],
    ["link", { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" }],
    ["link", { rel: "apple-touch-icon", href: "/apple-touch-icon.png" }],
    ["link", { rel: "manifest", href: "/site.webmanifest" }],
    ["meta", { name: "theme-color", content: "#f7f9fc" }],
    ["meta", { property: "og:site_name", content: "Forma" }],
  ],
  markdown: {
    theme: {
      light: codeTheme,
      dark: codeTheme,
    },
    languages: ["json", "lisp", "scheme", "sh", "ts"],
    // `.lisp` modules are Forma source; highlight them as the Lisp they are.
    languageAlias: { forma: "lisp" },
    config(md) {
      // Live Forma blocks (see formaFences.ts): the highlighted <pre> goes inside a
      // <FormaBlock>, which swaps it for the playground's reader in the browser.
      const fence = md.renderer.rules.fence!;
      md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const block = fenceOptions(tokens[idx]!.info);
        const html = fence(tokens, idx, options, env, self);
        if (!block?.live || pageMode(env.frontmatter) === "static") return html;
        const start = html.indexOf("<pre");
        const end = html.lastIndexOf("</pre>");
        if (start < 0 || end < start) return html;
        const attrs = [
          `code="${Buffer.from(tokens[idx]!.content).toString("base64url")}"`,
          ...(block.file ? [`file="${block.file}"`] : []),
          ...(block.preludes ? [`preludes="${block.preludes}"`] : []),
          ...(pageMode(env.frontmatter) === "continued" ? ["continued"] : []),
          ...(block.inspect ? ["inspect"] : []),
        ];
        // A named block's label is its file name rather than its language.
        const head = block.file ? html.slice(0, start).replace(/<span class="lang">[^<]*<\/span>/, `<span class="lang">${block.file}</span>`) : html.slice(0, start);
        return `${head}<FormaBlock ${attrs.join(" ")}>${html.slice(start, end + 6)}</FormaBlock>${html.slice(end + 6)}`;
      };
    },
  },
  transformPageData(pageData) {
    // Generated prelude pages carry their metadata as route params.
    const params = pageData.params;
    if (params?.slug && pageData.relativePath.startsWith("preludes/")) {
      pageData.title = String(params.title);
      pageData.description = String(params.description);
      pageData.frontmatter.outline = params.outline;
    }
    pageData.frontmatter.head = [...(pageData.frontmatter.head ?? []), ...pageMetadata(pageData)];
  },
  transformHead({ pageData }) {
    // VitePress synthesizes its 404 without calling transformPageData.
    return pageData.frontmatter.head?.some(([tag, attrs]) => tag === "link" && attrs.rel === "canonical")
      ? [] : pageMetadata(pageData);
  },
  themeConfig: {
    logo: { light: "/logo-light.svg", dark: "/logo-dark.svg", alt: "" },
    siteTitle: "forma",
    nav: navigation.map(item => ({ ...item, target: "_self", rel: "" })),
    sidebar: {
      "/preludes/": preludeSidebar,
      "/blog/": blogSidebar,
      "/": docsSidebar,
    },
    search: {
      provider: "local",
      options: { detailedView: true },
    },
    outline: { level: [2, 3], label: "On this page" },
    socialLinks: [
      { icon: "github", link: "https://github.com/bjacobso/forma" },
    ],
    editLink: {
      pattern: "https://github.com/bjacobso/forma/edit/main/docs/:path",
      text: "Edit this page",
    },
    lastUpdated: { text: "Last updated" },
    docFooter: { prev: "Previous", next: "Next" },
    externalLinkIcon: true,

  },
});
