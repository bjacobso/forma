# Forma · The code that asks what you meant

A market pitch and launch experiment. Working thesis, December 2026.

## The pitch in one breath

AI can write more software than a team can review. Forma helps teams review what that software **does**. Give it a business rule and the promises you care about. It tries to change the rule without breaking those promises. When it succeeds, it shows you a concrete decision your specification left open.

**What could change while every check stays green?**

## The moment on stage

Put a meal receipt on the screen. The amount is **$75.01**.

> Our policy says meals up to $75 need no manager. Expenses above $2,500 always need one. We wrote both promises down. Two independent tools agree the program satisfies them.
>
> Now I’ll raise the meal limit to $100. Both promises still hold.
>
> Here’s the receipt that changes. Yesterday you needed a manager. Today you don’t. Should that have changed?

Stop talking. Let the person who owns the policy answer.

If they say no, show two choices. Keep just this example, or adopt the broader law that **every meal above $75 needs a manager**. Show the actual proposed law. Run the checks again. The $100 change now fails. Switch back to the original implementation with the new law in place. Keep the remaining open questions on screen.

If they say yes, keep the change on the table. Ask what should happen at $100 exactly. A tool can find a disagreement. The team decides the policy.

Close with **“You just reviewed a change to software without reading a diff.”**

## Where the alien feeling comes from

Most people have never watched a program offer two plausible versions of itself, find a difference, and ask a question in the language of their work. The startling part is the receipt. Everyone in the room knows how to reason about one cent.

Put the receipt first. Let an engineer open the expression, the tested inputs and the proof obligations. Let a skeptical buyer reproduce the failure. The technical depth should reward curiosity without being the price of entry.

## The hyperstition

The future we want people to help create is simple. **Every important business rule ships with examples that explain it and promises that constrain how it may change.** When an agent finds a gap, it brings the decision back to a person.

Make the prediction credible by giving people a useful practice today.

1. A team publishes one decision with its laws and a surprising example.
2. A colleague disagrees with the outcome and contributes the missing boundary case.
3. The team records the decision as a reviewed, executable law.
4. Future changes run against that law. An agent can show why it rejected a plausible edit.
5. Another team can reuse the vocabulary and examples in its own domain.

The story becomes true each time someone turns an ambiguous sentence into a durable decision. Publish the gaps alongside the wins. A green badge without a stated scope undermines the whole pitch.

## Who to start with

Start with product engineers and operations leads who maintain approval, entitlement or eligibility rules together. Look for a team with one decision expressed three ways in a requirements document, a spreadsheet and a service.

Offer to model one disputed boundary in a working session. Ask for a sanitized rule and three examples. Show two implementations that agree on those examples. Find one more input on which they disagree. Leave the team with a reusable test and a question they can take to the owner.

| Audience | Lead with | Let them inspect |
| --- | --- | --- |
| Policy owner | “Would you approve this receipt?” | Inputs, outcome, plain-language rule and exceptions |
| Engineer | “Which wrong implementation still passes?” | Source edit, exact case, replay and checked law |
| Engineering leader | “Which decisions still require a person?” | Uncovered changes, assumptions and review history |
| Agent builder | “Can your agent return the input that proves the problem?” | Structured evidence, hashes and machine-readable outcomes |

## Launch copy

**Headline**
Find the bug your tests would approve.

**Subhead**
Forma tries small changes to your business rules and shows you where the outcome changes while your checks stay green. Decide which behavior to keep, then turn that decision into a rule your software can check.

**Primary action**
Try the $75.01 receipt

**Secondary action**
Inspect the proofs

**Thirty-second clip**
Show two green laws. Move $75 to $100. Freeze on the $75.01 receipt. Ask the audience which outcome they want. Add the missing law, rerun, and show the change getting caught. End on the source and the remaining gaps.

## Demo contract

[Run the experiment](../../examples/verified-expenses/README.md#what-can-change-while-the-two-laws-still-pass) before presenting. In one run the browser found $75.01 and Z3 returned $96.13. Both receipts fall in the disputed interval. The solver can return a different example on another run.

- The coverage explorer runs a bounded sample of a supported pure decision function in the browser. “Survived” means no sampled violation was found. The first observed difference is not a proof of global minimality.
- The accompanying CLI experiment runs Z3 and Lean against the translated laws. Show the actual tool versions, assumptions and failures. The original Verification tab’s recorded example changes the comparison at equality. The coverage experiment changes the amount. Keep those demonstrations distinct.
- The expense example models the manager decision only. Separate laws would be needed for finance review, self-approval and missing receipts.
- The general law in the demo is an authored proposal. The generic suggestion preserves a single observed case. Neither automatically establishes business intent.
- Cross-project reasoning, autonomous negotiation of business rules, verified compilation and a durable organization-wide decision history are ambitions. Never sell them as shipped.

## How we learn whether it works

Run the demo with a policy owner and an engineer together. Before explaining the answer, ask them to predict what changes. Afterward, ask each to identify one thing that remains unknown. Then give them their own small rule and see whether they can produce a useful new case without help.

The signal worth pursuing is a team keeping the new law in its repository and using it to review a later change. Applause for a clever demo is weaker evidence.
