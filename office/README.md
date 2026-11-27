# 🏢 AI Office

A live office of AI agents for career-ops. Agents sit at **desks** (departments),
run on a schedule or when you click them, and show their status on a dashboard:
**Working now · Done for now · Needs you · Off duty**.

```bash
npm run office            # → http://127.0.0.1:4747  (dashboard + scheduler)
node office/office.mjs list               # roster, schedules, next runs
node office/office.mjs run followup-manager   # run one agent now in the terminal
node office/office.mjs serve --port 5000 --no-scheduler
```

Keep the office open (a terminal, `tmux`, or a login service) and the scheduled
agents run by themselves. Times use the machine's time zone (`TZ=Asia/Kolkata npm run office`).

## Staff (default roster)

| Desk | Agent | Kind | Schedule | Does |
|------|-------|------|----------|------|
| Job Hunting | Portal Scanner | script | daily 07:30 | `scan.mjs`, adds new offers to the pipeline |
| Job Hunting | Link Checker | script | daily 08:00 | checks pending pipeline links are still live |
| Job Hunting | Offer Evaluator | Claude | manual | runs `pipeline` mode on up to 5 offers |
| Applications | Tracker Keeper | script | daily 21:00 | merges tracker additions and runs the health check |
| Applications | Follow-up Manager | script | daily 09:30 | flags overdue follow-ups (turns red when one is due) |
| Applications | Pattern Analyst | script | weekly Sun | rejection pattern analysis |
| Interview Room | Interview Coach | Claude | manual | writes interview-prep packs for `Interview` rows |
| Operations | Chief of Staff | Claude | manual | writes `data/office-briefing.md` |
| YouTube Studio | Producer, Research & Ideas | Claude | not hired | business example desk |
| Growth & Ads | Ads Manager | Claude | not hired | business example desk |

**Script agents** cost zero tokens. **Claude agents** run `claude -p` headless in
this repo, so they cost tokens. That's why they default to `manual`. Give one
a schedule once you trust it.

## Hiring, firing, scheduling

Copy `office/agents.yml` to `office/agents.local.yml` (gitignored, never touched
by updates) and edit it:

```yaml
- id: youtube-studio
  name: YouTube Studio
  enabled: true              # ← hire the whole desk
  agents:
    - id: youtube-producer
      type: claude
      schedule: daily 06:15  # manual | every 6h | daily 07:30 | weekly mon 09:00
      prompt: |
        ...what this agent should do...
```

Restart the office after editing. Any department or agent works the same way, for
job search, YouTube, ads, ops or anything else you can describe in a prompt or a command.

## How status works

- **Needs you** (red): the run failed, a `requires:` file is missing, `needs_you_regex`
  matched, or a Claude agent wrote a `NEEDS_YOU:` line.
- **Done for now** (blue): finished cleanly today. The card shows the `SUMMARY:` line
  (Claude agents) or the `summary_regex`/`summary_template` match (scripts).
- **Coming up today** counts agents whose next scheduled run is before midnight.

## Guardrails

Claude agents are told never to submit applications, send messages, post or spend
money. They prepare drafts for you. The server listens on `127.0.0.1` only.
Change `claude_allowed_tools` in `settings` to tighten or widen what they can do.

State lives in `data/office-state.json` and the last run of each agent in `data/office-logs/`.
