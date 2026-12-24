# Product usage data and diagnostics

F10 Code sends no usage data. The mobile app sends crash reports only in builds configured with a crash report endpoint; in those, toggle **Send crash reports** in **Settings → About T3 Code → Diagnostics**.

## Non-essential connections

**Settings → Maintenance → Allow non-essential connections** is on by default. Turn it off, per environment, to stop:

- **Website icons**, for links and tools. They come from Google, which sees the site's name and your IP address. When several environments are connected, icons load only if all of them allow it.
- **Model price updates**, unless you refresh prices yourself.
- **Model list updates and version checks** for provider CLIs. New models may not appear until you update.
- **Spellcheck dictionaries** for the desktop app on Linux and Windows. With the setting off there is no spellcheck in the app or its built-in browser. macOS uses its own spellchecker, which stays on. The desktop app follows its own computer's environment, not the others you connect.

It doesn't affect F10 Code's own updates, downloads you start, or the services you connect, such as your AI provider and Git hosts.

## Where downloads come from

F10 Code's downloads come from dl.f10code.app where their licenses allow it and it's practical. The Android app gets its updates from ota.f10code.app, which we host too. It sends no ID for you or your phone. The rest come straight from whoever makes them, who can see your IP address and count the download: Claude and other provider CLIs, the headless browser from Google, and speech models marked **Downloads from Hugging Face**.

## Agent feedback

Optional tool for agents to report T3 Code bugs or missing capabilities. Configure in **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `t3 feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic** also lets agents report T3 Code problems on their own. These reports can include the problem kind, tool or command name, error code, provider, and model. They exclude report and conversation text. This mode enables `t3 feedback` CLI reporting (up to 10 reports per hour).

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `t3 feedback list [--json]`.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
