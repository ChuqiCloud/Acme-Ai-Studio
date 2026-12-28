# Agent 整批报价与一次确认

- Updated (UTC): 2026-12-28
- Scope: project
- Source: 用户在本次需求中明确确认 Agent 先出方案和报价，确认一次后自动执行整批；原型和研发计划已围绕该决定设计

- Context: Acme AI Studio serves independent creators and small production teams through a privately deployed multimodal video-production workspace. The Agent can prepare plans involving text, image, and video generation, where execution can send assets outside the team instance and incur provider costs.
- Decision: The Agent presents a reviewable production plan and itemized quote. A user confirmation authorizes the entire frozen batch once. The Agent does not independently dispatch paid jobs.
- Rationale: This keeps conversational planning simple while making external data flow and maximum planned spend visible before execution.
- Consequences: Bind confirmation to the quoted inputs, model routes, current policy, price version, budget, project revision, expiry, and authorized user. If any bound value changes, require a new quote. Make batch confirmation idempotent and submit work through a durable server-side queue.
- Status: Accepted for product design and prototype. Production APIs and persisted accounting remain to be implemented.
