# Reload / Restart (dsh-reload-restart)

[![worker selftest](https://github.com/wind-h/dsh-reload-restart/actions/workflows/selftest.yml/badge.svg)](https://github.com/wind-h/dsh-reload-restart/actions/workflows/selftest.yml)

English | [简体中文](README.zh-CN.md)

Adds two buttons to the **top menu bar** of the DeepSeek Harness desktop app (to the right of "App / Edit"):

- **Refresh** — reloads the page immediately.
- **Restart** — after confirmation, restarts the whole app: the window closes and reopens by itself a few seconds later. No black console window, no error dialogs.

## Install

Run either of these in a DSH session:

```bash
dsh plugin add dsh-reload-restart
dsh plugin add github:wind-h/dsh-reload-restart
```

> If a previous copy is installed, run `plugin_manager remove_bundle dsh-reload-restart` first.

## Requirements

- DeepSeek Harness **desktop** edition. Fully verified on Windows; macOS / Linux (including AppImage) run the same restart pipeline and are adapted but not verified on real machines — issues are welcome.
- On the **web** edition there is no app shell to relaunch: "Restart" reports itself unavailable, "Refresh" is unaffected.

## Uninstall

```bash
plugin_manager remove_bundle dsh-reload-restart
```

## Notes

- "Restart" is carried out by an independent background process: close the app → wait for the port to be released → prune accumulated session cookies → relaunch the app. Technical details in [docs/DETAIL.md](docs/DETAIL.md).
- Restart is **refused while a plugin install or update is running** (HTTP 409): the UI shows a "try again after it finishes" notice instead of a generic failure, because killing an install mid-flight leaves broken dependencies behind.
- A dry-run endpoint exercises the whole pipeline **without killing or relaunching anything** — useful to check why a restart misbehaves:

  ```bash
  curl -X POST -H "x-dsh-reload-restart: restart" "http://127.0.0.1:<port>/dsh-reload-restart/restart?dryrun=1"
  ```

- Logs live at `%DSH_HOME%\logs\dsh-reload-restart-*.log`; if a click "does nothing", look there first.
- The restart endpoint only accepts loopback requests with a custom header, so cross-site pages cannot call it.
- UI language follows the app language and covers all 8 built-in desktop locales: 中文 / English / 日本語 / Español / Français / Deutsch / Русский / Português.

## License

[MIT](LICENSE)
