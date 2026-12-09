# AgentKind Labs

Agent skills we use in real client work, packaged so any coding agent can run them.

| Skill | What it gives you |
|---|---|
| [awwwards-whiteboard](skills/awwwards-whiteboard) | A playable, section-by-section video whiteboard of award-level website motion, researched by parallel agents, with code evidence for every move |

## Install a skill

```bash
git clone https://github.com/ohnoshivm/AgentKindLabs.git
bash AgentKindLabs/skills/awwwards-whiteboard/install-skill.sh
```

The installer links the skill into each agent runtime it finds: `~/.claude/skills`, `~/.agents/skills`, `~/.codex/skills` and `~/.gemini/config/skills`.

## License

MIT
