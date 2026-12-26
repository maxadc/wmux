# AGENTS.md — Windows / PowerShell pitfalls on this machine

These are learned-the-hard-way rules for agents running shell commands on this
Windows box. They recur often; check them before composing any shell command.

## 1. Never pipe scripts into ssh/bash through PowerShell

PowerShell pipes mangle line endings (CRLF) and quoting. Remote scripts MUST be:

1. written to a local temp file with the `write` tool (never `node -e` inline),
2. converted CRLF → LF (`node -e "const fs=require('fs');const s=fs.readFileSync('<win>','utf8').replace(/\r\n/g,'\n');fs.writeFileSync('<lf>',s)"`),
3. `scp`'d to the remote, then `ssh host "bash /tmp/x.sh"`.

The same applies to any multi-line or quote-heavy payload: script file, not pipe.

## 2. No complex inline quoting for ssh commands

`ssh host "... $(...) ... nested 'quotes' ..."` gets eaten by PowerShell
before ssh sees it. Same rule as above: put the remote command in a script
file and scp it.

## 3. Split long compound PowerShell one-liners

Chains of `;` with quotes/parens/braces intermittently fail to parse
(`MissingEndCurlyBrace`, `AmbiguousParameter`). Run each phase as its own
shell call: tsc → build → relaunch → commit → push. Or save a `.ps1` and run
it with `powershell -File`.

## 4. `curl` is aliased to Invoke-WebRequest

Use `curl.exe` when you need curl flags (`-m`, `-o`, `-w`, `-C -`).

## 5. `node -e "..."` inline JS breaks on quotes

Write a temp `.js` file and run `node file.js` instead.

## 6. Chinese folder paths garble in command strings

Console/codepage mangling makes literal `D:\软件区\...` paths fail. Resolve
them at runtime with a glob:
`Get-ChildItem 'D:\' -Directory | ForEach-Object { Join-Path $_.FullName 'PortableGit\bin\bash.exe' } | Where-Object { Test-Path $_ }`
and keep the result in a variable; never embed the literal path.

## 7. File encoding: PowerShell default is not UTF-8

This box's console/codepage is GBK (cp936). Consequences:

- `Set-Content` / `Out-File` / `echo >` in PowerShell 5.1 write **ANSI (cp936)**
  by default — Chinese text written that way becomes mojibake for everything
  else. Never write content files through PowerShell redirection; use the
  `write` tool (always UTF-8) or a node script.
- PowerShell command **output** containing Chinese comes back garbled in
  captured tool results (GBK bytes read as UTF-8). Don't try to parse it;
  have node/node-style code write results to a file and read that instead.
- `.ps1` scripts that contain non-ASCII literals must be saved UTF-8 **with
  BOM** (write tool + prepend BOM), or PowerShell 5.1 misreads them.
- When scp-ing text files to Linux remotes, they must be LF; see rule 1.

## 8. Helpers that already exist

- `C:\Users\Administrator\AppData\Local\Temp\opencode\restart-rebuild.ps1` —
  stop app, `node scripts/build-all.mjs --only package`, relaunch.
- `...\cdp-dom.js` — CDP probe; accepts `@file` (a JS file whose return value
  is printed). Only the first window gets a CDP port.
- `...\gen-ssh-rc.js` — generates the remote ssh rcfile; keep in sync with
  `src/main/remote/sshFs.ts` when the rc content changes.

## 9. Repo artifacts are English

Per CLAUDE.md: commit messages, changelog fragments, code comments, docs —
all English. Chat with the owner may stay Chinese.