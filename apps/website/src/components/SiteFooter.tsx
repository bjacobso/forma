import footerLinks from "../../../../docs/.vitepress/footer.json";
import navigation from "../../../../docs/.vitepress/navigation.json";

export function SiteFooter() {
  return <>
    <footer className="shared-footer">
      <nav aria-label="Footer navigation">
        {[...navigation, ...footerLinks].map(item => <a key={item.text} href={item.link}>{item.text}</a>)}
      </nav>
      <p>Released under the MIT License. © 2026 Ben Jacobson</p>
    </footer>
  </>;
}
