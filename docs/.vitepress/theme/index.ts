import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/latin-600.css";
import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme-without-fonts";
import Layout from "./Layout.vue";
import PreludeCards from "./PreludeCards.vue";
import WorkbenchEmbed from "./WorkbenchEmbed.vue";
import FormaBlock from "./FormaBlock.vue";
import BlogPosts from "./BlogPosts.vue";
import HomepageStories from "./HomepageStories.vue";
import LiterateHomepage from "./LiterateHomepage.vue";

import "./custom.css";

export default {
  extends: DefaultTheme,
  Layout,
  enhanceApp({ app }) {
    app.component("WorkbenchEmbed", WorkbenchEmbed);
    app.component("FormaBlock", FormaBlock);
    app.component("PreludeCards", PreludeCards);
    app.component("HomepageStories", HomepageStories);
    app.component("LiterateHomepage", LiterateHomepage);
    app.component("BlogPosts", BlogPosts);
  },
} satisfies Theme;
