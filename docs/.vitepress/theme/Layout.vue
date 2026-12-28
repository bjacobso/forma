<script setup lang="ts">
import DefaultTheme from "vitepress/theme-without-fonts";
import footerLinks from "../footer.json";
import navigation from "../navigation.json";
</script>

<template>
  <DefaultTheme.Layout>
    <template #layout-bottom>
      <footer class="shared-footer">
        <nav aria-label="Footer navigation">
          <a v-for="item in [...navigation, ...footerLinks]" :key="item.text" :href="item.link">{{ item.text }}</a>
        </nav>
        <p>Released under the MIT License. © 2026 Ben Jacobson</p>
      </footer>
    </template>
  </DefaultTheme.Layout>
</template>
