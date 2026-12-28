import navigation from "../../../../docs/.vitepress/navigation.json";
import { ThemeToggle } from "./ThemeToggle";

export function SiteHeader() {
  return (
    <header className="site-header">
      <a className="site-brand" href="/" aria-label="Forma home">
        <img className="site-brand-mark site-brand-mark-light" src="/logo-light.svg" alt="" width={24} height={24} />
        <img className="site-brand-mark site-brand-mark-dark" src="/logo-dark.svg" alt="" width={24} height={24} />
        <span>forma</span>
      </a>
      <nav aria-label="Main navigation" className="site-nav">
        {navigation.map((item, index) => <a key={item.text} className={index === navigation.length - 1 ? "site-nav-cta" : undefined} href={item.link}>{item.text}</a>)}
      </nav>
      <ThemeToggle />
    </header>
  );
}
