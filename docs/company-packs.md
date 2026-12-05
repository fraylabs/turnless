# Company packs, format version 1

A Company pack is an ordinary folder or ZIP with `pack.json` at its root and
UTF-8 content files beneath it. The same format is used for free and paid packs.
There are no payment, account, credential or entitlement fields in a pack.
The catalogue and accounts service handle those separately.

The Mac app previews the content before installation. The user chooses a new
company name, a work folder and an available provider account/model. Installation
creates a new company, teams, agents, briefs, starting memory and local skills,
then shows the declared setup and integration checklist. It does not sign in,
run a setup command, call an integration, or start an agent turn. The user can
start work after reviewing setup. A pack cannot select permission modes or grant
access to an account, service or folder outside its chosen work folder.

## Manifest

```json
{
  "format": "turnless.company-pack",
  "formatVersion": 1,
  "id": "marketing-agency",
  "version": "1.0.0",
  "name": "Marketing agency",
  "description": "A small agency that plans, writes and reviews campaigns.",
  "company": {
    "name": "My agency",
    "basics": "memory/company.md",
    "decisions": [{ "id": "review", "text": "Drafts are reviewed before they are published." }]
  },
  "teams": [
    { "id": "agency", "name": "Agency", "folder": "agency" },
    { "id": "creative", "name": "Creative", "folder": "creative" }
  ],
  "agents": [
    {
      "id": "lead",
      "name": "Agency lead",
      "team": "agency",
      "role": "owner",
      "reportsTo": null,
      "purpose": "Turn the client's goals into a clear campaign plan.",
      "brief": "briefs/lead.md",
      "notes": "memory/lead.md"
    },
    {
      "id": "writer",
      "name": "Copywriter",
      "team": "creative",
      "role": "worker",
      "reportsTo": "lead",
      "purpose": "Write clear campaign drafts for review.",
      "brief": "briefs/writer.md"
    }
  ],
  "skills": [{ "id": "campaign-writing", "path": "skills/campaign-writing", "agents": ["writer"] }],
  "setup": [
    {
      "id": "client",
      "title": "Describe your client",
      "description": "Tell the agency lead who the campaign is for."
    }
  ],
  "integrations": [
    {
      "id": "actas",
      "name": "ActAs",
      "required": true,
      "description": "Connect an existing ActAs account before asking agents to use email.",
      "url": "https://actas.dev"
    }
  ]
}
```

All keys above are required except `company.basics`, `agents[].notes` and
`integrations[].url`. Empty `decisions`, `skills`, `setup` and `integrations`
arrays are allowed. Unknown manifest keys are rejected in version 1 so a newer
pack cannot silently lose a required feature. A future format version can add
features; unsupported versions fail before anything is created.

`id` values are lowercase ASCII slugs (`[a-z0-9][a-z0-9-]{0,63}`). Pack `version`
is a semantic version such as `1.0.0`. Pack-local IDs are not native thread IDs;
each installation maps them to fresh native IDs. Teams and agents must have
unique IDs. There must be at least one agent and one root owner; the first root
owner is the company lead. Every worker/service reports to an agent in the pack.
Reporting references must exist and be acyclic. Every agent belongs to one team.

Team `folder` is a unique single slug. The installer creates a new company
directory beneath the work location the user chooses, then creates its team
folders there; existing files are never overwritten. A pack cannot carry a host path. A brief is
the agent's durable starting brief, not a command to run during installation.
Notes populate the agent's notes file. Company basics populate the new company's
shared basics. Decisions are visibly labelled as pack starting decisions, with
the installing lead as their source; they never impersonate a decision by the
user. Setup and integration entries are manual checklist items whose completion
is stored per installation. A checked item records the user's acknowledgement,
not an API probe or a successful sign-in.

Skills contain `SKILL.md` at their declared path and may have supporting UTF-8
files underneath. They are installed only in the chosen agents' team folders at
`.agents/skills/<skill-id>/`. Their contents are ordinary instructions and files;
the installer never executes them. A skill's agent references must exist.

## Limits and paths

- Maximum 32 teams, 100 agents, 100 skills, 100 setup items, 100 integrations and
  200 starting decisions. Names are at most 100 characters; descriptions/purpose
  at most 2,000; decision text at most 250.
- Maximum 1,000 files, 1 MiB per content file, 16 MiB total unpacked content and
  20 MiB ZIP. Agent notes are at most 15 KiB (the app adds a short brief pointer);
  company basics at most 4,000
  characters; each brief at most 64 KiB.
- References are relative slash-separated paths. No absolute paths, `..`, `.`,
  empty components, backslashes, NULs, symlinks, hard links or special files.
  Duplicate names, case-insensitive collisions and files outside the declared
  brief/memory/skill content are rejected. `pack.json` must be at the root (no
  enclosing archive directory).
- ZIPs support ordinary stored or deflated files. Encrypted, multipart and ZIP64
  archives are unsupported. Extraction is bounded and validates names, modes,
  sizes and checksums before creating native state. Folder imports enforce the
  same limits and do not follow links.
- Integration links, when present, are HTTPS. There are no install hooks,
  executable commands, provider configuration, secrets or remote content URLs.

## Installation and retries

The app first stages validated content in its private data folder. A durable
operation ID and content hash bind that stage to the user's exact selection.
Retrying the operation resumes the same company/teams/agents; changing the pack,
company name, work folder or account requires a new operation. Existing companies
are never overwritten. Imported content is scoped to the new company. Completed
installation returns the checklist and the lead's thread; it never replays an
already completed creation or seed write.

The first-run choice is **Start blank** or **Start from a pack**. An existing app
offers **Add a pack** from its company switcher and Packs page. A catalogue entry
can point at the bundled Starter or an accounts-service download, but that does
not change the manifest format. Prices are catalogue data, never pack fields or
app constants. Downloads must match the catalogue/entitlement version and SHA-256
before the same local installer is used.

## Pack documents

An optional `documents` array declares supporting UTF-8 files, including a pack's
`LICENSE.txt`, `NOTICE.md` or setup guide. Up to 20 paths use the same bounded,
relative-file rules. The installer preserves them under the new company folder's
`.agents/company-pack/documents/`. They are data, never executable install hooks.
Pack licensing and payment are independent of this open container format.

## Bundled Starter

The app's offline Starter is the Apache-2.0 Starter pack, version 0.1.1.
`turnless/modules/bundled-starter.json` contains seven files based on the pack
author's source commit `89247ec6f81e325be29c5e6c7befe9bb8e7d613f`. Turnless adapted
the manifest and four documents to use the app's first-setup terminology. The
license and skill are unchanged from the source. `readBundledStarter()` validates
the embedded files with the same validator as a folder or ZIP. The desktop
offline catalogue takes its version and description from the snapshot's
manifest. The web catalogue's offline fallback uses the same description.

To refresh Starter, validate the approved upstream folder with `readPack` and
record its commit and content digest. Apply the approved Turnless wording to a
copy and validate that folder with `readPack`. Update `sourceCommit`, the embedded
files, and the matching top-level manifest together. Update the web catalogue
fallback if the description changed. Run `readBundledStarter()` and compare its
digest to the prepared copy with the Turnless wording. Never embed a paid pack
or credentials in the app repository.
