# Project context: demo-invoice

This file is for both people and agents. `hs sync` sends it with each member it translates, so keep it short and true. Never put secrets, API keys, tokens or personal data here.

## What this project does
A tiny invoice calculator for a small shop: it adds up line items, adds VAT and prints the amount in VND.

## What is being built now
A first demo for trying HumanScript. The HumanScript side (`human/`) is the description; the JavaScript side (`src/`) is the code that runs.

## Language
- Documentation and intent: English.
- Native code: JavaScript (Node, no dependencies).

## Architecture and conventions
- `src/invoice.js`: the three functions `subtotal`, `withTax` and `formatVnd`.
- `src/main.js`: a small program that checks the results and prints `DEMO PASS`.
- Money is kept as whole numbers of VND. Round only when displaying.

## Constraints
- No network calls, no dependencies.
- Keep the function names and parameters the same.

## Build and run
- Build: node (syntax check).
- Run: `hs run`, or `hs run --provider claude` after editing `human/`.
