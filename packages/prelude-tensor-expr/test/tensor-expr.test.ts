import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { checkPrelude } from "@forma-language/core/preludes";
import {
  broadcastShapes,
  defaultTensorExprPreludeSource,
  evaluateTensorFn,
  generateTensorProgram,
  type CheckedTensorFn,
} from "../src/index.js";

const linearExample = readFileSync(
  new URL("../../../examples/tensor-expr/linear.lisp", import.meta.url),
  "utf8",
);
const preludeFile = readFileSync(
  new URL("../src/prelude.lisp", import.meta.url),
  "utf8",
);

function requireFn(source: string, fnName: string): CheckedTensorFn {
  const result = generateTensorProgram(source);
  expect(result.diagnostics).toEqual([]);
  expect(result.ok).toBe(true);
  const fn = result.functions.find((f) => f.name === fnName);
  expect(fn).toBeDefined();
  return fn!;
}

describe("TensorExpr prelude and browser safety", () => {
  test("src/tensor-expr.ts and src/prelude-source.ts have zero node:* imports", () => {
    for (const rel of ["../src/tensor-expr.ts", "../src/prelude-source.ts", "../src/layer.ts", "../src/index.ts"]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(src).not.toMatch(/from\s+["']node:/);
      expect(src).not.toMatch(/import\s+["']node:/);
    }
  });

  test("src/prelude.lisp matches embedded browser prelude and passes checkPrelude", () => {
    expect(preludeFile).toBe(defaultTensorExprPreludeSource);
    const checked = checkPrelude([{ sourceId: "src/prelude.lisp", source: preludeFile }]);
    expect(checked.ok, JSON.stringify(checked.diagnostics)).toBe(true);
    expect(checked.forms).toBe(1);
    expect(checked.examples).toBe(1);
  });
});

describe("TensorExpr static shape and dtype checker", () => {
  test("compiles examples/tensor-expr/linear.lisp with symbolic batch dims and broadcasting", () => {
    const result = generateTensorProgram(linearExample, { sourceId: "linear.lisp" });
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.functions.map((f) => f.name)).toEqual(["linear", "mlp", "mse-loss"]);

    expect(result.functions[0]!.outputType).toEqual({ shape: ["B", 3], dtype: "f32" });
    expect(result.functions[1]!.outputType).toEqual({ shape: ["B", 2], dtype: "f32" });
    expect(result.functions[2]!.outputType).toEqual({ shape: [], dtype: "f32" });
  });

  test("broadcastShapes handles concrete dims, symbolic dims, and 1-expansion", () => {
    expect(broadcastShapes(["B", 4], [4])).toEqual(["B", 4]);
    expect(broadcastShapes([3, 1], [1, 4])).toEqual([3, 4]);
    expect(broadcastShapes(["B", 1, 4], ["B", 3, 1])).toEqual(["B", 3, 4]);
    expect(broadcastShapes(["B", 4], [])).toEqual(["B", 4]);
    expect(broadcastShapes(["B", 4], ["C", 4])).toBeUndefined();
    expect(broadcastShapes([3, 4], [5])).toBeUndefined();
  });

  test("supports batched matmul, 1D dot/matvec, reshape with -1, transpose, reductions, and const", () => {
    const program = `
      (tensor-fn batched-mm
        {:a {:shape [:B 1 2 3] :dtype :f64}
         :b {:shape [4 3 5] :dtype :f64}}
        (matmul a b))

      (tensor-fn dot-vec
        {:u {:shape [:D] :dtype :f32}
         :v {:shape [:D] :dtype :f32}}
        (matmul u v))

      (tensor-fn reshape-infer
        {:x {:shape [:B 2 3] :dtype :bf16}}
        (reshape x [:B -1]))

      (tensor-fn transpose-and-reduce
        {:x {:shape [:B 3 4] :dtype :f32}}
        (sum (transpose x 1 2) :axis -1 :keepdim true))

      (tensor-fn int-const
        {:x {:shape [2 2] :dtype :i32}}
        (add x (const [[1 2] [3 4]] :dtype :i32)))
    `;
    const result = generateTensorProgram(program);
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
    const byName = new Map(result.functions.map((f) => [f.name, f.outputType]));
    expect(byName.get("batched-mm")).toEqual({ shape: ["B", 4, 2, 5], dtype: "f64" });
    expect(byName.get("dot-vec")).toEqual({ shape: [], dtype: "f32" });
    expect(byName.get("reshape-infer")).toEqual({ shape: ["B", 6], dtype: "bf16" });
    expect(byName.get("transpose-and-reduce")).toEqual({ shape: ["B", 4, 1], dtype: "f32" });
    expect(byName.get("int-const")).toEqual({ shape: [2, 2], dtype: "i32" });
  });

  test.each([
    {
      reason: "matmul concrete inner dim mismatch",
      program: `(tensor-fn bad {:x {:shape [:B 4] :dtype :f32} :w {:shape [5 3] :dtype :f32}} (matmul x w))`,
      code: "tensor/matmul-shape",
      slice: "(matmul x w)",
    },
    {
      reason: "matmul symbolic inner dim mismatch",
      program: `(tensor-fn bad {:x {:shape [:B :K] :dtype :f32} :w {:shape [:M 3] :dtype :f32}} (matmul x w))`,
      code: "tensor/matmul-shape",
      slice: "(matmul x w)",
    },
    {
      reason: "broadcast shape mismatch",
      program: `(tensor-fn bad {:x {:shape [:B 4] :dtype :f32} :b {:shape [5] :dtype :f32}} (add x b))`,
      code: "tensor/broadcast-mismatch",
      slice: "(add x b)",
    },
    {
      reason: "symbolic broadcast dim mismatch",
      program: `(tensor-fn bad {:x {:shape [:B 4] :dtype :f32} :y {:shape [:C 4] :dtype :f32}} (add x y))`,
      code: "tensor/broadcast-mismatch",
      slice: "(add x y)",
    },
    {
      reason: "dtype mismatch in binary op",
      program: `(tensor-fn bad {:x {:shape [2 2] :dtype :f32} :y {:shape [2 2] :dtype :f64}} (mul x y))`,
      code: "tensor/dtype-mismatch",
      slice: "(mul x y)",
    },
    {
      reason: "dtype mismatch in matmul",
      program: `(tensor-fn bad {:x {:shape [2 3] :dtype :f32} :w {:shape [3 4] :dtype :bf16}} (matmul x w))`,
      code: "tensor/dtype-mismatch",
      slice: "(matmul x w)",
    },
    {
      reason: "mean on integer tensor",
      program: `(tensor-fn bad {:x {:shape [4] :dtype :i32}} (mean x))`,
      code: "tensor/dtype-unsupported",
      slice: "(mean x)",
    },
    {
      reason: "exp on integer tensor",
      program: `(tensor-fn bad {:x {:shape [4] :dtype :i32}} (exp x))`,
      code: "tensor/dtype-unsupported",
      slice: "(exp x)",
    },
    {
      reason: "reshape incompatible concrete dims",
      program: `(tensor-fn bad {:x {:shape [:B 4] :dtype :f32}} (reshape x [:B 5]))`,
      code: "tensor/reshape-incompatible",
      slice: "[:B 5]",
    },
    {
      reason: "reshape incompatible symbolic dims",
      program: `(tensor-fn bad {:x {:shape [:B 4] :dtype :f32}} (reshape x [:C 4]))`,
      code: "tensor/reshape-incompatible",
      slice: "[:C 4]",
    },
    {
      reason: "reduction axis out of bounds",
      program: `(tensor-fn bad {:x {:shape [2 3] :dtype :f32}} (sum x :axis 2))`,
      code: "tensor/axis-out-of-bounds",
      slice: "2",
    },
    {
      reason: "transpose axis out of bounds",
      program: `(tensor-fn bad {:x {:shape [2 3] :dtype :f32}} (transpose x 0 5))`,
      code: "tensor/axis-out-of-bounds",
      slice: "5",
    },
    {
      reason: "unbound tensor symbol",
      program: `(tensor-fn bad {:x {:shape [2] :dtype :f32}} (add x missing))`,
      code: "tensor/unbound-symbol",
      slice: "missing",
    },
    {
      reason: "ragged const literal",
      program: `(tensor-fn bad {:x {:shape [2 2] :dtype :f32}} (add x (const [[1 2] [3]])))`,
      code: "tensor/const-ragged",
      slice: "[3]",
    },
    {
      reason: "unknown operator",
      program: `(tensor-fn bad {:x {:shape [2] :dtype :f32}} (softmax x))`,
      code: "tensor/unknown-op",
      slice: "softmax",
    },
    {
      reason: "invalid dtype",
      program: `(tensor-fn bad {:x {:shape [2] :dtype :u8}} x)`,
      code: "tensor/invalid-dtype",
      slice: ":u8",
    },
    {
      reason: "stray top-level form",
      program: `(tensor-fn ok {:x {:shape [2] :dtype :f32}} x)\n(stray 123)`,
      code: "tensor/top-level-form",
      slice: "(stray 123)",
    },
  ])("reports $reason with author-anchored span", ({ program, code, slice }) => {
    const result = generateTensorProgram(program, { sourceId: "bad.lisp" });
    expect(result.ok).toBe(false);
    expect(result.code).toBeUndefined();
    const diag = result.diagnostics.find((d) => d.code === code);
    expect(diag, JSON.stringify(result.diagnostics)).toBeDefined();
    expect(diag!.span?.sourceId).toBe("bad.lisp");
    expect(program.slice(diag!.span!.startOffset, diag!.span!.endOffset)).toBe(slice);
  });
});

describe("TensorExpr pure reference evaluator", () => {
  test("evaluates linear from examples/tensor-expr/linear.lisp", () => {
    const fn = requireFn(linearExample, "linear");
    const out = evaluateTensorFn(fn, {
      x: [
        [1, -2, 3, 0],
        [0, 1, -1, 2],
      ],
      w: [
        [1, 0, -1],
        [0, 1, 1],
        [1, -1, 0],
        [2, 1, -1],
      ],
      b: [0.5, -1, 2],
    });
    // Row 0: x@w = [1+0+3+0, 0-2-3+0, -1-2+0+0] = [4, -5, -3]; + b = [4.5, -6, -1]; relu = [4.5, 0, 0]
    // Row 1: x@w = [0+0-1+4, 0+1+1+2, 0+1+0-2] = [3, 4, -1]; + b = [3.5, 3, 1]; relu = [3.5, 3, 1]
    expect(out.shape).toEqual([2, 3]);
    expect(out.dtype).toBe("f32");
    expect(out.value).toEqual([
      [4.5, 0, 0],
      [3.5, 3, 1],
    ]);
  });

  test("evaluates mse-loss from examples/tensor-expr/linear.lisp", () => {
    const fn = requireFn(linearExample, "mse-loss");
    const out = evaluateTensorFn(fn, {
      pred: [
        [3, 1],
        [2, 4],
      ],
      target: [
        [1, 1],
        [0, 2],
      ],
    });
    // diff = [[2, 0], [2, 2]], diff^2 = [[4, 0], [4, 4]], mean = 12 / 4 = 3
    expect(out.shape).toEqual([]);
    expect(out.value).toBe(3);
  });

  test("evaluates broadcasting, reductions, reshape, transpose, const, and unary ops", () => {
    const program = `
      (tensor-fn bcast
        {:a {:shape [2 1] :dtype :f32}
         :b {:shape [1 3] :dtype :f32}}
        (add (mul a b) (const 1)))

      (tensor-fn axis-reduce
        {:x {:shape [2 3] :dtype :f32}}
        (sum x :axis 1 :keepdim true))

      (tensor-fn reshape-transpose
        {:x {:shape [:B 6] :dtype :f32}}
        (transpose (reshape x [:B 2 3]) 1 2))

      (tensor-fn unary-math
        {:x {:shape [2] :dtype :f64}}
        (neg (log (exp x))))
    `;

    const bcast = evaluateTensorFn(requireFn(program, "bcast"), {
      a: [[2], [3]],
      b: [[10, 20, 30]],
    });
    expect(bcast.shape).toEqual([2, 3]);
    expect(bcast.value).toEqual([
      [21, 41, 61],
      [31, 61, 91],
    ]);

    const reduced = evaluateTensorFn(requireFn(program, "axis-reduce"), {
      x: [
        [1, 2, 3],
        [4, 5, 6],
      ],
    });
    expect(reduced.shape).toEqual([2, 1]);
    expect(reduced.value).toEqual([[6], [15]]);

    const reshaped = evaluateTensorFn(requireFn(program, "reshape-transpose"), {
      x: [[1, 2, 3, 4, 5, 6]],
    });
    expect(reshaped.shape).toEqual([1, 3, 2]);
    expect(reshaped.value).toEqual([
      [
        [1, 4],
        [2, 5],
        [3, 6],
      ],
    ]);

    const unary = evaluateTensorFn(requireFn(program, "unary-math"), { x: [1, 2] });
    expect(unary.shape).toEqual([2]);
    expect((unary.value as number[])[0]).toBeCloseTo(-1, 10);
    expect((unary.value as number[])[1]).toBeCloseTo(-2, 10);
  });

  test("rejects runtime shape and symbolic batch mismatches", () => {
    const fn = requireFn(linearExample, "mse-loss");
    expect(() =>
      evaluateTensorFn(fn, {
        pred: [
          [1, 2],
          [3, 4],
        ],
        target: [[1, 2]],
      }),
    ).toThrow(/Symbolic dimension :B mismatch/);

    expect(() =>
      evaluateTensorFn(fn, {
        pred: [[1, 2, 3]],
        target: [[1, 2, 3]],
      }),
    ).toThrow(/dimension 1 mismatch/);
  });
});

describe("TensorExpr @effect-torch/core Effect 4 codegen", () => {
  test("emits Effect.gen Tensor.Lazy graphs and Tensor.compute helpers", () => {
    const result = generateTensorProgram(linearExample, { sourceId: "linear.lisp" });
    expect(result.ok).toBe(true);
    const code = result.code!;

    expect(code).toContain('import { Effect } from "effect";');
    expect(code).toContain('import { Runtime, Tensor } from "@effect-torch/core";');

    expect(code).toContain("export interface LinearInputs {");
    expect(code).toContain("readonly x: Tensor.Lazy;");
    expect(code).toContain(
      "export const linear = (inputs: LinearInputs): Effect.Effect<Tensor.Lazy, never, Runtime.Runtime> =>",
    );
    expect(code).toContain("Effect.gen(function* () {");
    expect(code).toContain("yield* Tensor.matmul(inputs.x, inputs.w)");
    expect(code).toContain("yield* Tensor.add(_t0, inputs.b)");
    expect(code).toContain("yield* Tensor.relu(_t1)");
    expect(code).toContain(
      "export const computeLinear = (inputs: LinearInputs): Effect.Effect<Tensor.Tensor, never, Runtime.Runtime> =>",
    );
    expect(code).toContain("const graph = yield* linear(inputs);");
    expect(code).toContain("return yield* Tensor.compute(graph);");

    // let binding in mlp and mse-loss
    expect(code).toContain("const hidden = _t2;");
    expect(code).toContain("export const mseLoss =");
    expect(code).toContain("export const computeMseLoss =");
    expect(code).toContain("yield* Tensor.sub(inputs.pred, inputs.target)");
    expect(code).toContain("yield* Tensor.mean(");
  });

  test("emits reshape with symbolic dim lookup, transpose, reduce options, and const", () => {
    const program = `
      (tensor-fn transform
        {:x {:shape [:B 6] :dtype :f32}}
        (let [h (add
                  (sum (transpose (reshape x [:B 2 3]) 1 2) :axis 2 :keepdim true)
                  (const 0.5))
              h (add h (const [[1] [2] [3]]))]
          h))
    `;
    const result = generateTensorProgram(program);
    expect(result.ok).toBe(true);
    const code = result.code!;
    expect(code).toContain("yield* Tensor.reshape(inputs.x, [inputs.x.shape[0], 2, 3])");
    expect(code).toContain("yield* Tensor.transpose(_t0, 1, 2)");
    expect(code).toContain("yield* Tensor.sum(_t1, { axis: 2, keepdim: true })");
    expect(code).toContain('yield* Tensor.scalar(0.5, { dtype: "f32" })');
    expect(code).toContain('yield* Tensor.fromArray([[1],[2],[3]], { shape: [3,1], dtype: "f32" })');
    // Shadowed let binding gets a distinct JS identifier.
    expect(code).toContain("const h = ");
    expect(code).toMatch(/const h_\d+ = /);
  });
});
