# @md/ai-gateway

One gateway for every AI feature (sub-phase 3.5). Claude is the default provider; other providers plug in behind the
same `AiProvider` interface. The gateway builds the brand voice system prompt (cached), wraps user text as data, asks
for structured JSON, checks input and output against the safety and brand rules, and returns token use, cost and the
credits to charge. `AI_MODE=sandbox` swaps in a deterministic provider that writes clearly labelled sample output
(development and E2E; refused in production).
