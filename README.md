# Oven Express AI

WhatsApp ordering bot and owner dashboard for Oven Xpress (since 2008).

Status: planning only. No code yet.

- `docs/BUILD_PROMPT.md`: the full build brief (customer flow, order states, Razorpay test-mode payments, owner dashboard, safety, tests, open decisions).
- `data/menu.json`: the menu transcribed from the printed board, in INR. Items with a `check` field have unclear prices on the photos and must be confirmed by the owner before they are sold.

The bot plugs into the multi-agent WhatsApp router in `latharrr/nextgen-hackathon-saathi` (branch `multi-agent-router`) as the "Oven Express" agent.

No credentials belong in this repo. Keys are read from environment variables.
