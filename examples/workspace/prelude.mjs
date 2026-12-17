export const source=`(type DocIR {:kind String :key String :title String})
(type SignIR {:kind String :key String :doc String})
(form (doc key title) :types {:key (Declares Doc) :title String} :ir DocIR {:kind "document" :key (str key) :title title})
(form (sign key doc) :types {:key (Declares Sign) :doc (Refers Doc)} :ir SignIR {:kind "signoff" :key (str key) :doc (str doc)})`

export const markdown = code => ["# Review 📄", "~~~js", "bad()", "~~~", "  ~~~forma", "  " + code, "  ~~~"].join("\r\n");
export const sources = [
  { path: "docs.md", source: markdown('(doc guide "Guide")') },
  { path: "reviews.md", source: markdown("(sign approval guide)") },
  { path: "example.md", source: markdown('(doc sample "Example")') + "\r\n" + markdown("(sign demo sample)") },
];
