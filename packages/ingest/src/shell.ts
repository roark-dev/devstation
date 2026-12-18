/**
 * `devstation shell-init` (DESIGN.md "Worktree tag on agent sessions").
 *
 * Neither agent reads telemetry settings from a repository, so the worktree tag comes from the
 * shell: before each prompt the hook looks for the nearest `.env.devstation` (written by the
 * daemon only for registered worktrees) and exports its `OTEL_RESOURCE_ATTRIBUTES` line. It
 * exports nothing else and never an endpoint. Pure shell (no subprocesses); works in bash 3.2.
 *
 * Install with `eval "$(devstation shell-init zsh)"` in ~/.zshrc (or `bash` in ~/.bashrc).
 */
import fs from "node:fs";
import path from "node:path";
import { ENV_FILE_NAME } from "@devstation/contracts";

export type Shell = "zsh" | "bash";

export const RC_FILES = [".zshrc", ".zprofile", ".bashrc", ".bash_profile", ".profile"] as const;

export function rcLine(shell: Shell): string {
  return `eval "$(devstation shell-init ${shell})"`;
}

const HOOK = `# devstation shell hook: tags agent sessions with the registered worktree they run in.
_devstation_hook() {
  local _ds_dir="$PWD" _ds_val="" _ds_line=""
  while :; do
    if [ -f "$_ds_dir/${ENV_FILE_NAME}" ]; then
      while IFS= read -r _ds_line || [ -n "$_ds_line" ]; do
        case "$_ds_line" in
          OTEL_RESOURCE_ATTRIBUTES=devstation.worktree=*,devstation.repo=*) _ds_val="\${_ds_line#OTEL_RESOURCE_ATTRIBUTES=}"; break ;;
        esac
      done < "$_ds_dir/${ENV_FILE_NAME}"
      break
    fi
    [ "$_ds_dir" = "/" ] && break
    _ds_dir="\${_ds_dir%/*}"
    [ -z "$_ds_dir" ] && _ds_dir="/"
  done
  if [ -n "$_ds_val" ]; then
    [ "\${OTEL_RESOURCE_ATTRIBUTES-}" = "$_ds_val" ] || export OTEL_RESOURCE_ATTRIBUTES="$_ds_val"
    _DEVSTATION_TAG="$_ds_val"
  elif [ -n "\${_DEVSTATION_TAG-}" ]; then
    [ "\${OTEL_RESOURCE_ATTRIBUTES-}" = "$_DEVSTATION_TAG" ] && unset OTEL_RESOURCE_ATTRIBUTES
    unset _DEVSTATION_TAG
  fi
  return 0
}
`;

const REGISTER: Record<Shell, string> = {
  zsh: `autoload -Uz add-zsh-hook
add-zsh-hook precmd _devstation_hook
`,
  bash: `case ";\${PROMPT_COMMAND-};" in
  *";_devstation_hook;"*) ;;
  *) PROMPT_COMMAND="_devstation_hook\${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
esac
`,
};

export function shellInit(shell: Shell): string {
  return `${HOOK}${REGISTER[shell]}_devstation_hook\n`;
}

/** True when a shell rc file under `home` evaluates `devstation shell-init`. */
export function hookInstalled(home: string): boolean {
  return RC_FILES.some((f) => {
    const file = path.join(home, f);
    return fs.existsSync(file) && /devstation shell-init/.test(fs.readFileSync(file, "utf8"));
  });
}
