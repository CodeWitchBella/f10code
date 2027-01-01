# Text generation models

T3 Code uses an LLM for [voice transcript cleanup](./voice-input.md). Configure the default in **Settings → Threads → Text generation model** (overridable in **Settings → Voice**). Threads don't use it: their titles, branch names, commit messages, and PR descriptions come from the thread's own model.

By default, a coding agent does this by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (**Add text generator** on mobile; stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. On mobile, **Test** and **Models** are on the generator's own page; pull the list down to refresh it. Disabling or removing a generator falls back to the environment's default text generation model.

## Limitations

- **Review guides** are [off for now](./source-control.md#review-guides-beta). They always require a coding agent (Codex or Claude), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
