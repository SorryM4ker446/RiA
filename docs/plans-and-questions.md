# Checklists and questions

In a chat with tools enabled, RiA can show a checklist or pause to ask for a decision. You do not need to select either tool in the composer.

## Task checklist (`updatePlan`)

For work with several stages, such as changing files and testing the result, the model can keep a **Task checklist**. It decides when one would help. A checklist has up to 20 steps, with at most one in progress.

- Click the current step above the composer to jump to the checklist. Click its heading to fold or expand it. The bar counts completed steps.
- As work changes, RiA updates a single checklist in the current part of the answer. It can stay visible while RiA waits for a question or approval. [Steering the task](conversation-management.md#changing-a-task-while-it-runs) can change the steps that remain.
- The card hides when RiA starts writing after a tool call. It can return if more tools run. Once the answer ends, open [Execution records](execution-history.md) to review the plan updates.

During long tool runs, RiA periodically reminds the model to consider a checklist or update an unfinished one. [Context compaction](context-management.md) keeps the latest plan in the task record. Check the actual tool results to confirm which operations succeeded.

## Questions (`askUser`)

When the next step depends on your choice, RiA can pause the answer and ask one to three questions. Each has two to five options. A question waits for your response even under **Auto** or **Full access**. RiA omits this tool during [automatically scheduled prompts](tasks.md#while-ria-is-running) and task report follow-ups. A prompt started with **Run now** can ask a question.

- For one single-choice question, choosing an option submits it immediately. For multiple selections or questions, use **Next**, **Back** and **Submit**. Answer each question before submitting.
- Use **↑** and **↓** to move between rows or a number to choose an option. Choose **Other…** to give an individual answer in your own words.
- To give one response to the whole set, type plain text in the composer and press **Enter**. RiA uses the first 2,000 characters of that response for **every** question. Use the individual question cards if your answers differ.
- Choose **Skip** to let the model decide. RiA asks it to state its assumptions.

RiA checks your answers against the saved questions. If a choice is invalid, the question stays open. Once accepted, your response appears with the question in the conversation and the same task continues. Queued follow-ups wait until the task is finished. Any later action that needs approval still requires a separate decision.
