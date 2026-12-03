import { describe, expect, test } from "vitest";
import { createLanguage } from "../src/language.js";

describe("createLanguage with schema constraints prelude", () => {
  test("accepts valid prelude and rejects values breaking :gt, :lt, :unique, Map pattern, and :description/:title", async () => {
    const prelude = `
      (type FieldKey (Brand (String :pattern "^[A-Za-z0-9_]+$" :title "Field Key" :description "Identifier key")))
      (type Duration {:amount (Float :gt 0 :finite true) :unit (Union :ms :s)})
      (type WidgetIR {
        :kind "Widget"
        :width (Float :gt 0 :finite true)
        :ratio (Float :gt 0 :lt 1 :finite true)
        :tags (List String :unique true)
        :fields (Map (String :pattern "^[A-Za-z0-9_]+$") Int)
        :branded (Map FieldKey Int)
        :timeout Duration
        :label (String :title "Label" :description "Widget label")
      })
      (form (widget width ratio tags fields branded timeout label)
        :types {
          :width Float
          :ratio Float
          :tags (List String)
          :fields (Map (String :pattern "^[A-Za-z0-9_]+$") Int)
          :branded (Map FieldKey Int)
          :timeout Duration
          :label (String :title "Label" :description "Widget label")
        }
        :ir WidgetIR
        {:kind "Widget" :width width :ratio ratio :tags tags :fields fields :branded branded :timeout timeout :label label})
    `;

    const lang = await createLanguage({ preludes: [{ id: "widget.lisp", source: prelude }] });
    const ok = await lang.check('(widget 10.0 0.5 ["a" "b"] {"ok_1" 1} {"ok_2" 2} {:amount 1.5 :unit :s} "Hi")');
    expect(ok.ok).toBe(true);
    expect(ok.diagnostics).toEqual([]);

    const bad = await lang.check('(widget 0.0 1.0 ["a" "a"] {"bad-key" 1} {"bad-key" 2} {:amount 0.0 :unit :s} "Hi")');
    expect(bad.ok).toBe(false);
    const messages = bad.diagnostics.map((d) => d.message).join("\n");
    expect(messages).toContain("must be greater than 0");
    expect(messages).toContain("must be less than 1");
    expect(messages).toContain("items must be unique");
    expect(messages).toContain("must match the pattern ^[A-Za-z0-9_]+$");
  });
});
