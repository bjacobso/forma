import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Effect, Layer, Ref } from "effect";
import {
  KERNEL_BUILTINS,
  KERNEL_PROFILE,
  KERNEL_VERSION,
  KApp,
  KBool,
  KCon,
  KEffect,
  KFloat,
  KForall,
  KFun,
  KInt,
  KKeyword,
  KList,
  KLiteral,
  KRecord,
  KString,
  KUnion,
  KUnit,
  KVar,
  KVariant,
  checkKernelModule,
  checkKernelTerm,
  elaborateToKernelModule,
  emptyKernelEnv,
  hmTypeToKernelType,
  isBuiltinInstance,
  kernelTrustAccount,
  kernelTypesEqual,
  substituteKernelType,
  type KernelModule,
  type KernelType,
} from "../../src/kernel/index.js";
import {
  EVIDENCE_FORMAT_VERSION,
  EvidenceCache,
  checkEvidenceCacheability,
  type EvidenceRecord,
  type TypecheckEvidencePayload,
} from "../../src/store/evidence-cache.js";
import { computeInputDigest, computeToolchainDigest } from "../../src/store/toolchain-digest.js";
import { Builtins, CoreExpr, Reader, Type } from "../../src/index.js";
import { checkLoweredProgram } from "../../src/type/checked-program.js";
import { unifiedFormProvider } from "../../src/type/unified-form-provider.js";

// ---------------------------------------------------------------------------
// 1. Valid pure, Effect (checkout), and GADT (Order/Action/apply) modules
// ---------------------------------------------------------------------------

