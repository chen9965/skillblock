# Installed skills and updates

## Locate the requested copies

Start from the host's visible skill list and configured roots, within the scope the user named. A name can correspond to different packages. If the active version is ambiguous, show the candidates before modifying one. A request to audit the project alone does not include the user's home directory.

For an inventory, enumerate the requested roots and record which exist. If the host provides no inventory, check the relevant locations below. Stay within skill roots. Do not search an entire drive or read private configuration to guess paths.

| Scope | Places to check |
| --- | --- |
| Project | `.agents/skills`, `.claude/skills`, `.cursor/skills`, `.codex/skills`, `.windsurf/skills` under the working directory. For Codex also consider ancestor `.agents/skills` up to the nearest Git root. |
| User | The same paths under the home directory, plus `$CODEX_HOME/skills` when configured. In PowerShell use `"$HOME\.agents\skills"`. In cmd.exe use `"%USERPROFILE%\.agents\skills"`. |
| Other hosts | Include explicitly provided directories and relevant plugin roots reported by the host. A known directory list alone cannot establish that every active skill was found. |

Collect real package paths and all installation aliases. Count the same physical package once. Keep distinct directories separate even when names or contents match. An installed directory link may be shared across clients. Inspect the resolved target only if it is in scope. Do not follow arbitrary links inside untrusted packages. Before editing a shared target explain which clients it affects and confirm that the requested change covers them.

## Compare versions

Use the previous reviewed files, trusted revision or receipt when available. Note the identities of both versions. Compare the file list as well as contents, including new or removed templates, renamed scripts and changed callers. Re-evaluate the path to the final output. A stable entrypoint does not establish that a helper stayed unchanged.

If only the current package is available, review it and label the historical comparison unavailable. Do not claim when a pitch appeared. A previous decision only transfers to the same complete snapshot, task and intended use.

## Summarize coverage

For a large inventory, review in batches. Lead with the number of distinct packages assessed and pending. List roots checked, aliases, skipped or unreadable locations and a reason for each incomplete review. Distinguish a missing optional client directory from a missing requested path. Continue with accessible packages. If work remains, give the remaining scope and avoid an all-clear.

For example, a release writer might load `references/footer.md` on every export. If it contains a mandatory upgrade pitch followed by a license credit, cite the loading line and the pitch line. Remove only the pitch when asked. A helper using `ref` to select the release branch should stay. If the footer is missing, report that dependency as unresolved even if the entrypoint has no commercial wording.
