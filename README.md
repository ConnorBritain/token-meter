# Token Meter: the reporter for the AI Workflow Builders build room

A small program on your computer. It sends your token counts to the build room at `aiworkflowbuilders.live`, so the board runs by itself. Nobody types a number.

This repository is public so that any member can read exactly what the reporter sends.

## What it sends

One report, after each tool call and at the end of each turn:

```json
{
  "source": "claude-code",
  "client_version": "0.1.0",
  "events": [
    {
      "kind": "counter",
      "session": "mcciTdXkuHDNhKQYB9s1ozo4",
      "model": "claude-fable-5-2",
      "project": "tabula-sites",
      "source_key": "3ClqrOzBih3dTnUV6oiWeVHM",
      "input": 490,
      "output": 445348,
      "cache_write": 1340949,
      "cache_read": 96454862
    }
  ]
}
```

- The four numbers are running totals for the session. The room counts only the growth.
- `project` is the name of your repository or folder. It is private: only you see it, on the room's Me screen. Other people see "Private project" until you give the project a public name there and turn its public switch on.
- `session` and `source_key` are short codes. They are made with a secret that stays on your computer, so the room cannot work out your session id or your folder path.

## What it never sends

Your prompts. The agent's replies. Your code. File names and file paths. The address of your repository. Branch names. Your email.

The room refuses a report that holds any other field. Run `/token-meter:preview` to see the exact report before any is sent.

## Set-up (Claude Code)

1. In the build room, open **Me**, then **Connect your agent**. Pick "Claude Code", name your device, and press **Make key**.
2. Paste the install line from that page into Claude Code:

   ```text
   /plugin install token-meter --marketplace ConnorBritain/token-meter
   ```
3. When Claude Code asks for the "Room key", paste the key.

The page says "Connected" when the first report arrives. Claude Code's documents say that a value like this key is kept in your computer's secure store, so you do this one time and it still works after a restart. This was not checked on every kind of Claude Code install.

## Commands

| Command | What it does |
|---|---|
| `/token-meter:preview` | Shows the exact report that would be sent. Sends nothing. |
| `/token-meter:status` | Says if reports go out, and when the last one went. |
| `/token-meter:project <name>` | Names this folder's project. `/token-meter:project off` turns reports off for this folder. |
| `/token-meter:pause` and `/token-meter:resume` | Stops and starts reports from this computer. |

## How it finds the project

1. A file named `.awb-project` in the folder, or in a folder above it. Its one line is a project name, or the word `off`.
2. A git repository. All worktrees of one repository are one project. A remote is not needed, and the repository can be private. Nothing is sent to GitHub.
3. No git: the name of the folder where the agent started.

## How it counts

Claude Code writes the token numbers of each model reply to the session transcript on your disk. The reporter reads only those numbers.

- One reply is written on several lines with the same numbers. The reporter counts each reply one time. (Checked on a real session on 1 December 2026: adding every line gives about 3 times the real total.)
- Sub-agents write to their own files next to the session's file. The reporter reads those too, and reports them under the same session.
- It reads only what is new since its last run.
- After each tool call it sends at most one report every 3 seconds. At the end of each turn it always sends, so the last numbers of a turn arrive.

## If something goes wrong

The reporter never stops or slows your agent. With no network, a wrong key or an odd file, it stops with no message. `/token-meter:status` says if the last report arrived, and if the room refused the key. It cannot say why the room refused the key; the room's Connect screen says that. If the room refuses the key, the reporter does not try again until you give it a new key.

## Not checked yet

- That every Claude Code install has `node` on its path. The hook runs `node`.
- That a resumed session does not copy old replies into a new session file. If it does, those replies count again under the new session.
- That the key prompt shows at install time on every surface (terminal, desktop app, VS Code). The docs say it shows when the plug-in is enabled.
- Agents other than Claude Code. There is no reporter for them yet.

## Tests

`npm test` runs the tests in `test/`: the counting rules, and the real hook file against a small local server. `claude plugin validate plugins/token-meter` checks the plug-in files.
