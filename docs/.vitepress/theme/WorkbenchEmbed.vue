<script setup lang="ts">
import { useData } from "vitepress";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

const props = withDefaults(defineProps<{ example?: string; broken?: boolean; title?: string; file?: string; src?: string; href?: string }>(), {
  example: "contracts", broken: false, title: "Live Forma compiler", file: "", src: "", href: "",
});
// `src` embeds another playground route, such as a shared custom prelude; `href` is its full page.
const source = computed(() => props.src || `/playground/embed/${props.example}${props.broken ? "?broken=1" : ""}`);
const page = computed(() => props.href || `/playground/live/${props.example}`);
const { isDark } = useData();
const frame = ref<HTMLIFrameElement>();
const height = ref(720);
const syncTheme = () => frame.value?.contentWindow?.postMessage({
  type: "forma-workbench-theme", theme: isDark.value ? "dark" : "light",
}, window.location.origin);
const receive = (event: MessageEvent) => {
  if (event.origin !== window.location.origin || event.source !== frame.value?.contentWindow) return;
  if (event.data?.type === "forma-workbench-ready") syncTheme();
  if (event.data?.type === "forma-workbench-height" && Number.isFinite(event.data.height)) {
    height.value = Math.max(400, Math.min(2000, event.data.height));
  }
};
watch(isDark, syncTheme);
onMounted(() => window.addEventListener("message", receive));
onUnmounted(() => window.removeEventListener("message", receive));
</script>

<template>
  <div class="fh-live-embed">
    <div class="fh-window">
      <iframe ref="frame" :src="source"
        :title="props.file ? `${props.title} — ${props.file}` : props.title" :style="{ height: `${height}px` }" loading="lazy" @load="syncTheme" />
    </div>
    <a class="fh-live-embed__fallback" :href="page" target="_self">Open this example in its own page ↗</a>
  </div>
</template>
