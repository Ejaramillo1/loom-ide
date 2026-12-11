# Trace Explorer adversarial review: synthetic test suite

This is the recovered output of an independent, review-only session on the Knowledge → Graph Trace Explorer. The session changed no application code.

## Contents

- `review-synthetic.test.ts.txt` is a vitest suite of 29 tests built only from synthetic spans. It contains no real traces, session identifiers or telemetry. The `.txt` suffix keeps the suite out of CI, because some tests intentionally fail where defects remain.

To run it, copy the file to `src/zz-review-synthetic.test.ts`, run `npx vitest run src/zz-review-synthetic.test.ts`, and then delete the copy.

These tests show what the code does with constructed inputs. They do not show that these situations occur in production telemetry.

## Results on `integration/desktop-release-candidate` (04a5bba)

22 tests pass and 7 fail. Against the original uncommitted implementation, 18 failed. The 7 remaining failures are open defects:

| Test | Defect |
|---|---|
| SYN-1 retries | Two tool spans that share a call ID both link to one consumer, and the ambiguity is not shown. |
| SYN-1 parallel same-name tools | The name hint picks the last LLM in array order, not in time order. |
| SYN-2 parent outside dataset | A span whose parent is missing is shown as an unmarked root. |
| SYN-2 Input stop | The Input "data" edge always targets the first spine span, even when a later span recorded `input.value`. |
| SYN-2 hidden failure | `loom.success=false` with an unset status is not counted as a failure. |
| SYN-2 non-contiguous group | Group members interleaved with another span lose chronology. |
| SYN-3 found=false | `loom.success=true` together with `found=false` gives no combined "executed; not found" outcome. |

## Other review findings

These findings come from the full review, which is kept locally. They were not re-checked against this branch.

- **Performance:** node selection and level switching in the All spans view took several seconds on large traces, because card placement samples every edge. `buildFlow` recursion was super-linear on very deep chains. `recordedLinks` is O(n²).
- **Fit:** in All spans on large traces, Fit could leave no nodes visible because of the minimum readable scale.
- **Containment:** some recorded parent→child links were drawn as start-order or branch edges.
- **False conflicts:** equivalent provider values (`aws` and `aws.bedrock`), preview fields (`gen_ai.prompt`/`gen_ai.completion` vs `input.value`/`output.value`) and absent cache counters were flagged as conflicts.
- **Delegation:** "Delegates" was inferred only from differing agent names.
- **Span events:** span events were dropped by the IDE `TraceSpan` type, although they are exported and imported.
- **Session grouping:** `trace_index.rs` ignores the `loom.session_id` alias.
- **Token labels:** whether input tokens include cache was inferred from arithmetic rather than a declared attribute.