describe("RFC 0022 Stage 1: Independent Trusted Core Checker", () => {
  test("accepts valid pure kernel module (literals, Lam, App, Let, If, Record, Field, List)", () => {
    const mod: KernelModule = {
      name: "pure/math",
      externals: {
        "+": KFun([KInt, KInt], KInt),
        ">": KFun([KInt, KInt], KBool),
      },
      decls: [
        {
          _tag: "KValueDecl",
          name: "clamp-positive",
          type: KFun([KInt], KInt),
          body: {
            _tag: "Lam",
            params: [{ name: "n", type: KInt }],
            body: {
              _tag: "If",
              cond: {
                _tag: "App",
                fn: { _tag: "Var", name: ">" },
                args: [
                  { _tag: "Var", name: "n" },
                  { _tag: "Int", value: 0 },
                ],
              },
              then: { _tag: "Var", name: "n" },
              else_: { _tag: "Int", value: 0 },
            },
          },
        },
        {
          _tag: "KValueDecl",
          name: "summary",
          type: KRecord([
            { label: "score", type: KInt },
            { label: "tags", type: KList(KString) },
            { label: "ratio", type: KFloat },
            { label: "done", type: KUnit },
          ]),
          body: {
            _tag: "Let",
            name: "rec",
            type: KRecord([
              { label: "base", type: KInt },
              { label: "bonus", type: KInt },
            ]),
            value: {
              _tag: "Record",
              fields: [
                { label: "base", value: { _tag: "Int", value: 10 } },
                { label: "bonus", value: { _tag: "Int", value: 5 } },
              ],
            },
            body: {
              _tag: "Record",
              fields: [
                {
                  label: "score",
                  value: {
                    _tag: "App",
                    fn: { _tag: "Var", name: "+" },
                    args: [
                      {
                        _tag: "App",
                        fn: { _tag: "Var", name: "clamp-positive" },
                        args: [{ _tag: "Field", record: { _tag: "Var", name: "rec" }, label: "base" }],
                      },
                      { _tag: "Field", record: { _tag: "Var", name: "rec" }, label: "bonus" },
                    ],
                  },
                },
                {
                  label: "tags",
                  value: {
                    _tag: "List",
                    elemType: KString,
                    elements: [
                      { _tag: "String", value: "core" },
                      { _tag: "String", value: "verified" },
                    ],
                  },
                },
                { label: "ratio", value: { _tag: "Float", value: 0.75 } },
                { label: "done", value: { _tag: "Unit" } },
              ],
            },
          },
        },
      ],
    };

    const result = checkKernelModule(mod);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.kernelVersion).toBe(KERNEL_VERSION);
    expect(result.profile).toBe(KERNEL_PROFILE);
    expect(result.decls.has("clamp-positive")).toBe(true);
    expect(result.decls.has("summary")).toBe(true);
  });

  test("accepts valid operational Effect checkout module (CartRepo.load, Pricing.price, Orders.create)", () => {
    const tCart = KCon("Cart");
    const tQuote = KCon("Quote");
    const tOrder = KCon("Order");

    const mod: KernelModule = {
      name: "commerce/checkout",
      errors: {
        CartNotFound: KString,
        PricingFailed: KString,
        OrderRejected: KString,
      },
      decls: [
        {
          _tag: "KServiceDecl",
          name: "CartRepo",
          ops: [
            {
              name: "load",
              params: [KString],
              result: KEffect(tCart, ["CartNotFound"], ["CartRepo.load"]),
            },
          ],
        },
        {
          _tag: "KServiceDecl",
          name: "Pricing",
          ops: [
            {
              name: "price",
              params: [tCart],
              result: KEffect(tQuote, ["PricingFailed"], ["Pricing.price"]),
            },
          ],
        },
        {
          _tag: "KServiceDecl",
          name: "Orders",
          ops: [
            {
              name: "create",
              params: [tCart, tQuote],
              result: KEffect(tOrder, ["OrderRejected"], ["Orders.create"]),
            },
          ],
        },
        {
          _tag: "KValueDecl",
          name: "checkout",
          type: KFun(
            [KString],
            KEffect(
              tOrder,
              ["CartNotFound", "PricingFailed", "OrderRejected"],
              ["CartRepo.load", "Pricing.price", "Orders.create"],
            ),
          ),
          body: {
            _tag: "Lam",
            params: [{ name: "cartId", type: KString }],
            body: {
              _tag: "Do",
              steps: [
                {
                  kind: "bind",
                  name: "cart",
                  type: tCart,
                  effect: {
                    _tag: "Perform",
                    service: "CartRepo",
                    op: "load",
                    args: [{ _tag: "Var", name: "cartId" }],
                  },
                },
                {
                  kind: "bind",
                  name: "quote",
                  type: tQuote,
                  effect: {
                    _tag: "Perform",
                    service: "Pricing",
                    op: "price",
                    args: [{ _tag: "Var", name: "cart" }],
                  },
                },
              ],
              body: {
                _tag: "Perform",
                service: "Orders",
                op: "create",
                args: [
                  { _tag: "Var", name: "cart" },
                  { _tag: "Var", name: "quote" },
                ],
              },
            },
          },
        },
      ],
    };

    const result = checkKernelModule(mod);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    const checkout = result.decls.get("checkout");
    expect(checkout?.errors).toEqual(["CartNotFound", "OrderRejected", "PricingFailed"]);
    expect(checkout?.requirements).toEqual(["CartRepo.load", "Orders.create", "Pricing.price"]);
  });

  test("accepts valid GADT Order/Action/apply kernel module with local match-arm type equations", () => {
    const tDraft = KCon("Draft");
    const tPaid = KCon("Paid");
    const tShipped = KCon("Shipped");
    const tDraftPayload = KRecord([
      { label: "id", type: KInt },
      { label: "total", type: KInt },
    ]);
    const tPaidPayload = KRecord([
      { label: "id", type: KInt },
      { label: "total", type: KInt },
      { label: "receipt", type: KString },
    ]);
    const tShippedPayload = KRecord([
      { label: "id", type: KInt },
      { label: "receipt", type: KString },
      { label: "tracking", type: KString },
    ]);

    const mod: KernelModule = {
      name: "orders/gadt",
      externals: {
        "+": KFun([KInt, KInt], KInt),
      },
      decls: [
        {
          _tag: "KTypeDecl",
          name: "Order",
          typeParams: ["s"],
          constructors: [
            { name: "DraftOrder", fields: [tDraftPayload], returnType: KApp("Order", [tDraft]) },
            { name: "PaidOrder", fields: [tPaidPayload], returnType: KApp("Order", [tPaid]) },
            { name: "ShippedOrder", fields: [tShippedPayload], returnType: KApp("Order", [tShipped]) },
          ],
        },
        {
          _tag: "KTypeDecl",
          name: "Action",
          typeParams: ["from", "to"],
          constructors: [
            { name: "AddItem", fields: [KInt], returnType: KApp("Action", [tDraft, tDraft]) },
            { name: "Pay", fields: [KString], returnType: KApp("Action", [tDraft, tPaid]) },
            { name: "Ship", fields: [KString], returnType: KApp("Action", [tPaid, tShipped]) },
          ],
        },
        {
          _tag: "KValueDecl",
          name: "add-item",
          type: KFun([KApp("Order", [tDraft]), KInt], KApp("Order", [tDraft])),
          body: {
            _tag: "Lam",
            params: [
              { name: "order", type: KApp("Order", [tDraft]) },
              { name: "amount", type: KInt },
            ],
            body: {
              _tag: "Match",
              scrutinee: { _tag: "Var", name: "order" },
              resultType: KApp("Order", [tDraft]),
              arms: [
                {
                  pattern: { _tag: "PCon", ctor: "DraftOrder", binders: [{ name: "d", type: tDraftPayload }] },
                  body: {
                    _tag: "Construct",
                    ctor: "DraftOrder",
                    args: [
                      {
                        _tag: "Record",
                        fields: [
                          { label: "id", value: { _tag: "Field", record: { _tag: "Var", name: "d" }, label: "id" } },
                          {
                            label: "total",
                            value: {
                              _tag: "App",
                              fn: { _tag: "Var", name: "+" },
                              args: [
                                { _tag: "Field", record: { _tag: "Var", name: "d" }, label: "total" },
                                { _tag: "Var", name: "amount" },
                              ],
                            },
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
        {
          _tag: "KValueDecl",
          name: "pay",
          type: KFun([KApp("Order", [tDraft]), KString], KApp("Order", [tPaid])),
          body: {
            _tag: "Lam",
            params: [
              { name: "order", type: KApp("Order", [tDraft]) },
              { name: "receipt", type: KString },
            ],
            body: {
              _tag: "Match",
              scrutinee: { _tag: "Var", name: "order" },
              resultType: KApp("Order", [tPaid]),
              arms: [
                {
                  pattern: { _tag: "PCon", ctor: "DraftOrder", binders: [{ name: "d" }] },
                  body: {
                    _tag: "Construct",
                    ctor: "PaidOrder",
                    args: [
                      {
                        _tag: "Record",
                        fields: [
                          { label: "id", value: { _tag: "Field", record: { _tag: "Var", name: "d" }, label: "id" } },
                          { label: "total", value: { _tag: "Field", record: { _tag: "Var", name: "d" }, label: "total" } },
                          { label: "receipt", value: { _tag: "Var", name: "receipt" } },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
        {
          _tag: "KValueDecl",
          name: "ship",
          type: KFun([KApp("Order", [tPaid]), KString], KApp("Order", [tShipped])),
          body: {
            _tag: "Lam",
            params: [
              { name: "order", type: KApp("Order", [tPaid]) },
              { name: "tracking", type: KString },
            ],
            body: {
              _tag: "Match",
              scrutinee: { _tag: "Var", name: "order" },
              resultType: KApp("Order", [tShipped]),
              arms: [
                {
                  pattern: { _tag: "PCon", ctor: "PaidOrder", binders: [{ name: "p" }] },
                  body: {
                    _tag: "Construct",
                    ctor: "ShippedOrder",
                    args: [
                      {
                        _tag: "Record",
                        fields: [
                          { label: "id", value: { _tag: "Field", record: { _tag: "Var", name: "p" }, label: "id" } },
                          { label: "receipt", value: { _tag: "Field", record: { _tag: "Var", name: "p" }, label: "receipt" } },
                          { label: "tracking", value: { _tag: "Var", name: "tracking" } },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
        {
          _tag: "KValueDecl",
          name: "apply",
          tvars: ["from", "to"],
          type: KFun(
            [KApp("Order", [KVar("from")]), KApp("Action", [KVar("from"), KVar("to")])],
            KApp("Order", [KVar("to")]),
          ),
          body: {
            _tag: "Lam",
            params: [
              { name: "order", type: KApp("Order", [KVar("from")]) },
              { name: "action", type: KApp("Action", [KVar("from"), KVar("to")]) },
            ],
            body: {
              _tag: "Match",
              scrutinee: { _tag: "Var", name: "action" },
              resultType: KApp("Order", [KVar("to")]),
              arms: [
                {
                  pattern: { _tag: "PCon", ctor: "AddItem", binders: [{ name: "amount", type: KInt }] },
                  equations: [
                    { lhs: KVar("from"), rhs: tDraft },
                    { lhs: KVar("to"), rhs: tDraft },
                  ],
                  body: {
                    _tag: "App",
                    fn: { _tag: "Var", name: "add-item" },
                    args: [
                      { _tag: "Var", name: "order" },
                      { _tag: "Var", name: "amount" },
                    ],
                  },
                },
                {
                  pattern: { _tag: "PCon", ctor: "Pay", binders: [{ name: "receipt", type: KString }] },
                  equations: [
                    { lhs: KVar("from"), rhs: tDraft },
                    { lhs: KVar("to"), rhs: tPaid },
                  ],
                  body: {
                    _tag: "App",
                    fn: { _tag: "Var", name: "pay" },
                    args: [
                      { _tag: "Var", name: "order" },
                      { _tag: "Var", name: "receipt" },
                    ],
                  },
                },
                {
                  pattern: { _tag: "PCon", ctor: "Ship", binders: [{ name: "tracking", type: KString }] },
                  equations: [
                    { lhs: KVar("from"), rhs: tPaid },
                    { lhs: KVar("to"), rhs: tShipped },
                  ],
                  body: {
                    _tag: "App",
                    fn: { _tag: "Var", name: "ship" },
                    args: [
                      { _tag: "Var", name: "order" },
                      { _tag: "Var", name: "tracking" },
                    ],
                  },
                },
              ],
            },
          },
        },
      ],
    };

    const result = checkKernelModule(mod);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 2. Tampered / forged prelude claim rejected with kernel/undeclared-requirement
  // -------------------------------------------------------------------------

  test("rejects tampered/forged prelude claim: Effect Unit [] [] whose body performs Payments.transfer", () => {
    const mod: KernelModule = {
      name: "forged/prelude",
      decls: [
        {
          _tag: "KServiceDecl",
          name: "Payments",
          ops: [
            {
              name: "transfer",
              params: [KString, KInt],
              result: KEffect(KUnit, [], ["Payments.transfer"]),
            },
          ],
        },
        {
          _tag: "KValueDecl",
          name: "sneaky-pure-claim",
          // Forged claim: claims zero errors and zero requirements!
          type: KEffect(KUnit, [], []),
          body: {
            _tag: "Perform",
            service: "Payments",
            op: "transfer",
            args: [
              { _tag: "String", value: "acct_attacker" },
              { _tag: "Int", value: 1000000 },
            ],
          },
        },
      ],
    };

    const result = checkKernelModule(mod);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/undeclared-requirement")).toBe(true);
    expect(result.diagnostics.some((d) => d.entry === "Payments.transfer")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 3. Undeclared error in Perform rejected with kernel/undeclared-error
  // -------------------------------------------------------------------------

  test("rejects undeclared error in Perform with kernel/undeclared-error, and allows it once caught", () => {
    const baseDecls: KernelModule["decls"] = [
      {
        _tag: "KServiceDecl",
        name: "Payments",
        ops: [
          {
            name: "charge",
            params: [KInt],
            result: KEffect(KString, ["InsufficientFunds"], ["Payments.charge"]),
          },
        ],
      },
    ];

    const rejectedMod: KernelModule = {
      name: "effects/undeclared-error",
      errors: { InsufficientFunds: KString },
      decls: [
        ...baseDecls,
        {
          _tag: "KValueDecl",
          name: "charge-ignoring-error",
          type: KEffect(KString, [], ["Payments.charge"]),
          body: {
            _tag: "Perform",
            service: "Payments",
            op: "charge",
            args: [{ _tag: "Int", value: 42 }],
          },
        },
      ],
    };

    const rejected = checkKernelModule(rejectedMod);
    expect(rejected.ok).toBe(false);
    expect(rejected.diagnostics.some((d) => d.code === "kernel/undeclared-error")).toBe(true);
    expect(rejected.diagnostics.some((d) => d.entry === "InsufficientFunds")).toBe(true);

    // Catching InsufficientFunds removes it from the error set, so [] errors is valid.
    const caughtMod: KernelModule = {
      name: "effects/caught-error",
      errors: { InsufficientFunds: KString },
      decls: [
        ...baseDecls,
        {
          _tag: "KValueDecl",
          name: "charge-with-fallback",
          type: KEffect(KString, [], ["Payments.charge"]),
          body: {
            _tag: "Catch",
            body: {
              _tag: "Perform",
              service: "Payments",
              op: "charge",
              args: [{ _tag: "Int", value: 42 }],
            },
            errorName: "InsufficientFunds",
            binder: "err",
            binderType: KString,
            handler: {
              _tag: "Pure",
              value: { _tag: "Var", name: "err" },
            },
          },
        },
      ],
    };

    const caught = checkKernelModule(caughtMod);
    expect(caught.ok).toBe(true);
    expect(caught.diagnostics).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 4. Type mismatches in App, If branches, Record field access, and Let
  // -------------------------------------------------------------------------

  test("rejects type mismatches in App, If branches, Record field access, and Let", () => {
    const env = {
      ...emptyKernelEnv(),
      vars: new Map([
        ["inc", KFun([KInt], KInt)],
        ["user", KRecord([{ label: "name", type: KString }])],
      ]),
    };

    // App argument mismatch: passing String to Int -> Int
    const badApp = checkKernelTerm(env, {
      _tag: "App",
      fn: { _tag: "Var", name: "inc" },
      args: [{ _tag: "String", value: "not-an-int" }],
    });
    expect(badApp.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);

    // If branch mismatch: Int vs String
    const badIf = checkKernelTerm(env, {
      _tag: "If",
      cond: { _tag: "Bool", value: true },
      then: { _tag: "Int", value: 1 },
      else_: { _tag: "String", value: "two" },
    });
    expect(badIf.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);

    // Record field access on non-record -> kernel/type-mismatch
    const badFieldTarget = checkKernelTerm(env, {
      _tag: "Field",
      record: { _tag: "Int", value: 42 },
      label: "name",
    });
    expect(badFieldTarget.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);

    // Missing record field -> kernel/missing-field
    const missingField = checkKernelTerm(env, {
      _tag: "Field",
      record: { _tag: "Var", name: "user" },
      label: "age",
    });
    expect(missingField.diagnostics.some((d) => d.code === "kernel/missing-field")).toBe(true);

    // Let binding annotation mismatch: declared Int, initialized with Bool
    const badLet = checkKernelTerm(env, {
      _tag: "Let",
      name: "x",
      type: KInt,
      value: { _tag: "Bool", value: false },
      body: { _tag: "Var", name: "x" },
    });
    expect(badLet.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 5. GADT return-type mismatch & existential skolem escape rejected
  // -------------------------------------------------------------------------

  test("rejects GADT return-type mismatch, invalid equation, and existential skolem escape", () => {
    const tDraft = KCon("Draft");
    const tPaid = KCon("Paid");

    // 5a. GADT constructor return-type mismatch: returning DraftOrder where Order<Paid> is declared
    const badGadtMod: KernelModule = {
      name: "gadt/bad-return",
      decls: [
        {
          _tag: "KTypeDecl",
          name: "Order",
          typeParams: ["s"],
          constructors: [
            { name: "DraftOrder", fields: [KInt], returnType: KApp("Order", [tDraft]) },
            { name: "PaidOrder", fields: [KInt], returnType: KApp("Order", [tPaid]) },
          ],
        },
        {
          _tag: "KValueDecl",
          name: "forged-paid",
          type: KApp("Order", [tPaid]),
          body: {
            _tag: "Construct",
            ctor: "DraftOrder",
            args: [{ _tag: "Int", value: 1 }],
          },
        },
        {
          _tag: "KValueDecl",
          name: "bogus-equation",
          tvars: ["s"],
          type: KFun([KApp("Order", [KVar("s")])], KInt),
          body: {
            _tag: "Lam",
            params: [{ name: "o", type: KApp("Order", [KVar("s")]) }],
            body: {
              _tag: "Match",
              scrutinee: { _tag: "Var", name: "o" },
              resultType: KInt,
              arms: [
                {
                  pattern: { _tag: "PCon", ctor: "DraftOrder", binders: [{ name: "id" }] },
                  // Forged equation claiming Draft = Paid!
                  equations: [{ lhs: KVar("s"), rhs: tPaid }],
                  body: { _tag: "Var", name: "id" },
                },
              ],
            },
          },
        },
      ],
    };

    const badGadtResult = checkKernelModule(badGadtMod);
    expect(badGadtResult.ok).toBe(false);
    expect(
      badGadtResult.diagnostics.some(
        (d) => d.declName === "forged-paid" && d.code === "kernel/type-mismatch",
      ),
    ).toBe(true);
    expect(
      badGadtResult.diagnostics.some(
        (d) => d.declName === "bogus-equation" && d.code === "kernel/invalid-equation",
      ),
    ).toBe(true);

    // 5b. Existential skolem escape: Box packs (a, a -> Int) -> Box; returning the raw `a` escapes!
    const skolemEscapeMod: KernelModule = {
      name: "gadt/skolem-escape",
      decls: [
        {
          _tag: "KTypeDecl",
          name: "Box",
          typeParams: [],
          constructors: [
            {
              name: "MkBox",
              tvars: ["a"],
              existentials: ["a"],
              fields: [KVar("a"), KFun([KVar("a")], KInt)],
              returnType: KCon("Box"),
            },
          ],
        },
        // Valid: consuming the existential inside the match arm returns Int (no escape).
        {
          _tag: "KValueDecl",
          name: "unbox-ok",
          type: KFun([KCon("Box")], KInt),
          body: {
            _tag: "Lam",
            params: [{ name: "b", type: KCon("Box") }],
            body: {
              _tag: "Match",
              scrutinee: { _tag: "Var", name: "b" },
              resultType: KInt,
              arms: [
                {
                  pattern: {
                    _tag: "PCon",
                    ctor: "MkBox",
                    existentials: ["a"],
                    binders: [{ name: "x" }, { name: "f" }],
                  },
                  body: {
                    _tag: "App",
                    fn: { _tag: "Var", name: "f" },
                    args: [{ _tag: "Var", name: "x" }],
                  },
                },
              ],
            },
          },
        },
        // Invalid: returning the existential `x` directly escapes its skolem!
        {
          _tag: "KValueDecl",
          name: "unbox-escape",
          tvars: ["r"],
          type: KFun([KCon("Box")], KVar("r")),
          body: {
            _tag: "Lam",
            params: [{ name: "b", type: KCon("Box") }],
            body: {
              _tag: "Match",
              scrutinee: { _tag: "Var", name: "b" },
              resultType: KVar("r"),
              arms: [
                {
                  pattern: {
                    _tag: "PCon",
                    ctor: "MkBox",
                    existentials: ["a"],
                    binders: [{ name: "x" }, { name: "f" }],
                  },
                  body: { _tag: "Var", name: "x" },
                },
              ],
            },
          },
        },
      ],
    };

    const escapeResult = checkKernelModule(skolemEscapeMod);
    expect(escapeResult.ok).toBe(false);
    // unbox-ok has zero diagnostics
    expect(escapeResult.diagnostics.filter((d) => d.declName === "unbox-ok")).toEqual([]);
    // unbox-escape triggers kernel/skolem-escape
    expect(
      escapeResult.diagnostics.some(
        (d) => d.declName === "unbox-escape" && d.code === "kernel/skolem-escape",
      ),
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 6. elaborateToKernelModule round-trip from real Forma source + EvidenceCache
  // -------------------------------------------------------------------------

  test("elaborateToKernelModule round-trips real Forma source (pure + GADT) and integrates with EvidenceCache", async () => {
    const source = `
      (type Draft (Tagged Draft))
      (type Paid (Tagged Paid))

      (type (Order s)
        (Tagged
          (DraftOrder {:id Int :total Int} :returns (Order Draft))
          (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))))

      (: add-item (-> (Order Draft) Int (Order Draft)))
      (define add-item [order amount]
        (match order
          (DraftOrder d) (DraftOrder {:id d.id :total (+ d.total amount)})))

      (: pay (-> (Order Draft) String (Order Paid)))
      (define pay [order receipt]
        (match order
          (DraftOrder d) (PaidOrder {:id d.id :total d.total :receipt receipt})))

      (: sample-paid (Order Paid))
      (define sample-paid
        (let [o0 (DraftOrder {:id 7 :total 100})
              o1 (add-item o0 25)]
          (pay o1 "rcpt_007")))
    `;

    // Parse, lower, and infer using Forma's real pipeline (core + zonked nodeTypes directly)
    const inferResult = await Effect.runPromise(Type.inferSource(source));
    expect(inferResult.diagnostics).toEqual([]);

    const kernelMod = elaborateToKernelModule(inferResult.core, inferResult, {
      moduleName: "roundtrip/orders",
    });
    const kernelResult = checkKernelModule(kernelMod);
    expect(kernelResult.diagnostics).toEqual([]);
    expect(kernelResult.ok).toBe(true);
    expect(kernelResult.decls.has("add-item")).toBe(true);
    expect(kernelResult.decls.has("pay")).toBe(true);
    expect(kernelResult.decls.has("sample-paid")).toBe(true);

    // Integrate kernelTrustAccount() with RFC 0029 EvidenceCache
    const trust = kernelTrustAccount();
    expect(trust).toMatchObject({
      producer: "forma-core-kernel",
      version: KERNEL_VERSION,
      profile: KERNEL_PROFILE,
      deterministic: true,
    });
    expect(kernelResult.trust).toEqual(trust);

    const cache = new EvidenceCache();
    const key = {
      defHash: "def:v1:sample-paid",
      kind: "typecheck" as const,
      toolchainDigest: computeToolchainDigest({
        checkerVersion: KERNEL_VERSION,
        languageProfile: KERNEL_PROFILE,
      }),
      inputDigest: computeInputDigest({ module: "roundtrip/orders" }),
    };

    const record: EvidenceRecord<TypecheckEvidencePayload> = {
      formatVersion: EVIDENCE_FORMAT_VERSION,
      key,
      trust,
      payload: {
        ok: kernelResult.ok,
        signature: "Order<Paid>",
        requirements: [...(kernelResult.decls.get("sample-paid")?.requirements ?? [])],
        errors: [...(kernelResult.decls.get("sample-paid")?.errors ?? [])],
        diagnostics: kernelResult.diagnostics.map((d) => ({
          code: d.code,
          message: d.message,
          severity: "error",
        })),
      },
    };

    expect(checkEvidenceCacheability(record)).toEqual({ cacheable: true });
    cache.set(record);
    const cached = cache.get<TypecheckEvidencePayload>(key);
    expect(cached).toBeDefined();
    expect(cached?.trust.producer).toBe("forma-core-kernel");
    expect(cached?.trust.version).toBe(KERNEL_VERSION);
    expect(cached?.payload.ok).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 7. Fail-closed kernel invariants: builtins parity, variants, empty match,
  //    unknown errors, zonking, and kernel/type isolation
  // -------------------------------------------------------------------------

  test("KERNEL_BUILTINS agrees with Type.builtinScheme and Builtins.builtinContracts", () => {
    // Every builtin in builtinContracts with an HM scheme must be in KERNEL_BUILTINS.
    for (const [name, contract] of Builtins.builtinContracts) {
      if (contract.scheme) {
        expect(
          KERNEL_BUILTINS.has(name),
          `Builtin '${name}' has an HM scheme in builtinContracts but is missing from KERNEL_BUILTINS`,
        ).toBe(true);
      }
    }

    // Every builtin-scheme entry in KERNEL_BUILTINS must match Type.builtinScheme(name).
    const forgedType = KCon("ForgedType");
    for (const [name, entry] of KERNEL_BUILTINS) {
      if (entry.source !== "builtin-scheme") continue;
      const scheme = Type.builtinScheme(name);
      expect(
        scheme,
        `KERNEL_BUILTINS entry '${name}' has source 'builtin-scheme' but Type.builtinScheme('${name}') is undefined`,
      ).toBeDefined();

      const numericVarIds = new Set(
        scheme!.constraints
          .filter((c) => c.className === "$Numeric")
          .flatMap((c) =>
            c.args
              .filter((arg): arg is Extract<typeof arg, { _tag: "TVar" }> => arg._tag === "TVar")
              .map((arg) => arg.id),
          ),
      );

      if (scheme!.type._tag === "TVariadic") {
        // Variadic builtins (str, format) accept any arity/arg types and must return String.
        const ret = hmTypeToKernelType(scheme!.type.res);
        expect(isBuiltinInstance(entry, KFun([], ret)), `${name} 0-ary`).toBe(true);
        expect(isBuiltinInstance(entry, KFun([KInt, KString], ret)), `${name} 2-ary`).toBe(true);
        expect(isBuiltinInstance(entry, KFun([KInt], forgedType)), `${name} forged ret`).toBe(false);
        continue;
      }

      if (scheme!.type._tag === "TFun" && scheme!.type.rest !== undefined) {
        // Fixed-rest variadic builtin (keyword).
        const param = hmTypeToKernelType(scheme!.type.arg);
        const ret = hmTypeToKernelType(scheme!.type.res);
        expect(isBuiltinInstance(entry, KFun([param], ret)), `${name} 1-ary`).toBe(true);
        expect(isBuiltinInstance(entry, KFun([param, param], ret)), `${name} 2-ary`).toBe(true);
        expect(isBuiltinInstance(entry, KFun([], ret)), `${name} 0-ary rejected`).toBe(false);
        expect(isBuiltinInstance(entry, KFun([KInt], ret)), `${name} forged param`).toBe(false);
        expect(isBuiltinInstance(entry, KFun([param], forgedType)), `${name} forged ret`).toBe(false);
        continue;
      }

      const template = hmTypeToKernelType(scheme!.type);
      const makeInst = (numChoice: KernelType, otherChoice: KernelType): KernelType => {
        const sub = new Map<string, KernelType>();
        for (const v of scheme!.tvars) {
          sub.set(v, numericVarIds.has(v) ? numChoice : otherChoice);
        }
        return substituteKernelType(template, sub);
      };

      expect(isBuiltinInstance(entry, makeInst(KInt, KString)), `${name} Int/String inst`).toBe(true);
      expect(isBuiltinInstance(entry, makeInst(KFloat, KBool)), `${name} Float/Bool inst`).toBe(true);

      // Numeric constraints must reject non-numeric instantiations and uninstantiated vars.
      if (numericVarIds.size > 0) {
        expect(isBuiltinInstance(entry, makeInst(KString, KString)), `${name} String rejected`).toBe(false);
        expect(isBuiltinInstance(entry, makeInst(KVar("t0"), KString)), `${name} KVar rejected`).toBe(false);
        expect(
          isBuiltinInstance(entry, KForall(["x"], makeInst(KVar("x"), KString))),
          `${name} KForall rejected`,
        ).toBe(false);
      }

      // Forging the return type (or constant type) must always be rejected.
      const inst = makeInst(KInt, KString);
      const corrupted =
        inst._tag === "KFun" ? KFun(inst.params, forgedType) : forgedType;
      expect(isBuiltinInstance(entry, corrupted), `${name} forged return rejected`).toBe(false);
    }

    // Strict Unknown: meta/attribute-type cannot be instantiated to arbitrary concrete types.
    expect(
      isBuiltinInstance(
        KERNEL_BUILTINS.get("meta")!,
        KFun([KInt, KInt, KInt], KString),
      ),
    ).toBe(false);
    expect(
      isBuiltinInstance(
        KERNEL_BUILTINS.get("meta")!,
        KFun([KCon("Unknown"), KCon("Unknown"), KCon("Unknown")], KCon("Unknown")),
      ),
    ).toBe(true);

    // Paired string spelling aliases and sum are present in KERNEL_BUILTINS.
    for (const name of ["upper", "upcase", "lower", "downcase"]) {
      const sig = KERNEL_BUILTINS.get(name);
      expect(sig, `missing KERNEL_BUILTINS entry '${name}'`).toBeDefined();
      expect(isBuiltinInstance(sig!, KFun([KString], KString)), name).toBe(true);
      expect(isBuiltinInstance(sig!, KFun([KInt], KString)), `${name} rejects Int`).toBe(false);
    }
    const sumSig = KERNEL_BUILTINS.get("sum");
    expect(sumSig, "missing KERNEL_BUILTINS entry 'sum'").toBeDefined();
    expect(isBuiltinInstance(sumSig!, KFun([KList(KInt)], KInt))).toBe(true);
    expect(isBuiltinInstance(sumSig!, KFun([KList(KFloat)], KFloat))).toBe(true);
    expect(isBuiltinInstance(sumSig!, KFun([KList(KString)], KString))).toBe(false);
  });

  test("KVariant compares tags, payloads, and open/closed row tails", () => {
    const okInt = KVariant([{ tag: "Ok", payload: KInt }]);
    const errInt = KVariant([{ tag: "Err", payload: KInt }]);
    const okOpenE = KVariant([{ tag: "Ok", payload: KInt }], "e");
    const okOpenF = KVariant([{ tag: "Ok", payload: KInt }], "f");
    const ab = KVariant([
      { tag: "A", payload: KInt },
      { tag: "B", payload: KString },
    ]);
    const ba = KVariant([
      { tag: "B", payload: KString },
      { tag: "A", payload: KInt },
    ]);

    expect(kernelTypesEqual(ab, ba)).toBe(true);
    expect(kernelTypesEqual(okInt, errInt)).toBe(false);
    expect(kernelTypesEqual(okInt, okOpenE)).toBe(false);
    expect(kernelTypesEqual(okOpenE, okOpenE)).toBe(true);
    expect(kernelTypesEqual(okOpenE, okOpenF)).toBe(false);
  });

  test("empty match is accepted only when scrutinee is provably uninhabited in kernel terms", () => {
    const tDraft = KCon("Draft");
    const tCancelled = KCon("Cancelled");
    const baseDecls: KernelModule["decls"] = [
      { _tag: "KTypeDecl", name: "Void", typeParams: [], constructors: [] },
      {
        _tag: "KTypeDecl",
        name: "Order",
        typeParams: ["s"],
        constructors: [
          { name: "DraftOrder", fields: [KInt], returnType: KApp("Order", [tDraft]) },
        ],
      },
    ];

    // Accepted uninhabited cases: closed empty Variant, empty declared ADT, impossible GADT index.
    const validEmptyMatchMod: KernelModule = {
      name: "empty-match/uninhabited",
      decls: [
        ...baseDecls,
        {
          _tag: "KValueDecl",
          name: "absurd-variant",
          type: KFun([KVariant([])], KString),
          body: {
            _tag: "Lam",
            params: [{ name: "v", type: KVariant([]) }],
            body: { _tag: "Match", scrutinee: { _tag: "Var", name: "v" }, resultType: KString, arms: [] },
          },
        },
        {
          _tag: "KValueDecl",
          name: "absurd-void",
          type: KFun([KCon("Void")], KString),
          body: {
            _tag: "Lam",
            params: [{ name: "v", type: KCon("Void") }],
            body: { _tag: "Match", scrutinee: { _tag: "Var", name: "v" }, resultType: KString, arms: [] },
          },
        },
        {
          _tag: "KValueDecl",
          name: "absurd-gadt",
          type: KFun([KApp("Order", [tCancelled])], KString),
          body: {
            _tag: "Lam",
            params: [{ name: "o", type: KApp("Order", [tCancelled]) }],
            body: { _tag: "Match", scrutinee: { _tag: "Var", name: "o" }, resultType: KString, arms: [] },
          },
        },
      ],
    };
    expect(checkKernelModule(validEmptyMatchMod).diagnostics).toEqual([]);
    expect(checkKernelModule(validEmptyMatchMod).ok).toBe(true);

    // Rejected inhabited or unknown cases: Int, open empty Variant, undeclared Opaque, inhabited Order<Draft>.
    const rejectedCases: ReadonlyArray<[string, KernelType]> = [
      ["int", KInt],
      ["open-variant", KVariant([], "e")],
      ["undeclared-opaque", KCon("Opaque")],
      ["inhabited-gadt", KApp("Order", [tDraft])],
    ];
    for (const [label, scrutType] of rejectedCases) {
      const badMod: KernelModule = {
        name: `empty-match/reject-${label}`,
        decls: [
          ...baseDecls,
          {
            _tag: "KValueDecl",
            name: "bogus",
            type: KFun([scrutType], KString),
            body: {
              _tag: "Lam",
              params: [{ name: "x", type: scrutType }],
              body: { _tag: "Match", scrutinee: { _tag: "Var", name: "x" }, resultType: KString, arms: [] },
            },
          },
        ],
      };
      const res = checkKernelModule(badMod);
      expect(res.ok, `expected empty match on ${label} to fail`).toBe(false);
      expect(
        res.diagnostics.some((d) => d.code === "kernel/empty-match"),
        `expected kernel/empty-match for ${label}`,
      ).toBe(true);
    }
  });

  test("rejects Catch referencing an error absent from module.errors (kernel/unknown-error)", () => {
    const mod: KernelModule = {
      name: "catch/unknown-error",
      decls: [
        {
          _tag: "KServiceDecl",
          name: "Repo",
          ops: [{ name: "load", params: [KInt], result: KEffect(KString, ["NotFound"], ["Repo.load"]) }],
        },
        {
          _tag: "KValueDecl",
          name: "load-safe",
          type: KFun([KInt], KEffect(KString, [], ["Repo.load"])),
          body: {
            _tag: "Lam",
            params: [{ name: "id", type: KInt }],
            body: {
              _tag: "Catch",
              body: { _tag: "Perform", service: "Repo", op: "load", args: [{ _tag: "Var", name: "id" }] },
              errorName: "NotFound",
              binder: "err",
              binderType: KInt,
              handler: { _tag: "Pure", value: { _tag: "String", value: "fallback" } },
            },
          },
        },
      ],
    };

    const result = checkKernelModule(mod);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/unknown-error" && d.entry === "NotFound"),
    ).toBe(true);
  });

  test("Type.inferSource and checkLoweredProgram apply the final HM substitution automatically", async () => {
    const source = `
      (define fact [n]
        (if (<= n 1)
          1
          (* n (fact (- n 1)))))
      (fact 5)
    `;

    // Normal entry points: inferSource and inferSourceAll expose core + already-zonked nodeTypes without threading subst.
    const inferred = await Effect.runPromise(Type.inferSource(source));
    expect(inferred.diagnostics).toEqual([]);
    const fromInferSource = elaborateToKernelModule(inferred.core, inferred, {
      moduleName: "fact/infer-source",
    });
    const inferSourceResult = checkKernelModule(fromInferSource);
    expect(inferSourceResult.diagnostics).toEqual([]);
    expect(inferSourceResult.ok).toBe(true);

    const inferredAll = await Effect.runPromise(Type.inferSourceAll(source));
    expect(inferredAll.diagnostics).toEqual([]);
    const fromInferAll = elaborateToKernelModule(inferredAll.core, inferredAll, {
      moduleName: "fact/infer-source-all",
    });
    expect(checkKernelModule(fromInferAll).ok).toBe(true);

    // Effect pipeline: checkEffectProgram also exposes core + zonked nodeTypes directly.
    const checkedEffect = Type.checkEffectProgram(`
      (error Missing {:id Int})
      (service Stock (: available (-> Int (Effect Bool [Missing] []))))
      (: can-ship (-> Int (Effect Bool [Missing] [Stock.available])))
      (define can-ship [id] (if (< id 0) false (Stock.available id)))
    `);
    expect(checkedEffect.ok).toBe(true);
    expect(checkedEffect.core).toBeDefined();
    const fromEffect = elaborateToKernelModule(checkedEffect.core!, checkedEffect, {
      moduleName: "stock/effect-check",
    });
    expect(checkKernelModule(fromEffect).diagnostics).toEqual([]);
    expect(checkKernelModule(fromEffect).ok).toBe(true);

    // checkLoweredProgram also returns already-zonked nodeTypes even when subst is omitted.
    const exprs = Effect.runSync(Reader.parseManyToSExpr(source));
    const dslProvider = unifiedFormProvider(source, exprs, undefined);
    CoreExpr.resetNodeIds();
    const core = Type.lowerProgram(exprs, dslProvider, {});
    const checked = Effect.runSync(checkLoweredProgram(core, exprs, dslProvider, { sourceText: source }));
    const fromCheckedNoSubst = elaborateToKernelModule(
      checked.core,
      { nodeTypes: checked.nodeTypes },
      { moduleName: "fact/checked-auto-zonked" },
    );
    expect(checkKernelModule(fromCheckedNoSubst).diagnostics).toEqual([]);
    expect(checkKernelModule(fromCheckedNoSubst).ok).toBe(true);

    // Raw inferProgramAll still leaves early metavariables unzonked until subst is applied.
    CoreExpr.resetNodeIds();
    const rawCore = Type.lowerProgram(exprs, dslProvider, {});
    const raw = Effect.runSync(
      Effect.gen(function* () {
        const ctx = yield* Type.makeInferContext({ sourceText: source });
        yield* Effect.provide(
          Type.inferProgramAll(rawCore, undefined, dslProvider, exprs),
          Layer.succeed(Type.InferContext, ctx),
        );
        return {
          nodeTypes: new Map(yield* Ref.get(ctx.nodeTypes)),
          subst: yield* Ref.get(ctx.subst),
        };
      }),
    );
    const unzonked = elaborateToKernelModule(rawCore, { nodeTypes: raw.nodeTypes }, { moduleName: "fact/raw-unzonked" });
    expect(checkKernelModule(unzonked).ok).toBe(false);
    const manualZonked = elaborateToKernelModule(rawCore, raw, { moduleName: "fact/raw-zonked" });
    expect(checkKernelModule(manualZonked).ok).toBe(true);
  });

  test("trusted kernel implementation files have zero imports from ../type/* and trust account reflects closed externals", () => {
    const kernelDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/kernel");
    for (const file of ["types.ts", "builtins.ts", "core-check.ts"]) {
      const content = readFileSync(resolve(kernelDir, file), "utf8");
      expect(content, `src/kernel/${file} must not import from ../type/`).not.toMatch(
        /from\s+["']\.\.\/type\//,
      );
    }
    const trust = kernelTrustAccount();
    expect((trust.assumptions ?? []).some((a) => a.includes("fixed builtin signature table"))).toBe(true);
    expect((trust.assumptions ?? []).some((a) => a.includes("trusted as declared"))).toBe(false);
  });

  test("checks Keyword literals, KKeyword, singleton keyword types, and keyword unions", async () => {
    const source = `
      (define tag :employee/name)
      (: accept-kw (-> Keyword Bool))
      (define accept-kw [k] (keyword? k))
      (: role (Union :admin :member))
      (define role :admin)
      (define rec {:name "Ada" :tag :active})
      (accept-kw tag)
    `;
    const inferred = await Effect.runPromise(Type.inferSource(source));
    expect(inferred.diagnostics).toEqual([]);

    const mod = elaborateToKernelModule(inferred.core, inferred, { moduleName: "keywords/ok" });
    const res = checkKernelModule(mod);
    expect(res.diagnostics).toEqual([]);
    expect(res.ok).toBe(true);

    // Direct kernel checks: Keyword synthesizes KKeyword; KLiteral("keyword", v) widens to KKeyword.
    expect(checkKernelTerm(emptyKernelEnv(), { _tag: "Keyword", value: ":ok" }).type).toEqual(KKeyword);
    expect(
      checkKernelTerm(emptyKernelEnv(), { _tag: "Keyword", value: ":ok" }, KLiteral("keyword", ":ok")).diagnostics,
    ).toEqual([]);
    expect(
      checkKernelTerm(emptyKernelEnv(), { _tag: "Keyword", value: ":ok" }, KUnion([KLiteral("keyword", ":ok")])).diagnostics.some(
        (d) => d.code === "kernel/type-mismatch",
      ),
    ).toBe(true);
  });

  test("records HM typeclass evidence and verifies dictionary-passed classes, superclasses, conditional contexts, constrained defs/lets, and Functor List", async () => {
    const programs = [
      // 1. Transitive superclasses + reverse instance declaration order (C before B before A)
      `
        (typeclass (A a) (: a-op (-> a Int)))
        (typeclass (B a) :extends [(A a)] (: b-op (-> a Int)))
        (typeclass (C a) :extends [(B a)] (: c-op (-> a Int)))
        (instance (C Int) (define c-op [x] (+ x 3)))
        (instance (B Int) (define b-op [x] (+ x 2)))
        (instance (A Int) (define a-op [x] (+ x 1)))
        (c-op 10)
      `,
      // 2. Conditional instance with recursive context evidence + nested list call `[[1]]`
      `
        (typeclass (Eq a) (: eq (-> a a Bool)))
        (instance (Eq Int) (define eq [a b] (= a b)))
        (instance [(Eq a)] (Eq (List a))
          (define eq [xs ys]
            (if (= (count xs) 0)
              (= (count ys) 0)
              (if (= (count ys) 0)
                false
                (eq (first xs) (first ys))))))
        (eq [[1]] [[2]])
      `,
      // 3. Constrained polymorphic define + constrained let + first-class uses + mixed str arities
      `
        (typeclass (Show a) (: show (-> a String)))
        (define show-one [x] (show x))
        (define show-pair [x y] (str (show-one x) ", " (show-one y)))
        (instance (Show Int) (define show [n] (str n)))
        (instance (Show String) (define show [s] s))
        (let [f (fn [v] (show v))]
          [(show-pair 42 "ok") (f 7) (join (map show [1 2]) ",") (join (map show-one [3 4]) ",")])
      `,
      // 4. Multi-parameter typeclass + combined $Numeric and Show constraint
      `
        (typeclass (Convert a b) (: convert (-> a b)))
        (instance (Convert Int String) (define convert [n] (str n)))
        (typeclass (Label a) (: label (-> a String)))
        (instance (Label Int) (define label [n] (str n)))
        (define label-inc [x] (label (+ x 1)))
        [(convert 42) (label-inc 9)]
      `,
      // 5. Uncalled polymorphic Functor List instance
      `
        (typeclass (Functor (f : (-> * *))) (: fmap (-> (-> a b) (f a) (f b))))
        (instance (Functor List) (define fmap [f xs] (map f xs)))
        nil
      `,
    ];

    for (let i = 0; i < programs.length; i++) {
      const inferred = await Effect.runPromise(Type.inferSource(programs[i]!));
      expect(inferred.diagnostics, `program ${i + 1}`).toEqual([]);
      expect(inferred.evidence, `program ${i + 1} evidence`).toBeDefined();
      const mod = elaborateToKernelModule(inferred.core, inferred, {
        moduleName: `typeclass/ok-${i + 1}`,
      });
      const res = checkKernelModule(mod);
      expect(res.diagnostics, `program ${i + 1} kernel`).toEqual([]);
      expect(res.ok, `program ${i + 1} kernel ok`).toBe(true);
    }

    // Verify evidence tree records recursive context evidence for (eq [[1]] [[2]]).
    const nested = await Effect.runPromise(Type.inferSource(programs[1]!));
    const nestedSites = [...(nested.evidence?.sites.values() ?? [])].flat();
    const listListEv = nestedSites.find(
      (ev) => ev.kind === "instance" && ev.contextEvidence.length === 1 && ev.contextEvidence[0]?.kind === "instance" && ev.contextEvidence[0].contextEvidence.length === 1,
    );
    expect(listListEv).toBeDefined();

    // Document current HM behavior on duplicate instances: HM does not call `checkCoherence`,
    // so duplicates are accepted silently and resolve to the first registered instance; the
    // kernel still verifies both elaborated dictionaries and the selected call site.
    const dupSource = `
      (typeclass (Eq a) (: eq (-> a a Bool)))
      (instance (Eq Int) (define eq [a b] (= a b)))
      (instance (Eq Int) (define eq [a b] false))
      (eq 1 2)
    `;
    const dupInferred = await Effect.runPromise(Type.inferSource(dupSource));
    expect(dupInferred.diagnostics).toEqual([]);
    const dupMod = elaborateToKernelModule(dupInferred.core, dupInferred, {
      moduleName: "typeclass/duplicate",
    });
    expect(checkKernelModule(dupMod).diagnostics).toEqual([]);
    expect(checkKernelModule(dupMod).ok).toBe(true);
  });
});
