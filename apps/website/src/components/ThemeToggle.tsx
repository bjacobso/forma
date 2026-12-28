import { Moon, Sun } from "lucide-react";
import { useTheme } from "../lib/theme";

/** The same switch as the documentation site's appearance toggle. */
export function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();
  const nextTheme = theme === "light" ? "dark" : "light";
  return (
    <button
      aria-checked={theme === "dark"}
      aria-label={`Switch to ${nextTheme} theme`}
      className="theme-switch"
      onClick={toggleTheme}
      role="switch"
      title={`Switch to ${nextTheme} theme`}
      type="button"
    >
      <span className="theme-switch-knob">{theme === "light" ? <Sun size={12} /> : <Moon size={12} />}</span>
    </button>
  );
}
