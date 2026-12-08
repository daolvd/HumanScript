# demo-invoice: try HumanScript

A tiny invoice calculator in JavaScript (Node, no dependencies). `human/invoice.hs` describes the code in plain English; `src/invoice.js` is the code that runs. Both sides are already in sync.

## Run it
```
cd playground/demo-invoice
hs run            # runs the JavaScript; no AI is called when nothing changed
hs sync both      # shows differences between human/ and src/ (writes nothing)
```

## Change the code by changing the prose (a -> b)
1. Open `human/invoice.hs` and change a description, for example in `withTax`:
   `return amount + amount * rate` becomes `return Math.round(amount + amount * rate)`
   or write a sentence such as `Add the tax to amount and round to the nearest dong.`
2. Run `hs run --provider claude`. The CLI sends only the changed member to the agent, checks the result,
   builds and runs it, and writes it only if that works. In Claude Code, type `/hs run`.

## Change the code and update the prose (b -> a)
Edit a function in `src/invoice.js`, then run `hs sync b2a` to preview and
`hs sync b2a --apply --plan <id> --provider claude` to write the new description into `human/`.

## Choose the model
`hs` uses Claude Code's default model. To choose one, set `HS_CLAUDE_MODEL`, for example:
`HS_CLAUDE_MODEL=claude-sonnet-5-5 hs run --provider claude`.
