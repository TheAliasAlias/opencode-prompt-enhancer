# Prompt Enhancer for OpenCode Desktop

An unofficial plugin that adds prompt enhancement to the OpenCode Desktop composer.
It targets the Rune / Psychoscript GUI plugin API in OpenCode Desktop 2.6+
(tested on 2.6.0 and 2.6.1).

Write a rough request, run **Enhance** from the pill above the composer or press
`Mod+Shift+E`, and a model rewrites the draft before you send it. Preview the
rewrite first if you prefer. Profiles let different kinds of work keep their own
model, agent context and instructions.

![Composer with Enhance, Preview, and settings](screenshots/composer.png)

## Features

- **Enhance pill** above the composer, with quick toggles for **Enhance** and
  **Preview**, a profile picker, and **Enhance prompt** / settings actions. When
  enhancement is off the pill stays visible as **Enhance off** so you can open
  the menu and turn it back on.
- **Enhance draft** command in the command palette and `Mod+Shift+E` shortcut.
- **Preview dialog** with Enhanced / Original tabs and Keep original, Cancel or
  Use enhanced actions.
- **Profiles** for different uses, each with:
  - a name,
  - an optional OpenCode agent whose instructions and description are added as
    context,
  - a model (or the current composer model),
  - its own enhancement instructions.
- **Searchable model picker** in the settings page and in each profile.
- **Settings page** under Settings → Prompt Enhancer, plus a row under
  Settings → Extensions → Plugins for enabling the enhancer.
- Slash commands and shell mode are left unchanged.
- A failed enhancement shows a toast and leaves the draft intact.

## Install

Requires OpenCode Desktop with Rune / Psychoscript GUI plugin support (tested
against OpenCode 2.6.0 and 2.6.1).

1. Clone the repository into your global plugins directory:

   ```sh
   git clone https://github.com/TheAliasAlias/opencode-prompt-enhancer.git \
     ~/.config/opencode/plugins/opencode-prompt-enhancer
   ```

2. Add the directory's absolute path to `plugins` in
   `~/.config/opencode/opencode.json(c)`:

   ```jsonc
   {
     "plugins": ["/home/you/.config/opencode/plugins/opencode-prompt-enhancer"]
   }
   ```

3. Open **Settings → Extensions → Plugins**, enable **Prompt Enhancer**, and
   approve the `server-write` capability it requests to call the local server's
   text-generation endpoint.

The desktop app reloads plugins when the config changes; no restart is needed.
To update, run
`git -C ~/.config/opencode/plugins/opencode-prompt-enhancer pull`.

## Screenshots

### Settings and profiles

![Prompt Enhancer settings](screenshots/settings.png)

### Searchable model picker

![Searching the model list](screenshots/model-search.png)

### Preview before replacing the draft

![Preview enhanced prompt](screenshots/preview.png)

## How it works

The package's GUI part is a folder with a `plugin.toml` manifest and CommonJS
(Rune Psychoscript) source — no compile step and no Electron renderer patch:

| Path | Purpose |
|---|---|
| `gui/plugin.toml` | Manifest: id `prompt-enhancer`, store and capability declarations |
| `gui/init.js` | Composer pill, command, preview dialog, settings page, model picker |

Profiles and preferences are stored in the plugin's global `settings` store
(`Store.Value("settings", ...)`), so they survive restarts and are shared by
every window.

Enhancement uses the local OpenCode server's
`POST /api/experimental/generate/text` endpoint with a model reference. The
model's API key never reaches the window half. The latest installed Electron
renderer patch is kept in `prompt-enhancer.patch` for reference only; it is no
longer needed with the Rune plugin.

## Safety and privacy

- The enhancer does not store API keys, tokens, or credentials.
- It uses the OpenCode server already running for the app and the model selected
  in the profile (or the composer's current model). Prompt text is sent to that
  model provider only when enhancement runs, just like sending the prompt
  normally.
- Profiles and preferences stay in the plugin store. No telemetry is added.
- Enhancer failures leave the draft unsent and unchanged.

## Compatibility

This is a Rune GUI plugin (`./gui-experimental` points to `gui/plugin.toml`).
The old Electron `@opencode/plugin/gui` bundle format is no longer loaded by
OpenCode Desktop, so the previous patch/bundle approach was replaced. The
enhancer runs from the desktop's plugin host and uses documented Rune services
(`Composer`, `Models`, `Store`, `Dialog`, `Popover`, `SettingsPage`).

## License

MIT. See [LICENSE](LICENSE).

OpenCode is © opencode and contributors and is licensed under the MIT License.
This project is unofficial and is not affiliated with OpenCode. The upstream
license is included in [LICENSE-OPENCODE](LICENSE-OPENCODE); see also
[NOTICE](NOTICE).
